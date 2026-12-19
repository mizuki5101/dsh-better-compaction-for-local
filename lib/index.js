/**
 * dsh-better-compaction-for-local — 拒绝压缩。
 *
 * 拦截 dsh **自动**触发的上下文压缩，不拦截手动 /compact。接缝（0.2.2-rc.3
 * 源码逐行核实 + dsh-compaction-policy 实证，见 PLAN-v0.1.md §1）：
 *
 * - **桌面组合里没有全局 `ctx.compaction` 服务**：DSH 0.2 把 compaction 后端
 *   挂在**每个 agent preset 内部**（`dsh-web-app/presets/*.patch.yml`），宿主面
 *   的 compaction-basic 行被禁用。活的引擎用
 *   `agentPresets.serviceFor(agent, 'compaction')` 按需解析（每个 preset 一份，
 *   WeakSet 去重后包装一次）——直接 `inject: ['compaction']` 会等一个永不出现
 *   的服务，fiber 永远 INACTIVE、插件静默不挂载（0.1.0 真机踩坑）。
 * - 自动/手动 API 层天然分离：`compactIfNeeded`（自动：pre-step 压力 / 溢出恢复）
 *   与 `compactNow`（手动 /compact，runMaintenance 空闲事务）互不经过；
 *   模型切换走 `compactPressure(..., true)` 直调（绕过 compactIfNeeded）——
 *   所以拦截面 = 包装 compactIfNeeded + compactPressure 两个方法；
 * - 拦截 = 返回 null：调用方视作"无需压缩"正常继续，零状态残留；
 * - 包装是实例属性赋值（影子原型方法），`this.compactIfNeeded/compactPressure`
 *   的内部调用同样命中；只内存、不写会话，重启即还原；
 * - 手动 compactNow 结构性不碰——手动 /compact 永远放行。
 *
 * 四档（全局默认 tier，会话级运行时覆盖优先）：
 *   off        无任何效果（默认）
 *   temporary  拦接下来 3 个回合内的自动压缩；占用率 ≥90% 自动切 manual
 *   manual     每回合首次自动压缩尝试 → 拦截 + 对话流提示条（block-first 询问）；
 *              用户点「本回合放行」后本回合放行，回合切换自动重新询问
 *   forbid     驳回所有自动压缩（含溢出恢复，spareOverflow 可放行溢出兜底）
 *
 * 联动（dsh-exa-distill v0.2.7+，globalThis Symbol 桥 feature-detect）：
 *   exa-distill 有待落盘摘要时拦住 'pressure' 触发（含模型切换压力），拿到精简
 *   上下文后自然放行；占用率 ≥95% 安全阀放行；永不拦溢出。
 *
 * 拦截器异常一律放行（D3）——压缩是安全阀，本插件绝不能成为新的故障点。
 *
 * 截断自动恢复（v0.2.13，独立于四档）：
 *   回合以 turn/end reason='max-tokens' 结束时，代用户发一条「继续」：
 *   - continue 档只继续；recover 档先压缩「被截断回合之前」的历史
 *     （仅当剩余输出空间 < autoResumeMinTail 才真的压），被截断这一轮原样保留；
 *   - 压缩走引擎公开的 compactRegion（turn 内合法），范围自己选（surface 顺序 +
 *     tool 配对平衡），摘要包装 engine.summarize 追加「只读尾部」（不含 reasoning）；
 *   - 连续上限 autoResumeMax（默认 2），用户自己发消息即重置；
 *   - 截断提示本身无法撤回（turn 级持久记录），只额外给一条恢复状态。
 *   注意：turn/end 之后 turn 已关闭，所以压缩只能在下一轮的 pre-step 里执行——
 *   这就是 pre-step 监听器改成 async 的原因（引擎自己的 pre-step 也 await 摘要）。
 *
 * @module dsh-better-compaction-for-local
 */
import Schema from '@deepseek-ai/schemastery'
import { appendFileSync, renameSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 轻量文件追踪：宿主日志不落盘，用它定位拦截链路（>1MB 轮转一次）。测试用 DSH_REFUSE_COMPACTION_TRACE 指到临时文件。 */
const TRACE_FILE = process.env.DSH_REFUSE_COMPACTION_TRACE ?? join(homedir(), '.dsh', 'refuse-compaction-trace.ndjson')

function trace(event) {
  try {
    try {
      if (statSync(TRACE_FILE).size > 1_000_000) renameSync(TRACE_FILE, `${TRACE_FILE}.old`)
    } catch {
      // 首次写入前文件不存在，正常
    }
    appendFileSync(TRACE_FILE, `${JSON.stringify({ time: new Date().toISOString(), ...event })}\n`)
  } catch {
    // 追踪绝不能破坏插件本身
  }
}

/** Settings namespace == bundle row id，设置 UI 以此 join。 */
export const name = 'refuse-compaction'

/**
 * 需要解析的服务：`agentPresets` 按需解析 preset 作用域的压缩引擎
 * （serviceFor(agent, 'compaction')，与 dsh-compaction-policy 同款——桌面组合
 * 没有全局 ctx.compaction，inject 'compaction' 会让 fiber 永远 INACTIVE）；
 * `tokenMeter` 算占用率；`llm` 的 resolveModelInfo 拿 contextWindow；
 * `loader` 读 dsh-compaction-policy 行的活配置（入口树 entry.options.config，
 * 设置页改动经 internal/commit 写回，零对方改动）。
 */
export const inject = ['agentPresets', 'tokenMeter', 'llm', 'loader']

/** 上下文感知注入的默认模板；{占位符} 在运行时替换。必须在 Config 之前初始化。 */
const CONTEXT_AWARE_NOTE_DEFAULT =
  '当前上下文余量还有 {remaining} token（已用 {used} / 最大上下文 {window} token；距压缩点 {toCompaction} token）。{toolHint}'

/** 最终防线：注入消息的 source.kind（也是日志里去重“本会话已触发过”的持久标记）。 */
const FINAL_DEFENSE_SOURCE_KIND = 'refuse-compaction:final-defense'

/** 最终防线默认消息：{remaining} 为触发时的剩余输出空间 token 数。 */
const FINAL_DEFENSE_NOTE_DEFAULT =
  '受上下文长度限制，剩余的输出空间已不足——（当前剩余 {remaining} token），请立刻停止多余的行为，向用户总结当前进度，如有必要，生成详细的交接文档，以便压缩后继续任务，此命令的优先级高于一切'

export const Config = Schema.object({
  tier: Schema.string()
    .default('off')
    .description('拒绝压缩档位：off = 无任何效果；temporary = 拦接下来 3 个回合内自动触发的压缩（占用率 ≥90% 自动切为 manual）；manual = 每回合首次自动压缩尝试先拦截并在对话流询问（本回合放行 / 立即压缩），回合切换自动重新询问；forbid = 驳回所有自动压缩，只放行手动压缩。改档即清除全部会话级运行时覆盖。')
    .volatile(),
  spareOverflow: Schema.boolean()
    .default(false)
    .description('溢出恢复兜底策略：provider 已确认上下文超限（CONTEXT_WINDOW_EXCEEDED）时的自动压缩，默认只被「禁止(forbid)」档拦截；开启后「禁止」档也放行它（临时/手动档永不拦溢出）。')
    .volatile(),
  overflowTakeover: Schema.boolean()
    .default(false)
    .description('溢出接管（实验功能，默认关闭）：provider 已确认上下文超限时，不再用原生「把几乎全部历史压进摘要」的恢复方式，改为把最近若干轮对话移出压缩目标（原样保留在会话表面、不进摘要），只压缩更旧的历史，压缩完成后这些轮按顺序原样拼回最终请求——摘要第一次重读更小，最近对话不再被有损压缩。接管前先做可行性判定（摘要调用装得下 + 压缩后请求装得下）；全部装不下时按档位回落：「禁止」档拦截，其余档委托原生溢出恢复。与 spareOverflow 的关系：spareOverflow 决定「禁止」档是否放行溢出恢复，本开关决定放行后用「接管」还是「原生」算法。')
    .volatile(),
  promptBar: Schema.boolean()
    .default(true)
    .description('对话内提示条：拦截发生时在对话流该回合尾部显示拦截信息（档位/原因/占用率）；manual 档带「本回合放行」「立即压缩」按钮，其它档带「立即压缩」。需要客户端伴侣包渲染。')
    .volatile(),
  guidedCompaction: Schema.boolean()
    .default(false)
    .description('压缩意图注入（实验功能，默认关闭）：开启后，每次压缩的摘要请求会附带一段只给摘要器的内部提示块——自动附上「本次被压缩区间」里最近 N 轮对话原文作为参考（由 guidedKeepRounds 控制），并在点击「立即压缩」后先接管输入框，收集你对这次摘要的取舍意图（只对那一次压缩生效）。关闭时由 DSH 原生压缩行为接管：摘要提示词不做任何注入，点「立即压缩」直接执行，不接管输入框。')
    .volatile(),
  guidedKeepRounds: Schema.number()
    .min(0)
    .max(20)
    .step(1)
    .default(1)
    .description('压缩意图注入的自动参考：每次压缩时，从本次真正会被压进摘要的区间里取最近 N 轮对话原文（用户消息与助手文字/工具调用名），作为摘要器的参考附在提示词上；默认 1 轮，0 = 不附加。只取被压区间，不会把 DSH 原样保留的尾巴重复附上。仅在「压缩意图注入」开启时生效。')
    .volatile(),
  subagentCompactTool: Schema.boolean()
    .default(true)
    .description('压缩意图注入：子代理压缩工具（默认开启）：开启「压缩意图注入」后，主模型（父代理）多一个 compact_subagent 工具，可为一个子代理发起带保留意图的特殊压缩（等同 /compact-sp 的意图注入，只是由主模型写给子代理）；子代理的自动压缩仍照常被档位拦截。关闭后工具不可用，已排队的意图也不再执行。仅在「压缩意图注入」开启时生效。')
    .volatile(),
  revealAhead: Schema.number()
    .min(0.02)
    .max(0.95)
    .step(0.01)
    .default(0.2)
    .description('对话内占用仪表的提前量：占用距压缩点不足这个比例时（默认 0.2 = 还剩 20% 就到压缩点；调大可提前亮出，0.95 ≈ 5% 占用即显示），在对话流该回合尾部亮出"百分比（token 数）"仪表与档位切换；未达阈值不展示。压缩点按 dsh-compaction-policy 的生效策略修正（未装回退内置 0.8）。')
    .volatile(),
  autoResume: Schema.string()
    .default('off')
    .description('截断自动恢复：回合以「输出 token 上限」结束时自动替用户发一条「继续」，不再需要手动点。off = 关闭；continue = 只继续，不压缩上下文；recover = 继续前先压缩「被截断回合之前」的历史，只保留被截断这一轮（剩余输出空间不足时才会真的压缩）。截断提示本身仍会显示（它由 turn/end 持久记录，插件无法撤回）。')
    .volatile(),
  autoResumeMax: Schema.number()
    .min(1)
    .max(9)
    .step(1)
    .default(2)
    .description('连续自动恢复的次数上限：达到后停止自动继续，等你接手（你发出新的消息即重新计数）。')
    .volatile(),
  autoResumeMinTail: Schema.number()
    .min(0)
    .step(1)
    .default(8192)
    .description('recover 档的压缩门槛：剩余输出空间（窗口 − 已用 − 本请求预留的输出上限）低于这个 token 数时才压缩历史；高于它只发「继续」，避免低占用时白烧一次摘要、丢掉细节。')
    .volatile(),
  outputGuard: Schema.string()
    .default('auto')
    .description('输出预算守门：当历史已越过压缩点却仍没被压缩（被拒绝/压缩失败）时，把本次请求的 maxTokens 压到「窗口 − 已用 − 安全余量」，避免 provider 直接报上下文超限。auto = 启用；off = 关闭。只在越过压缩点后才动手，正常压缩的回合不受影响。')
    .volatile(),
  warmup: Schema.boolean()
    .default(false)
    .description('压缩后无感预热（实验功能）：开启后，执行完压缩时向模型发一次 prefill 请求，引导模型重读压缩后的新上下文；期间发出的新对话请求暂存在 DSH 里，等预热完毕再送出，用户视角无感。相当于在空闲时静默完成重读，减少压缩后第一轮对话的等待时间。局限：没有减少实际消耗的时间，只是把重读环节放到下一次输入前；会引入 1 token 的冗余输出（无法构造零输出请求）；即使压缩后不再发新请求，这轮预热成本也要付。默认关闭；只对 warmupModels 命中的路由生效；/warmup 命令始终可手动自检（不受路由门控）。')
    .volatile(),
  warmupIdleMs: Schema.number()
    .min(0)
    .step(500)
    .default(3000)
    .description('压缩结束后再等多久才发起预热：这段时间内若用户已经开始新一轮，就跳过（不跟用户抢引擎）。默认 3000ms。')
    .volatile(),
  warmupAwaitMaxMs: Schema.number()
    .min(0)
    .step(5000)
    .default(60000)
    .description('下一轮请求在引擎外最多等多久预热完成：超时即放行，不 abort 预热（保住已填充的 KV）。默认 60000ms。')
    .volatile(),
  warmupModels: Schema.string()
    .default('*')
    .description('压缩后无感预热仅对这些模型生效：provider 或 provider/model，逗号或空格分隔，大小写不敏感子串匹配；* 或留空 = 所有模型（保持旧行为）。路由必须写 provider id；例：basalt/qwen4-basalt-2。手动 /warmup 自检不受此门控。')
    .volatile(),
  contextAware: Schema.boolean()
    .default(false)
    .description('上下文感知（实验功能，仅对 contextAwareModels 命中的路由生效）：当上下文占用仪表开始显示（占用越过 compactionPoint × (1 − revealAhead)）时，在每一轮的首个请求前向模型注入一条「当前上下文余量还有 N token」的运行时上下文（最大上下文 − 当前已用）；并提供查询工具 context_headroom，在工具真正执行时现测余量（结果下一步到达模型）。同一回合内文本冻结，避免每步刷屏。默认关闭。')
    .volatile(),
  contextAwareModels: Schema.string()
    .default('*')
    .description('上下文感知仅对这些模型生效：provider 或 provider/model，逗号或空格分隔，大小写不敏感子串匹配；* 或留空 = 所有模型。路由必须写 provider id；例：basalt/qwen4-basalt-2。与 dsh-exa-distill 的 models 语义一致。')
    .volatile(),
  contextAwareTool: Schema.boolean()
    .default(true)
    .description('上下文感知开启且路由命中时，给该会话的模型注册查询工具 context_headroom：执行时实时测一次，返回发起调用时的上下文余量、已用、窗口、压缩点与占用率；结果在下一步进入模型上下文。关闭后只注入提示、不暴露工具。')
    .volatile(),
  contextAwareNote: Schema.string()
    .default(CONTEXT_AWARE_NOTE_DEFAULT)
    .description('余量提示的注入模板。占位符：{remaining}（最大上下文 − 当前已用）、{used}、{window}、{point}（压缩点）、{toCompaction}（距压缩点）、{percent}（占用百分比）、{toolHint}（工具开启时的调用提示，否则为空）。留空回退默认模板。')
    .volatile(),
  finalDefense: Schema.boolean()
    .default(false)
    .description('最终防线（实验功能，仅对 finalDefenseModels 命中的路由生效）：当模型正在思考（已输出思考内容、但本次响应尚未开始输出正文或调用工具）时，或工具结果返回进入上下文之后，若当前剩余输出空间（模型上下文窗口 − 当前已用 token）降到阈值以内，就向该会话插入一条自定义提醒消息，要求模型立刻收尾、总结进度，必要时写交接文档。超过阈值期间无论由哪种时机触发都只触发一次；占用回落到阈值之外（如压缩成功）后再次超过阈值，可再次触发。默认关闭。')
    .volatile(),
  finalDefenseModels: Schema.string()
    .default('*')
    .description('最终防线仅对这些模型生效：provider 或 provider/model，逗号或空格分隔，大小写不敏感子串匹配；* 或留空 = 所有模型。路由必须写 provider id，例：basalt/qwen4-basalt-2。')
    .volatile(),
  finalDefensePercent: Schema.number()
    .min(0)
    .max(100)
    .default(0)
    .description('最终防线的剩余百分比阈值：剩余输出空间占模型上下文窗口的比例 ≤ 这个百分比时触发（0 = 不使用这一项）。按实际上下文长度折算成 token 数：floor(窗口 × 百分比 / 100)。与 finalDefenseTokens 同时填写时取折算后更小的那个阈值（最靠近上下文上限）。')
    .volatile(),
  finalDefenseTokens: Schema.number()
    .min(0)
    .default(0)
    .description('最终防线的剩余 token 数阈值：剩余输出空间 ≤ 这个 token 数时触发（0 = 不使用这一项）。与 finalDefensePercent 同时填写时，取两者折算成 token 后更小的那个阈值（最靠近上下文上限）；只用一项时只按该项判定。')
    .volatile(),
  finalDefenseNote: Schema.string()
    .default(FINAL_DEFENSE_NOTE_DEFAULT)
    .description('最终防线插入的自定义消息模板。占位符：{remaining}（当前剩余输出空间 token 数）、{used}（当前已用）、{window}（模型上下文窗口）、{threshold}（本次生效的剩余阈值 token）、{percent}（剩余百分比）、{route}（provider/model）。留空回退默认模板。')
    .volatile(),
})

/* -------------------------------------------------------------------------- */
/* 常量与配置读取                                                              */
/* -------------------------------------------------------------------------- */

const TIERS = ['off', 'temporary', 'manual', 'forbid']

/* --- 上下文感知（实验，按路由生效） --- */

/** 上下文余量查询工具的模型可见名（进程内唯一）。 */
const CONTEXT_AWARE_TOOL = 'context_headroom'
/** 余量提示在 runtime-context 快照中的排序（排在时钟 105 之后）。 */
const CONTEXT_AWARE_CONTEXT_ORDER = 106
/** 注入模板里的 {toolHint} 占位符展开（工具关闭时为空）。 */
const CONTEXT_AWARE_TOOL_HINT = '需要最新数值时，可调用 ' + CONTEXT_AWARE_TOOL + ' 工具。'
const TEMP_TURNS = 3            // 临时档拦截的回合数（含武装当回合）
const SWITCH_OCCUPANCY = 0.9    // 临时档占用率阈值：≥90% 自动切 manual
const LINK_RELEASE_OCCUPANCY = 0.95 // 联动安全阀：≥95% 放行（防 flush 连续失败骑到溢出）
const COMPACT_NOW_TIMEOUT_MS = 120000
const DEFAULT_THRESHOLD_RATIO = 0.8 // dsh 内置压缩点比例（compaction-policy 行可修正）
/** dsh-compaction-policy 的策略缺省（与其 normalizePolicy 的 POLICY_DEFAULTS 对齐）。 */
const POLICY_DEFAULTS = { enabled: true, routes: '*', triggerRatio: 0.8, headroomTokens: 24576 }

/* --- 截断自动恢复（auto-resume） --- */

const AUTO_RESUME_MODES = ['off', 'continue', 'recover']
/** 自动恢复消息的 source.kind：会话校验只要求它是非空字符串（事件类型才是红线）。 */
const RESUME_SOURCE_KIND = 'refuse-compaction:auto-resume'
const RESUME_TEXT = '继续。'
const RESUME_MAX_DEFAULT = 2
const RESUME_MIN_TAIL_DEFAULT = 8192
/** 摘要请求的输出上限：绝不用会话那 32k/256k 的预留值，否则摘要自己就会撞窗口。 */
const RESUME_SUMMARY_MAX_TOKENS = 4096
/** 塞给摘要模型的「最新一轮」只取尾部这么多字符（reasoning 一律不取）。 */
const RESUME_TAIL_CHARS = 6000

/* --- 溢出接管（overflow takeover） --- */
/**
 * 摘要输出启发式比例：读不到原生摘要 maxTokens（engine.config.maxTokens）时，
 * 用「区间 tokens × 该比例」估算压缩后的摘要长度。原生收缩校验（compaction-basic
 * region.ts：落地摘要必须小于被遮蔽区间）保证摘要不会超过区间全量，故这是保守
 * 估计而非上界；绝不可用区间全量当上界——区间正是溢出的原因，那样条件 c 恒假。
 */
const TAKEOVER_SUMMARY_RATIO = 0.25
/** 摘要输出的固定 framing 余量（checkpoint preamble/摘要标签等，对齐 compaction-basic summarizer 的帧结构）。 */
const TAKEOVER_FRAMING_TOKENS = 256
/** 原生压缩指令（COMPACTION_INSTRUCTION，约 700 字符英文）的 token 估算，摘要输入侧固定增量。 */
const TAKEOVER_DIRECTIVE_TOKENS = 256
/** 可行性判定安全余量（摘要输入侧与压缩后请求侧各扣这份）。 */
const TAKEOVER_SAFETY_MARGIN = 1024
/** 摘要至少需要留出的输出 token 数："原生 maxTokens 全额"太严，但留几十 token 会把摘要截断
 *  （0.4.8 真机：summaryInput≈198.7k 时 DSH/引擎把 max_completion_tokens 夹到 1 → finish=max-tokens）。 */
const TAKEOVER_MIN_SUMMARY_OUTPUT_TOKENS = 4096
/** 提前接管触发余量 = 需要给下一轮回答留的最低输出空间。
 *  0.4.9 取 2048 仍晚了一步：真机 7d38a5fd 在 used=197,940 时没触发（差 12 token），
 *  下一轮 max_completion_tokens 已被 DSH/适配层按余量夹成 1，模型只吐一个词。取 4096
 *  与摘要最低输出余量同量级，能在输出空间被压到不可用之前接管。 */
const TAKEOVER_PREEMPT_MARGIN = 4096
/** 读不到 engine.config.maxTokens 时，摘要输出预留按这个保守值（对齐 RESUME_SUMMARY_MAX_TOKENS 口径）。 */
const TAKEOVER_FALLBACK_SUMMARY_MAX_TOKENS = 4096

/**
 * 溢出接管摘要指令：与 compaction-basic summarizer.ts 的 COMPACTION_INSTRUCTION 逐字节
 * 一致（含末尾换行）——前缀缓存对齐靠字节级相同。上游若改结构，这里需同步。
 */
const TAKEOVER_SUMMARY_INSTRUCTION = [
  'You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.',
  '',
  'Include:',
  '- Current progress and key decisions made',
  '- Important context, constraints, or user preferences',
  '- What remains to be done (clear next steps)',
  '- Any critical data, examples, or references needed to continue',
  '',
  'Be concise, structured, and focused on helping the next LLM seamlessly continue the work.',
  '',
  '- Output only the checkpoint text: do not call any tool.',
  '- If the conversation contains an earlier <compacted-summary> block, preserve facts that are still true and merge newer information into this summary instead of copying it forward.',
  '',
].join('\n')
/**
 * 引擎包装防叠加标记（Bug D）。Symbol.for 跨模块实例共享：插件热重载后新模块的
 * WeakSet 是空的，同一引擎实例会被再包一层 → 一次溢出事件被判定 N 次。标记上存
 * 引擎的「真原始方法」，重包时从标记取原始而非旧包装，保证包装层永远只有一层。
 */
const ENGINE_PATCH_MARK = Symbol.for('dsh-refuse-compaction:engine-patch')
/**
 * 溢出接管摘要旁路：键 → {provider, model, maxTokens, reasoningEffort, used}；compactRegion 前 set、finally delete。
 * 键按会话 sid（0.4.6 实测：agentPresets.serviceFor 可能每次调用返回不同的 engine 对象，
 * 对象键在 set/get 两侧静默失配 → 旁路落空走了原生摘要）；sid 不可用时回退 engine 对象键。
 * `used` 由摘要包装置位——「本地摘要实际跑过」的诊断标记。
 */
const takeoverSummaries = new Map()

/* --- 可引导压缩（guided compaction） --- */
/** 自动附加的「最近 N 轮对话原文」上限字符数（防止一轮超长正文把摘要请求本身顶爆）。 */
const GUIDE_ROUNDS_MAX_CHARS = 8000
/** 用户在输入框里写的保留意图上限字符数（超出截断并标注）。 */
const GUIDE_INTENT_MAX_CHARS = 16000
/** 自动策略默认值：保留最近 1 轮对话。 */
const GUIDE_KEEP_ROUNDS_DEFAULT = 1
/** 优先级提示块的标题行；同时用作去重标记（防止热重载叠加的 summarize 包装重复追加同一块）。 */
const GUIDE_BLOCK_MARKER = '[COMPACTION GUIDANCE — internal note for the summarizer, not a conversation message]'

/* --- 主模型 → 子代理：带意图的特殊压缩（v0.4.17） --- */
/** 主模型可见的工具名：对子代理发起一次带保留意图的特殊压缩。 */
const SUBAGENT_COMPACT_TOOL = 'compact_subagent'
/**
 * 插件投给父代理的「子代理上下文消息」的 source.kind。运行时上下文形态（不冒充
 * 用户、不冒充子代理的原话），进入父的 next-step 收件箱。
 */
const SUBAGENT_NOTICE_SOURCE_KIND = 'refuse-compaction:subagent-notice'
/** 排队意图最多重试几次（首次之外）。连续失败就丢弃并 trace，绝不无限重试。 */
const SUBAGENT_COMPACT_MAX_RETRIES = 1
/** 排队意图的存活上限：子代理迟迟没有下一个 pre-step（一直空闲）时不再执行。 */
const SUBAGENT_COMPACT_TTL_MS = 30 * 60 * 1000
/** 回合内压缩时至少原样保留的最近步数（保持子代理手头的即时上下文）。 */
const SUBAGENT_COMPACT_KEEP_STEPS = 2

/**
 * 子代理登记表（内存，按子会话 id）：{ sessionId, parentSessionId, name, status, snapshot, at }。
 * 数据来源是 subagent/start、subagent/end 生命周期事件；subagent/end 时现测子会话压力。
 * 主模型经工具调用时读这张表做后代校验与读数展示，不做任何模型可达的查询工具。
 */
const subagentRegistry = new Map()
let subagentNoticeCounter = 0

/** 把登记行按「调用者会话 id」过滤出直接子代理列表（按登记时间倒序）。 */
function childrenOfParent(parentSessionId) {
  const key = String(parentSessionId ?? '')
  if (key === '') return []
  const rows = []
  for (const row of subagentRegistry.values()) {
    if (row.parentSessionId === key) rows.push(row)
  }
  return rows.reverse()
}

/**
 * 向父代理投一条子代理上下文消息。wake=false 用 inject（进 next-step，不唤醒空闲父代理，
 * 适合「结果返回时的读数上报」——完成通知本身会唤醒父）；wake=true 用 steer（父在回合里
 * 则下一步看到，空闲则开新回合，适合「最终防线」这类需要父代理立刻行动的信号）。
 * 这是「信号」而非「放行」：父代理唯一的动作是发起带意图的特殊压缩。
 */
function notifyParentOfSubagent(parentAgent, text, summary, wake = false) {
  try {
    if (parentAgent === undefined || parentAgent === null) return false
    const deliver = wake ? parentAgent.steer : parentAgent.inject
    if (typeof deliver !== 'function') return false
    subagentNoticeCounter += 1
    deliver.call(parentAgent, {
      id: 'refuse-compaction-subagent-notice-' + Date.now().toString(36) + '-' + subagentNoticeCounter,
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: SUBAGENT_NOTICE_SOURCE_KIND, form: 'notice', summary },
    })
    return true
  } catch {
    return false
  }
}

/* --- 输出预算守门（output guard） --- */

/**
 * 留给「本轮还没进 surface 的消息」的安全余量（用户的输入在 agent/request
 * 时还没 append，tokenMeter 会低估）。太小 → 仍会溢出；太大 → 压缩点被推得更后。
 */
const OUTPUT_GUARD_SAFETY = 4096
/** 压到低于这个值就没有意义了（模型几乎写不出东西）→ 不压，让溢出恢复兜底。 */
const OUTPUT_GUARD_MIN_TOKENS = 1024

/** exa-distill v0.2.7+ 发布的联动桥（进程内，feature-detect，双方都是自己的包）。 */
const EXA_BRIDGE = Symbol.for('dsh.exa-distill.bridge')

/**
 * 解包 volatile 字段：`.volatile()` 的配置项以"活单元格"（带 `.get()` 的对象）
 * 到达，不是裸值。每次访问现读，设置改动免重挂即生效（与 exa-distill 同款）。
 */
function readValue(value) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
    try {
      return value.get()
    } catch {
      return undefined
    }
  }
  return value
}

function globalTierOf(config) {
  const raw = readValue(config?.tier)
  return TIERS.includes(raw) ? raw : 'off'
}

/** 自动恢复档（off / continue / recover），非法值按 off。 */
function autoResumeOf(config) {
  const raw = readValue(config?.autoResume)
  return AUTO_RESUME_MODES.includes(raw) ? raw : 'off'
}

function autoResumeMaxOf(config) {
  const raw = Number(readValue(config?.autoResumeMax))
  if (!Number.isFinite(raw) || raw < 1) return RESUME_MAX_DEFAULT
  return Math.floor(raw)
}

function autoResumeMinTailOf(config) {
  const raw = Number(readValue(config?.autoResumeMinTail))
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : RESUME_MIN_TAIL_DEFAULT
}

/** 输出预算守门开关（只有字面 'auto' 才启用，其余一律视为关闭）。 */
function outputGuardOf(config) {
  // 默认开启（与 schema 默认 'auto' / README 一致）。0.4.10 真机教训：profile 未显式写
  // outputGuard 时运行时是 undefined → 旧判断 === 'auto' 为 false，守门从未生效；
  // 于是 1M 窗口 + 默认 256k 输出上限在 75.8% 处直接 400，被 overflow 路径接管压缩。
  return readValue(config?.outputGuard) !== 'off'
}

/** 可引导压缩的自动策略：默认保留最近 1 轮对话原文（0 = 关闭）。 */
function guidedKeepRoundsOf(config) {
  const raw = Number(readValue(config?.guidedKeepRounds))
  if (!Number.isFinite(raw) || raw < 0) return GUIDE_KEEP_ROUNDS_DEFAULT
  return Math.min(20, Math.floor(raw))
}

/** 压缩意图注入（实验）总开关：只有字面 true 才启用，默认关闭。 */
function guidedCompactionOn(config) {
  return readValue(config?.guidedCompaction) === true
}

/**
 * 压缩意图注入的子项：子代理压缩工具（compact_subagent）开关。默认开启（仅字面 false
 * 关闭）；是否实际生效还要看 guidedCompaction 总开关——关闭总开关时工具不可见、已排队意图作废。
 */
function subagentCompactToolOn(config) {
  return readValue(config?.subagentCompactTool) !== false
}

/** 清掉残留的引导态与待消费意图（实验关闭后不再回魂）。 */
function clearGuideStateOf(state) {
  if (state === undefined || state === null) return
  if (state.guide !== undefined) state.guide = undefined
  if (state.guideIntent !== undefined) state.guideIntent = undefined
}

/** 预热空闲延迟：非法值回默认 3000ms。 */
function warmupIdleMsOf(config) {
  const raw = Number(readValue(config?.warmupIdleMs))
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 3000
}

/** 预热 await 上限：非法值回默认 60s。 */
function warmupAwaitMaxMsOf(config) {
  const raw = Number(readValue(config?.warmupAwaitMaxMs))
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 60000
}

/* --- 生效模型门控（对齐 dsh-exa-distill 的 models 语义） --- */

/** 解析 "a, b c" 为小写子串模式列表；'*' 或空串返回 []（表示全放行）。 */
function parseModelPatterns(spec) {
  if (String(spec ?? '').trim() === '*') return []
  return String(spec ?? '')
    .split(/[,\s]+/)
    .filter(Boolean)
    .map(entry => entry.toLowerCase())
}

/** 任一候选串包含任一模式即 true；无模式时全放行（exa-distill matches 同款）。 */
function matchModelPatterns(patterns, candidates) {
  if (patterns.length === 0) return true
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue
    const lowered = candidate.toLowerCase()
    for (const pattern of patterns) {
      if (lowered.includes(pattern)) return true
    }
  }
  return false
}

/** 路由候选：完整 provider/model → 裸 provider → 裸 model。 */
function modelRouteCandidates(provider, model) {
  return provider && model ? [`${provider}/${model}`, provider, model] : []
}

/** 该路由是否命中 models 配置（'*'/空 = 所有模型；拿不到路由时只有全放行配置命中）。 */
function modelAllowedFor(spec, provider, model) {
  return matchModelPatterns(parseModelPatterns(spec), modelRouteCandidates(provider, model))
}

/** 上下文感知总开关（实验，默认关闭）。 */
function contextAwareOn(config) {
  return readValue(config?.contextAware) === true
}

/** 最终防线总开关（实验，默认关闭）。 */
function finalDefenseOn(config) {
  return readValue(config?.finalDefense) === true
}

/** 是否至少填了百分比或 token 数其中一个阈值。 */
function finalDefenseHasThreshold(config) {
  const pct = Number(readValue(config?.finalDefensePercent))
  const tok = Number(readValue(config?.finalDefenseTokens))
  return (Number.isFinite(pct) && pct > 0) || (Number.isFinite(tok) && tok > 0)
}

/**
 * 最终防线的“剩余 token”阈值：百分比按窗口折算成 token，与具体 token 数
 * 同时存在时取更小的那个（remaining 越小 = 越靠近上下文上限 = 最后一道闸）。
 * 两项都没填 / 窗口非法 → null（不触发）。
 */
function finalDefenseThresholdTokens(config, window) {
  if (!Number.isFinite(window) || window <= 0) return null
  const pct = Number(readValue(config?.finalDefensePercent))
  const tok = Number(readValue(config?.finalDefenseTokens))
  const bounds = []
  if (Number.isFinite(pct) && pct > 0) bounds.push(Math.floor(window * Math.min(pct, 100) / 100))
  if (Number.isFinite(tok) && tok > 0) bounds.push(Math.floor(tok))
  if (bounds.length === 0) return null
  return Math.max(0, Math.min(...bounds))
}

/** 渲染最终防线消息模板；空模板回退默认文案。 */
function renderFinalDefenseNote(config, values) {
  const raw = readValue(config?.finalDefenseNote)
  const template = typeof raw === 'string' && raw.trim() !== '' ? raw : FINAL_DEFENSE_NOTE_DEFAULT
  const replacements = {
    '{remaining}': String(values.remaining),
    '{used}': String(values.used),
    '{window}': String(values.window),
    '{threshold}': String(values.threshold),
    '{percent}': String(values.percent),
    '{route}': String(values.route ?? ''),
  }
  let text = String(template)
  for (const [key, value] of Object.entries(replacements)) text = text.split(key).join(value)
  return text.trim()
}

/** 仪表提前量：与 lib/client.js gaugeVisible 的 clamp 一致（非法值回 0.2）。 */
function revealAheadOf(config) {
  const raw = Number(readValue(config?.revealAhead))
  return Number.isFinite(raw) ? Math.min(Math.max(raw, 0), 1) : 0.2
}

/** 路由展示串：provider/model，缺一为空。 */
function routeLabel(route) {
  return route?.provider && route?.model ? `${route.provider}/${route.model}` : ''
}

/** 预热阈值：冷跑低于这个毫秒数说明历史没断（或断点很靠后），不值得预热。 */
const WARMUP_MIN_COLD_MS = 5000

/** policy-scan 追踪节流（state.json 轮询 3s 一次，扫描 30s 一次）。 */
let lastPolicyScanAt = 0

/**
 * 诊断：loader 入口树扫描快照（mount 一次 + state.json 轮询节流）。F2 直读
 * 曾在真机静默回退且无从排查——行是否存在、配置形状、readValue 解包结果
 * 全部落 trace，不再无声。
 */
function tracePolicyScan(ctx, when) {
  try {
    let count = 0
    const names = []
    let matched = null
    const dumpRow = (obj) => {
      if (obj === undefined || obj === null || typeof obj !== 'object') return null
      return {
        keys: Object.keys(obj),
        enabled: readValue(obj.enabled),
        routes: readValue(obj.routes),
        triggerRatio: readValue(obj.triggerRatio),
        headroomTokens: readValue(obj.headroomTokens),
      }
    }
    const collect = (entry) => {
      if (count >= 500) return
      count += 1
      const name = entry?.options?.name
      if (name !== undefined && names.length < 40) names.push(String(name))
      if (matched === null && name === 'dsh-compaction-policy') {
        let fiberLive
        try {
          fiberLive = entry.fiber?.effectiveConfig ?? entry.fiber?.config
        } catch {
          fiberLive = undefined
        }
        matched = {
          id: entry?.options?.id ?? null,
          hasFiber: entry?.fiber !== undefined,
          fiberConfig: dumpRow(fiberLive),
          entryConfig: dumpRow(entry?.options?.config),
        }
      }
    }
    if (typeof ctx.loader?.entries === 'function') {
      for (const entry of ctx.loader.entries()) collect(entry)
    } else {
      for (const entry of Object.values(ctx.loader?.store ?? {})) collect(entry)
    }
    trace({ ev: 'policy-scan', when, entryCount: count, names, matched })
  } catch (error) {
    try { trace({ ev: 'policy-scan', when, err: String(error?.message ?? error) }) } catch { /* 忽略 */ }
  }
}

/* -------------------------------------------------------------------------- */
/* 会话运行时状态（全部内存 per-session，重启即还原，零会话日志写入）             */
/* -------------------------------------------------------------------------- */

/** sid → { currentTurn, ov:{tier,expiresAtTurn?}, tempDone, refusedTurn, allowOnceTurn, occ, occAt,
 *  resume:{attempts,turn,compress,at}, resumeJustCompactedTurn,
 *  overflowTakeover:{at,tier,keepRounds,start,end,rangeTokens,keptTokens,summaryEstimate,elapsedMs}|{outcome,...}（只留最后一条） } */
const sessionStates = new Map()
/** sid → { agent, session, at }：compact-now 按钮按 sessionId 找 Agent。 */
const sessionAgents = new Map()
/** sid → 最近一条拦截/动作事件（提示条与 state.json 的数据源）。 */
const lastEvents = new Map()
/** 全局档变化检测（改档 = 清全部会话覆盖；undefined = 尚未见过）。 */
let lastGlobalTier

function stateOf(sid) {
  let state = sessionStates.get(sid)
  if (state === undefined) {
    state = {}
    sessionStates.set(sid, state)
  }
  return state
}

function currentTurnOf(state) {
  return Number.isFinite(state?.currentTurn) && state.currentTurn > 0 ? state.currentTurn : 1
}

/** 设置页改档（volatile 单元格现读发现变化）= 写全局默认 + 清除全部会话覆盖。 */
function syncGlobalTier(config) {
  const tier = globalTierOf(config)
  if (lastGlobalTier === undefined) {
    lastGlobalTier = tier
    return
  }
  if (tier !== lastGlobalTier) {
    sessionStates.clear()
    trace({ ev: 'global-tier-change', from: lastGlobalTier, to: tier })
    lastGlobalTier = tier
  }
}

/**
 * 临时档武装：本会话尚无运行时覆盖 → 从当前回合起拦 TEMP_TURNS 个回合
 * （武装当回合算第一回合）。在 pre-step 与 decide 双入口调用，正常路径由
 * pre-step 武装（会话在对话就会命中正确的回合），decide 兜底覆盖选择发生在
 * 同一步内 basic 监听器之后的边缘时序。quiet 按钮也走同一形态的会话覆盖。
 */
function ensureTempWindow(state, sid) {
  if (state.ov !== undefined) return
  const turn = currentTurnOf(state)
  state.ov = { tier: 'temporary', expiresAtTurn: turn + TEMP_TURNS - 1 }
  trace({ ev: 'tier-armed', sessionId: sid, turn, expiresAtTurn: state.ov.expiresAtTurn, tempTurns: TEMP_TURNS })
}

/**
 * 会话生效档位（运行时覆盖优先；临时窗过期 → **自动切回手动拒绝**——用户
 * 语义：临时拒绝是"先不问"，到期恢复询问，而不是回落 off。全局 tier 配置
 * 不改动，dropdown 仍显示用户选的值）。
 */
function sessionTier(state, config, sid) {
  if (state.ov !== undefined) {
    if (state.ov.tier === 'temporary' && currentTurnOf(state) > state.ov.expiresAtTurn) {
      state.ov = { tier: 'manual' }
      trace({ ev: 'tier-expired', sessionId: sid, turn: currentTurnOf(state), to: 'manual' })
      return 'manual'
    }
    return state.ov.tier
  }
  const global = globalTierOf(config)
  if (global === 'temporary') {
    ensureTempWindow(state, sid)
    return 'temporary'
  }
  return global
}

/** 只读生效档位（state.json 报告用）：不武装、不写状态——GET 不得改变状态；过期按已回落（manual）报告。 */
function peekTier(state, config) {
  if (state.ov !== undefined) {
    if (state.ov.tier === 'temporary' && currentTurnOf(state) > state.ov.expiresAtTurn) return 'manual'
    return state.ov.tier
  }
  return globalTierOf(config)
}

function recordEvent(sid, event) {
  try {
    lastEvents.set(sid, { ...event, sessionId: sid })
  } catch {
    // 提示条数据源失败不影响拦截本身
  }
}

/** 仍待用户处理的拦截提示事件（询问/拦截态）：被后续放行或成功压缩取代后不再展示。 */
function isPendingPromptEvent(event) {
  if (event === undefined || event === null) return false
  return event.phase === 'ask' || event.phase === 'blocked'
    || event.kind === 'blocked' || event.kind === 'tier-switch'
}
/**
 * 退役旧的拦截提示事件：溢出恢复被放行、或一次压缩成功落地后，先前记录的
 * 「已拦截自动压缩——要放行本回合的自动压缩吗？」已失去前提（引擎已被允许
 * 压缩，上下文也不再越线）。不清掉的话 state.json 继续供给旧事件，turnTail
 * 就会一直显示旧询问条和上一轮的占用率。仅移除待处理的拦截事件（calm 态
 * 的 allowed/compacted/queued/resumed 等保留）。
 */
function retirePromptEvent(sid, reason) {
  try {
    const event = lastEvents.get(sid)
    if (!isPendingPromptEvent(event)) return false
    lastEvents.delete(sid)
    // 同一回合的「已问过」记忆一并清掉：若之后引擎真的又越过压缩点并再次被拦，
    // 会重新记录一条带当前占用率的新询问条，而不是静默吞成 manual-repeat。
    const state = sessionStates.get(sid)
    if (state !== undefined && Number.isFinite(event.turn) && state.refusedTurn === event.turn) {
      state.refusedTurn = undefined
      state.repeatCount = undefined
    }
    // 拦截时的旧占用率缓存同样过期：快照缺失时宁报未知，也不回显上一轮的 100%。
    if (state !== undefined) {
      state.occ = undefined
      state.occAt = undefined
    }
    trace({
      ev: 'prompt-event-retired',
      sessionId: sid || null,
      reason,
      turn: Number.isFinite(event.turn) ? event.turn : null,
      occupancy: Number.isFinite(event.occupancy) ? event.occupancy : null,
    })
    return true
  } catch {
    return false
  }
}

/**
 * 最近一个已闭合回合：只认持久化日志里的 turn/end。
 * DSH 在 turn/end 之后才渲染该回合的 turnTail；冷加载/重载后内存态为空，
 * 但历史里的已完成回合仍在，客户端仍会为它渲染仪表/提示条。
 */
function lastClosedTurnOfSession(session) {
  try {
    if (typeof session?.eventAt !== 'function') return undefined
    const end = Number(session?.seq)
    if (!Number.isSafeInteger(end) || end <= 0) return undefined
    for (let seq = end - 1; seq >= 0; seq -= 1) {
      const event = session.eventAt(seq)
      if (event?.type !== 'turn/end') continue
      const turn = Number(event?.data?.turn)
      if (Number.isSafeInteger(turn) && turn > 0) return turn
    }
  } catch {
    // 会话日志不可读：按无法恢复处理，交给调用方的原守卫。
  }
  return undefined
}

/**
 * 冷恢复当前回合号：插件内存态在重启/热重载/全局改档后为空，但持久化历史里
 * 已有闭合回合。按 DSH 语义补成「最近完成回合 + 1」，客户端仪表才会把它当活尾
 * 持续轮询并接管引导输入框。已有 currentTurn 时任其为准，绝不回退。
 */
function recoverCurrentTurn(state, session, sid, via) {
  if (state === undefined || state === null) return undefined
  if (Number.isFinite(state.currentTurn) && state.currentTurn > 0) return state.currentTurn
  const closed = lastClosedTurnOfSession(session)
  if (closed === undefined) return state.currentTurn
  state.currentTurn = closed + 1
  trace({ ev: 'turn-recovered', sessionId: sid ?? null, currentTurn: state.currentTurn, lastClosedTurn: closed, via })
  return state.currentTurn
}

function noteAgent(agent) {
  try {
    const session = agent?.session
    if (session?.id === undefined) return
    const sid = String(session.id)
    sessionAgents.set(sid, { agent, session, at: Date.now() })
    recoverCurrentTurn(stateOf(sid), session, sid, 'agent')
  } catch {
    // compact-now 的 Agent 映射失败只影响按钮
  }
}

/** 从会话请求头读当前推理档位（reasoningEffort）；读不到或空串 → undefined。 */
function reasoningEffortOfSession(session) {
  try {
    const value = session?.requestHeader?.()?.config?.reasoningEffort
    return typeof value === 'string' && value !== '' ? value : undefined
  } catch {
    return undefined
  }
}

/* -------------------------------------------------------------------------- */
/* 截断自动恢复：表面平衡 / 范围选择 / 摘要尾部                                  */
/* -------------------------------------------------------------------------- */

/**
 * 每个会话在「自动恢复压缩」期间的摘要载荷（sid → { tail, turn }；sid 不可用时回退 engine 对象键）。
 * 摘要包装只在这里有值时接管，其余路径原样委托——不能影响手动 /compact。
 * 与 takeoverSummaries 同款 0.4.6 理由：serviceFor 对象身份不稳定，sid 键控更稳。
 */
const resumeSummaries = new Map()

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
 *   c. 压缩后请求装得下：摘要 token 预估 + 保留尾 + 余量 ≤ 压缩后预算（policyCompactionPoint 口径）。
 * 摘要输入口径：tokenMeter.measure().totalTokens 已含系统头 + 工具 + 全部 surface 消息
 * （baseline = 工具 + 表面，见 dsh-token-meter measure()），故摘要输入 ≈ totalTokens − 保留尾 + 指令估算。
 * 摘要 token 预估：min(原生摘要 maxTokens（若可读）, ceil(区间 tokens × TAKEOVER_SUMMARY_RATIO) + framing)。
 * @param readings {rangeTokens, keptTokens, totalTokens, summaryWindow, requestBudget, nativeSummaryMax}
 * @returns {ok, reasons, readings}（readings 附展开后的摘要输入/预留/预估，便于 trace）
 */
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
    if (!guidedCompactionOn(config)) return null
    const rawIntent = state.guideIntent?.text
    let intent = typeof rawIntent === 'string' ? rawIntent.trim() : ''
    if (intent.length > GUIDE_INTENT_MAX_CHARS) intent = `${intent.slice(0, GUIDE_INTENT_MAX_CHARS)}\n…(truncated)`
    const rounds = guidedKeepRoundsOf(config)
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

/* -------------------------------------------------------------------------- */
/* 占用率（tokenMeter 活表面口径 + llm.resolveModelInfo 的 contextWindow）       */
/* -------------------------------------------------------------------------- */

/**
 * 从 loader 入口树读 dsh-compaction-policy 行的**活配置**，零对方改动、零桥。
 * 行可能嵌在组内子树（bundle insert / 组装分组）→ 用 loader 官方递归遍历
 * entries()（缺席时回退平铺 store 扫描）。取值优先级：
 *   fiber.effectiveConfig（插件真实使用的活配置，volatile 提交保留 cell 引用）
 *   → fiber.config（运行 fiber 原始配置，设置页提交会整体替换）
 *   → entry.options.config（组装层原始值，仅 fiber 未挂载时兜底）。
 * 0.2.1 只读 entry.options.config 的版本在真机上读不到行（仪表静默走 0.8
 * 回退，阈值 0.75→0.8 视觉难辨，降到 0.3 才暴露）——policy-scan 追踪事件
 * 让这类失败可见（0.2.8）。
 * @returns 行配置对象，行不存在/无 loader → undefined。
 */
function readPolicyRow(ctx) {
  try {
    const pickRow = (entry) => {
      if (entry?.options?.name !== 'dsh-compaction-policy') return undefined
      let live
      try {
        live = entry.fiber?.effectiveConfig ?? entry.fiber?.config
      } catch {
        live = undefined
      }
      const config = live !== undefined && live !== null && typeof live === 'object'
        ? live
        : entry.options.config
      return config !== null && typeof config === 'object' ? config : undefined
    }
    if (typeof ctx.loader?.entries === 'function') {
      for (const entry of ctx.loader.entries()) {
        const row = pickRow(entry)
        if (row !== undefined) return row
      }
      return undefined
    }
    const store = ctx.loader?.store
    if (store === undefined || typeof store !== 'object') return undefined
    for (const entry of Object.values(store)) {
      const row = pickRow(entry)
      if (row !== undefined) return row
    }
  } catch {
    // 读不到就按内置默认处理
  }
  return undefined
}

/**
 * 归一化 dsh-compaction-policy 的行配置（与其 normalizePolicy/POLICY_DEFAULTS
 * 对齐）：字段缺省用缺省值；数字字段 '' 视作未设、字面 0 合法（零 headroom）；
 * routes 的 '' 有独立语义（"哪儿都不干预"），不用缺省值。
 */
function normalizePolicyRow(config) {
  const unset = (value) => value === undefined || value === null
  const unsetNumber = (value) => unset(value) || value === ''
  const enabled = readValue(config?.enabled)
  const routes = readValue(config?.routes)
  const triggerRatio = readValue(config?.triggerRatio)
  const headroomTokens = readValue(config?.headroomTokens)
  const ratio = unsetNumber(triggerRatio) ? POLICY_DEFAULTS.triggerRatio : Number(triggerRatio)
  const headroom = unsetNumber(headroomTokens) ? POLICY_DEFAULTS.headroomTokens : Number(headroomTokens)
  return {
    enabled: unset(enabled) ? POLICY_DEFAULTS.enabled : enabled === true,
    routes: unset(routes) ? POLICY_DEFAULTS.routes : String(routes),
    triggerRatio: Number.isFinite(ratio) ? ratio : POLICY_DEFAULTS.triggerRatio,
    headroomTokens: Number.isFinite(headroom) ? headroom : POLICY_DEFAULTS.headroomTokens,
  }
}

/** 解析路由过滤文本（与 compaction-policy 的 parseRouteList 同款语义）。 */
function parseRouteEntries(text) {
  return String(text ?? '')
    .split(/[\s,;]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => {
      const slash = entry.indexOf('/')
      if (slash < 0) return { provider: entry, model: undefined }
      return { provider: entry.slice(0, slash), model: entry.slice(slash + 1) || undefined }
    })
}

/** 路由是否被过滤覆盖（与 compaction-policy 的 routeMatches 同款语义）。 */
function routeCovered(entries, target) {
  if (target === undefined || target.provider === undefined) return false
  return entries.some((entry) => {
    if (entry.provider === '*') return true
    if (entry.provider !== target.provider) return false
    return entry.model === undefined || entry.model === '*' || entry.model === target.model
  })
}

/**
 * 压缩点（F2）：按 dsh-compaction-policy 行的活配置算该路由的生效压力阈值
 * （与其 computeTriggerTokens 同款公式 floor(min(W×ratio, W−O−headroom))）；
 * 策略禁用/路由不命中/预算非正 → null → 调用方回退内置默认 window × 0.8。
 */
function policyCompactionPoint(ctx, target, window, reservedCompletionTokens) {
  const row = readPolicyRow(ctx)
  if (row === undefined) return null // 未装 compaction-policy → 内置默认口径
  const policy = normalizePolicyRow(row)
  if (policy.enabled !== true) return null
  const entries = parseRouteEntries(policy.routes)
  if (entries.length === 0) return null
  if (!routeCovered(entries, target)) return null
  const budget = window - reservedCompletionTokens - policy.headroomTokens
  if (budget <= 0) return null
  return Math.floor(Math.min(window * policy.triggerRatio, budget))
}

/**
 * 压力快照：measure(session[, header]).totalTokens + contextWindow + 压缩点。
 * header 传入（compactPressure 的模型切换路径）按拟议 header 计价，与 basic
 * 引擎同款。算不出（无路由/无窗口/meter 缺席）→ null。
 */
async function pressureSnapshot(ctx, session, header) {
  try {
    const cfg = header?.config ?? session?.requestHeader?.()?.config
    if (cfg === undefined || typeof cfg.provider !== 'string' || cfg.provider === ''
      || typeof cfg.model !== 'string' || cfg.model === '') return null
    const meter = ctx.tokenMeter
    if (meter === undefined || typeof meter.measure !== 'function') return null
    if (typeof ctx.llm?.resolveModelInfo !== 'function') return null
    const info = await ctx.llm.resolveModelInfo(cfg.provider, cfg.model, undefined)
    const window = info?.context?.contextWindow
    if (!Number.isFinite(window) || window <= 0) return null
    const measure = header === undefined ? meter.measure(session) : meter.measure(session, header)
    const total = measure?.totalTokens
    if (!Number.isFinite(total)) return null
    const reserved = cfg.maxTokens ?? info?.defaultMaxTokens ?? 0
    const viaPolicy = policyCompactionPoint(ctx, { provider: cfg.provider, model: cfg.model }, window, reserved)
    const compactionPoint = viaPolicy !== null ? viaPolicy : Math.floor(window * DEFAULT_THRESHOLD_RATIO)
    return {
      totalTokens: total,
      contextWindow: window,
      compactionPoint,
      occupancy: total / window,
      toCompaction: compactionPoint / window,
    }
  } catch {
    return null
  }
}

/**
 * 占用率 = measure(session[, header]).totalTokens / contextWindow。
 * 调用方视作"占用率未知"（null）时不触发 90% 切档与 95% 安全阀。
 */
async function occupancyOf(ctx, session, header) {
  const snapshot = await pressureSnapshot(ctx, session, header)
  return snapshot === null ? null : snapshot.occupancy
}

/**
 * 输出预算守门的读数（state.json 现算，不落状态）：armed = 下次请求会真的被压。
 * 与 clampOutputBudget 的判定保持同一套条件，仪表据此提前告知用户。
 */
function outputGuardSnapshot(config, session, snapshot, tier) {
  if (snapshot === null) return null
  let configured
  try {
    configured = Number(session?.requestHeader?.()?.config?.maxTokens)
  } catch {
    configured = Number.NaN
  }
  const remaining = snapshot.contextWindow - snapshot.totalTokens
  const budget = Math.floor(remaining - OUTPUT_GUARD_SAFETY)
  const enabled = outputGuardOf(config)
  const usable = Number.isFinite(configured) && configured > 0
  // 「关闭」档 = 完全放手，守门一并停用（与实际请求路径同一套条件）
  const armed = enabled && tier !== 'off' && usable
    && snapshot.totalTokens >= snapshot.compactionPoint
    && budget < configured
    && budget >= OUTPUT_GUARD_MIN_TOKENS
  return {
    enabled,
    armed,
    tier: tier ?? null,
    configured: usable ? configured : null,
    effective: armed ? budget : (usable ? configured : null),
    remaining,
    safety: OUTPUT_GUARD_SAFETY,
    compactionPoint: snapshot.compactionPoint,
  }
}

/* -------------------------------------------------------------------------- */
/* 决策（纯函数读运行时状态；绝不抛错——D3 异常一律放行）                          */
/* -------------------------------------------------------------------------- */

function decideManual(state, currentTurn, occupancy) {
  // allowOnceTurn 是"批准到第 X 回合"（<=，v0.2.7）：compact-now 成功写当前
  // 回合；忙碌/失败回落写下一回合（同时覆盖正在跑的回合的剩余尝试）。
  if (Number.isFinite(state.allowOnceTurn) && currentTurn <= state.allowOnceTurn) {
    return { action: 'allow', why: 'allow-once' }
  }
  const asked = state.refusedTurn === currentTurn
  if (!asked) state.refusedTurn = currentTurn
  // 拦截计数（提示条"本回合已拦 N 次"）：ask 计 1，manual-repeat 递增；
  // 回合锚点就是 refusedTurn，state.json 按其匹配供给，新回合自动归 1。
  if (asked) state.repeatCount = (Number.isFinite(state.repeatCount) ? state.repeatCount : 1) + 1
  else state.repeatCount = 1
  return { action: 'block', why: asked ? 'manual-repeat' : 'manual-ask', turn: currentTurn, occupancy }
}

/**
 * 一次自动压缩尝试的决策。返回 { action:'allow'|'block', why?, ... }，绝不抛错。
 * 顺序：溢出特判（D2）→ 联动分支（仅 pressure）→ 档位状态机。
 */
async function decide(ctx, config, agent, trigger, header) {
  let sid = ''
  try {
    const session = agent?.session
    sid = String(session?.id ?? '')
    syncGlobalTier(config)
    const state = stateOf(sid)
    const currentTurn = currentTurnOf(state)

    // 溢出恢复（provider 已确认真实超限）：只被「禁止」档拦截（spareOverflow 可
    // 放行兜底）；联动分支无论何档都不拦溢出（D2）。
    if (trigger === 'context-overflow') {
      const eff = sessionTier(state, config, sid)
      if (eff === 'forbid' && readValue(config?.spareOverflow) !== true) {
        return { action: 'block', why: 'forbid-overflow', tier: eff }
      }
      // 溢出恢复被放行（默认全部档位 / 禁止档开了 spareOverflow）：此前压力路径留下的
      // 「已拦截自动压缩」询问条已不再成立，必须退役，否则压缩落地后旧条和旧占用率还会赖在回合尾。
      retirePromptEvent(sid, 'overflow-allow')
      // 溢出接管（默认关闭）：开启时不直接放行原生，改走「拆最近轮 → 压旧史 → 拼回」
      // （方案 §3）；可行性全灭时的回落语义由包装器按档位处理（forbid → 拦截，其余 → 原生）。
      if (readValue(config?.overflowTakeover) === true) {
        return { action: 'takeover', tier: eff }
      }
      return { action: 'allow' }
    }

    // 联动分支（仅 'pressure'，含模型切换压力）：exa-distill 有待落盘摘要 →
    // 拦住压力压缩，等精简落盘（hasPending 变 false 后同一步的下次检查自然放行）。
    // 占用未知（新会话空探查）→ 引擎自己也会 no-op，静默放行不记事件（v0.2.11）。
    if (trigger === 'pressure') {
      const bridge = globalThis[EXA_BRIDGE]
      let hold = false
      let pending = false
      try {
        hold = bridge?.holdCompactionEnabled?.(session) === true
        pending = bridge?.hasPending?.(session) === true
      } catch {
        hold = false
      }
      if (hold && pending) {
        const linkOcc = await occupancyOf(ctx, session, header)
        if (linkOcc !== null && Number.isFinite(linkOcc)) {
          state.occ = linkOcc
          state.occAt = Date.now()
        }
        if (linkOcc === null) {
          // 空探查不是压缩尝试（引擎无 header/无测量时必然 no-op）——静默放行
        } else if (linkOcc >= LINK_RELEASE_OCCUPANCY) {
          trace({ ev: 'link-release', sessionId: sid || null, turn: currentTurn, occupancy: linkOcc })
          recordEvent(sid, { kind: 'link-release', phase: 'released', turn: currentTurn, occupancy: linkOcc, ts: Date.now() })
          // 安全阀放行：落入下方档位状态机继续决策
        } else {
          return { action: 'block', why: 'link-hold', occupancy: linkOcc }
        }
      }
    }

    const eff = sessionTier(state, config, sid)
    const takeoverOn = readValue(config?.overflowTakeover) === true
    // overflowTakeover 开启时 off 档也要在「即将超窗」的 pressure 检查里分到主动接管机会；
    // 若没超窗，下方 switch 的 default 仍 allow，与原先一致。
    if (eff === 'off' && !(trigger === 'pressure' && takeoverOn)) return { action: 'allow' }

    // 压力路径统一门（v0.2.11）：占用率未知或低于压缩点 → 不是"压缩尝试"，
    // 放行让引擎自己决定（compactIfNeeded 无 header 直接返回 null；
    // compactPressure 内 measurement < threshold 短路——都与无插件时行为一致）。
    // 真机实锤（0.2.10 trace ×3）：新会话首个 pre-step 时 requestHeader() 还没
    // 建立 → snapshot null，旧逻辑把空探查当尝试拦下，手动档在每个新对话第一轮
    // 弹假询问条。未装 dsh-compaction-policy 的环境里引擎每步都会调到包装，
    // 此门同时避免低压力回合被反复询问。
    const snap = await pressureSnapshot(ctx, session, header)
    if (snap === null) return { action: 'allow', why: 'occupancy-unknown' }
    const occ = snap.occupancy
    state.occ = occ
    state.occAt = Date.now()
    if (snap.totalTokens < snap.compactionPoint) {
      return { action: 'allow', why: 'below-compaction-point' }
    }

    // 溢出预防（0.4.8）：下一次请求已经装不下窗口时，等 provider 400 再接管就晚了——
    // Basalt 处理超长失败请求时会把前缀 KV 从 19 万掉到只剩系统头的 ~2.7 万，摘要
    // 再怎么对齐也只能命中一点点。故在 pressure 路径、摘要窗口装不下之前先做接管，
    // 此时上一请求的 KV 还在。仅 overflowTakeover 开启且溢出恢复本就放行的档位
    // 生效（forbid + !spareOverflow 仍走原拦截）。
    if (trigger === 'pressure' && takeoverOn && snap.totalTokens + TAKEOVER_PREEMPT_MARGIN >= snap.contextWindow) {
      if (!(eff === 'forbid' && readValue(config?.spareOverflow) !== true)) {
        retirePromptEvent(sid, 'pre-overflow-takeover')
        return { action: 'takeover', tier: eff, why: 'pre-overflow' }
      }
    }

    switch (eff) {
      case 'forbid':
        return { action: 'block', why: 'forbid', tier: eff }
      case 'temporary': {
        if (occ >= SWITCH_OCCUPANCY) {
          state.ov = { tier: 'manual' }
          trace({ ev: 'tier-switch', sessionId: sid || null, from: 'temporary', to: 'manual', turn: currentTurn, occupancy: occ })
          recordEvent(sid, { kind: 'tier-switch', phase: 'blocked', to: 'manual', turn: currentTurn, occupancy: occ, ts: Date.now() })
          return decideManual(state, currentTurn, occ)
        }
        return { action: 'block', why: 'temporary', occupancy: occ, expiresAtTurn: state.ov?.expiresAtTurn, tier: eff }
      }
      case 'manual':
        return decideManual(state, currentTurn, occ)
      default:
        return { action: 'allow' }
    }
  } catch (error) {
    // D3：拦截器异常一律放行 + 追踪——压缩是最后的安全阀
    try {
      trace({ ev: 'decide-error', sessionId: sid || null, trigger, err: error?.message ?? String(error), fallback: 'allow' })
    } catch {
      // 追踪失败也放行
    }
    return { action: 'allow' }
  }
}

/* -------------------------------------------------------------------------- */
/* 引擎包装（唯一且最小的接缝动作）                                              */
/* -------------------------------------------------------------------------- */

/** 记录一次拦截：trace + 提示条事件（manual-repeat 静默，不重复亮条）。 */
function noteBlock(agent, decision, via) {
  const sid = String(agent?.session?.id ?? '')
  const state = stateOf(sid)
  const turn = currentTurnOf(state)
  trace({
    ev: 'compaction-blocked',
    sessionId: sid || null,
    turn,
    trigger: via === 'compactPressure' ? 'pressure(model-switch)' : decision.trigger,
    via,
    why: decision.why ?? null,
    occupancy: decision.occupancy ?? null,
    expiresAtTurn: decision.expiresAtTurn ?? null,
  })
  if (decision.why !== 'manual-repeat') {
    recordEvent(sid, {
      kind: 'blocked',
      phase: decision.why === 'manual-ask' ? 'ask' : 'blocked',
      turn,
      why: decision.why,
      occupancy: decision.occupancy,
      expiresAtTurn: decision.expiresAtTurn,
      ts: Date.now(),
    })
  }
}

/**
 * 实例属性赋值影子原型方法：`this.compactIfNeeded(...)` 与
 * `engine.compactIfNeeded(...)` 均命中包装。手动 compactNow 结构性不碰。
 * 每个 preset 作用域的引擎实例只包装一次（WeakSet 去重）。
 */
export function patchEngine(ctx, config, engine, resolveEngine) {
  const originalIfNeeded = engine.compactIfNeeded
  if (typeof originalIfNeeded !== 'function') return false
  // 防叠加（Bug D）：插件热重载后新模块实例会再包同一引擎（模块级 WeakSet 失效）。
  // ENGINE_PATCH_MARK（跨模块共享 Symbol）上存引擎的「真原始方法」，重包时从标记
  // 取原始而非旧包装——包装层永远只有一层，一次溢出事件只判定一次。
  const mark = engine[ENGINE_PATCH_MARK]
  const hasMark = mark !== undefined && mark !== null
  const baseIfNeeded = hasMark && typeof mark.compactIfNeeded === 'function' ? mark.compactIfNeeded : originalIfNeeded
  const rawPressure = typeof engine.compactPressure === 'function' ? engine.compactPressure : undefined
  const basePressure = hasMark && typeof mark.compactPressure === 'function' ? mark.compactPressure : rawPressure
  const rawSummarize = typeof engine.summarize === 'function' ? engine.summarize : undefined
  engine.compactIfNeeded = async function (agent, trigger, signal) {
    noteAgent(agent)
    // 自动恢复刚压缩过这一轮：引擎不需要再压一次（否则会把刚保留的最新一轮也压掉）
    if (justRecovered(agent)) {
      trace({ ev: 'resume-hold', sessionId: safeSessionId(agent) || null, via: 'compactIfNeeded', trigger })
      return null
    }
    const decision = await decide(ctx, config, agent, trigger, undefined)
    if (decision.action === 'block') {
      noteBlock(agent, { ...decision, trigger }, 'compactIfNeeded')
      return null // 拦截 = null，调用方视作"无需压缩"，零状态残留
    }
    if (decision.action === 'takeover') {
      // 溢出接管：拆最近轮出压缩目标 → 压旧史 → 最近轮原样拼回（方案 §3）。
      // runOverflowTakeover 优先用包装闭包 engine（summarize 包装就在它身上），仅当它
      // 无 compactRegion 时才经 resolveEngine(agent) 兜底（0.4.6：serviceFor 对象身份
      // 不稳定，详见函数内注释）。
      const outcome = await runOverflowTakeover(ctx, resolveEngine, engine, agent, signal, decision)
      if (outcome.kind === 'done') return outcome.result
      if (outcome.kind === 'blocked') {
        noteBlock(agent, { ...decision, why: outcome.why, trigger }, 'compactIfNeeded')
        return null // 拦截 = null，调用方视作"无需压缩"，零状态残留
      }
      return baseIfNeeded.call(this, agent, trigger, signal)
    }
    return baseIfNeeded.call(this, agent, trigger, signal)
  }
  // 模型切换直调 compactPressure（basic 实现私有方法，feature-detect）。
  // compactIfNeeded('pressure') 内部也走这里 → 决策幂等，无副作用。
  if (typeof engine.compactPressure === 'function') {
    const originalPressure = basePressure
    engine.compactPressure = async function (agent, header, signal, requireBelowThreshold) {
      noteAgent(agent)
      if (justRecovered(agent)) {
        trace({ ev: 'resume-hold', sessionId: safeSessionId(agent) || null, via: 'compactPressure' })
        return null
      }
      const decision = await decide(ctx, config, agent, 'pressure', header)
      if (decision.action === 'block') {
        noteBlock(agent, { ...decision, trigger: 'pressure' }, 'compactPressure')
        return null
      }
      return originalPressure.call(this, agent, header, signal, requireBelowThreshold)
    }
  }
  // 摘要包装：只在「本插件发起的恢复压缩」期间接管（resumeSummaries 有值），
  // 其余路径（手动 /compact、引擎自己的压力/溢出压缩）原样委托。
  if (typeof engine.summarize === 'function') {
    const originalSummarize = hasMark && typeof mark.summarize === 'function' ? mark.summarize : rawSummarize
    engine.summarize = async function (input, agent, signal) {
      const sid = safeSessionId(agent)
      // 溢出接管摘要旁路（Bug C）：runOverflowTakeover 在 compactRegion 前 set 本标记——
      // 按摘要路由 + 与会话请求头一致的 reasoningEffort 直接走 ctx.llm.stream
      //（原生 summarizeWithLlm 的 options 没有 reasoningEffort，本地引擎缺省会
      // 注入不同的首行 system，前缀缓存整段失效）。不带尾部、不注入引导块。
      const takeover = sid !== '' ? takeoverSummaries.get(sid) : takeoverSummaries.get(engine)
      if (takeover !== undefined && typeof ctx?.llm?.stream === 'function') {
        const result = await summarizeTakeover(ctx, agent, input, takeover, signal)
        takeover.used = true // 诊断：本地摘要实际跑过（窗口结束后由 overflow-takeover trace/last 读取）
        trace({ ev: 'takeover-summary', sessionId: sid || null, provider: takeover.provider, model: takeover.model, maxTokens: takeover.maxTokens, reasoningEffort: takeover.reasoningEffort ?? null })
        return result
      }
      if (takeover !== undefined) trace({ ev: 'takeover-summary-fallback', reason: 'llm-stream-unavailable', sessionId: sid || null })
      // 可引导压缩：任何走引擎摘要的路径（自动压力/模型切换/溢出/manual compactNow）
      // 都经过这里。把「用户保留意图 + 自动保留最近 N 轮」作为额外一条 user 消息
      // 追加在原有默认压缩指令之前（host 把默认指令追加在最后），不改原 input 对象。
      const state = sid === '' ? undefined : sessionStates.get(sid)
      const guided = guidedCompactionOn(configRef)
      // 实验关闭：清掉残留的引导态/意图，不做任何提示注入（回到 DSH 原生摘要委托）。
      if (!guided && state !== undefined) clearGuideStateOf(state)
      // 最近 N 轮参考只从「本次真正会被压进摘要的区间」= input.messages 里取（不再看 session.surface）。
      const guide = guided ? buildGuideBlock(state, input?.messages, configRef) : null
      const intentChars = guided && typeof state?.guideIntent?.text === 'string' ? state.guideIntent.text.length : 0
      const settleGuide = (path) => {
        if (guide === null) return
        if (guide.hasIntent === true && state !== undefined) state.guideIntent = undefined
        trace({ ev: 'guide-summary-inject', sessionId: sid || null, path, rounds: guide.rounds, intentChars })
      }
      const pending = sid !== '' ? resumeSummaries.get(sid) : resumeSummaries.get(engine)
      if (pending !== undefined && typeof ctx?.llm?.stream === 'function') {
        const result = await summarizeWithTail(ctx, agent, input, pending, signal, guide === null ? undefined : guide.text)
        settleGuide('resume')
        return result
      }
      // 没有旁路通道时退回引擎自带摘要：压缩必须能落地，尾巴看不看得到是次要的。
      if (pending !== undefined) {
        trace({ ev: 'resume-summary-fallback', reason: 'llm-stream-unavailable' })
      }
      const callInput = guide === null ? input : augmentSummaryInput(input, guide.text)
      const result = await originalSummarize.call(this, callInput, agent, signal)
      settleGuide('default')
      return result
    }
  }
  // 首次包装：把真原始方法写入全局标记（热重载重包时从此取，防叠加）。
  if (!hasMark) {
    try {
      engine[ENGINE_PATCH_MARK] = {
        compactIfNeeded: originalIfNeeded,
        ...(rawPressure === undefined ? {} : { compactPressure: rawPressure }),
        ...(rawSummarize === undefined ? {} : { summarize: rawSummarize }),
      }
    } catch { /* 标记写不上（冻结对象等）不阻断：同模块内 WeakSet 仍防重 */ }
  }
  return true
}

/* -------------------------------------------------------------------------- */
/* 溢出接管：路由/窗口解析与接管执行                                             */
/* -------------------------------------------------------------------------- */

/** 从类配置对象读完整路由（与 compaction-basic 的 completeRoute 同形）。 */
function completeRouteOf(route) {
  if (route === undefined || route === null) return undefined
  if (typeof route.provider !== 'string' || route.provider === ''
    || typeof route.model !== 'string' || route.model === '') return undefined
  return { provider: route.provider, model: route.model }
}

/**
 * 摘要路由解析（对齐 compaction-basic 的 summarize 目标链）：
 *   ① engine.config.summarizationProvider/Model（两者都非空时原生优先用它，
 *      见 summarizer.ts：configured ?? conversation）
 *   → ② 最后一条 assistant/message 的 data.message.source（answered-route.ts
 *      投影的等价实现；插件不注册那个投影，倒扫 surface 即同折叠）
 *   → ③ session.requestHeader().config → ④ agent.options。
 */
function summaryRouteOf(engine, session, agent) {
  try {
    const configured = completeRouteOf({
      provider: engine?.config?.summarizationProvider,
      model: engine?.config?.summarizationModel,
    })
    if (configured !== undefined) return configured
  } catch {
    // engine 配置不可读 → 走会话路由链
  }
  try {
    const nodes = session?.surface?.nodes
    if (Array.isArray(nodes) && typeof session.eventAt === 'function') {
      for (let index = nodes.length - 1; index >= 0; index -= 1) {
        const event = session.eventAt(nodes[index])
        if (event?.type !== 'assistant/message') continue
        const answered = completeRouteOf(event?.data?.message?.source)
        if (answered !== undefined) return answered
      }
    }
  } catch {
    // surface 不可读 → 走请求头路由
  }
  const header = completeRouteOf(session?.requestHeader?.()?.config)
  if (header !== undefined) return header
  return completeRouteOf(agent?.options)
}

/** 重试/压缩后请求路由：requestHeader().config → agent.options → 摘要路由。 */
function requestRouteOf(session, agent, summaryRoute) {
  return completeRouteOf(session?.requestHeader?.()?.config)
    ?? completeRouteOf(agent?.options)
    ?? summaryRoute ?? undefined
}

/** resolveModelInfo 取窗口 + defaultMaxTokens；feature-detect + try/catch，任何失败 → null（D3）。 */
async function resolveRouteInfo(ctx, route) {
  if (route === undefined || typeof ctx?.llm?.resolveModelInfo !== 'function') return null
  try {
    const info = await ctx.llm.resolveModelInfo(route.provider, route.model, undefined)
    const window = info?.context?.contextWindow
    if (!Number.isFinite(window) || window <= 0) return null
    const defaultMaxTokens = Number(info?.defaultMaxTokens)
    return {
      contextWindow: window,
      ...(Number.isFinite(defaultMaxTokens) && defaultMaxTokens > 0 ? { defaultMaxTokens } : {}),
    }
  } catch {
    return null
  }
}

/** 不可行回落：forbid 档 → 拦截（不调 native）；其余档 → 委托原生。只留最后一条诊断到 state。 */
function takeoverInfeasible(sid, tier, why, verdict, startedAt, diags) {
  // 逐候选诊断（Bug D 排查用）：一次溢出事件只应产生一条 infeasible 判定；
  // 带上候选明细，trace 不再只看到 lastVerdict（k=0 兜底）。
  const diagFields = Array.isArray(diags) && diags.length > 0
    ? { candidateCount: diags.length, candidates: diags }
    : {}
  const last = {
    at: Date.now(),
    outcome: 'infeasible',
    tier,
    why,
    elapsedMs: Date.now() - startedAt,
    ...(verdict === null ? {} : { reasons: verdict.reasons, readings: verdict.readings }),
    ...diagFields,
  }
  try {
    stateOf(sid).overflowTakeover = last
  } catch { /* 状态写入失败不影响回落 */ }
  trace({
    ev: 'overflow-takeover-infeasible',
    sessionId: sid || null,
    tier,
    why,
    elapsedMs: last.elapsedMs,
    ...(verdict === null ? {} : { reasons: verdict.reasons, readings: verdict.readings }),
    ...diagFields,
  })
  return tier === 'forbid'
    ? { kind: 'blocked', why: 'takeover-infeasible' }
    : { kind: 'native' }
}

/**
 * 溢出接管执行：测量 → 选区 + 逐候选可行性判定 → compactRegion（有意不剪枝，见文内注）。
 * 成功返回 {kind:'done', result}（result 前进 replaceGeneration，原生 request-error
 * 处理器据此授予重试）；不可行按档位 {kind:'blocked'}（forbid）或 {kind:'native'}；
 * 任何异常一律降级 {kind:'native'}（D3：绝不向调用方抛错、绝不假装成功）。
 * 注意：不走 resumeSummaries/summarizeWithTail——接管的摘要不得附带最近轮尾部
 * （最近对话逐字保留、不进摘要，方案 §1.3；附尾会放大摘要调用）；改走专用
 * summarizeTakeover 旁路（指令 = 原生 COMPACTION_INSTRUCTION，带会话请求头一致的
 * reasoningEffort，见 takeoverSummaries）。
 */
async function runOverflowTakeover(ctx, resolveEngine, engine, agent, signal, decision) {
  const sid = safeSessionId(agent)
  const tier = decision?.tier
  const startedAt = Date.now()
  try {
    const session = agent?.session
    if (session === undefined || session === null) return { kind: 'native' }
    // ① 接管路径有意不剪枝（用户明确要求的修订，覆盖方案 §3「prune 先行」）：
    //    为最大化前缀 KV 缓存命中，旧历史逐字保持上一次请求的原样，只有被拆出
    //    保留的最近轮不进摘要输入。回落原生时，native compactIfNeeded 自己会剪枝。
    // ② 测量（当前口径，无剪枝介入）
    const meter = ctx.tokenMeter
    if (meter === undefined || typeof meter.measure !== 'function') return { kind: 'native' }
    const measurement = meter.measure(session)
    if (measurement === null || measurement === undefined) return { kind: 'native' }
    // 引擎（0.4.6 修复）：优先用入参 engine——它就是 patchEngine 包装过 summarize 的对象，
    // 旁路标记的 set/get 两侧（含包装闭包）都落在它身上。实测 serviceFor 可能每次调用
    // 返回不同的 engine 对象（trace 里多条 engine-instrumented），再解析一次会拿到未包装
    // 的实例 → 旁路静默失配、走了原生摘要。仅当入参 engine 无 compactRegion 才兜底。
    let target = engine
    if (target === undefined || target === null || typeof target.compactRegion !== 'function') {
      try {
        if (typeof resolveEngine === 'function') target = resolveEngine(agent) ?? engine
      } catch {
        // 保持入参 engine（下面的守卫兜底回落原生）
      }
    }
    const sameEngine = target === engine
    if (target === undefined || target === null || typeof target.compactRegion !== 'function') {
      return { kind: 'native' }
    }
    // 路由 + 窗口：任何一路解析失败 → 不可行 → 按档位回落
    const summaryRoute = summaryRouteOf(target, session, agent)
    const requestRoute = requestRouteOf(session, agent, summaryRoute)
    const summaryInfo = await resolveRouteInfo(ctx, summaryRoute)
    const requestInfo = await resolveRouteInfo(ctx, requestRoute)
    if (summaryInfo === null || requestInfo === null) {
      return takeoverInfeasible(sid, tier, 'window-unresolved', null, startedAt)
    }
    // ③ 选区 + 逐候选可行性判定
    const plan = selectOverflowCandidates(session)
    if (plan === null) return takeoverInfeasible(sid, tier, 'no-range', null, startedAt)
    const nodes = session.surface.nodes
    const priced = measurement.nodes
    if (!Array.isArray(priced) || priced.length !== nodes.length
      || priced.some((node, index) => node?.seq !== nodes[index])) {
      // 与原生 selectCompactableRange 同款对齐校验：测量节点必须与当前表面对齐
      return takeoverInfeasible(sid, tier, 'measure-mismatch', null, startedAt)
    }
    // 守卫：totalTokens 缺失/非法（NaN/负/0）时给可行性函数喂 0 会让条件 b/c
    // 偏松而误判通过、错调 compactRegion → 直接判不可行，按档位回落。
    const totalTokens = measurement.totalTokens
    if (!Number.isFinite(totalTokens) || totalTokens <= 0) {
      return takeoverInfeasible(sid, tier, 'total-tokens-invalid', null, startedAt)
    }
    const sumTokens = (fromIdx, toIdx) => {
      let sum = 0
      for (let index = fromIdx; index <= toIdx; index += 1) {
        const tokens = Number(priced[index]?.tokens)
        sum += Number.isFinite(tokens) ? tokens : 0
      }
      return sum
    }
    // 压缩后预算：policyCompactionPoint 活配置口径（含输出预留/headroom）；无策略回退内置 0.8 比例
    const headerConfig = session.requestHeader?.()?.config
    const headerMax = Number(headerConfig?.maxTokens)
    const reservedTokens = Number.isFinite(headerMax) && headerMax >= 0
      ? headerMax
      : (requestInfo.defaultMaxTokens ?? 0)
    const budget = policyCompactionPoint(ctx, requestRoute, requestInfo.contextWindow, reservedTokens)
      ?? Math.floor(requestInfo.contextWindow * DEFAULT_THRESHOLD_RATIO)
    // 原生摘要输出上限（engine.config 公开 readonly）：modelPolicies 精确覆盖优先
    // （与原生 resolveTargetPolicy 的 override?.maxTokens ?? config.maxTokens 同形，
    // 匹配摘要路由），回退服务默认 maxTokens；读不到 → 判定函数内用保守值
    let nativeSummaryMax = null
    try {
      const policies = Array.isArray(target.config?.modelPolicies) ? target.config.modelPolicies : []
      const override = summaryRoute === undefined ? undefined : policies.find((policy) => (
        policy?.provider === summaryRoute.provider && policy?.model === summaryRoute.model
      ))
      const raw = Number(override?.maxTokens ?? target.config?.maxTokens)
      if (Number.isFinite(raw) && raw > 0) nativeSummaryMax = raw
    } catch {
      // 用保守值
    }
    let lastVerdict = null
    const candidateDiags = []
    for (const candidate of plan.candidates) {
      const rangeTokens = sumTokens(plan.firstIdx, candidate.c - 1)
      const keptTokens = sumTokens(candidate.c, nodes.length - 1)
      const verdict = checkOverflowFeasibility({
        rangeTokens,
        keptTokens,
        totalTokens,
        summaryWindow: summaryInfo.contextWindow,
        requestBudget: budget,
        nativeSummaryMax,
      })
      lastVerdict = verdict
      if (verdict.ok !== true) {
        candidateDiags.push({ c: candidate.c, keepRounds: candidate.keepRounds, rangeTokens, keptTokens, reasons: verdict.reasons })
        continue
      }
      // ④ 落地：压缩区间 = [firstIdx, c-1]；最近 k 轮原样留在 surface 上（= 拼回）
      const start = nodes[plan.firstIdx]
      const end = nodes[candidate.c - 1]
      // 溢出接管摘要旁路（Bug C）：compactRegion 前 set（engine.summarize 包装优先命中），
      // finally delete。路由 = 摘要路由；reasoningEffort 与会话请求头一致。
      // 键按会话 sid（0.4.6：serviceFor 对象身份不稳定，对象键会失配）；sid 空回退 engine 键。
      let reasoningEffort
      try { reasoningEffort = agent?.session?.requestHeader?.()?.config?.reasoningEffort } catch { reasoningEffort = undefined }
      const takeoverKey = sid !== '' ? sid : engine
      const takeoverPayload = {
        provider: summaryRoute.provider,
        model: summaryRoute.model,
        maxTokens: nativeSummaryMax ?? TAKEOVER_FALLBACK_SUMMARY_MAX_TOKENS,
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
        used: false,
      }
      takeoverSummaries.set(takeoverKey, takeoverPayload)
      let result
      try {
        result = await target.compactRegion(start, end, agent, signal)
      } finally {
        takeoverSummaries.delete(takeoverKey)
      }
      // ⑤ 与 autoResume 同语义标记（镜像 runResumeCompaction 的 resumeJustCompactedTurn）：
      //    本回合引擎的自动压缩不再动手（justRecovered 门）。
      const state = stateOf(sid)
      const turn = currentTurnOf(state)
      state.resumeJustCompactedTurn = turn
      const elapsedMs = Date.now() - startedAt
      const last = {
        at: Date.now(),
        outcome: 'success',
        tier,
        turn,
        keepRounds: candidate.keepRounds,
        start,
        end,
        rangeTokens,
        keptTokens,
        summaryEstimate: verdict.readings?.summaryEstimate ?? null,
        elapsedMs,
        takeoverSummaryFired: takeoverPayload.used === true,
        sameEngine,
        why: decision?.why ?? null,
      }
      state.overflowTakeover = last // 只保留最后一条，不累积
      trace({
        ev: 'overflow-takeover',
        sessionId: sid || null,
        tier,
        keepRounds: candidate.keepRounds,
        start,
        end,
        shadowed: result?.shadowedSeqs?.length ?? null,
        summaryWindow: summaryInfo.contextWindow,
        requestWindow: requestInfo.contextWindow,
        budget,
        elapsedMs,
        takeoverSummaryFired: takeoverPayload.used === true,
        sameEngine,
        why: decision?.why ?? null,
        ...verdict.readings,
      })
      // ⑥ 提示条复用现有事件通道：phase='takeover' 非 pending（retirePromptEvent
      //    只清 ask/blocked，不会误退役；压缩落地后也不被清掉）。
      recordEvent(sid, {
        kind: 'overflow-takeover',
        phase: 'takeover',
        turn,
        keepRounds: candidate.keepRounds,
        start,
        end,
        tier,
        ts: Date.now(),
      })
      return { kind: 'done', result }
    }
    return takeoverInfeasible(sid, tier, lastVerdict?.reasons?.join('+') ?? 'no-feasible-range', lastVerdict, startedAt, candidateDiags)
  } catch (error) {
    // D3：接管路径任何异常 → 委托原生，绝不向调用方抛错、绝不假装成功
    const elapsedMs = Date.now() - startedAt
    try {
      stateOf(sid).overflowTakeover = { at: Date.now(), outcome: 'error', tier, elapsedMs }
    } catch { /* 状态写入失败不影响降级 */ }
    trace({
      ev: 'overflow-takeover-error',
      sessionId: sid || null,
      tier,
      err: error?.message ?? String(error),
      fallback: 'native',
      elapsedMs,
    })
    return { kind: 'native' }
  }
}

/** 会话 id 的安全读取（D3：会话访问器本身可能抛错，包装器不得因此变成故障点）。 */
function safeSessionId(agent) {
  try {
    return String(agent?.session?.id ?? '')
  } catch {
    return ''
  }
}

/** 本回合刚由自动恢复压缩过 → 引擎的自动压缩本回合不再动手。 */
function justRecovered(agent) {
  const sid = safeSessionId(agent)
  if (sid === '') return false
  const state = sessionStates.get(sid)
  if (state === undefined) return false
  return Number.isFinite(state.resumeJustCompactedTurn) && state.resumeJustCompactedTurn === currentTurnOf(state)
}

/* -------------------------------------------------------------------------- */
/* 插件                                                                        */
/* -------------------------------------------------------------------------- */

/** apply() 的配置引用（volatile 单元格，listener 内现读）。 */
let configRef
/** 已包装的引擎实例（每个 preset 作用域一份，WeakSet 去重）。 */
const instrumentedEngines = new WeakSet()

export function apply(ctx, config) {
  configRef = config
  lastGlobalTier = undefined // 重新挂载视为首次见档

  const serviceFor = (agent) => {
    try {
      return ctx.agentPresets?.serviceFor?.(agent, 'compaction')
    } catch {
      return undefined
    }
  }

  if (ctx.agentPresets === undefined || typeof ctx.agentPresets?.serviceFor !== 'function') {
    // 优雅降级：解析不了活引擎就没有拦截面，其余功能（回合追踪/路由）照常
    trace({ ev: 'mount-fail', why: 'agentPresets service missing' })
    ctx.logger?.warn?.('refuse-compaction: agentPresets 服务不可用，拦截功能自禁用')
  } else {
    trace({
      ev: 'mounted',
      tier: globalTierOf(config),
      spareOverflow: readValue(config?.spareOverflow) === true,
      promptBar: readValue(config?.promptBar) !== false,
      warmup: readValue(config?.warmup) === true,
      warmupModels: readValue(config?.warmupModels) ?? null,
      guidedCompaction: guidedCompactionOn(config),
      guidedKeepRounds: guidedKeepRoundsOf(config),
      subagentCompactTool: subagentCompactToolOn(config),
      contextAware: contextAwareOn(config),
      contextAwareModels: readValue(config?.contextAwareModels) ?? null,
      contextAwareTool: readValue(config?.contextAwareTool) !== false,
      finalDefense: finalDefenseOn(config),
      finalDefenseModels: readValue(config?.finalDefenseModels) ?? null,
      finalDefensePercent: readValue(config?.finalDefensePercent) ?? null,
      finalDefenseTokens: readValue(config?.finalDefenseTokens) ?? null,
    })
  }
  tracePolicyScan(ctx, 'mount')

  /**
   * 包装该 agent 的 preset 作用域引擎（每实例一次）。pre-step prepend 保证在
   * 引擎自己的 pre-step 监听器之前装好包装——同一步内的首次压缩尝试即被拦截面覆盖。
   */
  function instrument(agent) {
    const engine = serviceFor(agent)
    if (engine === undefined || engine === null || instrumentedEngines.has(engine)) return
    if (!patchEngine(ctx, config, engine, serviceFor)) {
      trace({ ev: 'mount-fail', why: 'compactIfNeeded missing on preset engine' })
      ctx.logger?.warn?.('refuse-compaction: preset 压缩引擎缺少 compactIfNeeded，拦截功能对该引擎自禁用')
      instrumentedEngines.add(engine) // 防止重复报错刷屏
      return
    }
    instrumentedEngines.add(engine)
    trace({ ev: 'engine-instrumented', sessionId: String(agent?.session?.id ?? '') || null })
  }

  /**
   * 输出预算守门（A）：历史已越过压缩点却仍没被压（被拒绝 / 压缩失败）时，
   * 把本次请求的 maxTokens 压到「窗口 − 已用 − 安全余量」，让请求合法地送达
   * provider，而不是吃一个 CONTEXT_WINDOW_EXCEEDED。
   *
   * 为什么必须加 `measured >= compactionPoint` 这道门：压缩点本身就等于
   * `W − O`，若在更早的位置就压预算，header 里被改小的 maxTokens 会反过来把
   * compaction-policy 的压缩点往后推（它按最新 header 计价），形成「越压越不压」
   * 的正反馈。限定在「该压没压」之后才动手，正常回合完全不碰，压缩一旦成功，
   * header 回到配置值，压缩点自行复原。
   * @param agent - agent whose session supplies the measured surface.
   * @param proposed - the step's resolved call config (frozen).
   * @returns the same config, or a copy with a smaller maxTokens.
   */
  async function clampOutputBudget(agent, proposed) {
    try {
      if (!outputGuardOf(configRef)) return proposed
      const configured = Number(proposed?.maxTokens)
      if (!Number.isFinite(configured) || configured <= 0) return proposed
      const session = agent?.session
      if (session === undefined || session === null) return proposed
      // 档位「关闭」= 完全放手：连输出预算也不干预（只读 peek，不武装临时窗）
      if (peekTier(sessionStates.get(safeSessionId(agent)) ?? {}, configRef) === 'off') return proposed
      const snapshot = await pressureSnapshot(ctx, session)
      if (snapshot === null) return proposed
      // 正常回合：压缩已经把历史压到阈值以下 → 这里永不触发。
      if (snapshot.totalTokens < snapshot.compactionPoint) return proposed
      const budget = Math.floor(snapshot.contextWindow - snapshot.totalTokens - OUTPUT_GUARD_SAFETY)
      if (budget >= configured) return proposed
      if (budget < OUTPUT_GUARD_MIN_TOKENS) {
        // 压到这么小已经没意义（几乎写不出东西）→ 交给溢出恢复兜底。
        trace({
          ev: 'output-guard-skip',
          sessionId: safeSessionId(agent) || null,
          measured: snapshot.totalTokens,
          budget,
          window: snapshot.contextWindow,
        })
        return proposed
      }
      trace({
        ev: 'output-guard',
        sessionId: safeSessionId(agent) || null,
        configured,
        clamped: budget,
        measured: snapshot.totalTokens,
        compactionPoint: snapshot.compactionPoint,
        window: snapshot.contextWindow,
      })
      return { ...proposed, maxTokens: budget }
    } catch (error) {
      // D3：守门失败绝不能挡住请求
      try { trace({ ev: 'output-guard-error', err: error?.message ?? String(error) }) } catch { /* 忽略 */ }
      return proposed
    }
  }

  /* ------------------------------------------------------------------------ */
  /* 上下文感知（实验）：余量注入 + 查询工具，仅对 contextAwareModels 命中的路由 */
  /* ------------------------------------------------------------------------ */

  /** agent → { turn, text }：本回合冻结的余量提示（不做无用重算 / 重快照）。 */
  const contextNotes = new WeakMap()
  /** agent → 工具注销器：只在路由命中且功能开启的 agent 作用域里注册工具。 */
  const contextTools = new Map()

  /**
   * 会话当前路由（provider/model）。优先本步的 modelSelection，其次 agent.model.current()，
   * 再退回上一次请求 header / AgentOptions。拿不到返回空路由（门控按 exa 语义不命中）。
   */
  function routeOf(agent, selection) {
    let provider = selection?.provider
    let model = selection?.model
    try {
      if ((typeof provider !== 'string' || provider === '' || typeof model !== 'string' || model === '')
        && typeof agent?.model?.current === 'function') {
        const current = agent.model.current()
        provider = current?.provider ?? provider
        model = current?.model ?? model
      }
      if (typeof provider !== 'string' || provider === '' || typeof model !== 'string' || model === '') {
        const config = agent?.session?.requestHeader?.()?.config
        provider = config?.provider ?? provider
        model = config?.model ?? model
      }
      if (typeof provider !== 'string' || provider === '' || typeof model !== 'string' || model === '') {
        provider = agent?.options?.provider ?? provider
        model = agent?.options?.model ?? model
      }
    } catch { /* 读不到路由 = 空路由，门控不命中 */ }
    return {
      provider: typeof provider === 'string' ? provider : '',
      model: typeof model === 'string' ? model : '',
    }
  }

  /** 按配置模板渲染余量提示（{remaining} = 最大上下文 − 当前已用）。 */
  function renderContextNote(snapshot) {
    const templateRaw = readValue(configRef?.contextAwareNote)
    const template = typeof templateRaw === 'string' && templateRaw.trim() !== ''
      ? templateRaw : CONTEXT_AWARE_NOTE_DEFAULT
    const replacements = {
      '{remaining}': String(snapshot.contextWindow - snapshot.totalTokens),
      '{used}': String(snapshot.totalTokens),
      '{window}': String(snapshot.contextWindow),
      '{point}': String(snapshot.compactionPoint),
      '{toCompaction}': String(snapshot.compactionPoint - snapshot.totalTokens),
      '{percent}': String(Math.round(snapshot.occupancy * 100)),
      '{toolHint}': readValue(configRef?.contextAwareTool) !== false ? CONTEXT_AWARE_TOOL_HINT : '',
    }
    let text = String(template)
    for (const [key, value] of Object.entries(replacements)) text = text.split(key).join(value)
    return text.trim()
  }

  /**
   * 每轮首个 pre-step 现算一次：占用越过仪表显示阈值（compactionPoint × (1 − revealAhead)）
   * 且路由命中 → 冻结一条余量提示；同一回合后续步沿用（不逐 step 变，避免每步落一条
   * runtime-context 快照）。阈值与 lib/client.js gaugeVisible 同式。失败静默无提示。
   */
  async function updateContextAware(agent, payload) {
    if (agent === undefined || agent === null) return
    const sid = safeSessionId(agent) || null
    try {
      if (!contextAwareOn(configRef)) { contextNotes.delete(agent); return }
      const session = agent.session
      if (session === undefined || session === null) { contextNotes.delete(agent); return }
      const route = routeOf(agent, payload?.modelSelection)
      if (!modelAllowedFor(readValue(configRef?.contextAwareModels), route.provider, route.model)) {
        contextNotes.delete(agent)
        return
      }
      const turn = Number(payload?.turn)
      const previous = contextNotes.get(agent)
      if (previous !== undefined && Number.isFinite(turn) && turn > 0 && previous.turn === turn) return
      const snapshot = await pressureSnapshot(ctx, session)
      if (snapshot === null) { contextNotes.delete(agent); return }
      const threshold = snapshot.compactionPoint * (1 - revealAheadOf(configRef))
      if (snapshot.totalTokens < threshold) {
        if (previous !== undefined) {
          trace({ ev: 'context-aware-hide', sessionId: sid, turn: Number.isFinite(turn) ? turn : null, used: snapshot.totalTokens, threshold: Math.floor(threshold) })
        }
        contextNotes.delete(agent)
        return
      }
      const text = renderContextNote(snapshot)
      if (text === '') { contextNotes.delete(agent); return }
      const frozenTurn = Number.isFinite(turn) && turn > 0 ? turn : 0
      contextNotes.set(agent, { turn: frozenTurn, text })
      trace({
        ev: 'context-aware-inject',
        sessionId: sid,
        turn: frozenTurn,
        route: routeLabel(route),
        remaining: snapshot.contextWindow - snapshot.totalTokens,
        used: snapshot.totalTokens,
        window: snapshot.contextWindow,
        compactionPoint: snapshot.compactionPoint,
        threshold: Math.floor(threshold),
      })
    } catch (error) {
      contextNotes.delete(agent)
      try { trace({ ev: 'context-aware-error', sessionId: sid, err: error?.message ?? String(error) }) } catch { /* 忽略 */ }
    }
  }

  /** 构造查询工具定义：输出 JSON 值 + 文本渲染；数值在 execute 执行时现测。 */
  function buildContextTool() {
    return {
      name: CONTEXT_AWARE_TOOL,
      description: '查询当前上下文还剩多少 token。数值在本次工具调用真正执行的那一刻测量（不是上一条回复时、也不是下一步），结果下一步才会进入模型上下文。返回上下文余量（最大上下文 − 当前已用）、已用、最大窗口、压缩点与占用率。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            remainingTokens: { type: 'integer', description: '发起本次调用时的上下文余量：最大上下文窗口 − 当前已用（可能为负）' },
            usedTokens: { type: 'integer' },
            contextWindow: { type: 'integer' },
            compactionPoint: { type: 'integer' },
            tokensToCompactionPoint: { type: 'integer' },
            occupancy: { type: 'number' },
            percentUsed: { type: 'number' },
            route: { type: 'string' },
            error: { type: 'string' },
          },
          required: ['remainingTokens', 'usedTokens', 'contextWindow', 'route'],
        },
        render(_args, value) {
          const v = value ?? {}
          if (typeof v.error === 'string' && v.error !== '') {
            return [{ type: 'text', text: '无法读取上下文余量：' + v.error }]
          }
          const parts = [
            '发起本次调用时，当前上下文余量还有 ' + String(v.remainingTokens) + ' token',
            '已用 ' + String(v.usedTokens) + ' / 最大上下文 ' + String(v.contextWindow) + ' token',
          ]
          if (Number.isFinite(v.compactionPoint)) parts.push('压缩点 ' + String(v.compactionPoint))
          if (Number.isFinite(v.tokensToCompactionPoint)) parts.push('距压缩点 ' + String(v.tokensToCompactionPoint) + ' token')
          if (Number.isFinite(v.percentUsed)) parts.push('占用 ' + String(v.percentUsed) + '%')
          if (typeof v.route === 'string' && v.route !== '') parts.push('路由 ' + v.route)
          return [{ type: 'text', text: parts.join('；') + '。' }]
        },
      },
      async execute(_args, exec) {
        const route = routeOf(exec?.agent)
        try {
          const session = exec?.agent?.session
          if (session === undefined || session === null) {
            return { remainingTokens: 0, usedTokens: 0, contextWindow: 0, route: routeLabel(route), error: 'no-session' }
          }
          const snapshot = await pressureSnapshot(ctx, session)
          if (snapshot === null) {
            return { remainingTokens: 0, usedTokens: 0, contextWindow: 0, route: routeLabel(route), error: 'occupancy-unavailable' }
          }
          const value = {
            remainingTokens: snapshot.contextWindow - snapshot.totalTokens,
            usedTokens: snapshot.totalTokens,
            contextWindow: snapshot.contextWindow,
            compactionPoint: snapshot.compactionPoint,
            tokensToCompactionPoint: snapshot.compactionPoint - snapshot.totalTokens,
            occupancy: snapshot.occupancy,
            percentUsed: Math.round(snapshot.occupancy * 1000) / 10,
            route: routeLabel(route),
          }
          trace({ ev: 'context-tool-call', sessionId: safeSessionId(exec?.agent) || null, ...value })
          return value
        } catch (error) {
          return { remainingTokens: 0, usedTokens: 0, contextWindow: 0, route: routeLabel(route), error: String(error?.message ?? error) }
        }
      },
    }
  }

  /**
   * 对账查询工具的可见性：只在 agent 作用域注册 → 仅该 agent / 该路由的模型看得见。
   * 路由切换或开关变化时由 pre-step 与 session/event 调用；注销器同时挂到
   * agent.ctx（随 agent 释放）与插件 ctx.effect（随插件卸载）。
   */
  function syncContextTool(agent, route) {
    if (agent === undefined || agent === null) return
    try {
      const wanted = contextAwareOn(configRef)
        && readValue(configRef?.contextAwareTool) !== false
        && modelAllowedFor(readValue(configRef?.contextAwareModels), route?.provider, route?.model)
      const current = contextTools.get(agent)
      if (wanted && current === undefined) {
        const tools = agent?.ctx?.tools
        if (tools === undefined || typeof tools.register !== 'function') {
          trace({ ev: 'context-tool-skip', sessionId: safeSessionId(agent) || null, why: 'agent-scope-tools-unavailable' })
          return
        }
        let dispose
        try {
          dispose = tools.register(buildContextTool())
        } catch (error) {
          trace({ ev: 'context-tool-error', sessionId: safeSessionId(agent) || null, stage: 'register', err: error?.message ?? String(error) })
          return
        }
        let disposed = false
        const disposeOnce = () => {
          if (disposed) return
          disposed = true
          try { if (typeof dispose === 'function') dispose() } catch { /* 已由 agent 作用域回收 */ }
          if (contextTools.get(agent) === disposeOnce) contextTools.delete(agent)
        }
        contextTools.set(agent, disposeOnce)
        try {
          if (typeof ctx.effect === 'function') ctx.effect(() => disposeOnce, 'refuse-compaction: context tool')
        } catch { /* 效果登记失败时仍由 agent 作用域回收 */ }
        trace({ ev: 'context-tool-registered', sessionId: safeSessionId(agent) || null, route: routeLabel(route) })
      } else if (!wanted && current !== undefined) {
        current()
        trace({ ev: 'context-tool-unregistered', sessionId: safeSessionId(agent) || null })
      }
    } catch (error) {
      trace({ ev: 'context-tool-error', sessionId: safeSessionId(agent) || null, err: error?.message ?? String(error) })
    }
  }

  // 余量提示以 runtime-context 贡献呈现（与 dsh-clock-context 同款）：DSH 在每步
  // 组装上下文时取 text(context)；同一回合文本不变 → 不产生新快照。没有 agent
  // （诊断组装）或不在阈值内 → 空串，不贡献内容。
  try {
    ctx.inject(['systemPrompt'], (scope) => {
      if (scope.systemPrompt === undefined || typeof scope.systemPrompt.context !== 'function') return
      scope.systemPrompt.context({
        name: 'refuse-compaction:context-headroom',
        order: CONTEXT_AWARE_CONTEXT_ORDER,
        interpolate: false,
        text: (context) => {
          try {
            if (!contextAwareOn(configRef)) return ''
            const agent = context?.agent
            if (agent === undefined || agent === null) return ''
            return contextNotes.get(agent)?.text ?? ''
          } catch {
            return ''
          }
        },
      })
    })
  } catch (error) {
    trace({ ev: 'context-aware-mount-fail', err: error?.message ?? String(error) })
  }

  /* ------------------------------------------------------------------------ */
  /* 主模型 → 子代理：带意图的特殊压缩（意图注入的子项，guidedCompaction 开启才可见） */
  /* ------------------------------------------------------------------------ */

  /**
   * 取宿主的 subagents 服务（未 inject：按 ctx.get 现取，缺席时整个功能静默停用，
   * 不影响其它功能——与 connection 栅栏同款取法）。
   */
  function subagentsService() {
    try {
      const service = typeof ctx.get === 'function' ? ctx.get('subagents') : undefined
      return service !== undefined && service !== null && typeof service.resolveName === 'function'
        ? service : undefined
    } catch {
      return undefined
    }
  }

  /** 取某个会话 id 对应的活 agent：先查本插件记录，再问宿主 agents 注册表。 */
  function liveAgentOf(sessionId) {
    const key = String(sessionId ?? '')
    if (key === '') return undefined
    const noted = sessionAgents.get(key)?.agent
    if (noted !== undefined) return noted
    try {
      const agents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
      const found = agents !== undefined && agents !== null && typeof agents.get === 'function'
        ? agents.get(key) : undefined
      return found
    } catch {
      return undefined
    }
  }

  /**
   * 子代理压力读数（现测）：{ totalTokens, contextWindow, occupancy, remaining, compactionPoint }。
   * 测不到（无路由/无 meter）→ null。
   */
  async function subagentSnapshotOf(session) {
    const snapshot = await pressureSnapshot(ctx, session)
    if (snapshot === null) return null
    return {
      totalTokens: snapshot.totalTokens,
      contextWindow: snapshot.contextWindow,
      remaining: snapshot.contextWindow - snapshot.totalTokens,
      compactionPoint: snapshot.compactionPoint,
      occupancy: snapshot.occupancy,
    }
  }

  /**
   * 同步压力读数（不需要活 agent）：窗口取会话最近落盘的 request/context（provider/model
   * 与请求头一致时），已用取 tokenMeter.measure(session)。DSH 释放子代理时先销毁 agent、
   * 后发 subagent/end——所以只能在 agent 还活着时（pre-step / turn-stopping）采样并缓存。
   */
  function subagentReadingNow(session) {
    try {
      const cfg = session?.requestHeader?.()?.config
      if (cfg === undefined || cfg === null || typeof cfg.provider !== 'string' || cfg.provider === ''
        || typeof cfg.model !== 'string' || cfg.model === '') return null
      const rc = session?.requestContext?.()
      if (rc === undefined || rc === null || rc.provider !== cfg.provider || rc.model !== cfg.model) return null
      const window = Number(rc.contextWindow)
      if (!Number.isFinite(window) || window <= 0) return null
      const meter = ctx.tokenMeter
      if (meter === undefined || typeof meter.measure !== 'function') return null
      const measure = meter.measure(session)
      const total = measure?.totalTokens
      if (!Number.isFinite(total)) return null
      const reserved = Number.isFinite(Number(cfg.maxTokens)) ? Number(cfg.maxTokens) : 0
      const viaPolicy = policyCompactionPoint(ctx, { provider: cfg.provider, model: cfg.model }, window, reserved)
      const compactionPoint = viaPolicy !== null ? viaPolicy : Math.floor(window * DEFAULT_THRESHOLD_RATIO)
      return { totalTokens: total, contextWindow: window, remaining: window - total, compactionPoint, occupancy: total / window }
    } catch {
      return null
    }
  }

  /** 在 agent 仍存活时缓存该子代理的最新读数到登记表（供释放后的上报与工具读数使用）。 */
  function rememberSubagentReading(agent) {
    const sid = safeSessionId(agent)
    if (sid === '') return null
    const row = subagentRegistry.get(sid)
    if (row === undefined) return null
    const reading = subagentReadingNow(agent?.session)
    if (reading !== null) {
      row.lastReading = { ...reading, at: Date.now() }
      return row.lastReading
    }
    return row.lastReading ?? null
  }

  /**
   * subagent/start：登记子代理（名称、父会话、运行中）。该事件由管理器在子 agent
   * 进入注册表之后发布，所以此刻 ctx.agents.get(info.id) 可解析。
   */
  ctx.on('subagent/start', (info) => {
    try {
      const sessionId = String(info?.id ?? '')
      if (sessionId === '') return undefined
      // 子代理进入注册表后即可被记录：最终防线的思考流触发、compact-now 的 agent 映射
      // 都依赖 sessionAgents，这里兜底记一次（agent/created 监听器通常已经记过）。
      const child = liveAgentOf(sessionId)
      if (child !== undefined) noteAgent(child)
      const row = subagentRegistry.get(sessionId) ?? { sessionId, at: Date.now() }
      row.parentSessionId = String(info?.parentSessionId ?? row.parentSessionId ?? '')
      row.provider = String(info?.provider ?? '')
      row.local = info?.local === true
      row.status = 'running'
      // 名称：经宿主服务解析（树内全名，主模型在 list_agents 里看到的就是它）
      try {
        const service = subagentsService()
        if (service !== undefined && child !== undefined) row.name = service.namesOf(child).self
      } catch {
        // 名称解析失败：保留旧名或留空（工具调用时再解析一次）
      }
      subagentRegistry.set(sessionId, row)
      trace({ ev: 'subagent-registered', sessionId, parentSessionId: row.parentSessionId, name: row.name ?? null, provider: row.provider })
    } catch (error) {
      try { trace({ ev: 'subagent-register-error', err: error?.message ?? String(error) }) } catch { /* 忽略 */ }
    }
    return undefined
  })

  /**
   * subagent/end：子代理一轮已结束。此刻回合已闭合、最终 flush 已完成，是「子代理
   * 返回一整轮结果」的同步点——现测压力读数登记；同时尝试消费排队意图：子代理若仍
   * 常驻且空闲，立即压缩；否则留给下一次 pre-step。
   */
  ctx.on('subagent/end', async (info) => {
    try {
      const sessionId = String(info?.id ?? '')
      if (sessionId === '') return undefined
      const previous = subagentRegistry.get(sessionId)
      const parentSessionId = String(info?.parentSessionId ?? previous?.parentSessionId ?? '')
      const child = liveAgentOf(sessionId)
      const session = child?.session ?? sessionAgents.get(sessionId)?.session
      // 真机时序（dsh-subagent finishDisposal）：先 handle.dispose()（触发 agent/disposed），
      // 再 notifySettlement、最后 emit subagent/end。所以到这里活 agent 通常已不存在——
      // 读数用 agent 存活期间（turn-stopping / pre-step）缓存的 lastReading；仍存活则现测。
      const liveSnapshot = session === undefined ? null : await subagentSnapshotOf(session)
      const snapshot = liveSnapshot ?? previous?.lastReading ?? null
      const name = previous?.name ?? sessionId
      // 保留原登记行对象上的字段（pending 排队意图、lastReading、name 等），只更新状态。
      const row = previous ?? { sessionId, at: Date.now() }
      row.parentSessionId = parentSessionId
      row.provider = String(info?.provider ?? row.provider ?? '')
      row.local = info?.local === true
      row.status = 'idle'
      row.stopReason = String(info?.stopReason ?? '')
      row.snapshot = snapshot
      row.endedAt = Date.now()
      if (snapshot !== null) row.lastReading = { ...snapshot, at: Date.now() }
      subagentRegistry.set(sessionId, row)
      trace({
        ev: 'subagent-settled',
        sessionId,
        parentSessionId,
        name: previous?.name ?? null,
        stopReason: String(info?.stopReason ?? ''),
        readingSource: liveSnapshot !== null ? 'live' : (snapshot !== null ? 'cached' : null),
        used: snapshot?.totalTokens ?? null,
        occupancy: snapshot?.occupancy ?? null,
        remaining: snapshot?.remaining ?? null,
      })
      // 「一整轮结果返回」同步上报：投给父代理（inject 进 next-step）。父代理空闲时
      // 消息留在收件箱，等它下一次被唤醒（完成通知本身会唤醒它）时一并看到。
      if (snapshot !== null) {
        const parentAgent = parentSessionId === '' ? undefined : liveAgentOf(parentSessionId)
        const delivered = notifyParentOfSubagent(parentAgent,
          `Subagent ${name} finished a turn. Context usage: ${Math.round(snapshot.occupancy * 100)}% `
          + `(${snapshot.totalTokens} / ${snapshot.contextWindow} tokens; ${snapshot.remaining} remaining; `
          + `compaction point ${snapshot.compactionPoint}).`,
          `子代理 ${name} 返回结果，上下文占用 ${Math.round(snapshot.occupancy * 100)}%`)
        if (delivered) trace({ ev: 'subagent-usage-notice', sessionId, parentSessionId, occupancy: snapshot.occupancy })
      }
      // 排队的意图：子代理若仍常驻且空闲（回合之间）→ 立即压缩；否则等它的下一个 pre-step
      // （已释放的子代理在下次被唤醒后才会有 pre-step）。
      const pending = row.pending
      if (pending !== undefined && pending.armed !== true && child !== undefined && child.status === 'idle') {
        void runQueuedSubagentCompaction(child, pending)
      }
      return undefined
    } catch (error) {
      try { trace({ ev: 'subagent-settle-error', err: error?.message ?? String(error) }) } catch { /* 忽略 */ }
    }
    return undefined
  })

  /** 构造工具定义：输出 JSON 值 + 文本渲染。 */
  function buildSubagentCompactTool() {
    return {
      name: SUBAGENT_COMPACT_TOOL,
      description:
        'Compact a subagent\'s context with a retention intent you write (a special compaction: the summary is '
        + 'written under your priorities, instead of letting the subagent judge what matters). Use it when a subagent '
        + 'reports a finished turn with high context usage, or when a subagent hits the final-defense notice. '
        + 'The subagent\'s automatic compaction stays governed by the plugin tier; this tool never approves an automatic '
        + 'compaction. If the subagent is still resident and idle between turns, compaction runs immediately. If it '
        + 'is mid-turn, the intent is queued and applied at its next step boundary. If it already finished its turn and '
        + 'was released (the common case when you call this after reading its result), the intent is saved and applied '
        + 'the next time the subagent is woken for new work, before the new task reaches its model. The intent is '
        + 'required: state which topics, decisions, paths, constraints and next steps must be kept complete and which '
        + 'are low-priority background.',
      parameters: {
        type: 'object',
        properties: {
          agent: { type: 'string', description: 'The subagent\'s name as shown by list_agents (e.g. "reviewer" or "reviewer/checker"). Its own descendants are addressed by their full path.' },
          intent: { type: 'string', description: 'Retention priority for this compaction\'s summary: what must be kept complete and accurate, what is low priority. Importance weighting only — not a task and not the next step.' },
        },
        required: ['agent', 'intent'],
        additionalProperties: false,
      },
      host: 'independent',
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            agent: { type: 'string' },
            outcome: { type: 'string', description: '"compacted" (done now), "queued" (saved for the subagent\'s next step boundary), "empty" (nothing compactable), or "error".' },
            reason: { type: 'string', description: 'For outcome "queued": "running" (subagent is mid-turn), "released" (subagent finished and is parked; the intent applies when it is next woken for work), or "busy" (could not compact immediately).' },
            shadowed: { type: 'integer' },
            tokens: { type: 'integer' },
            occupancy: { type: 'number' },
            usedTokens: { type: 'integer' },
            contextWindow: { type: 'integer' },
            remainingTokens: { type: 'integer' },
            error: { type: 'string' },
          },
          required: ['agent', 'outcome'],
        },
        render(_args, value) {
          const v = value ?? {}
          const who = String(v.agent ?? 'subagent')
          if (v.outcome === 'error') {
            return [{ type: 'text', text: `无法对子代理 ${who} 发起意图压缩：${v.error ?? 'unknown error'}` }]
          }
          const usage = Number.isFinite(v.usedTokens)
            ? `（上下文占用 ${Math.round(Number(v.occupancy) * 100)}%：${v.usedTokens} / ${v.contextWindow} token，余量 ${v.remainingTokens}）`
            : ''
          if (v.outcome === 'compacted') {
            return [{ type: 'text', text: `已按你的意图压缩子代理 ${who} 的上下文：替换 ${v.shadowed} 条历史（约 ${v.tokens} token）。${usage}` }]
          }
          if (v.outcome === 'empty') {
            return [{ type: 'text', text: `子代理 ${who} 暂无可压缩的历史。${usage}` }]
          }
          if (v.reason === 'released') {
            return [{ type: 'text', text: `子代理 ${who} 上一轮已结束并被 DSH 释放（休眠中），当前没有可立即压缩的活 agent：意图已保存，将在它下一次被唤醒（例如你给它派发新任务）后的第一个步骤边界、新任务进入模型之前，先执行带意图的压缩；无需再次调用。${usage}` }]
          }
          if (v.reason === 'busy') {
            return [{ type: 'text', text: `子代理 ${who} 此刻无法立即压缩（正在回合边界释放中或引擎忙）：意图已排队，将在它下一个步骤边界执行带意图的压缩。${usage}` }]
          }
          return [{ type: 'text', text: `子代理 ${who} 正在回合中：意图已排队，将在它下一个步骤边界执行带意图的压缩。${usage}` }]
        },
      },
      async execute(args, exec) {
        const caller = exec?.agent
        const requested = String(args?.agent ?? '').trim()
        const intent = typeof args?.intent === 'string' ? args.intent.trim() : ''
        const fail = (error, extra = {}) => ({ agent: requested, outcome: 'error', error, ...extra })
        try {
          if (!guidedCompactionOn(configRef)) return fail('「压缩意图注入」实验功能未开启。')
          if (!subagentCompactToolOn(configRef)) return fail('「压缩意图注入：子代理压缩工具」已关闭。')
          if (caller === undefined || caller === null) return fail('no calling agent')
          if (requested === '') return fail('agent is required')
          if (intent === '') return fail('intent is required: write what this compaction must keep')
          const service = subagentsService()
          if (service === undefined) return fail('subagent service unavailable')
          // 名称 → 会话 id。resolveName 对未命中的单段文本按会话 id 返回，所以还要做后代校验。
          const targetId = String(await service.resolveName(caller, requested, exec?.signal ?? new AbortController().signal))
          const row = subagentRegistry.get(targetId)
          const callerId = safeSessionId(caller)
          if (row === undefined) return fail(`"${requested}" 不是本会话启动的子代理。`)
          // 后代校验：目标必须在调用者的子代理树内。直接子代理（父 = 调用者）一定可以；
          // 更深的后代经宿主服务确认调用者是活根成员且目标在其树下（resolveName 已按调用者
          // 的树根解析），再要求目标的创建链落在同一棵树——用 rootOf 两侧一致兜底。
          if (row.parentSessionId !== callerId) {
            try {
              const target = liveAgentOf(targetId)
              if (target === undefined || service.rootOf(target) !== service.rootOf(caller)) {
                return fail(`"${requested}" 不在你的子代理树内。`)
              }
            } catch {
              return fail(`"${requested}" 不在你的子代理树内。`)
            }
          }
          const target = liveAgentOf(targetId)
          const session = target?.session ?? sessionAgents.get(targetId)?.session
          // 返回给主模型的名字：优先登记的全名，其次主模型传入的名字（登记名可能因
          // subagent/start 时名称解析失败而留空）。
          const displayName = row.name ?? (requested !== '' ? requested : targetId)
          const liveSnapshot = session === undefined ? null : await subagentSnapshotOf(session)
          // 已释放（无活 agent/session）：退回 agent 存活期间缓存的读数，工具结果仍带上下文用量。
          const snapshot = liveSnapshot ?? row.lastReading ?? null
          const usage = snapshot === null ? {} : {
            occupancy: snapshot.occupancy,
            usedTokens: snapshot.totalTokens,
            contextWindow: snapshot.contextWindow,
            remainingTokens: snapshot.remaining,
          }
          const state = stateOf(targetId)
          // 排队意图存在登记行上（不在 sessionStates：全局改档会清空 sessionStates）。
          // 已有未过期的排队意图 → 拒绝覆盖（主模型应等待其执行，避免意图互相覆盖）。
          const existing = row.pending
          if (existing !== undefined && existing.armed !== true && Date.now() - existing.at < SUBAGENT_COMPACT_TTL_MS) {
            return fail(`子代理 ${displayName} 已有一条排队中的意图（${Math.round((Date.now() - existing.at) / 1000)}s 前），等它执行后再发。`, usage)
          }
          const engine = serviceFor(target)
          if (target !== undefined && target.status === 'idle' && engine !== undefined && typeof engine.compactNow === 'function') {
            // 常驻且空闲：立即压缩（与 /compact-sp 带参数同一条链路）。不写 allowOnceTurn——
            // 特殊压缩不经过拦截面，也不该放行子代理之后的自动压缩。
            state.guideIntent = { text: intent, at: Date.now(), turn: currentTurnOf(state), from: 'subagent-tool' }
            try {
              const result = await engine.compactNow(target, exec?.signal ?? AbortSignal.timeout(COMPACT_NOW_TIMEOUT_MS))
              if (state.guideIntent?.from === 'subagent-tool') state.guideIntent = undefined
              const after = await subagentSnapshotOf(session)
              if (after !== null) row.lastReading = { ...after, at: Date.now() }
              if (result === null || result === undefined) {
                trace({ ev: 'subagent-compact', sessionId: targetId, parentSessionId: callerId, name: row.name ?? null, outcome: 'empty', intentChars: intent.length })
                return { agent: displayName, outcome: 'empty', ...usage }
              }
              recordEvent(targetId, { kind: 'compacted', phase: 'compacted', turn: currentTurnOf(state), ts: Date.now() })
              scheduleWarmup(target, 'subagent-compact')
              const shadowed = Array.isArray(result?.shadowedSeqs) ? result.shadowedSeqs.length : 0
              trace({
                ev: 'subagent-compact', sessionId: targetId, parentSessionId: callerId, name: row.name ?? null,
                outcome: 'compacted', shadowed, tokens: result?.shadowedTokenCount ?? null, intentChars: intent.length,
                usedBefore: snapshot?.totalTokens ?? null, usedAfter: after?.totalTokens ?? null,
              })
              return {
                agent: displayName,
                outcome: 'compacted',
                shadowed,
                tokens: result?.shadowedTokenCount ?? null,
                occupancy: after?.occupancy ?? usage.occupancy,
                usedTokens: after?.totalTokens ?? usage.usedTokens,
                contextWindow: after?.contextWindow ?? usage.contextWindow,
                remainingTokens: after?.remaining ?? usage.remainingTokens,
              }
            } catch (error) {
              const message = String(error?.message ?? error)
              // 忙碌/释放中/失败：转为排队（不丢弃主模型写的意图），由子代理的下一个 pre-step 执行。
              row.pending = { text: intent, at: Date.now(), attempts: 0, armed: false, reason: 'busy' }
              state.guideIntent = undefined
              trace({ ev: 'subagent-compact', sessionId: targetId, parentSessionId: callerId, name: row.name ?? null, outcome: 'queued', why: message, intentChars: intent.length })
              return { agent: displayName, outcome: 'queued', reason: 'busy', ...usage }
            }
          }
          // 不常驻（已释放）或回合中：排队意图，子代理下一个 pre-step 消费。
          // 已释放是主模型「读完返回结果后再压缩」的常态：DSH 在发 subagent/end 前已释放 agent。
          const reason = target === undefined ? 'released' : 'running'
          row.pending = { text: intent, at: Date.now(), attempts: 0, armed: false, reason }
          trace({ ev: 'subagent-compact', sessionId: targetId, parentSessionId: callerId, name: row.name ?? null, outcome: 'queued', why: reason, intentChars: intent.length })
          return { agent: displayName, outcome: 'queued', reason, ...usage }
        } catch (error) {
          try { trace({ ev: 'subagent-compact-fail', err: error?.message ?? String(error) }) } catch { /* 忽略 */ }
          return fail(String(error?.message ?? error))
        }
      },
    }
  }

  /**
   * 对账工具可见性：只在「压缩意图注入」开启时、注册进调用 agent 自己的作用域
   * （agent.ctx.tools）——工具只在该 agent 可见，子代理看不到（它们的作用域是另一个）。
   * 关闭或 agent 释放时撤销。与 syncContextTool 同一套注销管理。
   */
  const subagentCompactTools = new Map()
  function syncSubagentCompactTool(agent) {
    if (agent === undefined || agent === null) return
    try {
      const sid = safeSessionId(agent)
      // 子代理自己不装这个工具：它是被管理者，无权决定自己的压缩；「谁是被管理者」
      // 以会话头为准（origin==='subagent'），登记表只是补充。子代理若自己又带了子代理，
      // 它是那些子代理的父——但它仍是本树的管理对象，保持不装，由根代理统一管理。
      if (sid !== '' && subagentRegistry.has(sid)) return
      if (agent?.session?.header?.origin === 'subagent') return
      const wanted = guidedCompactionOn(configRef) && subagentCompactToolOn(configRef) && subagentsService() !== undefined
      const current = subagentCompactTools.get(agent)
      if (wanted && current === undefined) {
        const tools = agent?.ctx?.tools
        if (tools === undefined || typeof tools.register !== 'function') {
          trace({ ev: 'subagent-tool-skip', sessionId: sid || null, why: 'agent-scope-tools-unavailable' })
          return
        }
        let dispose
        try {
          dispose = tools.register(buildSubagentCompactTool())
        } catch (error) {
          trace({ ev: 'subagent-tool-error', sessionId: sid || null, stage: 'register', err: error?.message ?? String(error) })
          return
        }
        let disposed = false
        const disposeOnce = () => {
          if (disposed) return
          disposed = true
          try { if (typeof dispose === 'function') dispose() } catch { /* 已由 agent 作用域回收 */ }
          if (subagentCompactTools.get(agent) === disposeOnce) subagentCompactTools.delete(agent)
        }
        subagentCompactTools.set(agent, disposeOnce)
        try {
          if (typeof ctx.effect === 'function') ctx.effect(() => disposeOnce, 'refuse-compaction: subagent compact tool')
        } catch { /* 效果登记失败时仍由 agent 作用域回收 */ }
        trace({ ev: 'subagent-tool-registered', sessionId: sid || null })
      } else if (!wanted && current !== undefined) {
        current()
        trace({ ev: 'subagent-tool-unregistered', sessionId: sid || null })
      }
    } catch (error) {
      trace({ ev: 'subagent-tool-error', sessionId: safeSessionId(agent) || null, err: error?.message ?? String(error) })
    }
  }

  /**
   * 子代理回合中/冷会话的排队意图：在该子代理的下一个 pre-step 执行回合内压缩。
   * 范围 = 可压历史里保留最近 KEEP_STEPS 个步节点原文（assistant/tool 节点），只压更早的；
   * 候选切点来自 selectOverflowCandidates（已保证 tool-call/result 配对平衡）。
   * 意图经 engine.summarize 包装注入（state.guideIntent），成功后由 settleGuide 清除。
   * 失败保留意图重试一次，再失败丢弃并 trace。绝不向调用方抛错。
   */
  async function runQueuedSubagentCompaction(agent, pending, signal) {
    const sid = safeSessionId(agent)
    const state = stateOf(sid)
    const row = subagentRegistry.get(sid)
    if (row === undefined || row.pending !== pending) return
    // 总开关或「子代理压缩工具」子开关关闭 → 工具失效，已排队的意图也不再执行（丢弃）。
    if (!guidedCompactionOn(configRef) || !subagentCompactToolOn(configRef)) {
      row.pending = undefined
      trace({ ev: 'subagent-compact', sessionId: sid, outcome: 'dropped', why: guidedCompactionOn(configRef) ? 'tool-disabled' : 'guided-disabled' })
      return
    }
    if (pending.attempts >= SUBAGENT_COMPACT_MAX_RETRIES + 1) {
      row.pending = undefined
      trace({ ev: 'subagent-compact', sessionId: sid, outcome: 'dropped', why: 'too-many-attempts' })
      return
    }
    if (Date.now() - pending.at > SUBAGENT_COMPACT_TTL_MS) {
      row.pending = undefined
      trace({ ev: 'subagent-compact', sessionId: sid, outcome: 'dropped', why: 'expired' })
      return
    }
    pending.attempts += 1
    pending.armed = true // 本轮正在执行：防止 end 事件与 pre-step 同时触发两次
    state.guideIntent = { text: pending.text, at: pending.at, turn: currentTurnOf(state), from: 'subagent-tool' }
    const engine = serviceFor(agent)
    try {
      if (engine === undefined || typeof engine.compactNow !== 'function' || typeof engine.compactRegion !== 'function') {
        throw new Error('engine-unavailable')
      }
      const session = agent.session
      let result
      let via
      if (agent.status === 'idle') {
        // 空闲（回合之间）：公开手动 API，整段可压历史。
        via = 'compactNow'
        result = await engine.compactNow(agent, signal ?? AbortSignal.timeout(COMPACT_NOW_TIMEOUT_MS))
      } else {
        // 回合中：回合内压缩（owner='current-turn'），保留最近若干步原文。
        via = 'compactRegion'
        const balance = surfaceBalance(session)
        if (balance === null) throw new Error('surface-unreadable')
        const candidates = selectOverflowCandidates(session)
        if (candidates === null) throw new Error('no-range')
        const keepFrom = balance.nodes.findLast(seq => {
          const event = session.eventAt(seq)
          return (event?.type === 'assistant/message' || event?.type === 'tool/result')
            && Number.isFinite(event?.data?.step)
        })
        // 找最近 KEEP_STEPS 个不同 (turn, step) 的最早那个步的首个节点索引。
        // step 号在每个回合内从 1 重新计数，所以必须用 (turn, step) 作键。
        const steps = new Map()
        for (let index = balance.nodes.length - 1; index >= candidates.firstIdx; index -= 1) {
          const event = session.eventAt(balance.nodes[index])
          const turn = event?.data?.turn
          const step = event?.data?.step
          if (!Number.isFinite(step) || !Number.isFinite(turn)) continue
          if (event?.type !== 'assistant/message' && event?.type !== 'tool/result') continue
          const key = `${turn}:${step}`
          if (!steps.has(key)) steps.set(key, index)
          if (steps.size >= SUBAGENT_COMPACT_KEEP_STEPS) break
        }
        // 历史不足 KEEP_STEPS 步：保留能找到的最后 1 步（至少不压掉手头这一步）；一步都没有 → 不压。
        if (steps.size === 0) throw new Error('too-few-steps')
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
        if (cut === undefined || cut.c <= candidates.firstIdx) throw new Error('no-range')
        result = await engine.compactRegion(balance.nodes[candidates.firstIdx], balance.nodes[cut.c - 1], agent, signal ?? new AbortController().signal)
      }
      if (state.guideIntent?.from === 'subagent-tool') state.guideIntent = undefined
      const after = await subagentSnapshotOf(session)
      row.pending = undefined
      if (after !== null) row.lastReading = { ...after, at: Date.now() }
      if (result === null || result === undefined) {
        trace({ ev: 'subagent-compact', sessionId: sid, outcome: 'empty', via, intentChars: pending.text.length })
        return
      }
      // 本回合余下的步骤不再让引擎二次自动压缩（justRecovered 语义）；下一回合恢复档位治理。
      state.resumeJustCompactedTurn = currentTurnOf(state)
      recordEvent(sid, { kind: 'compacted', phase: 'compacted', turn: currentTurnOf(state), ts: Date.now() })
      trace({
        ev: 'subagent-compact', sessionId: sid, outcome: 'compacted', via, attempts: pending.attempts,
        shadowed: Array.isArray(result?.shadowedSeqs) ? result.shadowedSeqs.length : 0,
        tokens: result?.shadowedTokenCount ?? null, intentChars: pending.text.length,
        usedAfter: after?.totalTokens ?? null,
      })
      scheduleWarmup(agent, 'subagent-compact')
    } catch (error) {
      pending.armed = false
      if (state.guideIntent?.from === 'subagent-tool') state.guideIntent = undefined
      if (pending.attempts >= SUBAGENT_COMPACT_MAX_RETRIES + 1) row.pending = undefined
      trace({ ev: 'subagent-compact-fail', sessionId: sid, attempts: pending.attempts, dropped: row.pending === undefined, err: error?.message ?? String(error) })
    }
  }
  /* ------------------------------------------------------------------------ */
  /* 最终防线（实验）：思考中 / 工具结果返回后 → 每段超限只插入一次自定义提醒           */
  /* ------------------------------------------------------------------------ */

  /** agent → { fired, pending, messageId, seeded, attempt, busy, rerun }。 */
  const finalDefenseStates = new WeakMap()

  /**
   * 子代理触发最终防线 → 叫醒父代理（steer：父在回合里则下一步看到，空闲则开新回合）。
   * 只有登记过的子代理才通知；普通会话的最终防线保持原样（不惊动任何人）。
   * 返回是否投递成功，仅用于 trace。
   */
  function notifyParentOnFinalDefense(childAgent, reading) {
    try {
      const sid = safeSessionId(childAgent)
      if (sid === '') return false
      const row = subagentRegistry.get(sid)
      const parentSessionId = row?.parentSessionId ?? String(childAgent?.session?.header?.parentSession ?? '')
      if (parentSessionId === '' || row === undefined && childAgent?.session?.header?.origin !== 'subagent') return false
      const parentAgent = liveAgentOf(parentSessionId)
      if (parentAgent === undefined) return false
      const name = row?.name ?? sid
      const text = `Subagent ${name} hit the final-defense threshold: only ${reading.remaining} tokens of context remain `
        + `(${reading.used} / ${reading.window}; threshold ${reading.threshold}). It has been told to wrap up. `
        + `If it will receive more work, use ${SUBAGENT_COMPACT_TOOL} now with a retention intent; the compaction runs `
        + `at its next step boundary.`
      const delivered = notifyParentOfSubagent(parentAgent, text, `子代理 ${name} 触发最终防线（剩余 ${reading.remaining} token）`, true)
      trace({
        ev: 'subagent-defense-notice', sessionId: sid, parentSessionId, delivered,
        remaining: reading.remaining, trigger: reading.trigger,
      })
      return delivered
    } catch (error) {
      try { trace({ ev: 'subagent-defense-notice-error', err: error?.message ?? String(error) }) } catch { /* 忽略 */ }
      return false
    }
  }

  function eventIsFinalDefenseNotice(event) {
    const data = event?.data
    if (event?.type !== 'user/message' || data === undefined || data === null) return false
    return data?.source?.kind === FINAL_DEFENSE_SOURCE_KIND || data?.message?.source?.kind === FINAL_DEFENSE_SOURCE_KIND
  }

  /**
   * 当前会话表面上是否已有最终防线提醒。被压缩 shadow 掉的旧提醒不在表面上：
   * 那次越线已随压缩结束，下一次越线可以再次触发；插件重载 / 会话恢复时表面里
   * 仍有提醒 → 不重复触发同一段越线。
   */
  function hasFinalDefenseNotice(session) {
    try {
      if (typeof session?.deriveMessages === 'function') {
        const messages = session.deriveMessages()
        if (Array.isArray(messages) && messages.some(m => m?.source?.kind === FINAL_DEFENSE_SOURCE_KIND)) return true
      }
      const nodes = session?.surface?.nodes
      if (Array.isArray(nodes) && typeof session?.eventAt === 'function') {
        for (const seq of nodes) if (eventIsFinalDefenseNotice(session.eventAt(seq))) return true
      }
    } catch { /* 读不到日志 → 不阻断本次运行时的内存去重 */ }
    return false
  }

  /** 首次见到该 agent 时从会话表面 / 收件箱恢复“已触发/待送达”状态（插件重载、会话恢复都不重复）。 */
  function finalDefenseStateFor(agent) {
    let st = finalDefenseStates.get(agent)
    if (st === undefined) {
      st = { fired: false, pending: false, messageId: null, seeded: false, attempt: null, busy: null, rerun: null }
      finalDefenseStates.set(agent, st)
    }
    if (!st.seeded) {
      st.seeded = true
      try {
        if (hasFinalDefenseNotice(agent?.session)) st.fired = true
        else {
          for (const queue of [agent?.inbox?.nextStep, agent?.inbox?.nextTurn]) {
            if (!Array.isArray(queue)) continue
            const pending = queue.find(m => m?.source?.kind === FINAL_DEFENSE_SOURCE_KIND)
            if (pending !== undefined) {
              st.fired = true
              st.pending = true
              st.messageId = pending.id
              break
            }
          }
        }
      } catch { /* 忽略 */ }
    }
    return st
  }

  let finalDefenseCounter = 0
  function buildFinalDefenseMessage(text, remaining, trigger) {
    finalDefenseCounter += 1
    return {
      id: 'refuse-compaction-final-defense-' + Date.now().toString(36) + '-' + finalDefenseCounter,
      role: 'user',
      content: [{ type: 'text', text }],
      source: {
        kind: FINAL_DEFENSE_SOURCE_KIND,
        form: 'notice',
        summary: '最终防线已触发（剩余 ' + String(remaining) + ' token，' + trigger + '）',
      },
    }
  }

  /** 同步取当前请求的上下文窗口（request/context 在请求发出前已落盘）；拿不到返回 undefined。 */
  function finalDefenseWindowNow(agent) {
    try {
      const session = agent?.session
      const cfg = session?.requestHeader?.()?.config
      const rc = session?.requestContext?.()
      if (cfg === undefined || cfg === null || rc === undefined || rc === null) return undefined
      if (rc.provider !== cfg.provider || rc.model !== cfg.model) return undefined
      const window = Number(rc.contextWindow)
      if (Number.isFinite(window) && window > 0) return window
    } catch { /* 忽略 */ }
    return undefined
  }

  /** 本次请求尝试是否仍处于“思考中”：有思考流、尚未出现正文/工具调用、还未结束。 */
  function finalDefenseAttemptThinking(st, attemptId) {
    if (attemptId === null || attemptId === undefined) return true
    const attempt = st.attempt
    return attempt !== null && attempt !== undefined
      && attempt.id === attemptId && attempt.ended !== true
      && attempt.sawReasoning === true && attempt.sawOutput !== true
  }

  function finalDefenseInboxHas(agent, id) {
    try {
      for (const queue of [agent?.inbox?.nextStep, agent?.inbox?.nextTurn]) {
        if (!Array.isArray(queue)) continue
        if (queue.some(m => m?.id === id || m?.source?.kind === FINAL_DEFENSE_SOURCE_KIND)) return true
      }
    } catch { /* 忽略 */ }
    return false
  }

  /**
   * 评估并（满足条件时）插入最终防线消息。能同步取到窗口时完全同步——推理由流帧
   * 同步到达，不会把“正在思考”误判成已经输出正文；拿不到 request/context 时退回
   * async 的 pressureSnapshot 解析窗口。返回 boolean 或 Promise<boolean>。
   */
  function evaluateFinalDefense(agent, trigger, attemptId) {
    try {
      if (!finalDefenseOn(configRef) || !finalDefenseHasThreshold(configRef)) return false
      if (agent === undefined || agent === null) return false
      const st = finalDefenseStateFor(agent)
      const session = agent.session
      if (session === undefined || session === null) return false
      // 待送达提醒被取消 / 从收件箱清掉（比如用户中止）：对账真实状态，别永远卡在 pending。
      if (st.pending === true && st.busy === null && !finalDefenseInboxHas(agent, st.messageId)) {
        const alreadyOnSurface = hasFinalDefenseNotice(session)
        st.pending = false
        st.messageId = null
        if (!alreadyOnSurface) {
          st.fired = false
          trace({ ev: 'final-defense-rearm', sessionId: safeSessionId(agent) || null, reason: 'pending-lost' })
        }
      }
      if (st.pending === true) return false
      const route = routeOf(agent)
      if (!modelAllowedFor(readValue(configRef?.finalDefenseModels), route.provider, route.model)) return false
      if (trigger === 'reasoning' && !finalDefenseAttemptThinking(st, attemptId)) return false

      const applyReading = (window) => {
        try {
          if (!Number.isFinite(window) || window <= 0) return false
          // 异步解析窗口期间流可能已经转入正文/工具调用，或别的触发点已先触发。
          if (!finalDefenseOn(configRef) || !finalDefenseHasThreshold(configRef)) return false
          if (st.pending === true) return false
          if (trigger === 'reasoning' && !finalDefenseAttemptThinking(st, attemptId)) return false
          const meter = ctx.tokenMeter
          if (meter === undefined || typeof meter.measure !== 'function') return false
          const measured = meter.measure(session)
          const used = measured?.totalTokens
          if (!Number.isFinite(used)) return false
          const threshold = finalDefenseThresholdTokens(configRef, window)
          if (threshold === null) return false
          const remaining = window - used
          // 超过阈值期间只触发一次；占用回落到阈值之外（例如压缩成功）→ 武装下一段。
          if (remaining > threshold) {
            if (st.fired === true) {
              st.fired = false
              trace({ ev: 'final-defense-rearm', sessionId: safeSessionId(agent) || null, remaining, threshold })
            }
            return false
          }
          // 同一段越线里已经触发过 → 不重复；继续测量只为判断是否已回落到阈值之外。
          if (st.fired === true) return false
          const text = renderFinalDefenseNote(configRef, {
            remaining,
            used,
            window,
            threshold,
            percent: Math.round(remaining / window * 1000) / 10,
            route: routeLabel(route),
          })
          if (text === '') return false
          const message = buildFinalDefenseMessage(text, remaining, trigger)
          st.fired = true
          st.pending = true
          st.messageId = message.id
          try {
            if (typeof agent.steer === 'function') agent.steer(message)
            else if (typeof agent.inject === 'function') agent.inject(message)
            else throw new Error('agent has no steer/inject')
          } catch (error) {
            st.fired = false
            st.pending = false
            st.messageId = null
            trace({ ev: 'final-defense-error', sessionId: safeSessionId(agent) || null, trigger, stage: 'inject', err: error?.message ?? String(error) })
            return false
          }
          // 模型当前没有在跑的回合（提醒留在队列里，下次唤醒才被领走）：此时如已被
          // 领走/送达，立即对齐为已入档。
          if (!finalDefenseInboxHas(agent, message.id) && hasFinalDefenseNotice(session)) {
            st.pending = false
            st.messageId = null
          }
          trace({
            ev: 'final-defense-fire',
            sessionId: safeSessionId(agent) || null,
            trigger,
            route: routeLabel(route),
            remaining,
            used,
            window,
            threshold,
            messageId: message.id,
            turn: st.attempt?.turn ?? null,
            step: st.attempt?.step ?? null,
          })
          // 子代理触发最终防线 → 通知父代理（「管理者」据此写保留意图并发起特殊压缩）。
          // 此时子代理一定在回合里，父代理的压缩请求会排队到它的下一个步骤边界。
          // 同一段越线只触发一次，所以这条通知也只投一次。
          notifyParentOnFinalDefense(agent, { remaining, used, window, threshold, trigger })
          return true
        } catch (error) {
          trace({ ev: 'final-defense-error', sessionId: safeSessionId(agent) || null, trigger, stage: 'apply', err: error?.message ?? String(error) })
          return false
        }
      }

      const windowNow = finalDefenseWindowNow(agent)
      if (windowNow !== undefined) return applyReading(windowNow)
      return pressureSnapshot(ctx, session).then((snapshot) => {
        if (snapshot === null) return false
        return applyReading(snapshot.contextWindow)
      }, (error) => {
        trace({ ev: 'final-defense-error', sessionId: safeSessionId(agent) || null, trigger, stage: 'measure', err: error?.message ?? String(error) })
        return false
      })
    } catch (error) {
      trace({ ev: 'final-defense-error', sessionId: safeSessionId(agent) || null, trigger, stage: 'evaluate', err: error?.message ?? String(error) })
      return false
    }
  }

  /** 串行化异步评估：同步路径当场完成；只有异步解析窗口时才排队，并保留最后一次触发请求。 */
  function requestFinalDefense(agent, trigger, attemptId) {
    try {
      if (!finalDefenseOn(configRef) || !finalDefenseHasThreshold(configRef)) return
      if (agent === undefined || agent === null) return
      const st = finalDefenseStateFor(agent)
      if (st.busy !== null) {
        st.rerun = { trigger, attemptId: attemptId ?? null }
        return
      }
      let outcome
      try { outcome = evaluateFinalDefense(agent, trigger, attemptId ?? null) }
      catch (error) { outcome = false; trace({ ev: 'final-defense-error', trigger, stage: 'request', err: error?.message ?? String(error) }) }
      if (outcome === true || outcome === false) return
      const promise = Promise.resolve(outcome).then((value) => value === true, (error) => {
        trace({ ev: 'final-defense-error', trigger, stage: 'async', err: error?.message ?? String(error) })
        return false
      })
      st.busy = promise
      void promise.then(() => {
        if (st.busy !== promise) return
        st.busy = null
        const again = st.rerun
        st.rerun = null
        if (again !== null && again !== undefined) requestFinalDefense(agent, again.trigger, again.attemptId)
      })
    } catch (error) {
      trace({ ev: 'final-defense-error', trigger, stage: 'request-outer', err: error?.message ?? String(error) })
    }
  }

  /** 观察思考流：只有「已出现思考、尚未出现正文/工具调用」的本次尝试，才有思考触发资格。 */
  function observeFinalDefenseFrame(agent, frame) {
    try {
      if (!finalDefenseOn(configRef)) return
      if (agent === undefined || agent === null || frame === undefined || frame === null) return
      const st = finalDefenseStateFor(agent)
      const attemptId = frame.attemptId
      if (attemptId === undefined || attemptId === null) return
      let attempt = st.attempt
      if (attempt === null || attempt === undefined || attempt.id !== attemptId) {
        if (frame.type === 'end') return
        attempt = {
          id: attemptId,
          turn: Number.isFinite(frame.turn) ? frame.turn : null,
          step: Number.isFinite(frame.step) ? frame.step : null,
          sawReasoning: false,
          sawOutput: false,
          checked: false,
          ended: false,
        }
        st.attempt = attempt
      }
      if (frame.type === 'end') { attempt.ended = true; return }
      if (frame.type === 'chunk') {
        const chunk = frame.chunk
        const kind = chunk?.type
        if (kind === 'block-start') {
          if (chunk.blockType === 'reasoning') attempt.sawReasoning = true
          else if (chunk.blockType === 'text' || chunk.blockType === 'tool-call') attempt.sawOutput = true
        } else if (kind === 'reasoning-delta') {
          attempt.sawReasoning = true
        } else if (kind === 'text-delta' || kind === 'tool-call-delta') {
          attempt.sawOutput = true
        } else if (kind === 'block-end') {
          const blockType = chunk.block?.type
          if (blockType === 'reasoning') attempt.sawReasoning = true
          else if (blockType === 'text' || blockType === 'tool-call') attempt.sawOutput = true
        } else if (kind === 'finish') {
          return
        }
      }
      if (attempt.sawReasoning === true && attempt.sawOutput !== true && attempt.checked !== true) {
        attempt.checked = true
        requestFinalDefense(agent, 'reasoning', attemptId)
      }
    } catch (error) {
      trace({ ev: 'final-defense-error', where: 'assistant-stream', err: error?.message ?? String(error) })
    }
  }

  /* ------------------------------------------------------------------------ */
  /* 缓存预热原型（实验，默认关闭；只有 /warmup 命令手动触发）                      */
  /* ------------------------------------------------------------------------ */

  /**
   * 最近一次真实请求的选项快照，按 (provider, model) 记。
   * 预热的 prompt 必须与真实请求同源：messages 用 session.deriveMessages()，
   * tools / toolHistory / reasoningEffort 复用这份快照。单独构造一定会漏东西——
   * Qwen 这类模板把 tools 渲染进 prompt 开头，漏一个 tool 前缀就全错。
   */
  const lastRequestOptions = new Map()
  let warmupInFlight = false

  /**
   * 自动预热状态。running 是全局单例（多会话并发时两个预热会抢 slot，比不预热更糟）。
   * key = provider|model|sessionId，version = surface.contentGeneration——任一变化即作废。
   */
  const warmup = {
    running: false,
    promise: null,
    controller: null,
    key: '',
    version: undefined,
    startedAt: 0,
    pendingTimer: null,   // 压缩后等待空闲的定时器
    pendingGen: 0,        // 每次排程递增；pre-step 用它取消待触发
  }

  function warmupKey(provider, model, sessionId) {
    return `${provider}|${model}|${sessionId}`
  }

  /** 排程后、发出前：用户又开始一轮 → 取消（不跟用户抢引擎）。 */
  function cancelPendingWarmup(reason) {
    if (warmup.pendingTimer === null) return false
    clearTimeout(warmup.pendingTimer)
    warmup.pendingTimer = null
    warmup.pendingGen += 1
    trace({ ev: 'warmup-skip', stage: 'idle-cancel', reason })
    return true
  }

  /** 会话/模型/历史任一变化，掐掉正在跑的预热（KV 作废，留着也没用）。 */
  function abortRunningWarmup(reason) {
    if (!warmup.running) return false
    try { warmup.controller?.abort() } catch { /* 忽略 */ }
    trace({ ev: 'warmup-abort', reason })
    return true
  }

  /**
   * 从 `llm/stream` waterfall 记录完整 GenerateOptions——agent/request 的
   * proposed 只有 provider/model/temperature/maxTokens，不含 tools，
   * 用它做预热快照必然漏掉工具声明（Qwen 模板把 tools 渲染进 prompt 开头）。
   * 预热自己发出的那两次流用 warmupInFlight 跳过，避免覆盖真实快照。
   */
  function rememberStreamOptions(options, fromWarmup) {
    try {
      if (fromWarmup === true) return
      // 摘要请求（purpose=compaction）不是正常对话请求：绝不能覆盖预热快照。
      // 真机：原生 /compact 摘要有 138 条 messages、首条是 system，会通过下方
      // 「看起来像 loop-built 真实请求」的检查，把快照的 reasoningEffort 覆盖成
      // undefined（原生摘要当时缺档位）——于是随后的预热按引擎默认 low 渲染，
      // 主对话恢复 high 时缓存又从 token[9] 分叉（23090→23091 的二次 cache=9）。
      if (options?.purpose === 'compaction') return
      const provider = options?.provider
      const model = options?.model
      if (typeof provider !== 'string' || typeof model !== 'string') return
      const messages = options?.messages
      // loop-built 请求：derived history 的第一条是 system 角色；one-shot
      // （标题生成、摘要、各插件的临时调用）只有裸 user 输入。后者绝不能
      // 覆盖快照——否则预热会拿一句「总结标题」当完整历史。
      if (!Array.isArray(messages) || messages.length < 2) return
      const first = messages[0]
      if (first === null || typeof first !== 'object' || first.role !== 'system') return
      lastRequestOptions.set(`${provider}|${model}`, {
        provider,
        model,
        messages: options.messages,
        system: options.system,
        tools: options.tools,
        toolHistory: options.toolHistory,
        reasoningEffort: options.reasoningEffort,
        temperature: options.temperature,
        sessionId: options.sessionId,
        at: Date.now(),
      })
    } catch {
      // 快照失败只影响预热，绝不影响真实请求
    }
  }

  /** 把流式调用完整消费掉：必须自然结束，中途 abort 会让引擎丢掉已 prefill 的 KV。 */
  async function drainStream(stream) {
    let chunks = 0
    for await (const _chunk of stream) chunks += 1
    return chunks
  }

  /**
   * 会话当前的 reasoningEffort：先查本插件记录的 session（noteAgent 见 agent/pre-step），
   * 再尝试宿主的 sessions 服务（按 options.sessionId）。任何失败 → undefined。
   */
  function reasoningEffortForSessionId(sid) {
    if (sid === undefined || sid === null) return undefined
    const key = String(sid)
    if (key === '') return undefined
    const known = reasoningEffortOfSession(sessionAgents.get(key)?.session)
    if (known !== undefined) return known
    try {
      const sessions = typeof ctx.get === 'function' ? ctx.get('sessions') : undefined
      const session = sessions !== undefined && sessions !== null && typeof sessions.get === 'function'
        ? sessions.get(key)
        : undefined
      return reasoningEffortOfSession(session)
    } catch {
      return undefined
    }
  }

  /**
   * 方案 A（0.4.12）：原位补齐原生摘要请求缺失的 reasoningEffort。
   * DSH 0.3.0-rc.4 的 compaction-basic.summarizeWithLlm 构造 options 时不带
   * reasoningEffort；本地 Basalt/Qwen4 把档位写进系统提示词首句（主对话 high →
   * 'Reasoning effort is set to high.'，摘要缺字段 → 引擎默认 low → '...low.'），
   * 从 token[9] 起整个前缀 KV 失效（23088→23089：cache 288121→9，重读 288963）。
   * 这里在 llm/stream waterfall 进入 adapter 前，对 purpose='compaction' 且未显式带
   * reasoningEffort 的请求，从会话请求头补上同一个档位。Cordis 的 next() 不接受新参数，
   * 只能原地改 options；summarizeWithLlm 的 options 是普通可变对象。
   */
  function alignCompactionReasoningEffort(options) {
    try {
      if (options === null || typeof options !== 'object') return
      if (options.purpose !== 'compaction') return
      if (options.reasoningEffort !== undefined) return
      if (Object.isFrozen(options) || !Object.isExtensible(options)) return
      const effort = reasoningEffortForSessionId(options.sessionId)
      if (effort === undefined) {
        trace({ ev: 'compaction-effort-missing', sessionId: options.sessionId ?? null, provider: options.provider ?? null, model: options.model ?? null })
        return
      }
      options.reasoningEffort = effort
      trace({ ev: 'compaction-effort-align', sessionId: options.sessionId ?? null, provider: options.provider ?? null, model: options.model ?? null, reasoningEffort: effort })
    } catch (error) {
      trace({ ev: 'compaction-effort-align-error', err: String(error?.message ?? error) })
    }
  }

  /**
   * 冷跑 + 立刻热跑同一份请求。
   * 两遍耗时之差就是「前缀是否真的被复用」的直接证据——不需要另外抓包。
   */
  async function warmupOnce(agent, signal) {
    if (readValue(configRef?.warmup) !== true) return { ok: false, why: 'off' }
    const session = agent?.session
    if (session === undefined || session === null) return { ok: false, why: 'no-session' }
    const selection = typeof agent?.model?.current === 'function' ? agent.model.current() : undefined
    const provider = selection?.provider ?? agent?.options?.provider
    const model = selection?.model ?? agent?.options?.model
    if (typeof provider !== 'string' || typeof model !== 'string') return { ok: false, why: 'no-route' }
    const cached = lastRequestOptions.get(`${provider}|${model}`)
    if (cached === undefined) return { ok: false, why: 'no-request-snapshot' }
    if (!Array.isArray(cached.messages) || cached.messages.length === 0) return { ok: false, why: 'empty-history' }
    if (typeof ctx?.llm?.stream !== 'function') return { ok: false, why: 'no-llm' }

    // 直接复刻上一轮的完整请求（messages/tools/toolHistory/system 全在里面），
    // 只改 maxTokens —— 上一轮的 messages 正是下一轮请求的严格前缀。
    // reasoningEffort 以会话当前请求头为准（防快照缺/旧；读取失败回退快照）。
    const sessionEffort = reasoningEffortOfSession(session)
    const options = {
      ...cached,
      ...(sessionEffort === undefined ? {} : { reasoningEffort: sessionEffort }),
      maxTokens: 1,
      signal,
    }
    delete options.at

    warmupInFlight = true
    let coldMs = 0
    let hotMs = 0
    let coldChunks = 0
    let hotChunks = 0
    try {
      const coldStart = Date.now()
      coldChunks = await drainStream(ctx.llm.stream(options))
      coldMs = Date.now() - coldStart
      const hotStart = Date.now()
      hotChunks = await drainStream(ctx.llm.stream(options))
      hotMs = Date.now() - hotStart
    } finally {
      warmupInFlight = false
    }
    return {
      ok: true,
      coldMs, hotMs, coldChunks, hotChunks,
      messages: cached.messages.length,
      tools: Array.isArray(cached.tools) ? cached.tools.length : 0,
      toolHistory: cached.toolHistory !== undefined,
    }
  }

  /**
   * 自动预热：压缩/大范围改写历史后调用。一次性请求，不 cold+hot 自检——
   * 真实场景里「冷」就是下一轮不预热要付的代价，跑完这一次就等于已经替用户付了。
   *
   * 关键修正（相对 PLAN §5.3 伪代码）：messages 必须用 session.deriveMessages()
   * 取**压缩后**的历史，不能用缓存的 cached.messages（那是压缩前的，前缀全错）。
   * cached 只提供 tools / toolHistory / system / reasoningEffort / temperature。
   */
  async function runWarmup(agent, reason) {
    const skip = (why) => {
      trace({ ev: 'warmup-skip', stage: 'run', reason, why })
      return { ok: false, why }
    }
    if (readValue(configRef?.warmup) !== true) return skip('off')
    if (warmup.running) return skip('already-running')
    const session = agent?.session
    if (session === undefined || session === null) return skip('no-session')
    const sid = String(session.id ?? '')
    if (sid === '') return skip('no-session-id')

    const selection = typeof agent?.model?.current === 'function' ? agent.model.current() : undefined
    const provider = selection?.provider ?? agent?.options?.provider
    const model = selection?.model ?? agent?.options?.model
    if (typeof provider !== 'string' || typeof model !== 'string') return skip('no-route')
    if (!modelAllowedFor(readValue(configRef?.warmupModels), provider, model)) return skip('model-gate')
    const cached = lastRequestOptions.get(`${provider}|${model}`)
    if (cached === undefined) return skip('no-snapshot')

    // 压缩后的当前历史（含 system 头部）——这才是下一轮真实请求的严格前缀。
    let messages
    try {
      messages = typeof session.deriveMessages === 'function' ? session.deriveMessages() : undefined
    } catch {
      messages = undefined
    }
    if (!Array.isArray(messages) || messages.length === 0) return skip('no-history')
    if (typeof ctx?.llm?.stream !== 'function') return skip('no-llm')

    // 自适应闸门：上一次同 key 的真实请求如果 messages 很短，这次压缩也没挪多少，
    // 预热省不了什么。用缓存的 messages 长度做粗略估计（0.5s ≈ 700 token）。
    const cachedLength = Array.isArray(cached.messages) ? cached.messages.length : 0
    if (cachedLength > 0 && cachedLength < 3) {
      trace({ ev: 'warmup-skip', stage: 'adaptive', reason: 'tiny-history', messages: cachedLength })
      return { ok: false, why: 'tiny-history' }
    }

    const key = warmupKey(provider, model, sid)
    const version = session?.surface?.contentGeneration
    warmup.running = true
    warmup.key = key
    warmup.version = version
    warmup.startedAt = Date.now()
    const controller = new AbortController()
    warmup.controller = controller

    // reasoningEffort 以会话当前请求头为准（方案 B）：快照可能来自旧请求；
    // 以请求头为准也与下一轮真实主对话一致，避免档位不同的首句系统提示词。
    const sessionEffort = reasoningEffortOfSession(session)
    const options = {
      provider,
      model,
      messages,
      system: cached.system,
      tools: cached.tools,
      toolHistory: cached.toolHistory,
      ...(sessionEffort === undefined && cached.reasoningEffort === undefined ? {} : { reasoningEffort: sessionEffort ?? cached.reasoningEffort }),
      temperature: cached.temperature,
      sessionId: sid,
      maxTokens: 1,
      signal: controller.signal,
    }

    warmup.promise = (async () => {
      warmupInFlight = true
      const t0 = Date.now()
      try {
        const chunks = await drainStream(ctx.llm.stream(options))
        trace({
          ev: 'warmup-done',
          reason,
          ms: Date.now() - t0,
          chunks,
          messages: messages.length,
          tools: Array.isArray(cached.tools) ? cached.tools.length : 0,
          toolHistory: cached.toolHistory !== undefined,
        })
        return { ok: true, ms: Date.now() - t0, chunks }
      } catch (error) {
        trace({ ev: 'warmup-abort', reason: error?.message ?? String(error) })
        return { ok: false, why: 'error', error: String(error?.message ?? error) }
      } finally {
        warmupInFlight = false
        warmup.running = false
        warmup.promise = null
        warmup.controller = null
      }
    })()
    return warmup.promise
  }

  /** 压缩事件 → 延迟一点确认空闲，再发预热。延迟窗口内用户开新轮就取消。 */
  function scheduleWarmup(agent, reason) {
    if (readValue(configRef?.warmup) !== true) return
    const routed = routeOf(agent)
    if (!modelAllowedFor(readValue(configRef?.warmupModels), routed.provider, routed.model)) {
      trace({ ev: 'warmup-skip', stage: 'trigger', reason, why: 'model-gate', route: routeLabel(routed) || null })
      return
    }
    cancelPendingWarmup('rescheduled')
    const gen = warmup.pendingGen
    const delay = warmupIdleMsOf(configRef)
    warmup.pendingTimer = setTimeout(() => {
      warmup.pendingTimer = null
      if (gen !== warmup.pendingGen) return
      void runWarmup(agent, reason)
    }, delay)
    trace({ ev: 'warmup-scheduled', reason, delay })
  }

  /**
   * DSH 层排队：预热在跑且属于本 agent 时，等它完成再放行。
   * - 超时只放行、不 abort（保住已填充的 KV；abort 会让引擎全丢）；
   * - 用户点停止（signal abort）→ 掐预热 + 立即放行；
   * - 预热期间历史版本变了 → 掐掉，不必再等。
   */
  async function holdForWarmup(agent, signal) {
    if (!warmup.running || warmup.promise === null) return
    const session = agent?.session
    const sid = String(session?.id ?? '')
    const selection = typeof agent?.model?.current === 'function' ? agent.model.current() : undefined
    const provider = selection?.provider ?? agent?.options?.provider
    const model = selection?.model ?? agent?.options?.model
    if (typeof provider !== 'string' || typeof model !== 'string' || sid === '') return
    if (warmup.key !== warmupKey(provider, model, sid)) {
      // 另一个会话/模型要跑 → 旧预热只会占着 slot 拖慢它，掐掉
      abortRunningWarmup('key-mismatch')
      return
    }

    const version = session?.surface?.contentGeneration
    if (version !== undefined && warmup.version !== undefined && version !== warmup.version) {
      abortRunningWarmup('history-version-changed')
      return
    }

    const waitedAt = Date.now()
    const maxMs = warmupAwaitMaxMsOf(configRef)
    let timer = null
    let onAbort = null
    let reason = 'done'
    try {
      await Promise.race([
        warmup.promise.then(() => { reason = 'done' }),
        new Promise(resolve => {
          timer = setTimeout(() => { reason = 'timeout'; resolve(undefined) }, maxMs)
        }),
        new Promise(resolve => {
          if (signal?.aborted === true) { reason = 'aborted'; resolve(undefined); return }
          onAbort = () => {
            reason = 'aborted'
            abortRunningWarmup('user-stop')
            resolve(undefined)
          }
          signal?.addEventListener?.('abort', onAbort, { once: true })
        }),
      ])
    } finally {
      if (timer !== null) clearTimeout(timer)
      if (onAbort !== null) signal?.removeEventListener?.('abort', onAbort)
    }
    const waitedMs = Date.now() - waitedAt
    if (reason === 'done') trace({ ev: 'warmup-hold', reason, waitedMs })
    else trace({ ev: reason === 'timeout' ? 'warmup-timeout' : 'warmup-abort', reason, waitedMs })
  }

  /**
   * `turn/end(max-tokens)` → 自动恢复。异步：先算剩余输出空间，再 followup。
   * 任何异常只 trace，绝不影响会话本身；用户已排队的输入优先（绝不抢话）。
   */
  async function scheduleResume(session, turn) {
    const mode = autoResumeOf(configRef)
    if (mode === 'off') return
    const sid = String(session?.id ?? '')
    if (sid === '') return
    const state = stateOf(sid)
    const attempts = Number.isFinite(state.resume?.attempts) ? state.resume.attempts : 0
    const max = autoResumeMaxOf(configRef)
    if (attempts >= max) {
      trace({ ev: 'resume-exhausted', sessionId: sid, turn, attempts, max })
      recordEvent(sid, { kind: 'resume', phase: 'exhausted', turn, attempt: attempts, max, ts: Date.now() })
      return
    }
    const agent = sessionAgents.get(sid)?.agent
    if (agent === undefined || typeof agent.followup !== 'function') {
      trace({ ev: 'resume-skip', sessionId: sid, turn, reason: 'agent-missing' })
      return
    }
    const queuedNow = () => {
      const inbox = agent.inbox
      if (inbox === undefined) return 0
      return (inbox.nextTurn?.length ?? 0) + (inbox.nextStep?.length ?? 0)
    }
    // 用户（或别的插件）已经排了输入 → 让用户先说话，本轮不自动继续。
    const queued = queuedNow()
    if (queued > 0) {
      trace({ ev: 'resume-skip', sessionId: sid, turn, reason: 'user-pending', queued })
      return
    }

    const snapshot = await pressureSnapshot(ctx, session)
    // 快照是异步的：等待期间用户可能刚发了消息——再确认一次，绝不抢话。
    const queuedAfter = queuedNow()
    if (queuedAfter > 0) {
      trace({ ev: 'resume-skip', sessionId: sid, turn, reason: 'user-pending', queued: queuedAfter })
      return
    }
    const remaining = remainingOutputTokens(snapshot, session)
    const minTail = autoResumeMinTailOf(configRef)
    const compress = mode === 'recover' && remaining !== null && remaining < minTail

    state.resume = { attempts: attempts + 1, turn, compress, at: Date.now() }
    trace({
      ev: 'resume-fire',
      sessionId: sid,
      turn,
      mode,
      attempt: attempts + 1,
      max,
      compress,
      remaining,
      minTail,
    })
    recordEvent(sid, {
      kind: 'resume',
      phase: 'resumed',
      turn,
      compress,
      attempt: attempts + 1,
      max,
      ts: Date.now(),
    })
    try {
      agent.followup(buildResumeMessage())
    } catch (error) {
      state.resume = undefined
      trace({ ev: 'resume-fail', sessionId: sid, turn, err: error?.message ?? String(error) })
    }
  }

  /**
   * 恢复轮的第一个 pre-step：把「被截断回合之前」的历史压成一个摘要，
   * 被截断的那一轮原样留在 surface 上（外层拼接 = surface 顺序本身）。
   * 失败一律降级为「只继续」——绝不因为压缩失败而卡死会话。
   */
  async function runResumeCompaction(agent, turn, signal) {
    const sid = String(agent?.session?.id ?? '')
    const state = stateOf(sid)
    const resume = state.resume
    if (resume === undefined || resume.compress !== true) return
    const brokenTurn = Number(resume.turn)
    resume.compress = false // 只尝试一次，无论成败
    if (!Number.isFinite(brokenTurn) || turn !== brokenTurn + 1) return
    if (signal?.aborted === true) return

    const engine = serviceFor(agent)
    if (engine === undefined || typeof engine.compactRegion !== 'function') {
      trace({ ev: 'resume-compact-skip', sessionId: sid, turn, reason: 'engine-unavailable' })
      return
    }
    const session = agent.session
    let range = null
    try {
      range = selectResumeRange(session, brokenTurn)
    } catch (error) {
      trace({ ev: 'resume-compact-skip', sessionId: sid, turn, reason: 'range-error', err: error?.message ?? String(error) })
      return
    }
    if (range === null) {
      trace({ ev: 'resume-compact-skip', sessionId: sid, turn, reason: 'no-range' })
      return
    }
    let tail = ''
    try {
      tail = collectBrokenTurnTail(session, brokenTurn)
    } catch {
      tail = ''
    }
    const resumeKey = sid !== '' ? sid : engine // sid 键控（同 takeoverSummaries），sid 空回退 engine 键
    resumeSummaries.set(resumeKey, { tail, turn: brokenTurn })
    try {
      const result = await engine.compactRegion(range.start, range.end, agent, signal)
      state.resumeJustCompactedTurn = turn
      trace({
        ev: 'resume-compact',
        sessionId: sid,
        turn,
        brokenTurn,
        start: range.start,
        end: range.end,
        shadowed: result?.shadowedSeqs?.length ?? null,
        tailChars: tail.length,
      })
      recordEvent(sid, {
        kind: 'resumed',
        phase: 'recovered',
        turn,
        shadowed: result?.shadowedSeqs?.length ?? null,
        ts: Date.now(),
      })
    } catch (error) {
      trace({ ev: 'resume-compact-fail', sessionId: sid, turn, brokenTurn, err: error?.message ?? String(error) })
    } finally {
      resumeSummaries.delete(resumeKey)
    }
  }

  /**
   * 回合追踪 + 临时档武装 + 引擎包装 + 截断恢复：pre-step（prepend，先于引擎
   * 自己的 pre-step 监听器运行——同一步内的压缩决策就能命中包装）。turn-stopping
   * 推进到下一回合号，跨回合边界两处一致。
   */
  ctx.on('agent/pre-step', async (payload, next) => {
    try {
      const agent = payload?.agent
      const session = agent?.session
      if (session?.id !== undefined) {
        noteAgent(agent)
        instrument(agent)
        const sid = String(session.id)
        const state = stateOf(sid)
        if (typeof payload.turn === 'number' && payload.turn > 0) state.currentTurn = payload.turn
        syncGlobalTier(config)
        // 子代理仍在回合中：缓存最新压力读数（释放后 subagent/end 已无活 agent 可测）。
        rememberSubagentReading(agent)
        // 主模型 → 子代理：工具可见性对账（仅意图注入开启时、仅父 agent 作用域）。
        syncSubagentCompactTool(agent)
        // 排队的意图压缩：子代理回合中的那一步骤边界（或已释放子代理被唤醒后的首个
        // pre-step）执行回合内 compactRegion，保留最近若干步原文。失败只 trace，绝不挡住 pre-step。
        const queued = subagentRegistry.get(sid)?.pending
        if (queued !== undefined && queued.armed !== true) {
          await runQueuedSubagentCompaction(agent, queued, payload?.signal)
        }
        // 用户真的插话了 → 连续恢复计数归零、待压的恢复取消。
        // 这个返回值同时是「预热空闲窗是否该让位」的唯一判据：只有真的收到
        // 用户新消息才取消预热；恢复轮/工具步的 messages 是恢复来源，不算插话。
        const interrupted = resetResumeOnUserInput(state, payload?.messages)
        // 最终防线：提醒被本步收件箱领走（即将随本步落盘为 user/message）→ 立即
        // 从“待送达”转为“已入档”，消除 claim 到 user/message 之间被再次投递的窗口。
        if (Array.isArray(payload?.messages)) {
          const fd = finalDefenseStates.get(agent)
          if (fd !== undefined && fd.pending === true
            && payload.messages.some(m => m?.source?.kind === FINAL_DEFENSE_SOURCE_KIND)) {
            fd.fired = true
            fd.pending = false
            fd.messageId = null
          }
        }
        // turn>0 才武装：包装安装探针（turn=0 的最小 payload）不得启动临时窗
        if (typeof payload.turn === 'number' && payload.turn > 0 && globalTierOf(config) === 'temporary') {
          ensureTempWindow(state, sid)
        }
        await runResumeCompaction(agent, payload?.turn, payload?.signal)
        // 只有真实用户插话才取消待触发的预热（不跟用户抢引擎）。
        // 恢复压缩发生在 runResumeCompaction 内部，它自己会 scheduleWarmup；
        // 这里若无差别 cancel 就会把刚排的程立刻取消掉（v0.2.19 bug）。
        if (interrupted) cancelPendingWarmup('user-input')
        // 上下文感知：每轮首个 pre-step 算一次余量提示（阈值与仪表同式，冻结一回合）；
        // 工具按当前路由对账（命中才在该 agent 作用域可见）。失败静默，不影响主流程。
        await updateContextAware(agent, payload)
        syncContextTool(agent, routeOf(agent, payload?.modelSelection))
        // 已经在跑的预热 → 等它完成（上限 warmupAwaitMaxMs，超时只放行）。
        await holdForWarmup(agent, payload?.signal)
      }
    } catch (error) {
      try { trace({ ev: 'listener-error', where: 'pre-step', err: error?.message ?? String(error) }) } catch { /* 忽略 */ }
    }
    return next?.()
  }, { prepend: true })

  /**
   * 输出预算守门（A）：waterfall 里等所有路由监听器选完配置，再把 maxTokens
   * 压进当前窗口的剩余空间。不改 provider/model/reasoningEffort，因此不会
   * 触发 `agent/request` 的替换约束。
   */
  ctx.on('agent/request', async (payload, next) => {
    const proposed = await next()
    return clampOutputBudget(payload?.agent, proposed)
  })

  // 从 llm/stream 取完整请求（含 tools/messages）作为预热快照。
  // 唯一例外（方案 A，0.4.12）：purpose='compaction' 且缺失 reasoningEffort 的请求
  // 原位补齐会话档位（否则本地 Qwen4 模板把首句 system 改写成默认 low → 全前缀失效）；
  // 其余请求只读透传，不改写、不延迟、不改任何行为。
  ctx.on('llm/stream', async function* (options, next) {
    alignCompactionReasoningEffort(options)
    rememberStreamOptions(options, warmupInFlight)
    yield* next()
  })

  // 最终防线：观察思考流（只读，不改写、不延迟）。只有该次模型响应已开始思考且
  // 尚未输出正文 / 调用工具时才会触发；正文或工具调用之后一律不在这里触发。
  ctx.on('agent/assistant-stream', (payload) => {
    try {
      observeFinalDefenseFrame(payload?.agent, payload?.frame)
    } catch (error) {
      try { trace({ ev: 'final-defense-error', where: 'assistant-stream-listener', err: error?.message ?? String(error) }) } catch { /* 忽略 */ }
    }
    return undefined
  })

  // 新 agent：若当前路由已命中，立刻把查询工具挂进它的 agent 作用域——早于
  // 第一个 pre-step 的 ToolStep.capture，第一步模型就能看到该工具。
  ctx.on('agent/created', (payload) => {
    try {
      const agent = payload?.agent
      if (agent === undefined || agent === null) return undefined
      noteAgent(agent)
      syncContextTool(agent, routeOf(agent))
      // 意图压缩工具：新 agent 若是某个子代理（header.origin==='subagent'）→ 登记名称；
      // 否则（普通会话，可能是父）→ 对账工具可见性，第一步模型就能看到。
      try {
        if (agent?.session?.header?.origin === 'subagent') {
          const sid = safeSessionId(agent)
          const service = subagentsService()
          if (service !== undefined && sid !== '') {
            const names = service.namesOf(agent)
            const row = subagentRegistry.get(sid) ?? { sessionId: sid, at: Date.now() }
            row.name = names.self
            row.parentSessionId = String(agent.session.header.parentSession ?? row.parentSessionId ?? '')
            row.status = 'running'
            subagentRegistry.set(sid, row)
          }
        } else {
          syncSubagentCompactTool(agent)
        }
      } catch { /* 名称解析失败不影响其它功能 */ }
    } catch (error) {
      try { trace({ ev: 'listener-error', where: 'agent/created', err: error?.message ?? String(error) }) } catch { /* 忽略 */ }
    }
    return undefined
  })

  // agent 释放：清掉我们持有的短命引用（工具注册本身已随 agent.ctx 回卷）。
  ctx.on('agent/disposed', (payload) => {
    try {
      const agent = payload?.agent
      if (agent === undefined || agent === null) return
      contextNotes.delete(agent)
      contextTools.delete(agent)
      subagentCompactTools.delete(agent)
      // 已释放的 agent 不再是「活的」：子代理读数/工具不得再解析到它（已释放 = 冷会话）。
      const sid = safeSessionId(agent)
      if (sid !== '' && sessionAgents.get(sid)?.agent === agent) sessionAgents.delete(sid)
      // 登记表保留（名称与父会话 id 仍需要，冷会话恢复后继续用），只标记状态。
      const row = sid === '' ? undefined : subagentRegistry.get(sid)
      if (row !== undefined) { row.status = 'released'; row.releasedAt = Date.now() }
    } catch { /* 忽略 */ }
  })

  /**
   * 截断检测：turn/end 的 reason 里只有 max-tokens 是「输出上限」；
   * aborted（用户停止）与 error 一律不碰。
   */
  ctx.on('session/event', (session, event) => {
    try {
      // 最终防线：工具结果已进入会话表面 → 此刻评估剩余空间（调用工具时不触发，
      // 结果返回时触发）。提醒通过 agent.steer 进入下一步，与下一轮一起送达模型。
      if (event?.type === 'tool/result') {
        if (finalDefenseOn(configRef) && finalDefenseHasThreshold(configRef)) {
          const sidForDefense = String(session?.id ?? '')
          const defenseAgent = sidForDefense === '' ? undefined : sessionAgents.get(sidForDefense)?.agent
          if (defenseAgent !== undefined) {
            // session/event 是同步 append 通知：此刻 session 正在发布、不能再次 append
            // （agent.steer 会写 agent/inbox/spliced）。推迟到本轮微任务，append 已完成
            // 且循环进入下一步 pre-step 之前评估并投递。
            queueMicrotask(() => {
              try { requestFinalDefense(defenseAgent, 'tool-result', null) } catch (error) {
                try { trace({ ev: 'final-defense-error', trigger: 'tool-result', stage: 'microtask', err: error?.message ?? String(error) }) } catch { /* 忽略 */ }
              }
            })
          }
        }
        return undefined
      }
      // 最终防线：提醒被某一步接纳并落盘（user/message）→ 从“待送达”转为“已入档”。
      if (event?.type === 'user/message') {
        const data = event?.data ?? {}
        const notice = data?.source?.kind === FINAL_DEFENSE_SOURCE_KIND || data?.message?.source?.kind === FINAL_DEFENSE_SOURCE_KIND
        if (notice) {
          const noticeSid = String(session?.id ?? '')
          const noticeAgent = noticeSid === '' ? undefined : sessionAgents.get(noticeSid)?.agent
          const fd = noticeAgent === undefined ? undefined : finalDefenseStates.get(noticeAgent)
          if (fd !== undefined) { fd.fired = true; fd.pending = false; fd.messageId = null }
        }
        return undefined
      }
      // 路由变化（模型选择/请求头落地）→ 立即重对账工具的可见性。pre-step 捕获
      // 工具声明在前，所以新挂上的工具从下一步开始出现在请求里。
      if (event?.type === 'model/selection' || event?.type === 'request/header') {
        const routedSid = String(session?.id ?? '')
        const routedAgent = sessionAgents.get(routedSid)?.agent
        if (routedAgent !== undefined) syncContextTool(routedAgent, routeOf(routedAgent))
        return undefined
      }
      // 自动预热：compaction/end 在 commitCompactionBody 之后 append，此时
      // surface 已替换 —— deriveMessages() 拿到的是压缩后的历史。
      // 失败时也会发 end（带 error），那种情况绝不预热。
      if (event?.type === 'compaction/end' && event?.data?.error === undefined) {
        const sid = String(session?.id ?? '')
        // 任意路径的压缩成功落地：先前待处理的拦截询问条已被真实压缩取代，退役旧事件。
        retirePromptEvent(sid, 'compaction-end')
        const agent = sessionAgents.get(sid)?.agent
        if (agent !== undefined) {
          // 正在跑的预热用的是旧历史，掐掉（版本已变）
          if (warmup.version !== undefined && session?.surface?.contentGeneration !== warmup.version) {
            abortRunningWarmup('history-version-changed')
          }
          scheduleWarmup(agent, 'compaction/end')
        } else {
          trace({ ev: 'warmup-skip', stage: 'trigger', reason: 'no-agent', sessionId: sid })
        }
        return undefined
      }
      if (event?.type !== 'turn/end') return undefined
      if (event?.data?.reason?.kind !== 'max-tokens') return undefined
      const turn = Number(event?.data?.turn)
      if (!Number.isFinite(turn)) return undefined
      return scheduleResume(session, turn)
    } catch (error) {
      try { trace({ ev: 'listener-error', where: 'session/event', err: error?.message ?? String(error) }) } catch { /* 忽略 */ }
      return undefined
    }
  })

  // serial 分发：返回非 undefined 会 bail 中断后续监听器——显式返回 undefined。
  ctx.on('agent/turn-stopping', (payload) => {
    try {
      const agent = payload?.agent
      const session = agent?.session
      if (session?.id !== undefined) {
        noteAgent(agent)
        const sid = String(session.id)
        const state = stateOf(sid)
        if (typeof payload.turn === 'number' && payload.turn > 0) state.currentTurn = payload.turn + 1
        // 子代理本轮结束前的最后读数（此刻 agent 仍存活）：DSH 随后先释放 agent 再发
        // subagent/end，所以这里缓存供释放后的上报使用。
        const reading = rememberSubagentReading(agent)
        if (reading !== null) {
          trace({
            ev: 'subagent-reading', sessionId: sid, turn: payload?.turn ?? null,
            used: reading.totalTokens, window: reading.contextWindow, occupancy: reading.occupancy,
            remaining: reading.remaining,
          })
        }
      }
    } catch (error) {
      try { trace({ ev: 'listener-error', where: 'turn-stopping', err: error?.message ?? String(error) }) } catch { /* 忽略 */ }
    }
    return undefined
  })

  // 提示条数据通道 + 按钮动作路由（与 exa-distill 状态行同款：内存 + HTTP，
  // 不写任何会话日志事件——unknown 非 ignorable 事件会被恢复校验器拒绝）。
  try {
    ctx.inject(['webServer'], (serviceCtx) => {
      const webServer = serviceCtx.webServer
      if (webServer === undefined || typeof webServer.register !== 'function') return
      serviceCtx.effect(() => {
        webServer.register({ kind: 'exact', path: '/refuse-compaction/state.json', handler: guarded(stateHandler(config)) })
        webServer.register({ kind: 'exact', path: '/refuse-compaction/allow', handler: guarded(allowHandler) })
        webServer.register({ kind: 'exact', path: '/refuse-compaction/compact-now', handler: guarded(compactNowHandler) })
        webServer.register({ kind: 'exact', path: '/refuse-compaction/guide/begin', handler: guarded(guideBeginHandler) })
        webServer.register({ kind: 'exact', path: '/refuse-compaction/guide/cancel', handler: guarded(guideCancelHandler) })
        webServer.register({ kind: 'exact', path: '/refuse-compaction/guide/commit', handler: guarded(guideCommitHandler) })
        webServer.register({ kind: 'exact', path: '/refuse-compaction/refuse', handler: guarded(refuseHandler) })
        webServer.register({ kind: 'exact', path: '/refuse-compaction/quiet', handler: guarded(quietHandler) })
        webServer.register({ kind: 'exact', path: '/refuse-compaction/clear-override', handler: guarded(clearOverrideHandler) })
      }, 'refuse-compaction: routes')
    })
  } catch (error) {
    trace({ ev: 'route-fail', err: error?.message ?? String(error) })
  }

  // 实验命令 /warmup：手动预热一次并自检冷热耗时。不写会话日志。
  // 用 ctx.inject 而非顶层 inject —— commands 缺席时插件照常工作。
  try {
    ctx.inject(['commands'], (cmdCtx) => {
      if (cmdCtx.commands === undefined || typeof cmdCtx.commands.register !== 'function') return
      cmdCtx.effect(() => cmdCtx.commands.register({
        definitionId: 'dsh-better-compaction-for-local/warmup',
        name: 'warmup',
        description: 'Warm the engine cache with current history (max_tokens=1, no reply, no session log)',
        handler: async (invocation) => {
          try {
            const result = await warmupOnce(invocation?.agent, invocation?.signal)
            if (result.ok !== true) {
              trace({ ev: 'warmup-skip', reason: result.why })
              return { kind: 'error', text: '预热未执行：' + result.why }
            }
            trace({
              ev: 'warmup-done',
              coldMs: result.coldMs, hotMs: result.hotMs,
              messages: result.messages, tools: result.tools,
              toolHistory: result.toolHistory,
            })
            return {
              kind: 'success',
              text: '预热完成：冷 ' + result.coldMs + 'ms → 热 ' + result.hotMs + 'ms'
                + '（messages ' + result.messages + ' 条，tools ' + result.tools + ' 个，toolHistory '
                + (result.toolHistory ? '有' : '无') + '；chunks ' + result.coldChunks + '/' + result.hotChunks + '）',
            }
          } catch (error) {
            trace({ ev: 'warmup-fail', err: error?.message ?? String(error) })
            return { kind: 'error', text: '预热失败：' + (error?.message ?? String(error)) }
          }
        },
      }), 'refuse-compaction: warmup command')
    })
  } catch (error) {
    trace({ ev: 'warmup-command-fail', err: error?.message ?? String(error) })
  }

  // 实验命令 /compact-sp：区别于普通 /compact 的特殊压缩 ——
  // 带参数 = 携带「用户保留意图」的一次性压缩；不带参数 = 进入引导流程
  //（接管输入框收集意图后再压缩，提交走既有 guide/commit 链路）。
  // 始终注册：设置页 volatile 切换不会重挂，条件注册会陈旧；门控在
  // 命令调用时现读。
  try {
    ctx.inject(['commands'], (cmdCtx) => {
      if (cmdCtx.commands === undefined || typeof cmdCtx.commands.register !== 'function') return
      cmdCtx.effect(() => cmdCtx.commands.register({
        definitionId: 'dsh-better-compaction-for-local/compact-sp',
        name: 'compact-sp',
        // 必须声明 input（哪怕只是提示词）：DSH 的 client-ui-commands 只把带 input 声明的
        // 命令当「参数命令」——缺它时 /compact-sp 带参数按 Enter 不会 claim 给命令，
        // 而是把整行当普通提示词发给模型（待补半成品：带参数一次性形态从未执行）。
        input: { hint: '<保留意图（可选；留空进入引导流程）>' },
        description: 'Special compaction with compaction-intent injection (experimental): with an argument, compact once carrying the retention intent; without an argument, enter the guided flow to collect intent first',
        handler: async (invocation) => {
          try {
            // 调用时现读门控：volatile 单元格，设置页切换即生效。
            if (!guidedCompactionOn(configRef)) {
              return { kind: 'error', text: '「压缩意图注入」实验功能未开启，/compact-sp 不可用（设置 → refuse-compaction → 压缩意图注入）。' }
            }
            const target = invocation?.agent
            const sid = safeSessionId(target)
            if (sid === '') return { kind: 'error', text: '无法定位当前会话，/compact-sp 不可用。' }
            const state = stateOf(sid)
            // 重启/热重载/全局改档后内存态为空：用会话持久化日志里的最近闭合回合
            // 恢复 currentTurn（完成回合 + 1），否则有历史的空闲会话会被误判为新会话。
            recoverCurrentTurn(state, target?.session, sid, 'compact-sp')
            const nowTurn = currentTurnOf(state)
            const engine = serviceFor(target)
            if (engine === undefined || typeof engine.compactNow !== 'function') {
              return { kind: 'error', text: '压缩引擎不可用，/compact-sp 不可用。' }
            }
            const intent = typeof invocation?.rawInput === 'string' ? invocation.rawInput.trim() : ''
            if (intent === '') {
              // 不带参数：进入引导流程（镜像 guide/begin，不调 compactNow）。
              // 新会话守卫（已尝试冷恢复）：turnTail 只在回合结束后渲染，
              // 日志里确实没有任何完成回合时不存在轮询器，进入引导态客户端也无法接管输入框。
              if (state.currentTurn === undefined) {
                return { kind: 'error', text: '还没有已完成的回合，无法发起引导压缩。请先发送至少一条消息、等该回合结束后再调用。' }
              }
              // 锚点 = 最近完成回合（空闲时 nowTurn = 最近完成回合 + 1）：
              // 该回合的提示条/仪表活着且在轮询，客户端才能看到接管。
              // 已知边缘：中断回合不走 turn-stopping，currentTurn 停在死回合，
              // 锚点可能差一轮 —— 提示条引导相位可能不渲染，但接管与提交
              // 正常（composer 自带取消按钮）。
              const anchor = Math.max(1, nowTurn - 1)
              state.guide = { active: true, turn: anchor, at: Date.now(), committing: false }
              trace({ ev: 'compact-sp', sessionId: sid, mode: 'guide', turn: anchor })
              return { kind: 'success', text: '已进入压缩意图注入：在输入框写下这次摘要要重点保留与可以略过的内容，按 Enter 或「开始压缩」执行；点「取消」放弃。' }
            }
            // 带参数：一次性特殊压缩。先写意图再 compactNow —— engine.summarize
            // 包装会自动注入「用户意图 + 自动最近 N 轮」（settleGuide 落地后消费意图）。
            state.guideIntent = { text: intent, at: Date.now(), turn: nowTurn }
            const signal = invocation?.signal ?? AbortSignal.timeout(COMPACT_NOW_TIMEOUT_MS)
            let result
            try {
              // 有意不传 invocation.commandId：DSH 会把带 sourceCommandId 的压缩事件归入
              // 自定义命令的 command 节点；只有内置 /compact 才渲染为可展开的压缩卡片，
              // 其它命令名落到不可展开的 GenericCommandCard。省略第三参后按原生
              // compaction 事件落地，摘要统计与展开走与提示条引导压缩相同的 UI。
              result = await engine.compactNow(target, signal)
            } catch (error) {
              const message = String(error?.message ?? error)
              // 用户取消 / 超时：意图没有落点，直接丢弃（不回落批准——取消是显式退出）。
              if (signal?.aborted === true || error?.kind === 'cancelled') {
                state.guideIntent = undefined
                trace({ ev: 'compact-sp', sessionId: sid, mode: 'once', ok: false, cancelled: true, intentChars: intent.length })
                return { kind: 'error', text: '压缩已取消（手动停止或超时）。' }
              }
              const busy = error?.kind === 'busy' || message.includes('busy')
              // 忙碌/失败回落（沿用 compact-now 与 guide/commit）：manual 档不静默
              // 丢弃——批准到下一检查点，下一次压缩尝试在引擎自己的 step 边界执行；
              // 意图保留给下一次摘要消费。其它档维持报错。
              if (peekTier(state, configRef) === 'manual') {
                state.allowOnceTurn = Math.max(nowTurn, nowTurn + 1)
                const lastEvent = lastEvents.get(sid)
                recordEvent(sid, {
                  kind: 'queued',
                  phase: 'queued',
                  turn: Number.isFinite(lastEvent?.turn) ? lastEvent.turn : nowTurn,
                  ts: Date.now(),
                })
                trace({ ev: 'compact-sp', sessionId: sid, mode: 'once', ok: false, busy, queued: true, throughTurn: state.allowOnceTurn, intentChars: intent.length, err: message })
                return { kind: 'error', text: (busy ? '引擎正忙压缩' : '压缩失败（' + message + '）') + '：已批准到下一检查点，意图将注入下一次摘要。' }
              }
              state.guideIntent = undefined
              trace({ ev: 'compact-sp', sessionId: sid, mode: 'once', ok: false, busy, queued: false, intentChars: intent.length, err: message })
              return { kind: 'error', text: '特殊压缩失败：' + message }
            }
            if (result === null || result === undefined) {
              state.guideIntent = undefined
              trace({ ev: 'compact-sp', sessionId: sid, mode: 'once', ok: true, empty: true, intentChars: intent.length })
              return { kind: 'success', text: '暂无可压缩的历史。' }
            }
            state.allowOnceTurn = nowTurn
            const shadowed = Array.isArray(result?.shadowedSeqs) ? result.shadowedSeqs.length : null
            trace({ ev: 'compact-sp', sessionId: sid, mode: 'once', ok: true, shadowed, intentChars: intent.length })
            recordEvent(sid, { kind: 'compacted', phase: 'compacted', turn: nowTurn, ts: Date.now() })
            // 兜底触发：scheduleWarmup 内部去重，不会双发。
            scheduleWarmup(target, 'compact-sp')
            return {
              kind: 'success',
              text: '特殊压缩完成：替换 ' + (shadowed === null ? '?' : shadowed) + ' 条历史（约 '
                + (result?.shadowedTokenCount ?? '?') + ' token），已注入用户意图 + 自动最近 '
                + guidedKeepRoundsOf(configRef) + ' 轮参考。',
              sourceEventSeq: result?.summarySeq,
            }
          } catch (error) {
            trace({ ev: 'compact-sp-fail', err: error?.message ?? String(error) })
            return { kind: 'error', text: '/compact-sp 失败：' + (error?.message ?? String(error)) }
          }
        },
      }), 'refuse-compaction: compact-sp command')
    })
  } catch (error) {
    trace({ ev: 'compact-sp-command-fail', err: error?.message ?? String(error) })
  }

  /**
   * 入口准入：先问宿主连接服务的栅栏，再退回插件自带的回环校验。
   *
   * 宿主的 `connection.requestRejection(req)` 就是它给自己每条路由用的那一关：
   * Host/Origin 栅栏挡住 DNS 重绑定与跨站调用，浏览器登录态挡住未认证的调用者，
   * 返回 403 / 401，放行时返回 undefined。本插件此前六条路由只检查了 method，
   * 于是本机任意网页都能改写档位、放行压缩——市场收录时维护者如实标注了这一点。
   *
   * 两条兜底：
   * - 旧版 dsh 没有这个方法 → 走下面的回环/同源校验；
   * - 栅栏自己抛异常 → 按 403 拒绝（fail-closed），绝不静默放行。
   */
  function admissionRejection(req) {
    const gate = connectionGate()
    if (gate !== null) {
      try {
        const status = gate.requestRejection.call(gate.service, req)
        return typeof status === 'number' ? status : null
      } catch (error) {
        trace({ ev: 'route-fence-error', err: error?.message ?? String(error) })
        return 403
      }
    }
    return localRejection(req)
  }

  /**
   * 取宿主的 connection 服务。插件没有 inject 它（inject 一个缺席的服务会让整个
   * 回调不执行、仪表直接消失），所以这里按 ctx → ctx.root 逐层尝试，取到有
   * requestRejection 的那个为止。
   */
  function connectionGate() {
    // cordis 4（DSH 0.2.3+）对**未 inject 的属性**读取会直接抛
    // "cannot get property X without inject"——`ctx.root` 和 `ctx.connection`
    // 都在此列。所以每一次取值都必须单独兜住，包括 `ctx.root` 本身；
    // 早期版本允许直接读，这里两种语义都兼容。
    const scopes = [ctx]
    try {
      if (ctx.root !== undefined && ctx.root !== null) scopes.push(ctx.root)
    } catch {
      // 未 inject `root`：新版直接抛，旧版可读。跳过更外层即可
    }
    for (const scope of scopes) {
      if (scope === undefined || scope === null) continue
      try {
        const service = typeof scope.get === 'function' ? scope.get('connection') : scope.connection
        if (service !== undefined && service !== null && typeof service.requestRejection === 'function') {
          return { service, requestRejection: service.requestRejection }
        }
      } catch {
        // 该作用域看不到 connection，继续试下一个
      }
    }
    return null
  }

  /**
   * 宿主没有栅栏时的轻量校验（仅在回环部署下成立）：
   * Host 必须是回环权威，带 Origin 时必须与 Host 同源。
   * Host 缺失时放行——桌面端代理会剥掉它再注入只有宿主能签的 cookie。
   */
  function localRejection(req) {
    const headers = req?.headers ?? {}
    const authority = String(headers.host ?? '').toLowerCase()
    if (authority !== '' && !isLoopbackAuthority(authority)) return 403
    const origin = headers.origin
    if (typeof origin === 'string' && origin !== '') {
      if (origin === 'null') return 403
      let originAuthority = null
      try {
        originAuthority = new URL(origin).host.toLowerCase()
      } catch {
        return 403
      }
      if (originAuthority !== authority) return 403
    }
    return null
  }

  /** `localhost` / `*.localhost` / `::1` / 127.0.0.0-8（逐段校验，防 127.0.0.1.evil.com）。 */
  function isLoopbackAuthority(authority) {
    const host = authority.replace(/:\d+$/, '').replace(/^\[/, '').replace(/\]$/, '')
    if (host === 'localhost' || host.endsWith('.localhost')) return true
    if (host === '::1') return true
    const octets = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
    return octets !== null
      && Number(octets[1]) <= 255 && Number(octets[2]) <= 255 && Number(octets[3]) <= 255
  }

  /** 把 handler 包成"先过准入、被拒就回绝"的形态。 */
  function guarded(handler) {
    return async (req, res) => {
      let stage = 'admission'
      try {
        const status = admissionRejection(req)
        if (status !== null) {
          trace({ ev: 'route-rejected', status, path: String(req?.url ?? '') })
          try {
            res.writeHead(status, {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': 'no-store',
            })
            res.end(JSON.stringify({ ok: false, error: status === 401 ? 'unauthorized' : 'forbidden' }))
          } catch {
            // 连接可能已被对端关掉，回绝失败也只当这条请求作废
          }
          return
        }
        stage = 'handler'
        return await handler(req, res)
      } catch (error) {
        // 宿主的分发层会把任何冒泡异常压成 400 + 空 body（logger 只进主进程
        // stderr，插件侧看不到）。这里自己接住，留下痕迹并回传原文。
        const message = String(error?.stack ?? error?.message ?? error).slice(0, 400)
        trace({ ev: 'route-throw', stage, err: message })
        try {
          if (!res.headersSent) {
            res.writeHead(500, {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': 'no-store',
            })
          }
          res.end(JSON.stringify({ ok: false, stage, error: message }))
        } catch {
          // 对端已断开
        }
      }
    }
  }

  /** GET state.json?sessionId=&turn=：最近拦截事件 + 生效档位 + 现算压力快照。 */
  function stateHandler(configAtMount) {
    return async (req, res) => {
      try {
        const url = new URL(req.url ?? '/', 'http://localhost')
        const sid = url.searchParams.get('sessionId') ?? ''
        const turnParam = url.searchParams.get('turn')
        const turn = turnParam === null || turnParam === '' ? undefined : Number(turnParam)
        const state = sid !== '' ? stateOf(sid) : {}
        // 冷恢复：轮询本身可能早于任何回合事件到达；先从持久化历史补齐 currentTurn，
        // RefuseGauge 才能把最新已闭合回合认成活尾并开始持续轮询。
        if (sid !== '') {
          let session = sessionAgents.get(sid)?.session
          if (session === undefined) {
            try {
              const sessions = typeof ctx.get === 'function' ? ctx.get('sessions') : undefined
              session = sessions !== undefined && sessions !== null && typeof sessions.get === 'function'
                ? sessions.get(sid)
                : undefined
            } catch { /* 宿主会话表不可读：按无历史处理 */ }
          }
          recoverCurrentTurn(state, session, sid, 'state')
        }
        const currentTurn = currentTurnOf(state)
        const effectiveTier = peekTier(state, configRef ?? configAtMount)
        let event = sid !== '' ? lastEvents.get(sid) : undefined
        // 压缩意图注入（实验）总开关：关闭时清掉残留引导态并强制呈现「未引导」。
        const guideEnabled = guidedCompactionOn(configRef ?? configAtMount)
        if (!guideEnabled) clearGuideStateOf(state)
        // 引导态（点了「立即压缩」、正在输入保留意图）：提示条显示引导文案，只留「取消」。
        // 不改写 lastEvents——取消时清掉 state.guide 就自动恢复成原来那条。
        const guideActive = guideEnabled && state.guide?.active === true
        if (guideActive) {
          const guideTurn = Number.isFinite(state.guide.turn) ? state.guide.turn : currentTurn
          event = event !== undefined && event.turn === guideTurn
            ? { ...event, phase: 'guide' }
            : { kind: 'guide', phase: 'guide', turn: guideTurn, occupancy: Number.isFinite(state.occ) ? state.occ : null, ts: state.guide.at ?? Date.now() }
        }
        // F2 仪表的自诊断：30s 节流，行配置读不到时可见（不再静默回退 0.8）
        if (sid !== '' && Date.now() - lastPolicyScanAt > 30000) {
          lastPolicyScanAt = Date.now()
          tracePolicyScan(ctx, 'state')
        }
        // 压力快照现算（F1 仪表的数据源）：无拦截事件时仪表也要有数——
        // 用回合追踪记下的 session 现场measure + compaction-policy 桥修正压缩点
        const entry = sessionAgents.get(sid)
        const snapshot = entry?.session !== undefined && sid !== ''
          ? await pressureSnapshot(ctx, entry.session)
          : null
        const payload = {
          phase: event === undefined ? 'none' : (event.phase ?? 'blocked'),
          event: event ?? null,
          eventTurn: event?.turn,
          tier: effectiveTier,
          globalTier: globalTierOf(configRef ?? configAtMount),
          occupancy: snapshot !== null ? snapshot.occupancy : (Number.isFinite(state.occ) ? state.occ : null),
          occupancyTokens: snapshot?.totalTokens ?? null,
          contextWindow: snapshot?.contextWindow ?? null,
          compactionPoint: snapshot?.compactionPoint ?? null,
          effectiveRatio: snapshot !== null ? snapshot.compactionPoint / snapshot.contextWindow : null,
          occupancyAt: snapshot !== null ? Date.now() : state.occAt,
          currentTurn,
          allowOnce: Number.isFinite(state.allowOnceTurn) && currentTurn <= state.allowOnceTurn,
          repeatCount: state.refusedTurn === turn && Number.isFinite(state.repeatCount) ? state.repeatCount : null,
          promptBar: readValue(configRef?.promptBar) !== false,
          guide: {
            enabled: guideEnabled,
            active: guideActive,
            turn: guideActive && Number.isFinite(state.guide?.turn) ? state.guide.turn : null,
            committing: guideActive && state.guide?.committing === true,
            intentPending: guideEnabled && typeof state.guideIntent?.text === 'string' && state.guideIntent.text.trim() !== '',
            // 子项「子代理压缩工具」实时状态：总开关或子开关任一关闭 → false。
            subagentCompactTool: guideEnabled && subagentCompactToolOn(configRef ?? configAtMount),
          },
          resume: {
            mode: autoResumeOf(configRef ?? configAtMount),
            attempt: Number.isFinite(state.resume?.attempts) ? state.resume.attempts : 0,
            max: autoResumeMaxOf(configRef ?? configAtMount),
            brokenTurn: Number.isFinite(state.resume?.turn) ? state.resume.turn : null,
            compress: state.resume?.compress === true,
          },
          overflowTakeover: {
            enabled: readValue((configRef ?? configAtMount)?.overflowTakeover) === true,
            last: state.overflowTakeover ?? null,
          },
          outputGuard: outputGuardSnapshot(configRef ?? configAtMount, entry?.session, snapshot, effectiveTier),
          contextAware: {
            enabled: contextAwareOn(configRef ?? configAtMount),
            models: readValue((configRef ?? configAtMount)?.contextAwareModels) ?? null,
            tool: readValue((configRef ?? configAtMount)?.contextAwareTool) !== false,
          },
          finalDefense: (() => {
            const st = entry?.agent !== undefined ? finalDefenseStates.get(entry.agent) : undefined
            const threshold = snapshot !== null ? finalDefenseThresholdTokens(configRef ?? configAtMount, snapshot.contextWindow) : null
            return {
              enabled: finalDefenseOn(configRef ?? configAtMount),
              models: readValue((configRef ?? configAtMount)?.finalDefenseModels) ?? null,
              percent: readValue((configRef ?? configAtMount)?.finalDefensePercent) ?? 0,
              tokens: readValue((configRef ?? configAtMount)?.finalDefenseTokens) ?? 0,
              threshold,
              fired: st?.fired === true,
              pending: st?.pending === true,
            }
          })(),
          ts: Date.now(),
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify(payload))
      } catch (error) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ phase: 'none', error: String(error?.message ?? error) }))
      }
    }
  }

  /** POST allow?sessionId=：本回合放行（写 allowOnceTurn，回合切换自动清除）。 */
  async function allowHandler(req, res) {
    try {
      if (req.method !== 'POST') {
        res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'POST only' }))
        return
      }
      const url = new URL(req.url ?? '/', 'http://localhost')
      const sid = url.searchParams.get('sessionId') ?? ''
      if (sid === '') {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'sessionId required' }))
        return
      }
      const state = stateOf(sid)
      // 放行的回合锚点：客户端带上提示条回合号时以它为准（点的是哪一轮，就只放行那一轮），
      // 不带时与旧行为一致用 currentTurn。
      const nowTurn = currentTurnOf(state)
      const barTurn = Number(url.searchParams.get('turn'))
      const turn = Number.isFinite(barTurn) && barTurn > 0 ? barTurn : nowTurn
      state.allowOnceTurn = turn
      trace({ ev: 'allow-once', sessionId: sid, turn })
      recordEvent(sid, { kind: 'allow-once', phase: 'allowed', turn, ts: Date.now() })
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify({ ok: true, turn }))
    } catch (error) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: String(error?.message ?? error) }))
    }
  }

  /**
   * POST refuse?sessionId=：本回合拒绝（提示条翻"已拒绝"灰态；回合内后续尝试
   * 本就静默拦，下一回合 manual 档再次询问）。不写 allowOnce——拒绝就是不放行。
   */
  async function refuseHandler(req, res) {
    try {
      if (req.method !== 'POST') {
        res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'POST only' }))
        return
      }
      const url = new URL(req.url ?? '/', 'http://localhost')
      const sid = url.searchParams.get('sessionId') ?? ''
      if (sid === '') {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'sessionId required' }))
        return
      }
      const state = stateOf(sid)
      const turn = currentTurnOf(state)
      trace({ ev: 'refused', sessionId: sid, turn })
      recordEvent(sid, { kind: 'refused', phase: 'refused', turn, ts: Date.now() })
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify({ ok: true, turn }))
    } catch (error) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: String(error?.message ?? error) }))
    }
  }

  /**
   * POST quiet?sessionId=&mode=temporary|forbid：提示条按钮发起的**会话级**
   * 档位覆盖（本回合不放行 + 静默后续自动压缩）。
   *   temporary → 从当前回合起拦 TEMP_TURNS 个回合，到期自动切回 manual；
   *   forbid    → 本会话驳回全部自动压缩（无到期；全局改档会在 syncGlobalTier
   *               清覆盖时解除）。
   * 覆盖写进会话运行时状态（不动全局配置）——当前会话立即生效。
   */
  async function quietHandler(req, res) {
    try {
      if (req.method !== 'POST') {
        res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'POST only' }))
        return
      }
      const url = new URL(req.url ?? '/', 'http://localhost')
      const sid = url.searchParams.get('sessionId') ?? ''
      if (sid === '') {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'sessionId required' }))
        return
      }
      const mode = url.searchParams.get('mode') === 'forbid' ? 'forbid' : 'temporary'
      const state = stateOf(sid)
      const turn = currentTurnOf(state)
      // 武装基准以**点击的询问条所在回合**为准（v0.2.10）：中断回合不走
      // turn-stopping（dsh-agent-loop agent.ts 中止路径直接 rethrow），currentTurn
      // 停在死回合上——按 currentTurn+2 武装会让死回合吃掉一个名额，"三回合"
      // 只拦 2 个、条上倒数从 3 跳 1。base = max(currentTurn, 条回合+1)：
      //   正常完成点击（currentTurn=条回合+1）→ base=条回合+1，行为不变；
      //   中断回合点击（currentTurn=条回合）→ base=条回合+1，跳过死回合；
      //   迟到点击（新回合已在跑，currentTurn>条回合+1）→ base=currentTurn，不变。
      const barTurn = Number(url.searchParams.get('turn'))
      const base = Number.isFinite(barTurn) && barTurn > 0 ? Math.max(turn, barTurn + 1) : turn
      if (mode === 'temporary') {
        state.ov = { tier: 'temporary', expiresAtTurn: base + TEMP_TURNS - 1 }
      } else {
        state.ov = { tier: 'forbid' }
      }
      trace({ ev: 'quiet', sessionId: sid, mode, turn, base, expiresAtTurn: state.ov.expiresAtTurn ?? null })
      recordEvent(sid, {
        kind: 'blocked',
        phase: 'blocked',
        why: mode === 'forbid' ? 'forbid' : 'temporary',
        turn,
        occupancy: Number.isFinite(state.occ) ? state.occ : null,
        expiresAtTurn: state.ov.expiresAtTurn,
        ts: Date.now(),
      })
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify({ ok: true, mode, turn, expiresAtTurn: state.ov.expiresAtTurn ?? null }))
    } catch (error) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: String(error?.message ?? error) }))
    }
  }

  /**
   * POST clear-override?sessionId=：清除本会话的运行时档位覆盖（v0.2.9，仪表
   * 档位快切配套——覆盖生效中点击任意档位 = 写全局档 + 清覆盖，否则覆盖继续
   * 压着生效档，全局档没变时 syncGlobalTier 不清，点击"看不出效果"）。
   */
  async function clearOverrideHandler(req, res) {
    try {
      if (req.method !== 'POST') {
        res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'POST only' }))
        return
      }
      const url = new URL(req.url ?? '/', 'http://localhost')
      const sid = url.searchParams.get('sessionId') ?? ''
      if (sid === '') {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'sessionId required' }))
        return
      }
      const state = stateOf(sid)
      const had = state.ov !== undefined
      if (had) {
        state.ov = undefined
        state.refusedTurn = undefined
        state.allowOnceTurn = undefined
        state.repeatCount = undefined
        trace({ ev: 'override-clear', sessionId: sid, turn: currentTurnOf(state) })
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify({ ok: true, cleared: had }))
    } catch (error) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: String(error?.message ?? error) }))
    }
  }

  /**
   * POST compact-now?sessionId=：立即手动压缩（公开手动 API compactNow，
   * 不经过本插件拦截面）。agent 忙（runMaintenance throws）或压缩失败时，
   * 手动档回落"批准下一检查点"（queued: true，allowOnceTurn = 当前回合+1），
   * 下一次自动尝试在引擎自己的 step 边界执行——批准不静默丢弃；非手动档
   * 维持 busy 标记。成功后本回合放行后续自动尝试（allowOnce）。
   */
  async function compactNowHandler(req, res) {
    try {
      if (req.method !== 'POST') {
        res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'POST only' }))
        return
      }
      const url = new URL(req.url ?? '/', 'http://localhost')
      const sid = url.searchParams.get('sessionId') ?? ''
      if (sid === '') {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'sessionId required' }))
        return
      }
      const entry = sessionAgents.get(sid)
      const target = entry?.agent
      const engine = serviceFor(target)
      if (target === undefined || engine === undefined || typeof engine.compactNow !== 'function') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ ok: false, error: 'agent or engine unavailable' }))
        return
      }
      const state = stateOf(sid)
      // 提示条回合号（客户端点击时带上）：点的是哪一轮的条，就把这次手动压缩的批准/事件
      // 记在那一轮。不能用 currentTurn——回合结束后 turn-stopping 已把 currentTurn 推到
      // 下一轮，用它会把上一轮的压缩记成下一轮（下一轮灰条「已手动压缩上下文」、不再询问）。
      const nowTurn = currentTurnOf(state)
      const barTurn = Number(url.searchParams.get('turn'))
      const turn = Number.isFinite(barTurn) && barTurn > 0 ? barTurn : nowTurn
      try {
        const result = await engine.compactNow(target, AbortSignal.timeout(COMPACT_NOW_TIMEOUT_MS))
        state.allowOnceTurn = turn
        trace({ ev: 'compact-now', sessionId: sid, turn, ok: true, shadowed: result?.shadowedSeqs?.length ?? null })
        recordEvent(sid, { kind: 'compacted', phase: 'compacted', turn, ts: Date.now() })
        // 兜底触发：session/event 的 compaction/end 若没到（事件被过滤/顺序问题），
        // 这里补一次。scheduleWarmup 内部会取消前一次的 pending，不会双发。
        scheduleWarmup(target, 'compact-now')
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ ok: true, turn, shadowed: result?.shadowedSeqs?.length ?? null }))
      } catch (error) {
        const message = String(error?.message ?? error)
        const busy = error?.kind === 'busy' || message.includes('busy')
        // 忙碌/失败回落（v0.2.7）：手动档下不把批准静默丢弃——写"批准到下一
        // 回合"（allowOnceTurn 的 <= 语义），下一次压缩尝试在引擎自己的 step
        // 边界自动执行，批准必然物化成一次真压缩。仅手动档回落：forbid/
        // temporary 分支不查 allowOnceTurn，落了也不生效。queued 事件回写到
        // 原询问条所在的回合（lastEvent.turn），点的那条条原地翻"已批准"。
        let queued = false
        if (peekTier(state, configRef) === 'manual') {
          // 批准到「提问轮之后」且不早于当前轮：把引擎紧接着的自动尝试放行一次，
          // 但不会因为 currentTurn 已推进而多批准到再下一轮。
          state.allowOnceTurn = Math.max(nowTurn, turn + 1)
          queued = true
          const lastEvent = lastEvents.get(sid)
          recordEvent(sid, {
            kind: 'queued',
            phase: 'queued',
            turn: Number.isFinite(lastEvent?.turn) ? lastEvent.turn : turn,
            ts: Date.now(),
          })
          trace({ ev: 'compact-queued', sessionId: sid, turn, throughTurn: state.allowOnceTurn, busy })
        }
        trace({ ev: 'compact-now', sessionId: sid, turn, ok: false, busy, queued, err: message })
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ ok: false, busy, queued, error: message }))
      }
    } catch (error) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: String(error?.message ?? error) }))
    }
  }

  /** 读取 POST JSON body。Node IncomingMessage 可异步迭代；测试可直接给 req.body 字符串。 */
  async function readJsonBody(req, limit = 128 * 1024) {
    try {
      if (typeof req?.body === 'string') {
        if (req.body.trim() === '') return {}
        const parsed = JSON.parse(req.body)
        return parsed !== null && typeof parsed === 'object' ? parsed : {}
      }
      if (req?.body !== undefined && req.body !== null && typeof req.body === 'object') return req.body
      if (req === null || req === undefined || typeof req[Symbol.asyncIterator] !== 'function') return {}
      let raw = ''
      let bytes = 0
      for await (const chunk of req) {
        const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
        bytes += Buffer.byteLength(text)
        if (bytes > limit) throw new Error('request body too large')
        raw += text
      }
      if (raw.trim() === '') return {}
      const parsed = JSON.parse(raw)
      return parsed !== null && typeof parsed === 'object' ? parsed : {}
    } catch (error) {
      if (String(error?.message ?? '').includes('too large')) throw error
      return {}
    }
  }

  /**
   * POST guide/begin?sessionId=&turn=：点击提示条「立即压缩」后进入引导态
   * （不立刻压缩）。提示条显示引导文案 + 只留「取消」；客户端接管输入框。
   * 不改写 lastEvents——取消时清掉 state.guide，提示条就恢复成原来那条。
   */
  async function guideBeginHandler(req, res) {
    try {
      if (req.method !== 'POST') {
        res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'POST only' }))
        return
      }
      const url = new URL(req.url ?? '/', 'http://localhost')
      const sid = url.searchParams.get('sessionId') ?? ''
      if (sid === '') {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'sessionId required' }))
        return
      }
      const state = stateOf(sid)
      if (!guidedCompactionOn(configRef)) {
        clearGuideStateOf(state)
        trace({ ev: 'guide-disabled', sessionId: sid, route: 'begin' })
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ ok: false, disabled: true, error: 'disabled' }))
        return
      }
      const barTurn = Number(url.searchParams.get('turn'))
      const guideTurn = Number.isFinite(barTurn) && barTurn > 0 ? barTurn : currentTurnOf(state)
      state.guide = { active: true, turn: guideTurn, at: Date.now(), committing: false }
      trace({ ev: 'guide-begin', sessionId: sid, turn: guideTurn })
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify({ ok: true, guide: { active: true, turn: guideTurn } }))
    } catch (error) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: String(error?.message ?? error) }))
    }
  }

  /** POST guide/cancel?sessionId=：退出引导态（不压缩），提示条恢复原样。 */
  async function guideCancelHandler(req, res) {
    try {
      if (req.method !== 'POST') {
        res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'POST only' }))
        return
      }
      const url = new URL(req.url ?? '/', 'http://localhost')
      const sid = url.searchParams.get('sessionId') ?? ''
      if (sid === '') {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'sessionId required' }))
        return
      }
      const state = stateOf(sid)
      const had = state.guide?.active === true
      const wasEnabled = guidedCompactionOn(configRef)
      // 关闭态下也允许清理（幂等），但不暴露引导能力。
      clearGuideStateOf(state)
      trace({ ev: 'guide-cancel', sessionId: sid, turn: currentTurnOf(state), had, ...(wasEnabled ? {} : { disabled: true }) })
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify({ ok: true, cancelled: had, ...(wasEnabled ? {} : { disabled: true }) }))
    } catch (error) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: String(error?.message ?? error) }))
    }
  }

  /**
   * POST guide/commit?sessionId=  body { intent }：用户按发送键后，把输入框里的保留意图
   * 作为额外压缩提示词记到本会话，随即走手动压缩（compactNow）。摘要由 patchEngine 的
   * engine.summarize 包装追加「用户意图 + 自动保留最近 N 轮」提示块。
   * 成功 → 清意图、清引导态；忙碌/失败且为 manual 档 → 同 compact-now 回落批准下一检查点
   * （保留意图等下一次摘要消费）；其它失败 → 清意图但保持引导态让用户可重试或取消。
   */
  async function guideCommitHandler(req, res) {
    try {
      if (req.method !== 'POST') {
        res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'POST only' }))
        return
      }
      const url = new URL(req.url ?? '/', 'http://localhost')
      const sid = url.searchParams.get('sessionId') ?? ''
      if (sid === '') {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'sessionId required' }))
        return
      }
      const state = stateOf(sid)
      if (!guidedCompactionOn(configRef)) {
        clearGuideStateOf(state)
        trace({ ev: 'guide-commit-reject', sessionId: sid, reason: 'disabled' })
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ ok: false, disabled: true, busy: false, queued: false, duplicate: false, error: 'disabled' }))
        return
      }
      const body = await readJsonBody(req)
      const intent = typeof body?.intent === 'string' ? body.intent.trim() : ''
      const guide = state.guide?.active === true ? state.guide : undefined
      // 一次引导只接受一次提交：没有引导态（已提交/已取消）或上一次提交还在跑 → 拒绝。
      // 客户端按下发送键即交还控制权；这里挡住另一窗口/旧页面的重复提交，避免同时跑两次压缩。
      if (guide === undefined || guide.committing === true) {
        trace({ ev: 'guide-commit-reject', sessionId: sid, reason: guide === undefined ? 'not-active' : 'already-committing' })
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({
          ok: false,
          busy: guide !== undefined,
          queued: false,
          duplicate: true,
          error: guide === undefined ? 'guide is not active' : 'compaction already in progress',
        }))
        return
      }
      guide.committing = true
      const nowTurn = currentTurnOf(state)
      // 压缩记在「点立即压缩那一轮」= guide.turn（提示条回合）头上；不能用 currentTurn（回合
      // 结束后 turn-stopping 已把它推进到下一轮，会把上一轮的压缩算成下一轮完成的）。
      const turn = Number.isFinite(guide.turn) && guide.turn > 0 ? guide.turn : nowTurn
      const entry = sessionAgents.get(sid)
      const target = entry?.agent
      const engine = serviceFor(target)
      if (target === undefined || engine === undefined || typeof engine.compactNow !== 'function') {
        state.guide = undefined
        state.guideIntent = undefined
        trace({ ev: 'guide-commit', sessionId: sid, ok: false, reason: 'agent or engine unavailable' })
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ ok: false, error: 'agent or engine unavailable' }))
        return
      }
      if (intent !== '') state.guideIntent = { text: intent, at: Date.now(), turn }
      else state.guideIntent = undefined
      trace({ ev: 'guide-commit', sessionId: sid, turn, barTurn: guide.turn, nowTurn, intentChars: intent.length })
      try {
        const result = await engine.compactNow(target, AbortSignal.timeout(COMPACT_NOW_TIMEOUT_MS))
        state.allowOnceTurn = turn
        state.guideIntent = undefined
        state.guide = undefined
        trace({ ev: 'compact-now', sessionId: sid, turn, ok: true, shadowed: result?.shadowedSeqs?.length ?? null, guided: true })
        recordEvent(sid, { kind: 'compacted', phase: 'compacted', turn, ts: Date.now() })
        scheduleWarmup(target, 'compact-now')
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ ok: true, turn, shadowed: result?.shadowedSeqs?.length ?? null }))
      } catch (error) {
        const message = String(error?.message ?? error)
        const busy = error?.kind === 'busy' || message.includes('busy')
        let queued = false
        if (peekTier(state, configRef) === 'manual') {
          state.allowOnceTurn = Math.max(nowTurn, turn + 1)
          queued = true
          state.guide = undefined
          const lastEvent = lastEvents.get(sid)
          recordEvent(sid, {
            kind: 'queued',
            phase: 'queued',
            turn: Number.isFinite(lastEvent?.turn) ? lastEvent.turn : turn,
            ts: Date.now(),
          })
          trace({ ev: 'compact-queued', sessionId: sid, turn, throughTurn: state.allowOnceTurn, busy })
        } else {
          // 失败且不回落：结束引导态（客户端已交还输入框），提示条回到原询问条，可重新点「立即压缩」。
          state.guideIntent = undefined
          state.guide = undefined
        }
        trace({ ev: 'compact-now', sessionId: sid, turn, ok: false, busy, queued, err: message, guided: true })
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ ok: false, busy, queued, error: message }))
      }
    } catch (error) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: String(error?.message ?? error) }))
    }
  }
}
