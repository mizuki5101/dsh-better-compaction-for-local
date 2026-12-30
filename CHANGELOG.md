# 更新日志

本文件记录 `dsh-better-compaction-for-local` 的版本变更，按版本倒序排列。新版本按「新增 / 变更 / 修复」分组，历史条目保留原始格式与当时的措辞；测试数量均为当次发布时的记录。

## [Unreleased]

## [0.6.5] - 2026-12-30

### 变更

- 设置页文案更名：「对话内提示条」→「对话内拦截提示条」、多配置覆盖行「提示条」→「拦截提示条」（英文同步 interception prompt bar），与 F1 占用仪表区分。
- 多配置（profiles）路由令牌改三档粒度：`*` 通配任意路由、不含 `/` 的令牌匹配该 provider 下全部模型、含 `/` 的令牌精确匹配 provider/model 整串；匹配特异性 精确>provider 前缀>通配，多配置命中取最高特异性，同特异性跨配置并列仍视为冲突；修复命名配置 models 只写 provider 名（如 `basalt`）时永不命中、其 promptBar/spareOverflow 等覆盖不生效的问题。
- 设置页「多配置」与「模型路由」说明同步三档令牌语义和优先级（精确 > provider > 通配；同优先级并列才冲突）；冲突警示覆盖 `*` 与 provider 前缀的同档重复，中英文案同步。

### 修复

- 补回 `package.json` 的 `repository` 字段（指向本 GitHub 仓库）：0.6.4 丢失该字段，插件目录（awesome-dsh-plugin）无法把 npm 包关联回本仓库，插件市场因此不再显示 npm 下载量；0.6.5 发布后随 npm latest 恢复。

## [0.6.4] - 2026-12-28

### 新增

- 设置页重构为「快速配置 / 自定义配置」两页（顶部按钮切换，纯客户端，默认快速）：快速页最上方为全局子代理豁免开关（不在折叠卡片内、自定义页不可见）+ 提醒句「模型名没有命中任何配置时将跟随全局配置」+ 多配置编辑器（12 个覆盖字段：tier/spareOverflow/overflowTakeover/promptBar/guidedCompaction/subagentCompactTool/selfCompactNeverAutoApprove/selfCompactTool/autoResume/warmup/contextAware/finalDefense；不含「最近 N 轮参考」；命名配置上限 4 个，满上限禁用新增并提示）。
- 自定义页顶部不折叠的「当前修改的配置」选择器（默认全局配置；快速页保存过的配置名可选；与快速页双向同步）；其余功能按九块折叠（perm-gate DrawerGroup 模式：头部实时摘要、body 仅展开渲染）；选中命名配置时各项直接显示当前生效值，修改即写为该配置覆盖，逐项提供「重置回跟随全局」清除覆盖。

### 变更

- profiles 可覆盖键由 9 个扩展为 24 个（除 profiles 自身、subagentExempt 与三个 Models 字段外的全部 volatile 键；扁平元素结构，未填=跟随全局）；autoResumeMax/autoResumeMinTail 可按配置覆盖但不进快速编辑器。
- warmup/contextAware/finalDefense 的模型门控（modelAllowedFor）移除，改会话有效语义：命名配置开=命中该配置路由生效、配置关压过全局开、未命中=全局开关（开=全部模型）；autoResume 模式、revealAhead、outputGuard 同改会话有效。
- 三个「生效模型」字段（warmupModels/contextAwareModels/finalDefenseModels）废弃：UI 隐藏、门控不读、schema 保留占位（词典键保留）。
- state.json per-session 改会话有效值（resume.mode/resume.max、contextAware.enabled/tool、finalDefense.enabled/percent/tokens/threshold、outputGuard，新增 revealAhead 可选键）；顶层键不变。
- 配置冲突会话：压缩控制族仍停用回退原生；三功能回退全局开关。
- 占用仪表（RefuseGauge）revealAhead 优先取 state.revealAhead（会话生效/命名配置覆盖），缺失回落表单快照。
- `spareOverflow` 更名「溢出兜底放行」并改默认**开启**（原关闭）：禁止档下原生溢出恢复被拦截会导致上下文超限时对话彻底不可用，故默认放行；描述同步更新（开关关时原生恢复与接管均被拦、开启后溢出走原生恢复或接管）。
- `overflowTakeover` 描述补充「该功能仅为了防止上下文过短时原生溢出恢复失效而导致的对话不可用；开启会改变压缩语义，其压缩行为不再等于 DSH 原生」（默认原本即关闭，未变）。
- 测试 282 → 295 全绿（241 host + 54 client）。
## [0.6.3] - 2026-12-28

### 新增

- 子代理豁免开关（`subagentExempt`，默认开启）：开启时子代理会话的引擎自动压缩完全交给 DSH 原生——不做档位拦截/询问、不做溢出接管、摘要不做压缩意图注入；父侧 `compact_subagent` 工具与意图、子代理读数上报、上下文感知、最终防线、截断自动恢复均不受影响。关闭后子代理会话与主会话一样受档位治理，并在每次子代理运行开始（`subagent/start`）按自身路由参与多配置匹配。`state.json` 顶层暴露 `subagentExempt`。
- 多配置（`profiles`，volatile 数组 + 设置页自定义编辑器）：每条配置含名称、路由令牌（逗号/空格分隔的精确 `provider/model`，大小写不敏感整串相等，不支持子串与 `*`；留空=该配置永不命中）与压缩控制族覆盖（`tier`/`spareOverflow`/`overflowTakeover`/`promptBar`/`guidedCompaction` 及四子项 `guidedKeepRounds`/`subagentCompactTool`/`selfCompactNeverAutoApprove`/`selfCompactTool`；未填=跟随全局）。命中单条→该会话单独生效；无命中→回退全局配置；同一路由命中多条→冲突，该会话压缩控制全部停用并回退 DSH 原生（trace `profile-conflict`、`state.json` `profileConflict`、设置页警示横幅，不阻断保存）。主会话在创建/首个 pre-step/插件挂载时解析，子代理仅在豁免关闭时于 `subagent/start` 解析；会话内不重解析，配置改动只影响新对话/重载。`state.json` 顶层暴露 normalized `profiles`，per-session 暴露 `profile`/`profileConflict`。

### 变更

- 「压缩意图注入」（`guidedCompaction`）默认值改回**关闭**：仅显式 `true` 开启（缺省/`undefined`/`false` 均视为关）；schema 与设置页声明「开启会改变压缩语义：摘要请求会附加保留意图与最近 N 轮参考块，摘要与压缩行为不再等于 DSH 原生」，移除「默认开启」措辞；设置页总开关与四子项可见条件由 `!== false` 改为 `=== true`。
- 压缩控制族（`tier`/`spareOverflow`/`overflowTakeover`/`promptBar`/`guidedCompaction` 及四子项）的读取在命中配置时改为「会话有效配置」（profile 覆盖优先，否则全局）：涉及 `engine.js` 决策与摘要注入、`prompts.js` 参考轮数、`state.js` 档位族、`index.js` peekTier 与 `/compact-sp`、`self-compaction.js` 工具门控、`context-awareness.js` 仪表读数、`http.js` state.json 与 guide 路由。`outputGuard`/`warmup`/`contextAware`/`finalDefense`/`autoResume` 保持全局。全局改档清覆盖时保留多配置快照（会话内不重解析）。
- 新增 trace 事件 `profile-resolved`（命中）、`profile-conflict`（冲突）、`subagent-exempt`（豁免开时子代理跳过解析）；`mounted` trace 增加 `subagentExempt`/`profiles`。
- 测试 282 项全绿（235 host + 47 client，基线 264 = 221 + 43）：翻转 `guidedCompaction` 默认关与子项可见性断言，新增 `subagentExempt` 两态、`parseProfiles`/`matchProfiles` 精确匹配、命中/无命中/冲突、解析时机、父侧工具与读数不受豁免影响、state.json、工具门控、上下文感知、引擎溢出覆盖等用例。

## [0.6.2] - 2026-12-27

### 新增

- 设置页「压缩意图注入」新增子开关「模型自主申请特殊压缩工具」（`selfCompactTool`，默认开启）：关闭后主模型不再看到 `request_special_compaction`（子代理依旧不提供）；运行中关闭会立即撤销工具，已持有旧定义的调用返回「已关闭」，不进入审批、不压缩。`state.json` 的 `guide.selfCompactTool` 暴露实时状态。
- 最终防线联动：当 `selfCompactTool` 与「最终防线」同时开启、当前路由命中「最终防线生效模型」时，特殊压缩工具描述追加英文提示「When context headroom is low, prioritize completing the handoff first, then try calling this tool to steer the compaction direction.」；最终防线开关或路由/生效模型变化导致描述变化时，下一次对账自动撤销旧注册并按新描述重注册。
- README 安装说明新增「从插件市场安装」「npm 安装」「从 dsh 自带的插件管理器安装」三种方式，并补充配置表、条件显示、状态上报与测试计数。

### 变更

- 「压缩意图注入」转为正式功能并默认开启：`guidedCompaction` 缺省 / `undefined` / 非 `false` 均视为开启，仅显式 `false` 关闭；关闭时仍保持原行为（摘要零注入、不接管输入框、`guide/begin` 与 `guide/commit` 被拒、子项隐藏）。设置页默认显示总开关及其子项，相关标签与说明移除「实验功能 / 默认关闭」措辞。
- 设置页新增子开关的中英文标签与说明（包含最终防线联动说明），`lib/config.js` schema 同步；主模型工具定义追加的是英文联动句，中文说明仅供用户知情。
- `/compact-sp` 命令描述与错误提示移除「实验功能」措辞；`mounted` trace 增加 `selfCompactTool`。
- 测试 264 项全绿（221 host + 43 client）：翻转默认开启相关断言，新增 `selfCompactTool` schema 默认值、注册/撤销与旧定义执行门控、按路由的最终防线描述联动、描述变化重注册、`state.json` 与设置页交互/词典测试。

## [0.6.1] - 2026-12-27

### 新增

- 特殊压缩中止或失败后，模型下一步会收到一次性提示：说明中止原因（调用方取消/超时、插件自有超时、上下文不足、provider 错误）、所处阶段、耗时、compactionId，以及溢出接管是否已武装与触发门槛；不再只能凭工具超时和仍然偏高的占用率猜测「没有压缩」。
- `request_special_compaction` 返回结构化结果：新增 `aborted` / `busy` 结果，以及 `cause`、`phase`、`elapsedMs`、`approvalMs`、`compactionMs`、`compactionId`、`signalSource`、`takeoverArmed` 等字段；已有特殊压缩或溢出接管进行中时返回 `busy`，不再重复审批或并发压缩。
- `context_headroom` 新增压缩状态：是否有压缩进行中、最近一次特殊压缩的结果/原因/阶段/耗时、溢出接管是否已武装、当前预接管余量与触发门槛、当前档位；同时返回测量时间 `sampledAt`。
- 特殊压缩在高占用下失败后主动武装溢出接管：下一次压力检查使用 8192 token 的放宽预接管余量（普通为 4096），仍保留档位约束与可行性判定；成功后解除武装。
- 工具描述与 README 明确：大历史下特殊压缩可能运行数分钟，审批等待和摘要都计入调用方预算；经 `run_code` 调用时必须给足 `timeoutMs`（或直接调用工具）。

### 变更

- 特殊压缩 trace 新增 `self-compact-start`，`self-compact-fail` 带 outcome/cause/phase/耗时/compactionId/信号来源，新增 `self-compact-notice`、`takeover-armed`、`takeover-arm-check`、`takeover-disarmed`、`compaction-defer` 等事件。
- pre-overflow 退役旧拦截提示条时改用新鲜 `pressureSnapshot`，trace 记录 `occupancySource='fresh-snapshot'`、`usedTokens`、`contextWindow` 与 `sampledAt`。
- `overflow-takeover` trace/state 区分预检估算 `postTokensEstimate` 与提交后实测 `postTokensMeasured`（含 `postMeasuredAt`），不再把估算值写成含混的 `postTokens`。
- 更正事件诊断文档对「120 秒插件内部超时」的误归因，并确认 `TAKEOVER_PREEMPT_MARGIN=4096`、`TAKEOVER_ARMED_PREEMPT_MARGIN=8192`。

### 修复

- 特殊压缩进行中（含等待审批）时，同一会话的压力压缩/模型切换压缩会延后（trace `compaction-defer`），不会并发启动第二路压缩。
- 测试 257 项全绿（215 host + 42 client），新增 7 项覆盖结构化中止、下一步提示、context_headroom 压缩状态、接管武装/档位约束、in-flight busy、错误分类与读数口径。

## [0.6.0] - 2026-12-27

### 新增

- 模型自主申请特殊压缩（`request_special_compaction`，压缩意图注入的子项，随总开关生效，子代理不提供）：主模型可以对**自己的会话**发起带保留意图的特殊压缩（与 `/compact-sp` 相同的意图注入）。请求先过会话审批：策略为 `ask` 时出审批卡（带 `callId`，卡可挂到流式工具调用上），批准后才执行压缩；策略为 `never` 时默认被审批服务确定性拒绝。新增设置项 `selfCompactNeverAutoApprove`（默认关）：开启后 `never` 策略下的申请直接通过（插件自行写入 `approval/asked` + `approval/decided` 审计对，与审批服务同款事件类型），特殊压缩随即执行；`ask` 策略无论开关如何都走正常审批流程。批准后只压缩较旧历史（本回合最近 2 步原文保留），不放行自动压缩（档位照常治理），绝不向模型抛错。
- 设置页「压缩意图注入」新增子开关「审批策略为 never 时自动放行模型的特殊压缩申请」（中英双语），与「子代理压缩工具」同一显示条件（总开关开启才可见）；`state.json` 的 `guide.selfCompactNeverAutoApprove` 暴露实时状态。
- 回合内压缩的区间选择抽取为共享函数 `selectTurnSafeRegion`（surface.js），子代理压缩路径与自主申请路径共用（行为不变，既有测试护航）。
- 测试 250 项全绿（208 host + 42 client），新增 14 项覆盖注册门控、子代理排除、各审批 outcome、never 策略开关两态、信号取消、审计对成对与 fail-closed、策略不可读回落、区间失败、设置页交互与词典键集。
- 真机验证：`request_special_compaction` 的三条审批路径——`ask` 出审批卡、批准后压缩；`never` 默认确定性拒绝；`never` + `selfCompactNeverAutoApprove` 开启时插件侧旁路（自写 `approval/asked` + `approval/decided` 审计对）——均在真实会话通过；`tools.execute` 内调 `engine.compactRegion` 的真机时序亦经确认。

## [0.5.1] - 2026-12-27

### 修复

- 修复插件热重载后旧 `webServer` 路由未注销，导致新的 `/refuse-compaction/*` 路由因重复注册失败、旧实例继续响应 `state.json` 的问题（表现：热重载后仪表/提示条仍用旧压缩点，旧实例持续报 `loader in inactive context`）。现在路由 effect 返回合并 disposer，卸载时全部注销；注册中途失败也会回滚已注册路由并记 `route-fail`。
- 从 0.5.0 热重载到 0.5.1 时，0.5.0 旧实例遗留的路由无法由其自身注销；安装 0.5.1 后请重启一次 DSH，让路由表回到干净状态（此后热重载正常）。
- 测试 236 项全绿（195 host + 41 client），新增 webServer 路由 disposer 回归。

## [0.5.0] - 2026-12-27

### 变更

- 兼容 DSH 0.4.0-rc.1：压缩点（仪表 / 输出守门 / 上下文感知 / 溢出接管预算）改为直接读取当前压缩引擎的生效配置（`thresholdRatio` / `headroomTokens` / 精确 `modelPolicies`），按宿主当前公式计算（0.4.0-alpha.2+ 默认 0.9 / 32768、不扣请求输出上限；旧宿主沿用 0.8 / 65536 与旧公式）。不再注入 `loader`，也不再读取 `dsh-compaction-policy` 的配置；禁用或卸载该插件不再改变本插件的压缩点与提示。`dsh.verifiedWith` 更新为 `0.4.0-rc.1`。
- DSH 0.4 的 `max-tokens` 截断恢复（输出被宿主裁低后触发的恢复压缩）改按普通自动压缩、由当前档位治理：`off` 放行原生，`temporary` / `manual` / `forbid` 照常拦截或询问；不再当作溢出恢复，不触发 `overflowTakeover`、`spareOverflow` 或提前接管。（`manual` 询问后若本回合批准则放行原生；DSH 仍会按自己的重试策略重发一次。）
- 压缩点自诊断 trace 由 `policy-scan` 改为 `engine-policy`（记录阈值公式新旧口径、引擎配置是否可读与生效阈值），并新增 `truncation-recovery` trace；`overflowTakeover` / `spareOverflow` 的说明明确只针对 provider 已确认的真实溢出。
- 测试 235 项全绿（194 host + 41 client）；新增阈值解耦（无 loader、无 compaction-policy 行、旧宿主兼容、modelPolicies 覆盖）与截断/真实溢出分流回归。

### 修复

- 修复禁用 `dsh-compaction-policy` 后，压缩点在 DSH 0.4.0-rc.1 仍按旧默认 0.8 计算而导致手动档提前询问、输出守门提前触发的问题；也修正了启用该插件时把压缩点错误等同于其策略阈值（真实触发点是引擎阈值与策略阈值的较大者）的偏差。
- 修复 DSH 0.4 在输出被裁低后 `max-tokens` 截断时误触发溢出接管的问题；同时截断恢复不再绕过 `manual` / `temporary` / `forbid` 档位（此前以 `context-overflow` 进入，非 forbid 档会被直接放行原生压缩）。

## [0.4.20] - 2026-12-19

### 变更

- 精简 `package.json` 的 `description` 为中英双语的一句话定位，不再向包元数据追加版本说明。
- 完整版本历史从 README 迁至本文件；README 顶部仅保留最近三个版本的摘要与入口。
- 更新发布手册：README 的功能章节与配置表照常同步，但版本记录只写入本文件；`CHANGELOG.md` 纳入 npm 包的文件白名单。
- `dsh.verifiedWith` 更新为 `0.3.0-rc.4`（开发、测试与真机会话核实所用版本）。
- 本版是 `0.4.16` 之后首次公开发布，包含下方 `0.4.17`–`0.4.19` 的子代理意图压缩工具、读数上报修复与设置开关。

## 历史版本（截至 0.4.19）

以下内容原样迁自 README 的「版本」一节。

- **0.4.19**：把「提供给主模型的子代理压缩工具 `compact_subagent`」做成设置页中「压缩意图注入（实验功能）」的子项开关。新增 volatile 配置 `subagentCompactTool`（boolean，**默认 `true`**）：客户端在「压缩意图注入：自动最近 N 轮参考」下方渲染「压缩意图注入：子代理压缩工具」开关（中英双语词典、开启/关闭文案），显示条件与最近 N 轮参考完全一致——仅 `guidedCompaction` 开启时可见，总开关关闭时隐藏且保存值保留。Host 侧工具注册与执行同时要求 `guidedCompaction` 开启且 `subagentCompactTool !== false`（缺省视为开）；关闭后下一次对账撤销父代理作用域里的工具，旧定义调用返回「已关闭」且不压缩；关闭前已排队但尚未执行的意图在子代理下一个 pre-step 丢弃（`why=tool-disabled` / `guided-disabled`，重新开启不复活）。`state.json` 的 `guide`/mounted trace 同步反映开关状态。测试 232 项全绿（191 host + 41 client，新增 3 项：host 默认值/注册/执行门控与排队作废各一，client 子开关可见性/默认开/切换写回/词典齐全一项）。
- **0.4.18**：修 `compact_subagent` 在真机测试中暴露的两个缺陷（v0.4.17 的测试 mock 未复现真实释放时序）。① **返回结果后的占用读数全为 null**：DSH `finishDisposal` 先 `handle.dispose()`（触发 `agent/disposed`，插件清掉 `sessionAgents` 引用）再发 `subagent/end`，原实现到 `subagent/end` 才现测，此时既无活 agent 也无 `sessionAgents` 映射 → `used/occupancy/remaining` 全 null、无 `subagent-usage-notice`。现改为在 `agent/turn-stopping`（及每个 pre-step）agent 仍存活时同步测一次存入登记行 `lastReading` 并 trace `subagent-reading`；`subagent/end` 用缓存上报（trace `readingSource: cached`），工具结果对已释放子代理也带缓存读数。② **「立即压缩」实际走了冷会话路径却显示「正在回合中」**：主模型在子代理结束后再调用是常态（实测结束到调用间隔约 9 秒，其间自然结算已释放 agent），原实现排了队但文案误导，且排队意图存在 `sessionStates`、会被改档清空。现工具返回 `reason=released/running/busy`，文案分别说明：已释放=意图已保存、下次被新任务唤醒后的首个 pre-step 在新任务进入模型前执行；回合中=下个步骤边界执行。排队意图移到登记行 `row.pending`，改档清空 `sessionStates` 不再丢失；执行成功后设 `resumeJustCompactedTurn` 防同回合二次自动压缩。测试 229 项全绿（189 host + 40 client，新增 2 项真实时序回归：`turn-stopping → agent/disposed → subagent/end` 仍上报读数；已释放子代理被新任务唤醒后的首个 pre-step 按意图回合内压缩并保留最近 2 步）。
- **0.4.17**：新增 **`compact_subagent`**（「压缩意图注入」的子项）：主模型对一个子代理发起**带保留意图的特殊压缩**，把「这次摘要保留什么」交给管理者判断；**主模型没有放行权**——子代理的自动压缩仍由档位拦截，工具不写 `allowOnceTurn`。子代理空闲时立即 `compactNow`；回合中或已释放时意图排队，在它下一个 pre-step 回合内 `compactRegion`（保留最近 2 步所在的完整回合）；失败重试 1 次后丢弃，30 分钟过期。配套两条读数上报：`subagent/end` 时 `inject` 子代理压力读数给父代理；子代理触发最终防线时 `steer` 唤醒父代理。工具只在意图注入开启时注册进父 agent 作用域，子代理看不到。测试 227 项全绿（187 host + 40 client，新增 10 项）。
- **0.4.16**：修 `/compact-sp` 两处体验缺陷。① 空闲旧会话报「还没有已完成的回合」：`currentTurn` 是进程内状态，重启 / 热重载 / 全局改档后丢失，即使持久化历史里已有闭合回合也过不了新会话守卫。现在 `agent` 接管、`state.json` 轮询与 `/compact-sp` 调用时会从会话日志的最近 `turn/end` 冷恢复「最近闭合回合 + 1」（trace `turn-recovered`），引导锚点与仪表活尾判据一致；真正的新会话（日志无已闭合回合）仍按原样报错。② `/compact-sp` 一次性压缩结果显示为不可展开的通用命令卡：传入的 `commandId` 会写进压缩事件的 `sourceCommandId`，DSH 将其归入自定义命令的 `command` 节点，而只有内置 `/compact` 会渲染为整合压缩卡。改为不向 `engine.compactNow` 传 `commandId`，压缩事件走原生 `compaction` 节点，可看统计并展开摘要；命令回执仍保留。测试 217 项全绿（177 host + 40 client）。
- **0.4.15**：加固引导态客户端接管注册：模块 `inject` 已声明 `uiSession` 并优先直接读取 `ctx.uiSession`（官方客户端插件写法），同时保留旧的 `ctx.inject(['uiSession'])` 兜底（两条路径去重）。修复本机在 0.4.13 后（手动点提示条「立即压缩」或 `/compact-sp` 不带参数）进入引导态仍看不到接管输入框与 composer 内「取消」按钮的问题；提示条取消与输入框取消均可用。测试 214 项全绿。
- **0.4.14**：修引导态输入框不接管 / composer 内无「取消」按钮：客户端模块 `inject` 声明补上 `uiSession`，并直接读取 `ctx.uiSession` 注册 pending interaction 与 `conversation.composer` 槽。DSH 动态客户端插件 ctx 不提供 `ctx.inject()`（旧代码 `if (typeof ctx.inject === 'function')` 恒假），导致 `guideRuntime.publisher` 永远为 null、composer 槽从未注册 → 进入引导态后不会出现接管输入框，自然也没有输入框里的「取消」按钮。修复后：提示条「立即压缩」与 `/compact-sp` 两种引导入口都接管输入框并显示「取消」按钮（前者还可点提示条上的取消）。测试 214 项全绿。
- **0.4.13**：修 `/compact-sp` 带参数形态不生效（半成品缺陷）：注册时补上 `input: { hint: ... }`。DSH 的 `dsh-client-ui-commands` 只对声明了 `input` 的宿主命令做参数 claim；缺该声明时，不带参数的 `/compact-sp` 正常执行，但 `/compact-sp 重点保留…` 按 Enter 会被客户端当成普通提示词发给模型（真机会话 16:40:11 的 user/message 即此现象）。补声明后带参数走一次性压缩、不带参数进入引导流程。
- **0.4.12**：修普通 `/compact` 与预热在本地模板引擎上的前缀 KV 缓存失效（方案 A+B）。
  - **A（根因：原生摘要不传 `reasoningEffort`）**：DSH 0.3.0-rc.4 的 `compaction-basic.summarizeWithLlm` 构造请求 options 时不带 `reasoningEffort`；本地 Basalt/Qwen4 把档位写进渲染后的系统提示词首句（主对话 `high` → `Reasoning effort is set to high.`，缺字段 → 引擎默认 `low` → `...set to low.`），从 token[9] 起整个前缀 KV 分叉。真机 23088→23089：`cache` 从 288,121 掉到 9，新读 288,963（实际只差 145 token 的压缩指令）；23090 的 warmup 同样缺字段再踩一次，23091 又 `cache=9`。插件在已有的 `llm/stream` waterfall 里对 `purpose==='compaction'` 且未显式带 `reasoningEffort` 的请求**原位补齐**会话请求头（`session.requestHeader().config.reasoningEffort`，经 noteAgent 的 session 或 `ctx.get('sessions').get(sessionId)`）的档位；显式给出的值不覆盖、普通对话请求不动、冻结 options 不崩；trace `compaction-effort-align` / `compaction-effort-missing`。
  - **B（连带：预热快照被压缩请求污染）**：`rememberStreamOptions` 跳过 `purpose==='compaction'` 的流，避免用 138 条消息的摘要请求覆盖正常对话快照；`runWarmup` / `warmupOnce` 的 `reasoningEffort` 改为优先取会话当前请求头（读不到才回退快照）。
  - 测试 214 项全绿（174 host + 40 client，新增 6 项回归）。
- **0.4.11**：新增实验性 **`/compact-sp` 特殊压缩命令**（`guidedCompaction` 门控、始终注册、调用时现读门控，关闭时明确报错）。带参数 = 携带「用户保留意图」的一次性压缩（复用 summarize 注入链路：意图 + 自动最近 N 轮，落地即消费；`sourceEventSeq = summarySeq` 对齐官方 /compact 日志关联）；不带参数 = 进入引导态（锚点 = 最近完成回合；**活尾仪表轮询搭车** `applyGuideFromState`——仪表是唯一不受功能开关/占用率/可见性影响的轮询器，命令置的引导态 ≤3s 被客户端看到并接管输入框，零新增请求）；**GuidedComposer 自带「取消」按钮**（复用 `barCancelBtn` 文案键，镜像提示条取消语义——干净会话下提示条不渲染引导相位，引导流程自此自足）。回落语义沿用插件：busy/失败 manual 档 queued 批准 + 意图保留，其它档清意图报错，显式取消丢弃意图。新守卫：无已完成回合时引导形态报错；中断回合锚点可能差一轮（接管与提交不受影响，代码内注明）。测试 208 项全绿（168 host + 40 client）。
- **0.4.10**：修两处 0.4.9 真机暴露的问题。① **输出预算守门的默认值未生效**：代码 `outputGuardOf` 只认 `=== 'auto'`，而 profile 没显式写 outputGuard 时运行时是 undefined（schema 默认 auto 没落到 `configRef`）→ 守门从未运行（两份 trace 里 `output-guard` 事件数=0）。于是 1M 窗口（deepseek-flash）在 75.8% 时：插件先拦了 5 次 manual（10:33:48~10:34:19），但请求把默认 256,000 输出上限直接加在 795,748 prompt 上 → 1051748 > 1048576 → provider 400 `CONTEXT_WINDOW_EXCEEDED` → DSH 以 `context-overflow` 触发压缩；按设计溢出恢复只拦 forbid 档，manual 档 + overflowTakeover 就走接管（keepRounds=1，start 16，end 4292）。改为 `!== 'off'` 默认启用，并补「缺省 outputGuard 仍生效」回归测试。② **提前接管余量 2048 → 4096**：7d38a5fd 在 used=197,940（距窗口 2060）时差 12 没触发，下一轮 max_completion_tokens 已被夹到 1；4096 能在输出被压到不可用前接管（该快照会在 197k 段的 manual-repeat 步就转接管，而不是等 400）。测试 198 项全绿。
- **0.4.9**：修 0.4.8 真机「提前接管 → 摘要输出被夹到 1 token → `takeover summary truncated at the token cap` → 回落原生 → 又压一次/重读」。① 真机 7d38a5fd：used=199,675 预检时小于 window 没提前接管，下一请求 prompt 实际 200,117 → 400 清缓存；改为 `tokenMeter.totalTokens + 2048 ≥ contextWindow` 就提前接管（tokenMeter 实测低估 0.4–0.7k）。② `checkOverflowFeasibility` 条件 b 为摘要输出保留最低 4096 token（`summaryInput + min(nativeCap,4096) + 1024 ≤ summaryWindow`）：0.4.8 仅去掉完整 reserve 后选出的切点 summaryInput≈198.7k，只剩 ~1.3k 空间，DSH/引擎把 `max_completion_tokens` 夹到 1 → 摘要 finish=max-tokens 抛错、回落原生二次压缩；加回最低输出余量后同一快照选 keepRounds=6 / summaryInput≈189.0k（余 ~11k）。测试 197 项全绿。
- **0.4.8**：新增**溢出预防**。实测发现 provider 400 错误会把 Basalt 的 KV 缓存从 194,091 打到 26,677（22588 vs 22590：两者 reasoning_effort 都是 high、messages 0..136 完全相同、Qwen 模板共同前缀 186,978；但中间 22589 的 400 之后，22590 只剩 26,677 缓存）。因此 `decide()` 的 pressure 路径在 `tokenMeter.totalTokens ≥ contextWindow`（下一请求必 400）时提前走溢出接管（仅 `overflowTakeover` 开启且原本放行溢出的档位；forbid 未开 spareOverflow 仍拦截，未超窗的 manual 仍按档位询问/拦截），不等 400 把缓存清掉；`overflow-takeover` trace / state.last 增加 `why`（提前接管为 `pre-overflow`）。测试 196 项全绿。
- **0.4.7**：修复「surface 尾部是 user/message（无 `data.turn`）时接管候选只剩 k=0」的真机回归（session 7b887efe：400 发生在 user 消息之后、assistant 回复之前）。旧 `selectOverflowCandidates` 从尾部一遇 `!Number.isFinite(turn)` 就 break → groups=[] → candidateCount=1（c=149, keepRounds=0）→ summary-input-overflow → 回落原生。现在后向分组把无 turn 的节点归入其后的当前轮（回合开头的 user 消息属于该回合），尾部无 turn 的 user/system-reminder 形成 turn:null 的 pending 轮＝最近一轮；候选从 pending 起、k 递增到更早回合（不再只含最后一个带 turn 的回合）。同 7b887efe 快照模拟：88 个候选，首个可行保留最近 4 轮（summaryInput≈187.5k）。新增回归测试与轻量回放脚本 `scripts/overflow-sim.mjs`（无需 200k 上下文/模型调用；可选走本地 Qwen 模板 `/apply-template` 检查 effort 前缀差异）。测试 194 项全绿。
- **0.4.6**：修复溢出接管「真机成功但摘要 cache 仍为 0」。真机 trace 无 `takeover-summary`/`takeover-summary-fallback` → 摘要旁路标记按 **engine 对象**键控，而 `agentPresets.serviceFor` 可能每次调用返回**不同的 engine 对象**（trace 多条 `engine-instrumented`），set 与包装闭包 get 两侧键失配 → 旁路静默落空、走了原生 `summarize`（无 `reasoningEffort`、`max_completion_tokens` 取会话值、142 条消息全量，前缀缓存整段失效）。修复：① `runOverflowTakeover` **优先用包装闭包 engine**（summarize 包装就在它身上），仅当它无 `compactRegion` 才经 `resolveEngine(agent)` 兜底，trace 记 `sameEngine`；② `takeoverSummaries`/`resumeSummaries` 由 `WeakMap(engine)` 改为**按会话 sid 键控**（sid 不可用时回退 engine 对象键）；③ 诊断：payload 加 `used` 标记（本地摘要实际跑过才置位），`overflow-takeover` 成功 trace 与 `state.json.overflowTakeover.last` 加 `takeoverSummaryFired`/`sameEngine` 字段。
- **0.4.5**：按用户明确要求修订溢出接管：**接管路径不再剪枝**。0.4.4 仍在判定前 `pruneSession` 改写旧 tool result（首处在 msg24），摘要请求只能命中剪枝后改写的 39.5k 前缀；用户希望旧历史逐字保持上一次请求的原样、只有被拆出保留的最近轮不进摘要输入，以最大化前缀 KV 缓存。现 `runOverflowTakeover` 完全移除剪枝调用（含 serviceFor 剪枝器解析），直接按当前表面测量判定；回落原生时由 native compactIfNeeded 自行剪枝（语义不变）。实测依据（/apply-template + /tokenize，不生成）：22466 prompt 200,064 tokens；取前 139 条（keepRounds=1 切点）+ COMPACTION_INSTRUCTION 渲染 187,580 tokens，与上一请求共同前缀 187,432 → 不剪枝后同历史摘要调用预期 cache ≈187.4k。测试同步反转（剪枝器可用时接管成功路径计数=0）。192 项测试全绿。
- **0.4.4**：修复溢出接管真机未生效的四个问题。① **剪枝器解析**：改经 `agentPresets.serviceFor(agent, 'toolResultPruner')` 取得（preset 作用域服务，根 `ctx.get` 看不到；保留 `ctx.get` 兜底）——此前接管判定用的是未剪枝读数（199618 vs 剪枝后真实摘要输入 152785），全部候选被误判摘要输入超限、15 条 infeasible 后回落原生。② **可行性条件 b**：不再把摘要输出上限整份计入摘要窗口——原生摘要请求的 max_completion_tokens 是独立预算（answer-room 自动算出，与窗口分开）；`summaryReserve` 仅留 readings 观测。③ **接管摘要旁路**：新增 `summarizeTakeover`——compactRegion 期间经 `takeoverSummaries` 标记接管 `engine.summarize`，指令逐字节复刻原生 COMPACTION_INSTRUCTION、不带尾部，并带上与会话请求头一致的 `reasoningEffort`（原生 summarizeWithLlm 的 options 缺该字段，本地引擎缺省注入不同首行 system → 前缀 KV 缓存整段失效 cache=0；实测修复后同历史摘要调用 cache ≈39.5k）；`summarizeWithTail`（自动恢复）同样补带 reasoningEffort。④ **引擎包装防叠加**：热重载后新模块实例对同一引擎重复 patchEngine 会叠 N 层包装——一次溢出事件产生 N 条 infeasible 判定（真机 15 条的根因：判定发生在原生剪枝之前且彼此 9ms 内）；现以 `Symbol.for('dsh-refuse-compaction:engine-patch')` 全局标记保存真原始方法，重包取标记而非旧包装，包装恒一层。`overflow-takeover-infeasible` 的 trace/state 增逐候选诊断（candidateCount / candidates[{c, keepRounds, rangeTokens, keptTokens, reasons}]）。192 项测试全绿。
- **0.4.3**：新增实验性**溢出接管**（`overflowTakeover`，默认关闭）：溢出恢复（CONTEXT_WINDOW_EXCEEDED）触发时，先免模型剪枝并重新测量，从「保留最近 1 轮」起逐轮把最近对话移出压缩目标（完整轮边界优先，轮过大时退到轮内平衡步边界，绝不切开 tool-call/result；k=0 整段压缩仅作最后兜底），用纯函数做三条件可行性判定（摘要调用装得下、压缩后请求装得下），再只压缩更旧的历史；最近对话原样留在 surface 上、按序拼回最终请求。不可行时 forbid 档拦截、其余档委托原生；接管路径任何异常一律降级委托原生。新增 trace `overflow-takeover*`、state.json `overflowTakeover` 字段、提示条 `takeover` 态、设置页开关与 README 说明；`overflowTakeover=false` 保持原有行为。
- **0.4.2**：修**溢出恢复放行并压缩后，旧拦截询问条仍以上一轮 100% 占用率赖在回合尾**。根因：manual 档先记录 `manual-ask` 拦截事件（`occupancy` 冻结在 0.99996），随后溢出恢复被放行、压缩成功落地，但 `lastEvents` 从未清理，`state.json` 仍供给旧询问事件；同时 `barText` 优先显示事件里冻结的旧占用率，而不是 `state.json` 现算的实时快照。修复：① `decide` 的溢出放行分支（含 `forbid + spareOverflow`）与 `session/event` 的成功 `compaction/end` 退役仍待处理的拦截事件（`ask`/`blocked`/`forbid-overflow` 等；calm 态的 `allowed`/`compacted`/`queued`/`resumed` 保留），同时清掉该回合的 `refusedTurn`/`repeatCount` 与旧 `occ` 缓存，并记 `prompt-event-retired` trace；② `barText` 的占用率优先取 `state.json` 的实时 `occupancy`，仅在快照缺失时回退事件值（快照为 0 也按有效值处理）。真正仍被拦下的溢出（forbid 档且未开 `spareOverflow`）仍保留提示条；若之后引擎真的再次越线并被拦，会重新记录带新占用率的新询问条。131 host + 37 client = 168 项测试全绿。
- **0.4.1**：**更名 + 设置页条件显示**：包名 / GitHub 仓库改为 `dsh-better-compaction-for-local`（npm 新包从本版开始；旧 `dsh-refuse-compaction` 停在 0.3.1，GitHub 旧地址自动跳转）；功能与内部 id（`refuse-compaction`：设置命名空间 / 路由 / trace 文件）不变以保住已保存配置。设置页条件显示——**功能开关关闭时隐藏它的子设置项**：`warmup=false` 隐藏 `warmupModels`；`contextAware=false` 隐藏 `contextAwareModels` / `contextAwareTool` / `contextAwareNote`；`finalDefense=false` 隐藏 `finalDefenseModels` / `finalDefensePercent` / `finalDefenseTokens` / `finalDefenseNote`；`autoResume=off` 隐藏 `autoResumeMax` / `autoResumeMinTail`（`continue` 只显示 `autoResumeMax`，`recover` 两个都显示）；`guidedCompaction=false` 隐藏 `guidedKeepRounds`。只隐藏显示，不清除已保存的值。126 host + 35 client = 161 项测试全绿。
- **0.4.0**：把 v0.3.2–v0.3.4 的「可引导压缩」收为实验功能 **「压缩意图注入」**（`guidedCompaction`，默认关闭）。**关闭 = v0.3.1 功能面**：摘要零注入、`guide/begin|commit` 拒绝（disabled）且清残留引导态/意图、`state.json.guide.enabled=false`、「立即压缩」直接 `compact-now`（与 `/compact` 同语义，不接管输入框）、设置页隐藏 `guidedKeepRounds` 子项；开启才恢复注入/接管，并在开关下显示 `guidedKeepRounds`（默认 1）。**最近 N 轮参考改为只取本次被压区间**：`collectRecentRounds` 不再读 `session.surface`（含 DSH 保留尾巴 → 重复），改读 `input.messages` 并按真实用户消息（role=user，source.kind=user/缺省）分轮——修复真实 `user/message` 无 `data.turn` 导致丢用户消息的 bug；不再引用尾巴，分轮先排除提示块自身；仍跳过 reasoning / tool 结果正文 / 宿主注入消息，8000 字符截断保留。126 host + 33 client = 159 项测试全绿。
- **0.3.4**：重写可引导压缩的提示词（不改 DSH 行为）。引导块改为「给摘要器的内部元信息」框定（不是新用户消息/请求，禁止写成任务或 Next Step，禁止在摘要里回声来源或元评论）；取舍语义从「保留/删除」改为**重要性权重**（高重要完整准确、低重要简述或篇幅紧时略过，不列名被弱化内容、不贴标签、不写删除说明，防白熊效应）；最近 N 轮参考提到用户优先级说明之前并声明更低优先级；`collectRecentRounds` 只取真实对话（跳过 runtime-context / skill-catalog / time-context / compact-checkpoint 宿主提醒），避免 skill 目录等噪音淹没最近一轮。119 host + 31 client = 150 项测试全绿（新增提示词契约与提醒过滤回归；另用本机 qwen4-basalt-2 对真实失败会话做了旧/新提示词 A/B，新版本输出恢复为结构化检查点、不再把优先级说明抄成「用户最新指示/下一步」）。
- **0.3.3**：可引导压缩交互修正。① 按下「开始压缩」立刻交还输入框（清空草稿 + 撤下接管），后台继续提交与压缩；压缩期间提示条显示忙碌态，轮询带 `committing` / 本地 released 守卫，不会重新接管；同一引导只接受一次提交（重复 commit 被拒）。② 修复回合锚点 off-by-one：手动压缩（引导或 `compact-now`）的批准 / 「已手动压缩上下文」事件改为记在提示条所属回合，上一轮刚完成的压缩不会再被记成下一轮完成（下一轮灰条、不再询问的 BUG）；queued 回落窗口改为 `max(当前轮, 提示条回合+1)`。③ 摘要优先级提示块按标题去重，热重载叠加 summarize 包装时只追加一次。④ `state.json` 的 `guide` 增加 `committing`。117 host + 31 client = 148 项测试全绿。
- **0.3.2**：新增**可引导压缩（guided compaction v1）**。自动策略默认保留最近 1 轮对话（`guidedKeepRounds`，0 可关），每次摘要都把最近 N 轮原文作为只读优先级提示块附到默认压缩提示词之前。点提示条「立即压缩」改为进入引导态：提示条换成引导文案、只留「取消」，插件用 `conversation.composer` chain 接管输入框；用户输入的保留意图（支持引用文本）在按发送键时作为最高优先级额外压缩提示词追加到那次压缩的摘要请求上，随后执行 `compactNow`。新增 host 路由 `/refuse-compaction/guide/{begin,cancel,commit}` 与 state.json 的 `guide` 字段；设置页新增 `guidedKeepRounds` 中英文字段。112 host + 30 client = 142 项测试全绿。
- **0.3.1**：新增实验性**最终防线**（`finalDefense` / `finalDefenseModels` / `finalDefensePercent` / `finalDefenseTokens` / `finalDefenseNote`）。模型思考中、或工具结果返回后，若剩余输出空间（窗口 − 已用）降到阈值以内，通过 `agent.steer` 插入一条自定义提醒，要求模型立刻收尾、总结进度、必要时写交接文档；输出正文 / 调用工具时不触发。百分比按窗口折算，同时填 token 数时取更小（更靠近上限）的阈值；同一越线只触发一次，回落后再越线可再次触发；默认关闭。设置页增加五个中英文字段，state.json 增加 `finalDefense` 状态，127 项测试全绿。
- **0.3.0**：新增实验性**上下文感知**（`contextAware` / `contextAwareModels` / `contextAwareTool` / `contextAwareNote`）：占用越过仪表显示阈值后，每轮开头注入上下文余量提示，并按路由在 agent 作用域注册 `context_headroom` 查询工具（执行时现测、下一步返回）。**压缩后无感预热**新增 `warmupModels` 生效模型门控（排程 + 运行前双重校验），不再对所有模型生效；手动 `/warmup` 不受限。设置页新增对应字段与说明。
- **0.2.17**：设置页八条描述全部改写——去掉公式和内部变量名（「本请求预留的输出上限」
  「安全余量」等），统一为「上下文窗口 / 单次输出上限 / 压缩点 / 剩余输出空间」四个词，
  每条只讲「什么时候生效、会发生什么」。
- **0.2.16**：输出预算守门（`outputGuard`，独立开关）。历史越过压缩点却没被压时，
  把本次请求的 `maxTokens` 压到「窗口 − 已用 − 4096」，避免 provider 直接报超限；
  **仅在档位非「关闭」时生效**；门开在压缩点之后，避免 header 变小反过来推后压缩点。
  仪表增加「上下文余量已贴近输出上限」提醒。
- **0.2.14**：截断自动恢复（`autoResume` / `autoResumeMax` / `autoResumeMinTail`）。
  `turn/end(max-tokens)` → 自动 `followup("继续")`；`recover` 档在剩余输出空间不足时
  先压缩「被截断轮之前」的历史（`compactRegion` + 平衡回退），被截断轮原样保留；
  摘要包装 `engine.summarize` 追加只读尾部（不含 reasoning）并独立设 4096 输出上限；
  压缩后本回合 `resume-hold` 防二次压缩；失败一律降级为只继续。
  **pre-step 监听器改为 async**（压缩必须在 turn 内执行）。截断提示本身无法撤回。
- **0.2.11**：修**新对话第一轮弹假询问条**（真机 trace 实锤：每个新对话第一轮
  `compaction-blocked {why:manual-ask, occupancy:null}`——占用远未达阈值、仪表不亮，
  之后轮次正常）。根因：新会话首个 pre-step 时 `requestHeader()` 还没建立（meter
  无投影基线）→ 占用率未知（null），旧逻辑把引擎的这次**空探查**当成"压缩尝试"
  拦下——拦截档在占用率未知时一律拦截，且手动档在占用已知但**低于压缩点**时也拦
  （档位分支没有任何占用率门）。修复：压力路径加**统一门**——占用率未知或
  `totalTokens < compactionPoint` → 放行。安全性：引擎自身对这两种情况都 no-op
  （`compactIfNeeded` 无 header/无路由目标直接返回 null；`compactPressure` 内
  `measurement < thresholdTokens` 短路），放行 = 与无插件时行为完全一致。附带收益：
  未装 dsh-compaction-policy 的环境（独立安装本插件的用户）里引擎每步都会调到包装，
  此门同时避免低压力回合被反复询问。溢出恢复（D2）不看占用率，禁止档照拦；
  联动分支的空探查同样静默放行不记事件。58 测试全绿（39 host + 19 client；
  新增压力门两形态回归，旧"任何调用即尝试"语义的用例全部改为真实阈值穿越形态，
  并补放行可区分断言）。
- **0.2.10**：修**中断回合后临时窗倒数跳档**（用户实测：中断模型 → 手动询问 → 点
  "三回合内不再询问" → 3/1/1，"还剩2"被跳过；无中断时 3/2/1 正常）。根因：
  `agent/turn-stopping` 只在回合正常收尾时分发（dsh-agent-loop 中止路径设
  `turnEnds={kind:'aborted'}` 后直接 rethrow），中断后 currentTurn 停在死回合上，
  quiet 按"当前回合算第一回合"武装，死回合吃掉一个名额。修复：① quiet 武装以
  **点击的询问条所在回合**为锚——客户端 POST 带 `turn`（条目回合号），宿主
  `base = max(currentTurn, 条回合+1)`，"三回合"永远覆盖接下来的三个完整回合
  （正常完成/迟到点击行为不变，仅中断场景变化）；② **"还剩N回合"改为按事件自身
  回合冻结计算**（expiresAtTurn − event.turn，旧条不随轮询漂移；事件缺 turn 的
  旧宿主数据退化为不带倒数）。56 测试全绿（37 host + 19 client）。
- **0.2.9**：仪表两处口径/语义修正（用户实测反馈）。① **主文本改压缩点口径**：
  原"35%（45k / 131k 上下文）"误导（总窗口占比 dsh 自带 ContextMeter 已有）→
  "**100%（45k / 39k 压缩点）**"——X% = 已用/压缩点（越过钳 100%），括号同口径，
  与环形进度一致；纯函数 `gaugeText` 导出直测；**"距压缩点 N tokens"第二行保留
  原样**（用户要求直观；越过压缩点后钳 0）。② **仪表档位高亮改会话生效档**
  （payload.tier = peekTier）：quiet 写的会话覆盖（临时/禁止）即时反映在快切上
  （原高亮读全局档，覆盖期间显示不实）；覆盖生效时生效档按钮虚线边框 + 悬停说明，
  点击任意档位 = 写全局档 + **清本会话覆盖**（新路由
  `POST /refuse-compaction/clear-override`，同时清 refusedTurn/allowOnceTurn/
  repeatCount——改档后旧批准/拒绝记忆作废，回到新档位的干净语义），乐观更新
  生效档与全局档一起翻、2.5s 保护窗双字段守护。55 测试全绿（36 host + 19 client）。
- **0.2.8**：修 **F2 直读在真机上从未命中**（静默回退掩盖，阈值降到 0.3 才暴露）。
  真机实证：dsh 重启后（组装层已是 0.3）仪表仍走内置 0.8 回退
  （`compactionPoint = floor(W×0.8)` 实测）——旧版平铺扫 `Object.values(loader.store)`
  + 只读 `entry.options.config` 的组合没命中真机的行。读取路径重写：
  ① 用 loader 官方递归遍历 `entries()`（行嵌在组内子树也能找到；缺席时回退平铺扫描，
  旧 mock 兼容）；② 取值优先 `entry.fiber.effectiveConfig`（插件真实使用的活配置，
  volatile 提交保留 cell 引用）→ `fiber.config`（设置页提交整体替换的原始值）→
  `entry.options.config`（组装层原始值，fiber 未挂载时兜底）。新增 `policy-scan`
  追踪事件（mount 一次 + state.json 轮询 30s 节流）：行是否存在、配置形状、
  readValue 解包结果全落 trace——这类静默回退不再无声。53 测试全绿（35 host +
  18 client）。
- **0.2.7**：**忙碌批准回落 + 拦截计数**。手动档"立即压缩"的一个死胡同修复：回合中
  （或点了旧回合的条）时点击会撞 `runMaintenance` busy，批准被静默丢弃。现在忙碌/
  失败时手动档回落"**批准下一检查点**"——`allowOnceTurn` 从"本回合"升级为"批准到
  第 X 回合"（`<=`），busy/失败写 `当前回合+1`，下一次压缩尝试（最迟下一回合首个
  pre-step）在引擎自己的 step 边界自动执行，批准必然物化成一次真压缩；条翻
  「已批准：下一个压缩检查点自动执行压缩」（queued 形态，calm 灰态无按钮；事件回写
  到原询问条所在回合）。非手动档（forbid/temporary）busy 维持原 busy 提示——其分支
  不查批准，落了也不生效。另：manual-repeat 静默拦截计数，条上显示"本回合已拦 N 次"
  （≥2 才显示；新回合归 1；state.json 按 refusedTurn 匹配供给，老条不串数）。
  52 测试全绿（34 host + 18 client）。
- **0.2.6**：修**档位快切卡手**——0.2.4 的乐观高亮被自己触发的立即重轮询打回：
  写入链（form→loader→volatile，几百 ms）落地前轮询带回旧 globalTier，高亮翻回去
  要等下一次轮询。改为点击后不立即重轮询 + 轮询侧 2.5s 乐观保护窗（窗内旧档位不
  覆盖点击值；确认或超时解除）。
- **0.2.5**：**询问条按钮组重构**——原「本回合放行/立即压缩」实际效果收敛（回合中
  agent 忙，立即压缩十有八九 busy），改为四键：**立即压缩**（手动 API，忙则提示）、
  **拒绝压缩**（本回合不放行，翻"已拒绝"灰态，下一回合再次询问）、**三回合内不再
  询问**（本回合不放行 + 会话级临时窗 3 回合）、**不再询问**（本回合不放行 + 会话级
  禁止）。新增 `POST /refuse-compaction/refuse` 与 `POST /refuse-compaction/quiet`
  （quiet 写**会话级覆盖**，不动全局档——全局改档仍走设置页）。临时档提示条文案带
  剩余回合数（"临时拒绝（还剩N回合）"，N = expiresAtTurn − 当前回合 + 1）；**临时窗
  过期自动切回手动拒绝**（原为回落 off）。按钮点击乐观更新。48 测试全绿（31 host +
  17 client）。
- **0.2.4**：仪表档位快切**乐观更新**（配置写入有 form→loader→volatile 提交链，
  点击即时翻按钮高亮，轮询确认真实值）+ 仪表轮询 5s → 3s。新增
  `scripts/render-demo.mjs`：把 lib/client.js 真实组件渲染成 `demo.html` 静态
  演示页（同构 DOM + 同一份动画 CSS，双击可看全部状态与真实动画）。
- **0.2.3**：修复**占用仪表从不显示**——"活尾回合"判定错位一回合：turnTail 在
  回合结束后才渲染，此刻宿主 currentTurn 已推进到 turn+1，原判定
  `currentTurn === turn` 永不成立。改为 `currentTurn === turn + 1`，且旧尾巴在
  更新回合完成后自动停轮询并隐藏（仪表随最新回合尾"移动"）。
- **0.2.2**：`revealAhead` 上限 0.5 → **0.95**（0.95 ≈ 占用 5% 即亮出仪表，方便
  不构造长上下文就能看特效/调样式）。
- **0.2.1**：两处修正。(1) **revealAhead 输入框不可编辑**——Field 的受控 input
  没接 onChange（等于只读），补草稿态 + onBlur 校验提交（越界/非法回滚显示，
  `normalizeNumberInput` 纯函数）。(2) **F2 重构：直读 loader 入口树**——不再依赖
  对 dsh-compaction-policy 的任何改动（0.2.0 曾短暂要求其发布桥），改为
  `ctx.loader.store` 按行名 `dsh-compaction-policy` 直读该行的活配置（设置页改动
  经 internal/commit 写回 entry.options.config，实时可见），归一化 + 同款公式算
  压缩点；未装/禁用/路由不命中/预算非正 → 回退内置 0.8。inject 增加 `loader`。
- **0.2.0**：**F1 占用仪表 + F2 策略修正 + F3 动画**。新对话内 `turnTail` 仪表条
  （`refuse-compaction-gauge`）：距压缩点不足 `revealAhead`（新配置，默认 0.2）时
  显示环形进度 + "占用%（tokens）+ 距压缩点" + 四档快切（写全局设置档）；
  `state.json` v2 现算压力快照（occupancyTokens/contextWindow/compactionPoint/
  effectiveRatio）。F3：提示条/仪表入场动画、ask 相位与临压缩脉冲、环形进度过渡。
  压缩点口径说明：90% 切档与 95% 联动安全阀仍按窗口占用率（不随策略修正）。
- **0.1.0**：首个可用版本（四档拦截 + exa-distill 联动 + 提示条）。
