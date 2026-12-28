import { RESUME_TAIL_CHARS, TAKEOVER_DIRECTIVE_TOKENS, TAKEOVER_FALLBACK_SUMMARY_MAX_TOKENS, TAKEOVER_FRAMING_TOKENS, TAKEOVER_MIN_SUMMARY_OUTPUT_TOKENS, TAKEOVER_SAFETY_MARGIN, TAKEOVER_SUMMARY_RATIO } from './config.js'

/** 逐个 cut 的 tool 配对平衡（与 dsh-compaction 的 toolPairingBalanced* 同款折叠）。 */
function surfaceBalance(session) {
  const nodes = session?.surface?.nodes
  if (!Array.isArray(nodes) || typeof session?.eventAt !== 'function') return null
  const cuts = new Array(nodes.length + 1)
  cuts[0] = true
  let open = 0
  for (let index = 0; index < nodes.length; index += 1) {
    const event = session.eventAt(nodes[index])
    if (event?.type === 'assistant/message') {
      const content = event?.data?.message?.content
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block?.type === 'tool-call') open += 1
        }
      }
    } else if (event?.type === 'tool/result') {
      open -= 1
    }
    cuts[index + 1] = open === 0
  }
  return { nodes, cuts }
}

/**
 * 「只保留被截断这一轮」的范围：从 surface 尾部往前跳过 turn >= brokenTurn 的
 * 节点，再按工具配对平衡把 keepFrom 往前退（绝不切开 tool-call/result）。
 * @returns {start, end} 或 null（没有可压的历史）。
 */
function selectResumeRange(session, brokenTurn) {
  const balance = surfaceBalance(session)
  if (balance === null || balance.nodes.length < 2) return null
  const { nodes, cuts } = balance
  const firstIdx = session.eventAt(nodes[0])?.type === 'system/message' ? 1 : 0
  let keepFromIdx = nodes.length
  for (let index = nodes.length - 1; index >= firstIdx; index -= 1) {
    const turn = session.eventAt(nodes[index])?.data?.turn
    if (Number.isFinite(turn) && turn >= brokenTurn) {
      keepFromIdx = index
      continue
    }
    break
  }
  while (keepFromIdx > firstIdx && cuts[keepFromIdx] !== true) keepFromIdx -= 1
  if (keepFromIdx - 1 < firstIdx) return null
  return { start: nodes[firstIdx], end: nodes[keepFromIdx - 1] }
}

/**
 * 被截断那一轮的「可见内容」：只取 text 与工具名，**绝不取 reasoning**
 * （reasoning 正是撞输出上限的元凶，塞进摘要请求只会让摘要也撞一次）。
 */
function collectBrokenTurnTail(session, brokenTurn) {
  const balance = surfaceBalance(session)
  if (balance === null) return ''
  const parts = []
  for (const seq of balance.nodes) {
    const event = session.eventAt(seq)
    const turn = event?.data?.turn
    if (Number.isFinite(turn) && turn > brokenTurn) break
    if (!Number.isFinite(turn) || turn !== brokenTurn) continue
    if (event.type !== 'assistant/message' && event.type !== 'user/message') continue
    const content = event?.data?.message?.content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') {
        parts.push(block.text)
      } else if (block?.type === 'tool-call') {
        parts.push(`[tool call: ${String(block.name ?? block.id ?? 'unknown')}]`)
      }
    }
  }
  const text = parts.join('\n').trim()
  if (text === '') return ''
  return text.length > RESUME_TAIL_CHARS ? `…\n${text.slice(-RESUME_TAIL_CHARS)}` : text
}

/* -------------------------------------------------------------------------- */
/* 溢出接管：拆候选选择 / 可行性判定（纯函数，导出便于单测）                      */
/* -------------------------------------------------------------------------- */

/**
 * 溢出接管的拆候选（方案 docs/overflow-takeover-plan.md §3）：「拆下来…拼回去」
 * 的等价实现 = 最近若干轮永不离开 surface，只是被排除在压缩区间之外。
 *
 * 候选 = 合法切点 c（压缩区间 = [firstIdx, c-1]，保留尾 = [c, 末尾]），按
 * c 去重，优先级顺序：
 *   k = 1, 2, ... 递增（保留最近 k 轮）：先试「完整轮边界」（未平衡时像
 *   selectResumeRange 那样退让到更近的平衡切点——保留更多），再试该轮内部的
 *   平衡步边界（轮过大时退到步边界，保留更少）；
 *   k = 0（整段可压历史都压掉、无保留尾，原生 retainTokens=0 同语义）只作最后兜底。
 * 所有候选必须：区间非空（c >= firstIdx+1）且 cuts[c] === true（绝不切开
 * tool-call/result，与 surfaceBalance 同款折叠）。
 * @returns {firstIdx, candidates: [{c, keepRounds}]} 或 null（表面太短/不可读/无合法候选）。
 */
export function selectOverflowCandidates(session) {
  const balance = surfaceBalance(session)
  if (balance === null) return null
  const { nodes, cuts } = balance
  if (nodes.length < 2) return null
  const firstIdx = session.eventAt(nodes[0])?.type === 'system/message' ? 1 : 0
  if (firstIdx >= nodes.length) return null
  // 后向轮次分组。assistant/tool 节点带 data.turn；user/message 与 system-reminder
  // 节点没有 data.turn。若一遇 undefined 就 break，尾部 user 消息会让 groups 直接为空
  // （只剩 k=0 兜底——真实溢出 7b887efe 的 400 就发生在 user 消息之后、assistant 回复之前）。
  // 规则：无 turn 的节点归入其后的当前组（回合开头的 user 消息属于该回合）；若尾部是尚未
  // 得到 assistant 回复的 user 消息，则形成 turn:null 的 pending 组 = 最近一轮。
  const groups = []
  let current = null
  for (let index = nodes.length - 1; index >= firstIdx; index -= 1) {
    const turn = session.eventAt(nodes[index])?.data?.turn
    if (Number.isFinite(turn)) {
      if (current !== null && current.turn === turn) {
        current.startIdx = index
      } else {
        if (current !== null) groups.push(current)
        current = { turn, startIdx: index, endIdx: index }
      }
    } else if (current !== null) {
      current.startIdx = index
    } else {
      // 尾部（还没遇到带 turn 的节点）的 user/system-reminder 节点 = 当前 pending 轮。
      current = { turn: null, startIdx: index, endIdx: index }
    }
  }
  if (current !== null) groups.push(current)
  const candidates = []
  const seen = new Set()
  const push = (c, keepRounds) => {
    if (c < firstIdx + 1 || c > nodes.length || seen.has(c)) return
    if (cuts[c] !== true) return
    seen.add(c)
    candidates.push({ c, keepRounds })
  }
  for (let k = 1; k <= groups.length; k += 1) {
    const group = groups[k - 1]
    // 完整轮边界：不平衡则退让到更近的平衡切点（保留更多，同 selectResumeRange 的退让）
    let boundary = group.startIdx
    while (boundary > firstIdx && cuts[boundary] !== true) boundary -= 1
    push(boundary, k)
    // 该轮内部的平衡步边界（保留更少）：完整轮边界之后到该轮最后一个节点
    for (let c = group.startIdx + 1; c <= group.endIdx; c += 1) push(c, k)
  }
  // k=0 兜底：整段可压历史（原生 retainTokens=0 语义）；尾切点不平衡则退让
  let tailCut = nodes.length
  while (tailCut > firstIdx && cuts[tailCut] !== true) tailCut -= 1
  push(tailCut, 0)
  if (candidates.length === 0) return null
  return { firstIdx, candidates }
}

/**
 * 溢出接管可行性判定（纯函数；读数由调用方给，便于 trace 与单测）。三条（方案 §3）：
 *   a. 区间非空且两端平衡 —— selectOverflowCandidates 的候选生成已保证；
 *   b. 摘要调用装得下：摘要输入（系统头+工具+区间消息+压缩指令）+ 余量 ≤ 摘要路由窗口。
 *      输出上限不计入窗口：原生摘要请求的 max_completion_tokens 是独立预算（answer-room
 *      自动算出，与窗口分开），整份加进去会过严；summaryReserve 仍留在 readings 仅作观测；
 *   c. 压缩后请求装得下：摘要 token 预估 + 保留尾 + 余量 ≤ 压缩后预算（compactionPointFor 口径：宿主当前阈值公式 + 活引擎配置）。
 * 摘要输入口径：tokenMeter.measure().totalTokens 已含系统头 + 工具 + 全部 surface 消息
 * （baseline = 工具 + 表面，见 dsh-token-meter measure()），故摘要输入 ≈ totalTokens − 保留尾 + 指令估算。
 * 摘要 token 预估：min(原生摘要 maxTokens（若可读）, ceil(区间 tokens × TAKEOVER_SUMMARY_RATIO) + framing)。
 * @param readings {rangeTokens, keptTokens, totalTokens, summaryWindow, requestBudget, nativeSummaryMax}
 * @returns {ok, reasons, readings}（readings 附展开后的摘要输入/预留/预估，便于 trace）
 */
/**
 * 回合内压缩的区间选择（子代理路径与模型自主申请路径共用）：从可压历史里保留最近
 * keepSteps 个步节点（assistant/tool 节点）原文，只压更早的历史；保留起点回退到回合
 * 边界（不切开完整回合），候选切点来自 selectOverflowCandidates（已保证 tool-call/result
 * 配对平衡）。step 号在每个回合内从 1 重新计数，所以用 (turn, step) 作键。
 * @param keepSteps - 至少原样保留的最近步数。
 * @returns {{ok: true, firstNode, lastNode} | {ok: false, why: 'surface-unreadable' | 'no-range' | 'too-few-steps'}}
 */
function selectTurnSafeRegion(session, keepSteps) {
  const balance = surfaceBalance(session)
  if (balance === null) return { ok: false, why: 'surface-unreadable' }
  const candidates = selectOverflowCandidates(session)
  if (candidates === null) return { ok: false, why: 'no-range' }
  // 找最近 keepSteps 个不同 (turn, step) 的最早那个步的首个节点索引。
  const steps = new Map()
  for (let index = balance.nodes.length - 1; index >= candidates.firstIdx; index -= 1) {
    const event = session.eventAt(balance.nodes[index])
    const turn = event?.data?.turn
    const step = event?.data?.step
    if (!Number.isFinite(step) || !Number.isFinite(turn)) continue
    if (event?.type !== 'assistant/message' && event?.type !== 'tool/result') continue
    const key = `${turn}:${step}`
    if (!steps.has(key)) steps.set(key, index)
    if (steps.size >= keepSteps) break
  }
  // 历史不足 keepSteps 步：保留能找到的最后 1 步（至少不压掉手头这一步）；一步都没有 → 不压。
  if (steps.size === 0) return { ok: false, why: 'too-few-steps' }
  const earliestKeptIndex = Math.min(...steps.values())
  const earliestKeptTurn = Number(session.eventAt(balance.nodes[earliestKeptIndex])?.data?.turn)
  // 保留「完整回合」而不是从回合中间切开：把保留起点往前退到该回合的首个节点
  // （回合开头的 user 消息没有 data.turn，归属其后第一条带 turn 的 assistant 节点）。
  let keepFromIndex = earliestKeptIndex
  if (Number.isFinite(earliestKeptTurn)) {
    while (keepFromIndex > candidates.firstIdx) {
      const previous = session.eventAt(balance.nodes[keepFromIndex - 1])
      const previousTurn = previous?.data?.turn
      if (Number.isFinite(previousTurn) && previousTurn < earliestKeptTurn) break
      if (previous?.type === 'assistant/message' || previous?.type === 'tool/result') break
      keepFromIndex -= 1
    }
  }
  // 压缩区间 = [firstIdx, c)，c 取不超过 keepFromIndex 的最大平衡切点。
  const cut = candidates.candidates
    .filter(c => c.c <= keepFromIndex)
    .sort((a, b) => b.c - a.c)[0]
  if (cut === undefined || cut.c <= candidates.firstIdx) return { ok: false, why: 'no-range' }
  return { ok: true, firstNode: balance.nodes[candidates.firstIdx], lastNode: balance.nodes[cut.c - 1] }
}

export function checkOverflowFeasibility(readings) {
  const {
    rangeTokens, keptTokens, totalTokens,
    summaryWindow, requestBudget, nativeSummaryMax,
  } = readings ?? {}
  const nonNegative = (value) => Number.isFinite(value) && value >= 0
  if (!nonNegative(rangeTokens) || !nonNegative(keptTokens) || !nonNegative(totalTokens)) {
    return { ok: false, reasons: ['readings-invalid'], readings }
  }
  // 一致性：totalTokens 是含系统头/工具/全部表面消息的总量，不得小于被压区间 + 保留尾之和；
  // 超出即读数自相矛盾（如 totalTokens 被喂缺失值）→ 不进三条件判定。
  if (rangeTokens + keptTokens > totalTokens) {
    return { ok: false, reasons: ['readings-invalid'], readings }
  }
  if (!nonNegative(summaryWindow) || summaryWindow <= 0) {
    return { ok: false, reasons: ['summary-window-unresolved'], readings }
  }
  if (!nonNegative(requestBudget) || requestBudget <= 0) {
    return { ok: false, reasons: ['request-budget-unresolved'], readings }
  }
  const summaryInput = Math.max(0, totalTokens - keptTokens) + TAKEOVER_DIRECTIVE_TOKENS
  const nativeCap = nonNegative(nativeSummaryMax) && nativeSummaryMax > 0 ? Math.floor(nativeSummaryMax) : null
  const summaryReserve = nativeCap ?? TAKEOVER_FALLBACK_SUMMARY_MAX_TOKENS
  const heuristic = Math.ceil(rangeTokens * TAKEOVER_SUMMARY_RATIO) + TAKEOVER_FRAMING_TOKENS
  const summaryEstimate = nativeCap === null ? heuristic : Math.min(nativeCap, heuristic)
  // 条件 b：输出上限（summaryReserve）不全额计入摘要窗口（Bug B），但必须为摘要输出
  // 留出最低 4096 token 的空间（0.4.9：否则 DSH 会把 max_completion_tokens 夹到 1 → 摘要截断）。
  const summaryOutputFloor = nativeCap === null
    ? TAKEOVER_MIN_SUMMARY_OUTPUT_TOKENS
    : Math.min(nativeCap, TAKEOVER_MIN_SUMMARY_OUTPUT_TOKENS)
  const summaryFits = summaryInput + summaryOutputFloor + TAKEOVER_SAFETY_MARGIN <= summaryWindow
  // 压缩后请求与 summaryInput 同口径：totalTokens 已含系统头 + 工具 + 全部 surface 消息，
  // 扣掉被压缩的旧区间、加上摘要预估，即得压缩后请求的 token 预估（keptTokens 只是
  // surface 节点口径，单独加会漏掉头/工具，导致条件 c 偏松）。
  const postTokens = Math.max(0, totalTokens - rangeTokens) + summaryEstimate
  const compactedFits = postTokens + TAKEOVER_SAFETY_MARGIN <= requestBudget
  const reasons = []
  if (!summaryFits) reasons.push('summary-input-overflow')
  if (!compactedFits) reasons.push('compacted-request-overflow')
  return {
    ok: reasons.length === 0,
    reasons,
    readings: { ...readings, summaryInput, summaryReserve, summaryOutputFloor, summaryEstimate, postTokens },
  }
}

export { surfaceBalance, selectResumeRange, collectBrokenTurnTail, selectTurnSafeRegion }
