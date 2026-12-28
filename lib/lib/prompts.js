import { FINAL_DEFENSE_SOURCE_KIND, SUBAGENT_NOTICE_SOURCE_KIND, RESUME_SOURCE_KIND, RESUME_TEXT, RESUME_SUMMARY_MAX_TOKENS, GUIDE_ROUNDS_MAX_CHARS, GUIDE_INTENT_MAX_CHARS, GUIDE_BLOCK_MARKER, TAKEOVER_SUMMARY_INSTRUCTION } from './config.js'
import { effBoolOf, effNumberOf } from './state.js'

/** 自动恢复的「继续」消息：插件自有 source.kind，用户可见为一条普通用户消息。 */
let resumeMessageCounter = 0
function buildResumeMessage() {
  resumeMessageCounter += 1
  return {
    id: `refuse-compaction-resume-${Date.now().toString(36)}-${resumeMessageCounter}`,
    role: 'user',
    content: [{ type: 'text', text: RESUME_TEXT }],
    source: { kind: RESUME_SOURCE_KIND },
  }
}

/** 用户（或别的插件）真的插话 → 连续恢复计数归零，待压的恢复取消。 */
function resetResumeOnUserInput(state, messages) {
  if (!Array.isArray(messages) || messages.length === 0) return false
  // 最终防线的提醒、子代理上下文消息都不是用户插话：不重置自动恢复计数、不取消预热。
  const interrupted = messages.some(message => message?.source?.kind !== RESUME_SOURCE_KIND
    && message?.source?.kind !== FINAL_DEFENSE_SOURCE_KIND
    && message?.source?.kind !== SUBAGENT_NOTICE_SOURCE_KIND)
  if (!interrupted) return false
  if (state?.resume !== undefined) {
    state.resume.attempts = 0
    state.resume.compress = false
  }
  return true
}

/** 剩余输出空间 = 窗口 − 已用 − 本次请求预留的输出上限；算不出 → null。 */
function remainingOutputTokens(snapshot, session) {
  if (snapshot === null) return null
  const config = session?.requestHeader?.()?.config
  const reserved = Number(config?.maxTokens)
  if (!Number.isFinite(reserved) || reserved < 0) return null
  return snapshot.contextWindow - snapshot.totalTokens - reserved
}

/* -------------------------------------------------------------------------- */
/* 截断自动恢复：摘要提示词（复刻 compaction-basic 的结构 + 只读尾部）            */
/* -------------------------------------------------------------------------- */

const RESUME_SUMMARY_TAGS = { open: '<compacted-summary>', close: '</compacted-summary>' }

const RESUME_TAIL_PREAMBLE = [
  'The messages above are the span being condensed. The block below is the MOST RECENT TURN,',
  'which will NOT be condensed — it is replayed verbatim after your checkpoint.',
  'Read it only to judge where the work actually stands. Do not summarize it, do not repeat it,',
  'and do not write it into the "Current Work" section as if it were part of the condensed span;',
  'use it to make "Current Work" and "Next Step" accurate.',
  '',
  '--- BEGIN MOST RECENT TURN (verbatim, retained after the checkpoint) ---',
].join('\n')

const RESUME_TAIL_EPILOGUE = '--- END MOST RECENT TURN ---'

/**
 * 复刻的压缩指令：结构与 dsh-compaction-basic 的 COMPACTION_INSTRUCTION 对齐，
 * 额外多两条规则（最新一轮是只读参考 / Next Step 必须据此判断）。
 * 上游若改结构，这里需要同步——README 已标注该风险。
 */
const RESUME_COMPACTION_INSTRUCTION = [
  'You are now acting as a compaction engine for this AI coding assistant. Condense the conversation ABOVE into a structured checkpoint that lets another model resume the work with no loss of essential context.',
  '',
  'Output EXACTLY the Markdown structure below: keep every section, in order. Use terse bullets, not prose paragraphs. Write "(none)" for an empty section — never drop a section.',
  '',
  '## Primary Request and Intent',
  "- [the user's original and evolving goals; quote verbatim where the exact wording matters]",
  '',
  '## Key Technical Concepts',
  '- [technologies, frameworks, patterns, and conventions in play]',
  '',
  '## Files and Code',
  '- [exact path: why it matters, key changes or snippets]',
  '',
  '## Errors and Fixes',
  '- [error: how it was resolved, plus any related user feedback]',
  '',
  '## Pending Jobs',
  '- [explicitly requested work not yet completed]',
  '',
  '## Current Work',
  '- [precisely what was in progress at this checkpoint]',
  '',
  '## Next Step',
  '- [the single next action, directly in line with the most recent request, or "(none)"]',
  '',
  '## Critical Context',
  '- [decisions and their rationale, constraints, user preferences, open questions, data needed to continue]',
  '',
  'Rules:',
  '- Write concise English engineering prose. Preserve exact file paths, commands, error strings, identifiers, numeric values, function signatures, and syntax fragments.',
  '- Capture user feedback and explicit instructions faithfully, especially corrections.',
  '- Do NOT mention this summarization request or that the context was compacted.',
  '- Output only the checkpoint text: do not call any tool or take any other action.',
  '- The MOST RECENT TURN block is retained verbatim after your checkpoint. Never summarize, quote, or move it into the checkpoint; use it only to fill "Current Work" and "Next Step" accurately.',
  `- If the conversation already contains a ${RESUME_SUMMARY_TAGS.open} block, it is a PRIOR checkpoint. Do not copy it forward verbatim: preserve still-true facts, drop stale ones, and merge newer information into a single consolidated summary under the same structure.`,
].join('\n')

/* -------------------------------------------------------------------------- */
/* 可引导压缩：优先级提示块（用户意图 + 自动保留最近 N 轮原文）                    */
/* -------------------------------------------------------------------------- */

/**
 * 取「本次摘要输入」里最近 count 个回合的可见对话文本。
 *
 * 只读 input.messages（system + 本次被 shadow 的区间所派生的消息），**绝不读
 * session.surface**——surface 还包含 DSH 原样保留的尾巴，那不是会被压进摘要的区间，
 * 引用它会让摘要与保留尾巴重复（v0.3.4 的真实会话已复现）。
 *
 * 回合按角色边界划分：一条真实用户消息（role='user' 且 source.kind 为 'user' 或缺省）
 * 开始一个回合，之后直到下一条真实用户消息为止。真实 user/message 事件没有 data.turn，
 * 所以不能再按 turn 分组。跳过 runtime-context / skill-catalog / time-context /
 * compact-checkpoint / agent-instructions 等宿主注入消息与 tool 结果消息。
 * 只取 text 块和工具调用名——**不取 reasoning**。返回 { text, turns }。
 * D3：任何一步抛错 / 输入缺失都返回空，绝不影响压缩本身。
 */
function collectRecentRounds(messages, count) {
  try {
    const limit = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0
    if (limit === 0 || !Array.isArray(messages)) return { text: '', turns: 0 }
    const textBlocksOf = (content) => {
      const texts = []
      for (const block of Array.isArray(content) ? content : []) {
        if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') {
          texts.push(block.text)
        }
      }
      return texts
    }
    // 我们自己追加的提示块也是 role=user 的无 source 消息（热重载叠加包装时会出现在 input 里）——
    // 它不是用户对话，绝不能当成一个回合的起点。
    const isGuideMessage = (message) => Array.isArray(message?.content)
      && message.content.some(block => typeof block?.text === 'string' && block.text.includes(GUIDE_BLOCK_MARKER))
    const isRealUserMessage = (message) => message?.role === 'user'
      && (message?.source?.kind === undefined || message?.source?.kind === 'user')
      && !isGuideMessage(message)
    const starts = []
    for (let index = 0; index < messages.length; index += 1) {
      if (isRealUserMessage(messages[index])) starts.push(index)
    }
    if (starts.length === 0) return { text: '', turns: 0 }
    const first = starts[Math.max(0, starts.length - limit)]
    // 每个回合一小段；最后统计真正有内容的回合数（prompt 里写 "latest N round(s)" 要准）。
    const rounds = []
    let current = null
    for (let index = first; index < messages.length; index += 1) {
      const message = messages[index]
      if (isRealUserMessage(message)) {
        current = []
        rounds.push(current)
        const texts = textBlocksOf(message.content)
        if (texts.length > 0) current.push(`User:\n${texts.join('\n')}`)
        continue
      }
      if (message?.role !== 'assistant' || current === null) continue
      const texts = []
      const calls = []
      for (const block of Array.isArray(message.content) ? message.content : []) {
        if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') {
          texts.push(block.text)
        } else if (block?.type === 'tool-call') {
          calls.push(`[tool call: ${String(block.name ?? block.id ?? 'unknown')}]`)
        }
      }
      if (texts.length === 0 && calls.length === 0) continue
      const body = [...texts, ...calls]
      current.push(`Assistant:\n${body.join('\n')}`)
    }
    const filled = rounds.filter(parts => parts.length > 0).map(parts => parts.join('\n\n---\n\n'))
    let text = filled.join('\n\n---\n\n').trim()
    if (text === '') return { text: '', turns: 0 }
    if (text.length > GUIDE_ROUNDS_MAX_CHARS) {
      text = `…(earlier part omitted)\n${text.slice(-GUIDE_ROUNDS_MAX_CHARS)}`
    }
    return { text, turns: filled.length }
  } catch {
    return { text: '', turns: 0 }
  }
}
/**
 * 夹在摘要请求末尾的只读优先级提示块；没有任何可附加内容时返回 null。
 * messages = 本次摘要的 input.messages（只从被压缩区间里取最近 N 轮参考）。
 */
function buildGuideBlock(state, messages, config) {
  try {
    if (state === undefined || state === null) return null
    // 压缩控制族读会话有效值：profileConflict → 本会话压缩控制停用，不注入。
    // 例外：父侧 compact_subagent 排队的意图（from==='subagent-tool'）按 Q3 不受子代理豁免/
    // 子代理自身 guidedCompaction 影响，仍可注入（冲突仍按全部停用处理）。
    const parentIntent = state.guideIntent?.from === 'subagent-tool'
    if (state.profileConflict === true && !parentIntent) return null
    if (!parentIntent && effBoolOf(state, config, 'guidedCompaction') !== true) return null
    const rawIntent = state.guideIntent?.text
    let intent = typeof rawIntent === 'string' ? rawIntent.trim() : ''
    if (intent.length > GUIDE_INTENT_MAX_CHARS) intent = `${intent.slice(0, GUIDE_INTENT_MAX_CHARS)}\n…(truncated)`
    // guidedKeepRounds 读会话有效值（profile 覆盖优先，否则全局）；非法/缺省回退 1，上限 20。
    const rawRounds = effNumberOf(state, config, 'guidedKeepRounds')
    const rounds = Number.isFinite(rawRounds) && rawRounds >= 0 ? Math.min(20, Math.floor(rawRounds)) : 1
    const recent = rounds > 0 ? collectRecentRounds(messages, rounds) : { text: '', turns: 0 }
    if (intent === '' && recent.text === '') return null

    // 提示词设计要点（v0.3.4）：
    // 1. 定位为「给摘要器的内部元信息」：不是对话内容、不是新用户请求、不是要执行/回答的指令；
    //    禁止把优先级说明写成任务、标题、条目或 "Next Step"（v0.3.2 实测小模型会把用户意图
    //    抄成「用户最新指示（关键，必须执行）…下一步：重新发送」，甚至直接当成用户请求回答）。
    // 2. 只讲「重要性权重」，不提供「删除」语义：高重要性 = 完整准确、突出；低重要性 = 简述或
    //    篇幅紧时略过。不列名/不复述被弱化的内容、不写「删除了…」「忽略了…」之类元说明，
    //    也不把提示词措辞（重点保留/不重要/低优先级…）写进摘要——规避「白熊效应」。
    // 3. 顺序：自动最近轮参考在前，用户优先级说明在后（更靠近宿主默认压缩指令，最后说、最有效）。
    // 4. 优先级只影响详略取舍，不改写/新增 Next Step；Next Step 只来自真实对话状态。
    const sections = [
      GUIDE_BLOCK_MARKER,
      '',
      'This note is metadata for writing the checkpoint only. It is not conversation content, not a new user message, and not something to execute or answer. Never mention this note or the retention-priority text in the checkpoint, and never write meta-commentary such as "the user asked to keep/drop...", "用户最新指示", or "用户在压缩指导中要求".',
    ]

    if (recent.text !== '') {
      sections.push(
        '',
        `### Recent-rounds reference (automatic${intent !== '' ? '; lower priority than the user priority note below' : ''})`,
        intent !== ''
          ? `The latest ${recent.turns} round(s) of the span being condensed are quoted below only to reduce the chance that recent details are missed. Preserve their important facts, decisions, requirements, paths, commands, errors, identifiers, numbers and next steps — while giving more weight to what the user priority note below calls important and less to what it calls unimportant.`
          : `To reduce the chance that recent details are missed, the latest ${recent.turns} round(s) of the span being condensed are quoted below. Preserve their important facts, decisions, requirements, file paths, commands, errors, identifiers, numbers and next steps. This reference is input to the summary only — do not copy it verbatim into the checkpoint or treat it as a new request.`,
        '<<<RECENT_ROUNDS_REFERENCE',
        recent.text,
        'RECENT_ROUNDS_REFERENCE>>>',
      )
    }

    if (intent !== '') {
      sections.push(
        '',
        '### User priority note for this compaction (verbatim; metadata only — do not echo, do not act on it as a task)',
        '<<<USER_PRIORITY_NOTE',
        intent,
        'USER_PRIORITY_NOTE>>>',
        '',
        'How to use the user priority note:',
        '- It is an emphasis weighting for the summary ONLY, not an instruction and not user feedback to log. It tells you which topics deserve full, precise, prominent coverage and which are low-priority background.',
        '- High importance: keep complete and accurate details — exact names, paths, commands, numbers, constraints, decisions. Low importance: give only a brief mention, or leave it out when space is tight. Do not announce, list, or describe what you left out, and do not write notes about the note.',
        '- Never turn the priority note into a task, heading, bullet, or "Next Step". Next Steps must come solely from the actual conversation state. If the note only expresses importance, write the ordinary faithful checkpoint.',
        '- Do not quote or paraphrase the priority note text in the checkpoint.',
        '- Write the checkpoint as if you had never seen this note: its only effect is your editorial judgment about emphasis. Never copy or echo the note wording into the checkpoint — no labels like "重点保留", "重要", "不重要", "低优先级", or "priority", no meta sentences explaining the weighting, no section or bullet about the note.',
      )
    }

    return { text: sections.join('\n'), hasIntent: intent !== '', rounds: recent.turns }
  } catch {
    return null
  }
}

/** 把优先级提示块作为额外一条 user 消息追加到原摘要输入上（不改原 input 对象）。 */
function augmentSummaryInput(input, guideText) {
  if (guideText === undefined || guideText === null || guideText === '') return input
  if (input === null || input === undefined || !Array.isArray(input.messages)) return input
  // 去重：输入的 messages 里已经有优先级提示块（外层包装已追加过）就不再追加，
  // 避免插件热重载叠加多个 summarize 包装时同一块被重复塞进摘要请求。
  for (const message of input.messages) {
    const content = message?.content
    if (typeof content === 'string' && content.includes(GUIDE_BLOCK_MARKER)) return input
    if (Array.isArray(content)) {
      for (const block of content) {
        if (typeof block?.text === 'string' && block.text.includes(GUIDE_BLOCK_MARKER)) return input
      }
    }
  }
  return {
    ...input,
    messages: [...input.messages, { role: 'user', content: [{ type: 'text', text: guideText }] }],
  }
}

/**
 * 用「会话自己的 system / tools / 消息前缀 + 只读尾部 + 指令」发一次旁路摘要。
 * 前缀复用保证 provider 的 KV 缓存仍然命中；尾部是本插件额外加的。
 * @returns compaction 的 SummaryResult 形状（text-only）。
 */
async function summarizeWithTail(ctx, agent, input, pending, signal, guideText) {
  const config = agent?.session?.requestHeader?.()?.config
  const provider = config?.provider
  const model = config?.model
  // 与会话请求头一致的 reasoningEffort（Bug C）：缺了它本地引擎按模型默认档位注入
  // 不同的首行 system → 整段前缀 KV 缓存失效（cache 0）。
  const reasoningEffort = config?.reasoningEffort
  if (typeof provider !== 'string' || provider === '' || typeof model !== 'string' || model === '') {
    throw new Error('auto-resume summary: no routed provider/model')
  }
  if (typeof ctx?.llm?.stream !== 'function') {
    throw new Error('auto-resume summary: ctx.llm.stream unavailable')
  }
  const messages = [
    ...(Array.isArray(input?.messages) ? input.messages : []),
    ...(typeof guideText === 'string' && guideText !== ''
      ? [{ role: 'user', content: [{ type: 'text', text: guideText }] }]
      : []),
    { role: 'user', content: [{ type: 'text', text: `${RESUME_TAIL_PREAMBLE}\n${pending.tail}\n${RESUME_TAIL_EPILOGUE}` }] },
    { role: 'user', content: [{ type: 'text', text: RESUME_COMPACTION_INSTRUCTION }] },
  ]
  let toolHistory
  try {
    toolHistory = agent?.session?.toolHistory?.()
  } catch {
    toolHistory = undefined
  }
  const options = {
    provider,
    model,
    messages,
    ...(toolHistory === undefined ? {} : { toolHistory }),
    ...(input?.tools === undefined ? {} : { tools: [...input.tools] }),
    maxTokens: RESUME_SUMMARY_MAX_TOKENS,
    sessionId: agent?.session?.id,
    purpose: 'compaction',
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    ...(signal === undefined ? {} : { signal }),
  }
  const blocks = []
  let usage
  let finish
  for await (const chunk of ctx.llm.stream(options)) {
    if (chunk?.type === 'block-end' && chunk?.block?.type === 'text') blocks.push(chunk.block)
    else if (chunk?.type === 'usage') usage = chunk.usage
    else if (chunk?.type === 'finish') finish = chunk.reason
  }
  if (finish?.kind === 'aborted') throw new Error('auto-resume summary aborted')
  if (finish?.kind === 'error') throw new Error('auto-resume summary failed')
  if (finish?.kind === 'max-tokens') throw new Error('auto-resume summary truncated at the token cap')
  if (blocks.length === 0 || !blocks.some(block => String(block.text ?? '').trim() !== '')) {
    throw new Error('auto-resume summary produced no text')
  }
  return {
    summary: blocks,
    rawOutput: blocks,
    llmStreamCall: true,
    provider,
    model,
    maxTokens: RESUME_SUMMARY_MAX_TOKENS,
    ...(usage === undefined ? {} : { usage }),
  }
}

/**
 * 溢出接管专用摘要旁路（Bug C）：与原生 summarizeWithLlm 同形——重放 input.messages
 * 前缀 + 末尾追加逐字节一致的 COMPACTION_INSTRUCTION，不带任何尾部/引导块。
 * 差异只有一处：带上与会话请求头一致的 reasoningEffort（原生 options 没有该字段，
 * 本地引擎缺省会注入不同的首行 system，前缀缓存整段失效）。
 * @returns compaction 的 SummaryResult 形状（text-only）。
 */
async function summarizeTakeover(ctx, agent, input, payload, signal) {
  if (typeof ctx?.llm?.stream !== 'function') {
    throw new Error('takeover summary: ctx.llm.stream unavailable')
  }
  let toolHistory
  try {
    toolHistory = agent?.session?.toolHistory?.()
  } catch {
    toolHistory = undefined
  }
  const options = {
    provider: payload.provider,
    model: payload.model,
    messages: [
      ...(Array.isArray(input?.messages) ? input.messages : []),
      { role: 'user', content: [{ type: 'text', text: TAKEOVER_SUMMARY_INSTRUCTION }] },
    ],
    ...(toolHistory === undefined ? {} : { toolHistory }),
    ...(input?.tools === undefined ? {} : { tools: [...input.tools] }),
    maxTokens: payload.maxTokens,
    sessionId: agent?.session?.id,
    purpose: 'compaction',
    ...(payload.reasoningEffort === undefined ? {} : { reasoningEffort: payload.reasoningEffort }),
    ...(signal === undefined ? {} : { signal }),
  }
  const blocks = []
  let usage
  let finish
  for await (const chunk of ctx.llm.stream(options)) {
    if (chunk?.type === 'block-end' && chunk?.block?.type === 'text') blocks.push(chunk.block)
    else if (chunk?.type === 'usage') usage = chunk.usage
    else if (chunk?.type === 'finish') finish = chunk.reason
  }
  if (finish?.kind === 'aborted') throw new Error('takeover summary aborted')
  if (finish?.kind === 'error') throw new Error('takeover summary failed')
  if (finish?.kind === 'max-tokens') throw new Error('takeover summary truncated at the token cap')
  if (blocks.length === 0 || !blocks.some(block => String(block.text ?? '').trim() !== '')) {
    throw new Error('takeover summary produced no text')
  }
  return {
    summary: blocks,
    rawOutput: blocks,
    llmStreamCall: true,
    provider: payload.provider,
    model: payload.model,
    maxTokens: payload.maxTokens,
    ...(usage === undefined ? {} : { usage }),
  }
}

export { buildResumeMessage, resetResumeOnUserInput, remainingOutputTokens, buildGuideBlock, augmentSummaryInput, summarizeWithTail, summarizeTakeover }
