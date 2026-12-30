import Schema from '@deepseek-ai/schemastery'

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
    .default(true)
    .description('溢出兜底放行策略：禁止档下该开关关闭时，DSH 原生溢出恢复与溢出接管均会被拦截，上下文超限后对话只能靠手动 /compact 挽回；推荐开启（默认开启）。开启后禁止档的溢出走原生恢复，溢出接管开启时则走接管。')
    .volatile(),
  overflowTakeover: Schema.boolean()
    .default(false)
    .description('溢出接管（实验功能，默认关闭）：provider 已确认上下文超限时，不再用原生「把几乎全部历史压进摘要」的恢复方式，改为把最近若干轮对话移出压缩目标（原样保留在会话表面、不进摘要），只压缩更旧的历史，压缩完成后这些轮按顺序原样拼回最终请求——摘要第一次重读更小，最近对话不再被有损压缩。接管前先做可行性判定（摘要调用装得下 + 压缩后请求装得下）；全部装不下时按档位回落：「禁止」档拦截，其余档委托原生溢出恢复。与 spareOverflow 的关系：spareOverflow 决定「禁止」档是否放行溢出恢复，本开关决定放行后用「接管」还是「原生」算法。该功能仅为了防止上下文过短时原生溢出恢复失效而导致的对话不可用；开启会改变压缩语义，其压缩行为不再等于 DSH 原生。')
    .volatile(),
  promptBar: Schema.boolean()
    .default(true)
    .description('对话内提示条：拦截发生时在对话流该回合尾部显示拦截信息（档位/原因/占用率）；manual 档带「本回合放行」「立即压缩」按钮，其它档带「立即压缩」。需要客户端伴侣包渲染。')
    .volatile(),
  subagentExempt: Schema.boolean()
    .default(true)
    .description('子代理豁免（默认开启）：开启时子代理会话的引擎自动压缩完全交给 DSH 原生——不做档位拦截/询问、不做溢出接管、摘要不做压缩意图注入；父侧 compact_subagent 工具与意图、子代理读数上报、上下文感知、最终防线、截断自动恢复均不受影响。关闭后子代理会话与主会话一样受档位治理，并在每次子代理运行开始（subagent/start）按自身路由参与多配置匹配。')
    .volatile(),
  guidedCompaction: Schema.boolean()
    .default(false)
    .description('压缩意图注入（默认关闭）：开启后，每次压缩的摘要请求会附带一段只给摘要器的内部提示块——自动附上「本次被压缩区间」里最近 N 轮对话原文作为参考（由 guidedKeepRounds 控制），并在点击「立即压缩」后先接管输入框，收集你对这次摘要的取舍意图（只对那一次压缩生效）。开启会改变压缩语义：摘要请求会附加保留意图与最近 N 轮参考块，摘要与压缩行为不再等于 DSH 原生。关闭时由 DSH 原生压缩行为接管：摘要提示词不做任何注入，点「立即压缩」直接执行，不接管输入框。')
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
    .description('压缩意图注入：子代理压缩工具（默认开启）：开启「压缩意图注入」后，主模型（父代理）多一个 compact_subagent 工具，可为一个子代理发起带保留意图的特殊压缩（等同 /compact-sp 的意图注入，只是由主模型写给子代理）；子代理的自动压缩仍照常被档位拦截（除非「子代理豁免」开启，默认开启）。关闭后工具不可用，已排队的意图也不再执行。仅在「压缩意图注入」开启时生效。')
    .volatile(),
  selfCompactNeverAutoApprove: Schema.boolean()
    .default(false)
    .description('压缩意图注入：审批策略为 never 时自动放行模型的特殊压缩申请（默认关闭）：控制会话审批策略为 never（从不询问审批）时，模型通过 request_special_compaction 发起特殊压缩申请的实际行为——开启时审批直接通过（插件自行写入 approval/asked + approval/decided 审计对），特殊压缩随即执行；关闭时审批直接拒绝（与审批服务在 never 策略下的确定性行为一致）。策略为 ask 时无论此开关如何都走正常审批流程。仅在「压缩意图注入」开启时生效。')
    .volatile(),
  selfCompactTool: Schema.boolean()
    .default(true)
    .description('压缩意图注入：模型自主申请特殊压缩工具（默认开启）：开启「压缩意图注入」后，主模型（父代理）多一个 request_special_compaction 工具：可对自己的会话发起带保留意图的特殊压缩（与 /compact-sp 相同）。默认开启；关闭后工具不可用，已持有旧定义的调用会返回「已关闭」。仅在「压缩意图注入」开启时生效。当该开关和「最终防线」功能一同开启，且该会话的有效最终防线开关为开（命中配置用配置值，否则用全局值；不再有生效模型列表）时，特殊压缩工具描述新增一句「上下文余量不足时应优先完成交接，随后尝试调用该工具来主导压缩方向」。')
    .volatile(),
  profiles: Schema.array(Schema.object({
    name: Schema.string()
      .required()
      .pattern(/\S/)
      .description('配置名称（必填非空）。'),
    models: Schema.string()
      .default('')
      .description('路由令牌：逗号或空格分隔，大小写不敏感。* 匹配任意路由；不含 / 的令牌匹配该 provider 下全部模型；含 / 的令牌精确匹配 provider/model。优先级 精确 > provider 前缀 > 通配；留空=该配置永不命中。'),
    tier: Schema.string()
      .description('覆盖全局档位（off / temporary / manual / forbid）；未填=跟随全局。'),
    spareOverflow: Schema.boolean()
      .description('覆盖全局 spareOverflow；未填=跟随全局。'),
    overflowTakeover: Schema.boolean()
      .description('覆盖全局 overflowTakeover；未填=跟随全局。'),
    promptBar: Schema.boolean()
      .description('覆盖全局 promptBar；未填=跟随全局。'),
    guidedCompaction: Schema.boolean()
      .description('覆盖全局 guidedCompaction；未填=跟随全局。开启同样会改变压缩语义。'),
    guidedKeepRounds: Schema.number()
      .min(0)
      .max(20)
      .step(1)
      .description('覆盖全局 guidedKeepRounds；未填=跟随全局。'),
    subagentCompactTool: Schema.boolean()
      .description('覆盖全局 subagentCompactTool；未填=跟随全局。'),
    selfCompactNeverAutoApprove: Schema.boolean()
      .description('覆盖全局 selfCompactNeverAutoApprove；未填=跟随全局。'),
    selfCompactTool: Schema.boolean()
      .description('覆盖全局 selfCompactTool；未填=跟随全局。'),
    revealAhead: Schema.number()
      .min(0.02)
      .max(0.95)
      .step(0.01)
      .description('覆盖全局 revealAhead（占用仪表/余量提示的提前量）；未填=跟随全局。'),
    autoResume: Schema.string()
      .description('覆盖全局 autoResume 模式（off / continue / recover）；未填=跟随全局。'),
    autoResumeMax: Schema.number()
      .min(1)
      .max(9)
      .step(1)
      .description('覆盖全局 autoResumeMax（连续自动恢复次数上限）；未填=跟随全局。'),
    autoResumeMinTail: Schema.number()
      .min(0)
      .step(1)
      .description('覆盖全局 autoResumeMinTail（recover 档的压缩门槛 token）；未填=跟随全局。'),
    outputGuard: Schema.string()
      .description('覆盖全局 outputGuard（auto / off）；未填=跟随全局。'),
    warmup: Schema.boolean()
      .description('覆盖全局 warmup；未填=跟随全局。此配置开启时，对该配置命中的会话生效（生效模型隐式=本配置 models）。'),
    warmupIdleMs: Schema.number()
      .min(0)
      .step(500)
      .description('覆盖全局 warmupIdleMs；未填=跟随全局。'),
    warmupAwaitMaxMs: Schema.number()
      .min(0)
      .step(5000)
      .description('覆盖全局 warmupAwaitMaxMs；未填=跟随全局。'),
    contextAware: Schema.boolean()
      .description('覆盖全局 contextAware；未填=跟随全局。此配置开启时，对该配置命中的会话生效（生效模型隐式=本配置 models）。'),
    contextAwareTool: Schema.boolean()
      .description('覆盖全局 contextAwareTool；未填=跟随全局。'),
    contextAwareNote: Schema.string()
      .description('覆盖全局 contextAwareNote 模板；未填=跟随全局。'),
    finalDefense: Schema.boolean()
      .description('覆盖全局 finalDefense；未填=跟随全局。此配置开启时，对该配置命中的会话生效（生效模型隐式=本配置 models，配置关会压过全局开）。'),
    finalDefensePercent: Schema.number()
      .min(0)
      .max(100)
      .description('覆盖全局 finalDefensePercent；未填=跟随全局。'),
    finalDefenseTokens: Schema.number()
      .min(0)
      .description('覆盖全局 finalDefenseTokens；未填=跟随全局。'),
    finalDefenseNote: Schema.string()
      .description('覆盖全局 finalDefenseNote 模板；未填=跟随全局。'),
  }))
    .default([])
    .description('多配置（volatile 数组）：按路由把各设置项（除本数组自身、subagentExempt 与三个已废弃的生效模型字段外的全部可覆盖键）覆盖到单个会话；未填字段跟随全局。路由令牌三档匹配（大小写不敏感）：`*` 匹配任意路由；不含 `/` 的令牌匹配该 provider 下全部模型；含 `/` 的令牌精确匹配 provider/model 整串；特异性 精确>provider 前缀>通配，多配置命中取最高特异性；models 留空=永不命中；无命中回退全局配置。主会话在创建、首个 pre-step 或插件挂载时解析；子代理仅在「子代理豁免」关闭时于每次运行开始（subagent/start）按自身路由解析；会话内不重解析，配置改动只影响新对话/重载。同一路由以最高特异性命中多个配置=冲突：该会话压缩控制全部停用并回退 DSH 原生（trace/profile-conflict、state.json 与设置页警示）。')
    .volatile(),
  revealAhead: Schema.number()
    .min(0.02)
    .max(0.95)
    .step(0.01)
    .default(0.2)
    .description('对话内占用仪表的提前量：占用距压缩点不足这个比例时（默认 0.2 = 还剩 20% 就到压缩点；调大可提前亮出，0.95 ≈ 5% 占用即显示），在对话流该回合尾部亮出"百分比（token 数）"仪表与档位切换；未达阈值不展示。压缩点直接按当前压缩引擎的生效配置（thresholdRatio / headroomTokens / modelPolicies）计算，不依赖 dsh-compaction-policy。')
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
    .description('压缩后无感预热（实验功能）：开启后，执行完压缩时向模型发一次 prefill 请求，引导模型重读压缩后的新上下文；期间发出的新对话请求暂存在 DSH 里，等预热完毕再送出，用户视角无感。相当于在空闲时静默完成重读，减少压缩后第一轮对话的等待时间。局限：没有减少实际消耗的时间，只是把重读环节放到下一次输入前；会引入 1 token 的冗余输出（无法构造零输出请求）；即使压缩后不再发新请求，这轮预热成本也要付。默认关闭。生效语义（0.6.4）：开关按会话有效——会话命中的配置显式设置了本项则以配置为准（配置关会压过全局开），未命中配置或配置未填则跟随全局；不再有单独的生效模型列表：命中配置且配置开=对该配置路由的会话生效，全局开=对所有模型生效；/warmup 命令始终可手动自检。')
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
    .description('已废弃（deprecated，0.6.4）：不再被读取，保留字段仅为兼容旧配置校验。预热改为按会话命中的配置开关生效（见 warmup）：命中配置且该配置开启=生效，配置显式关闭会压过全局开，未命中配置跟随全局开关（全局开=全部模型生效）。原语义（仅历史参考）：压缩后无感预热仅对这些模型生效：provider 或 provider/model，逗号或空格分隔，大小写不敏感子串匹配；* 或留空 = 所有模型。')
    .volatile(),
  contextAware: Schema.boolean()
    .default(false)
    .description('上下文感知（实验功能，默认关闭）：当上下文占用仪表开始显示（占用越过 compactionPoint × (1 − revealAhead)）时，在每一轮的首个请求前向模型注入一条「当前上下文余量还有 N token」的运行时上下文（最大上下文 − 当前已用）；并提供查询工具 context_headroom，在工具真正执行时现测余量（结果下一步到达模型）。同一回合内文本冻结，避免每步刷屏。生效语义（0.6.4）：开关按会话有效——会话命中的配置显式设置了本项则以配置为准（配置关会压过全局开），未命中配置或配置未填则跟随全局；不再按生效模型列表过滤：命中配置且配置开=该会话生效，全局开=全部模型生效。')
    .volatile(),
  contextAwareModels: Schema.string()
    .default('*')
    .description('已废弃（deprecated，0.6.4）：不再被读取，保留字段仅为兼容旧配置校验。上下文感知改为按会话命中的配置开关生效（见 contextAware）：命中配置且该配置开启=生效，配置显式关闭会压过全局开，未命中配置跟随全局开关（全局开=全部模型生效）。原语义（仅历史参考）：上下文感知仅对这些模型生效：provider 或 provider/model，逗号或空格分隔，大小写不敏感子串匹配。')
    .volatile(),
  contextAwareTool: Schema.boolean()
    .default(true)
    .description('上下文感知开启且路由命中时，给该会话的模型注册查询工具 context_headroom：执行时实时测一次，返回发起调用时的上下文余量、已用、窗口、压缩点与占用率，并附带压缩状态（是否有压缩进行中、最近一次特殊压缩结果、溢出接管是否已武装及触发门槛）；结果在下一步进入模型上下文。关闭后只注入提示、不暴露工具。')
    .volatile(),
  contextAwareNote: Schema.string()
    .default(CONTEXT_AWARE_NOTE_DEFAULT)
    .description('余量提示的注入模板。占位符：{remaining}（最大上下文 − 当前已用）、{used}、{window}、{point}（压缩点）、{toCompaction}（距压缩点）、{percent}（占用百分比）、{toolHint}（工具开启时的调用提示，否则为空）。留空回退默认模板。')
    .volatile(),
  finalDefense: Schema.boolean()
    .default(false)
    .description('最终防线（实验功能，默认关闭）：当模型正在思考（已输出思考内容、但本次响应尚未开始输出正文或调用工具）时，或工具结果返回进入上下文之后，若当前剩余输出空间（模型上下文窗口 − 当前已用 token）降到阈值以内，就向该会话插入一条自定义提醒消息，要求模型立刻收尾、总结进度，必要时写交接文档。超过阈值期间无论由哪种时机触发都只触发一次；占用回落到阈值之外（如压缩成功）后再次超过阈值，可再次触发。生效语义（0.6.4）：开关按会话有效——会话命中的配置显式设置了本项则以配置为准（配置关会压过全局开），未命中配置或配置未填则跟随全局；不再按生效模型列表过滤：命中配置且配置开=该会话生效，全局开=全部模型生效。')
    .volatile(),
  finalDefenseModels: Schema.string()
    .default('*')
    .description('已废弃（deprecated，0.6.4）：不再被读取，保留字段仅为兼容旧配置校验。最终防线改为按会话命中的配置开关生效（见 finalDefense）：命中配置且该配置开启=生效，配置显式关闭会压过全局开，未命中配置跟随全局开关（全局开=全部模型生效）。原语义（仅历史参考）：最终防线仅对这些模型生效：provider 或 provider/model，逗号或空格分隔，大小写不敏感子串匹配。')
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

const TIERS = ['off', 'temporary', 'manual', 'forbid']
/** profiles 元素里允许覆盖的全部 volatile 字段（未填 = 跟随全局）。除 profiles 自身、subagentExempt（仅全局）与三个已废弃的 *Models 字段外，全部 volatile 键都可按配置覆盖。 */
const PROFILE_SETTING_KEYS = [
  'tier', 'spareOverflow', 'overflowTakeover', 'promptBar', 'guidedCompaction',
  'guidedKeepRounds', 'subagentCompactTool', 'selfCompactNeverAutoApprove', 'selfCompactTool',
  'revealAhead', 'autoResume', 'autoResumeMax', 'autoResumeMinTail', 'outputGuard',
  'warmup', 'warmupIdleMs', 'warmupAwaitMaxMs',
  'contextAware', 'contextAwareTool', 'contextAwareNote',
  'finalDefense', 'finalDefensePercent', 'finalDefenseTokens', 'finalDefenseNote',
]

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
/** DSH 0.4.0-alpha.2+ 的默认压力比例与预留余量（引擎配置不可读时的回退值）。 */
const DEFAULT_THRESHOLD_RATIO = 0.9
const DEFAULT_HEADROOM_TOKENS = 32_768
/** <=0.4.0-alpha.1 的旧默认（旧公式还会扣请求输出预留）。 */
const LEGACY_DEFAULT_THRESHOLD_RATIO = 0.8
const LEGACY_DEFAULT_HEADROOM_TOKENS = 65_536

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
/** 特殊压缩高占用失败后一次性放宽的预接管余量：在下一个压力检查点，
 *  只要 totalTokens + 本余量 >= 窗口就尝试接管（仍走完整可行性判定与档位约束）。
 *  8192 覆盖本次真机场景：194811 + 8192 >= 200000，而普通 4096 余量不触发。 */
const TAKEOVER_ARMED_PREEMPT_MARGIN = 8192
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

/* --- 模型自主申请：带意图的特殊压缩（v0.6.0） --- */
/** 主模型可见的工具名：对自己的会话发起一次带保留意图的特殊压缩。 */
const SELF_COMPACT_TOOL = 'request_special_compaction'
/** 特殊压缩工具描述里按当前路由追加的最终防线联动句（英文）。 */
const SELF_COMPACT_FINAL_DEFENSE_HINT = 'When context headroom is low, prioritize completing the handoff first, then try calling this tool to steer the compaction direction.'
/** 特殊压缩中止/失败后，插件经 agent.inject 投给下一步的提示消息 source.kind。 */
const SELF_COMPACT_NOTICE_SOURCE_KIND = 'refuse-compaction:self-compact-notice'
/** 回合内压缩时原样保留的最近步数（自己的会话正在回合中，与子代理路径同口径）。 */
const SELF_COMPACT_KEEP_STEPS = 2
/** 审批 reason 里意图摘录的上限字符数（完整意图进摘要提示，审批卡只放摘录）。 */
const SELF_COMPACT_REASON_INTENT_CHARS = 160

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

/** 压缩意图注入总开关：默认关闭，只有字面 true 开启（缺省/undefined 视为关）。 */
function guidedCompactionOn(config) {
  return readValue(config?.guidedCompaction) === true
}

/** 子代理豁免总开关：默认开启，只有字面 false 关闭。 */
function subagentExemptOn(config) {
  return readValue(config?.subagentExempt) !== false
}

/**
 * 解析 profiles：接受原始数组（schema / 设置页写回的 {name, models, ...settings}）或已解析快照
 * （{name, models:string[], settings}）。models 逗号/空格分隔，lower+trim+去重；name 为空跳过；
 * settings 只保留可覆盖键（PROFILE_SETTING_KEYS）里已填（非 undefined/null）的字段（未填 = 跟随全局）。
 */
function parseProfiles(raw) {
  const list = readValue(raw)
  if (!Array.isArray(list)) return []
  const parsed = []
  for (const item of list) {
    if (item === null || typeof item !== 'object') continue
    const name = String(item.name ?? '').trim()
    if (name === '') continue
    const rawModels = Array.isArray(item.models) ? item.models.join(' ') : item.models
    const models = [...new Set(
      String(rawModels ?? '').split(/[,\s]+/).map(token => token.trim().toLowerCase()).filter(Boolean),
    )]
    const source = item.settings !== null && typeof item.settings === 'object' ? item.settings : item
    const settings = {}
    for (const key of PROFILE_SETTING_KEYS) {
      const value = readValue(source[key])
      if (value !== undefined && value !== null) settings[key] = value
    }
    parsed.push({ name, models, settings })
  }
  return parsed
}

/**
 * 路由匹配（v0.6.5 起三档粒度，大小写不敏感）：models 令牌 `*` 匹配任意路由（通配，
 * 特异性 0）；不含 `/` 的令牌匹配该 provider 下全部模型（前缀 `token/`，特异性 1）；
 * 含 `/` 的令牌精确匹配 provider/model 整串（特异性 2）。路由残缺（provider 或 model
 * 为空）不命中；models 留空永不命中。多配置命中取最高特异性；同特异性仍跨配置并列才
 * 视为冲突（通配/前缀不再与更精确命中冲突）。
 */
function matchProfiles(profiles, provider, model) {
  const list = parseProfiles(profiles)
  const p = typeof provider === 'string' ? provider.trim().toLowerCase() : ''
  const m = typeof model === 'string' ? model.trim().toLowerCase() : ''
  if (p === '' || m === '') return { hits: [], conflict: false }
  const token = p + '/' + m
  const scored = []
  for (const profile of list) {
    let level = -1
    for (const t of profile.models) {
      if (t === '*') level = Math.max(level, 0)
      else if (t === token) level = Math.max(level, 2)
      else if (t !== '' && token.startsWith(t + '/')) level = Math.max(level, 1)
    }
    if (level >= 0) scored.push({ profile, level })
  }
  if (scored.length === 0) return { hits: [], conflict: false }
  const top = scored.reduce((a, b) => (b.level > a.level ? b : a))
  const hits = scored.filter(s => s.level === top.level).map(s => s.profile)
  return { hits, conflict: hits.length > 1 }
}

/**
 * 压缩意图注入的子项：子代理压缩工具（compact_subagent）开关。默认开启（仅字面 false
 * 关闭）；是否实际生效还要看 guidedCompaction 总开关——关闭总开关时工具不可见、已排队意图作废。
 */
function subagentCompactToolOn(config) {
  return readValue(config?.subagentCompactTool) !== false
}

/**
 * 压缩意图注入的子项：审批策略为 never 时，特殊压缩申请自动放行开关。默认关闭
 * （仅字面 true 启用）；只影响审批策略为 never 时的行为，策略为 ask 时与此开关无关。
 */
function selfCompactNeverAutoApproveOn(config) {
  return readValue(config?.selfCompactNeverAutoApprove) === true
}

/**
 * 压缩意图注入的子项：模型自主申请特殊压缩工具（request_special_compaction）开关。
 * 默认开启（仅字面 false 关闭）；是否实际生效还要看 guidedCompaction 总开关。
 */
function selfCompactToolOn(config) {
  return readValue(config?.selfCompactTool) !== false
}

/** 清掉残留的引导态与待消费意图（关闭后不再回魂）。 */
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

export {
  CONTEXT_AWARE_CONTEXT_ORDER, CONTEXT_AWARE_NOTE_DEFAULT, CONTEXT_AWARE_TOOL, CONTEXT_AWARE_TOOL_HINT,
  TEMP_TURNS, SWITCH_OCCUPANCY, LINK_RELEASE_OCCUPANCY, COMPACT_NOW_TIMEOUT_MS, DEFAULT_THRESHOLD_RATIO,
  DEFAULT_HEADROOM_TOKENS, LEGACY_DEFAULT_THRESHOLD_RATIO, LEGACY_DEFAULT_HEADROOM_TOKENS,
  RESUME_SOURCE_KIND, RESUME_TEXT, RESUME_SUMMARY_MAX_TOKENS, RESUME_TAIL_CHARS,
  TAKEOVER_SUMMARY_RATIO, TAKEOVER_FRAMING_TOKENS, TAKEOVER_DIRECTIVE_TOKENS, TAKEOVER_SAFETY_MARGIN,
  TAKEOVER_MIN_SUMMARY_OUTPUT_TOKENS, TAKEOVER_PREEMPT_MARGIN, TAKEOVER_ARMED_PREEMPT_MARGIN, TAKEOVER_FALLBACK_SUMMARY_MAX_TOKENS,
  TAKEOVER_SUMMARY_INSTRUCTION, GUIDE_ROUNDS_MAX_CHARS, GUIDE_INTENT_MAX_CHARS, GUIDE_BLOCK_MARKER,
  SUBAGENT_COMPACT_TOOL, SUBAGENT_NOTICE_SOURCE_KIND, SUBAGENT_COMPACT_MAX_RETRIES, SUBAGENT_COMPACT_TTL_MS,
  SUBAGENT_COMPACT_KEEP_STEPS, OUTPUT_GUARD_SAFETY, OUTPUT_GUARD_MIN_TOKENS, EXA_BRIDGE,
  SELF_COMPACT_TOOL, SELF_COMPACT_FINAL_DEFENSE_HINT, SELF_COMPACT_NOTICE_SOURCE_KIND, SELF_COMPACT_KEEP_STEPS, SELF_COMPACT_REASON_INTENT_CHARS,
  FINAL_DEFENSE_SOURCE_KIND, readValue, globalTierOf, autoResumeOf, autoResumeMaxOf, autoResumeMinTailOf,
  outputGuardOf, guidedKeepRoundsOf, guidedCompactionOn, subagentExemptOn, parseProfiles, matchProfiles,
  subagentCompactToolOn, clearGuideStateOf,
  selfCompactNeverAutoApproveOn, selfCompactToolOn,
  PROFILE_SETTING_KEYS,
  warmupIdleMsOf, warmupAwaitMaxMsOf, modelAllowedFor, contextAwareOn, finalDefenseOn,
  finalDefenseHasThreshold, finalDefenseThresholdTokens, renderFinalDefenseNote, revealAheadOf, routeLabel,
}
