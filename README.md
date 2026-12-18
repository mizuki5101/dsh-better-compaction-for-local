# dsh-better-compaction-for-local

**拒绝压缩**：拦截 dsh **自动**触发的上下文压缩，手动 `/compact` 结构性不受影响。
四个档位 + 与 dsh-exa-distill（同一作者的另一个 dsh 插件：检索结果的精简落盘；
未安装时联动静默不生效，两插件各自完整可用）的"精简结果替换前不压缩"联动。
v0.4.0 起还带**压缩意图注入**（实验功能，默认关闭）：开启后每次压缩自动附上本次被压缩区间里
最近 1 轮对话原文，并在点「立即压缩」后接管输入框，让你写下取舍意图并作为额外压缩提示词追加；
关闭时由 DSH 原生压缩行为接管（摘要零注入、「立即压缩」直接手动压缩，不接管输入框）。

> **更名（v0.4.1）**：`dsh-refuse-compaction` → **`dsh-better-compaction-for-local`**。功能不变、包内设置 id / 路由 / trace 文件仍叫 `refuse-compaction`（保留已保存的设置）。npm 旧包仍在但不再更新，GitHub 旧仓库地址自动跳转。

![占用仪表](screenshots/gauge.png)

```
dsh 自动压缩的三个触发点（0.2.2-rc.3 dsh-compaction-basic 源码逐行核实）
  ① agent/pre-step     → compactIfNeeded(agent, 'pressure')
  ② agent/request 模型切换 → compactPressure(agent, header, signal, true) 直调
  ③ agent/request-error 溢出恢复 → compactIfNeeded(agent, 'context-overflow')
                    │
                    ▼
活引擎解析：桌面组合没有全局 ctx.compaction（DSH 0.2 把压缩后端挂在每个
agent preset 内部，宿主面 compaction-basic 行被禁用）——本插件经
agentPresets.serviceFor(agent, 'compaction') 按需取 preset 作用域引擎，
每个实例以实例属性赋值影子包装 compactIfNeeded + compactPressure（WeakSet
去重，pre-step prepend 抢在引擎自己的监听器前安装）；手动 compactNow 不碰
→ 手动 /compact 结构性免疫
                    │
                    ▼
decide()（绝不抛错，异常一律放行）：
  溢出特判（D2）→ 联动分支（仅 pressure）→ 压力门（占用未知/低于压缩点放行）→ 档位状态机
                    │
              拦截 = 返回 null
  调用方视作"无需压缩"正常继续，零状态残留；追踪文件 + 提示条留痕
```

## 设计动机

这个插件为**本地小窗口模型**而生：dsh 的自动压缩总是挑最坏的时机到来。本地模型
上下文短，复杂任务里大量工具结果灌进来，几个回合就顶到压缩阈值；自动压缩不问
场合——任务跑到一半，中段的关键细节（文件内容、检索结果、中间结论）被摘要一刀
切掉，后续步骤拿着残缺的上下文继续，轻则答非所问，重则整个任务报废。压缩本身
没做错什么，错的是**时机不由你定**。

本插件做的就是把压缩的主动权拿回来：自动压缩发生前先拦下——每轮先问（手动档）、
推迟几个回合（临时档）、或全部驳回只留手动 /compact（禁止档），让你在任务自己
选的段落间隙压缩，而不是让引擎在工具结果刚落地时动手。

与 [dsh-compaction-policy](https://github.com/zyd232/dsh-compaction-policy) 的
动机同源（都不满足引擎默认的压缩时机），但做法更激进：它通过调整阈值/预算**挪动
压缩点的位置**，让压缩晚一点发生；本插件直接把"要不要压缩"变成显式决策——压缩
点位置交给它管，时机交给你管，两者叠用正合适。

拦下压缩不能把事情做死，所以安全闸一个不少：溢出恢复（provider 已确认真实超限）
除"禁止"档外全部放行；联动保持期间占用 ≥95% 触发安全阀放行；临时档占用 ≥90%
自动切手动；插件内部任何异常一律放行（D3），拦截 = 返回 null 零状态残留、不写
会话日志——压缩是最后的安全阀，本插件绝不成为新的故障点。

对官方模型（1M 上下文）意义不大：窗口足以完成绝大多数长任务，压缩点遥远，人为
选择压缩时机的余裕本来就大——这是给本地小窗口模型准备的工具。

## 档位

| 档位 | 语义 |
| --- | --- |
| **关闭**（默认） | 无任何效果 |
| **临时拒绝** | 拦接下来 **3 个回合**内自动触发的压缩；上下文占用率 **≥90%** 时该会话自动切为手动拒绝。窗口按会话武装（首个 pre-step 或首次决策时起算，含当回合）；**过期后该会话自动切回"手动拒绝"**（会话级覆盖；设置页档位值不变——v0.2.5 起语义）。会话级临时窗每个会话只消费一次 |
| **手动拒绝** | 每回合首次自动压缩尝试 → 拦截 + 对话流提示条询问（四键）：**[立即压缩]**（默认关 = 直接手动压缩，与 `/compact` 同语义；开启「压缩意图注入」后进入引导态：接管输入框收集保留意图，按发送键才真正调 `compactNow`，见「压缩意图注入」；忙碌/失败回落"批准下一检查点"，见下方批准语义）/**[拒绝压缩]**（本回合不放行，翻灰态）/**[三回合内不再询问]**（写会话级临时窗）/**[不再询问]**（写会话级禁止）。同回合重试静默拦并计数（条上显示"本回合已拦 N 次"），回合切换自动重新询问 |
| **禁止** | 驳回所有自动压缩（含溢出恢复），只放行手动压缩——后果是当轮可能报"上下文超限"错误、需手动 /compact，这是该档的诚实语义。`spareOverflow` 开启后放行溢出恢复兜底 |

![手动档询问条](screenshots/ask-bar.png)

- 改档（设置页）= 写全局默认 + **清除全部会话级运行时覆盖**（90% 自动切档、临时窗等）。
- 会话级覆盖优先于全局档位；当前只有 90% 切档会产生会话覆盖。
- 占用率 = `tokenMeter.measure(session[, header]).totalTokens / contextWindow`
  （contextWindow 经 `llm.resolveModelInfo` 解析，与官方压缩引擎同款；算不出 → 视为未知，
  不触发 90% 切档）。
- **批准语义（v0.2.7）**：`allowOnceTurn` 是"批准到第 X 回合"（`<=`）。compact-now
  成功写当前回合；**忙碌/失败回落写下一回合**（同时覆盖正在跑的回合的剩余尝试）——
  你点「立即压缩」的批准不会静默丢弃：下一次压缩尝试在引擎自己的 step 边界放行执行
  （先硬剪再摘要的官方路径），压缩完毕才继续那个 step 的模型调用；若届时压力已回落
  （如精简落盘缩了上下文、不再触发尝试），批准自然过期不消费。仅手动档回落——
  禁止/临时分支不查批准（落了也不生效）。

## 截断自动恢复（v0.2.14，与四档解耦）

回合以 `turn/end.reason = 'max-tokens'`（模型输出撞到请求的 `maxTokens`）结束时，
不再等你手动发「继续」：

1. `turn/end` 事件里判定（用户已排队输入 / 已取消 / 达上限 → 不动作）；
2. `agent.followup()` 排一条 `继续。`，source 是本插件自己的 kind
   （`refuse-compaction:auto-resume`，会话校验只要求 kind 非空）；
3. `recover` 档且**剩余输出空间不足**时，在下一轮 `pre-step` 里调引擎公开的
   `compactRegion`：范围 = 第一个非 system 节点 → **被截断回合之前**的最后一个节点，
   边界按 tool-call/result 配对平衡回退；被截断这一轮原样留在 surface 上，
   "摘要 + 最新一轮"的拼接就是 surface 顺序本身；
4. 摘要走包装后的 `engine.summarize`：会话自己的 system/tools/消息前缀照旧（KV 缓存
   仍命中），末尾追加一段**只读**的「被截断轮可见内容」（text + 工具名，**不含
   reasoning**），并要求摘要的 `Current Work` / `Next Step` 据此判断；摘要请求单独设
   `maxTokens = 4096`，绝不复用会话那 32k/256k 的输出预留；
5. 压缩成功后本回合引擎不再二次压缩（`resume-hold`），避免把刚保留的那一轮也压掉；
6. 任一步失败 → 降级为「只继续」，绝不卡死会话。

**做不到的一条**：那句「已达到输出 token 上限」是 `turn/end` 的持久记录
（客户端 `TurnMaxTokensItem` 注释原文 *persistent, turn-positioned*），插件撤回不了；
本插件只在提示条上加一条「已自动恢复 N/M」的状态。

**为什么是 `pre-step` 里压缩**：`turn/end` 之后 turn 已关闭，
`compactRegion` 的 `owner='current-turn'` 要求 `openTurn !== null`；所以压缩只能落在
下一轮 pre-step。这也是该监听器改成 `async` 的唯一原因（引擎自己的 pre-step 同样
`await` 摘要）。

## 输出预算守门（v0.2.16）

压缩点其实等于「窗口 − 输出预留」：`min(W×0.75, W−O−headroom)` 里的 `W−O`
永远更小（你的机器上 `W−O = 28,672`，`W×0.75 = 46,080`，后者被 min 掉）。
所以只要压缩正常工作，prompt 永远到不了溢出边界；**只有压缩被拦住或失败时**，
prompt 才会越过 28,672，接着下一次请求就会被 provider 报
`CONTEXT_WINDOW_EXCEEDED`。

守门只在那一刻接管，而且要求两个条件同时成立：

```
outputGuard === 'auto'                // 独立开关（默认开）
生效档位 !== 'off'                     // 关闭档 = 完全放手，连输出预算也不干预
measured >= compactionPoint           // 该压没压，才动手
budget = W − measured − 4096          // 4096 留给本轮还没进 surface 的消息
if budget < configured → maxTokens = budget
if budget < 1024      → 放弃（写不出东西），交给溢出恢复
```

**任何非「关闭」档都会生效**（temporary / manual / forbid），不只是禁止档 ——
只是禁止档最容易复现「越线却没被压」这个前提。

**为什么门要开在压缩点之后**：`agent/request` 改 `maxTokens` 会被写进
`request/header`（`headerEquals` 比较它），而 compaction-policy 的压缩点按最新
header 的 `O` 计价。若在压缩点之前就压预算，压缩点会跟着后移，形成「越压越不压」
的正反馈。限定在越线之后，正常回合完全不碰；压缩一旦成功，header 回到配置值，
压缩点自行复原。代价是越线后压缩点最多被推后一次 `4096`，之后按 4k 一阶跟随。

仪表会提前告知：「上下文余量已贴近输出上限，将自动压低允许的上限值 · 32,768 → 26,336」。
仪表的出现阈值（`compactionPoint × (1 − revealAhead)`，默认 22,938）早于守门触发点
（28,672），所以这句提醒不会晚于仪表出现。

## 与 dsh-exa-distill 联动（"精简结果替换前不压缩"）

两个插件都在时，exa-distill（≥0.2.7）设置里出现"**精简结果替换前不压缩**"复选框。
开启后：exa-distill 回合末精简完成、摘要还在**待落盘队列**里时，本插件拦住 dsh 的
自动压力压缩（含模型切换压力）；下一个回合 `agent/pre-step` 把摘要落盘（拿到精简后的
上下文）后自然放行——如果精简后依然超限，再申请压缩就不会拦。

- 桥：`globalThis[Symbol.for('dsh.exa-distill.bridge')]` =
  `{ hasPending(session), holdCompactionEnabled(session) }`，进程内、feature-detect、
  每次调用现读，任一侧缺失/旧版 → 联动静默不生效，各自独立功能不受影响。
- **永不拦溢出恢复**（provider 已确认真实超限时，摘要必然已拿过机会）；溢出恢复
  按 D2 只被"禁止"档拦截。
- **95% 安全阀**：联动保持期间占用率 ≥95% → 放行并 trace `link-release`
  （防 flush 连续失败骑到溢出）。

## 设计红线

- **拦截 = 返回 null**：三个调用点对 null 都是"无需压缩、正常继续"，零状态残留。
- **只内存、不写会话**：运行时状态全部 Map 内存 + `agent/pre-step`/`agent/turn-stopping`
  回合追踪，重启即还原；提示条/状态走宿主 webServer 路由（`/refuse-compaction/*`），
  不写任何会话日志事件（unknown 非 ignorable 事件会被恢复校验器拒绝）。
- **D3 异常一律放行**：decide/包装内任何异常按 allow 处理 + trace——压缩是安全阀，
  本插件绝不能成为新的故障点。
- **D1 block-first 询问**：手动拒绝不用 userQuestions 服务（回答会被 steer 成 user
  message 写入对话、工具形状耦合），改用"拦截 + 提示条按钮"。
- 引擎方法缺失（dsh 更新改名）→ feature-detect 自禁用 + `mount-fail` trace，不抛。

## 安装（手动 / 离线，dsh 桌面 profile）

dsh 桌面 profile 的插件加载是"**三件套 + bundle patch**"，缺一不可：
`node_modules` 包内容、profile `package.json` 的依赖行、`dsh.profile.bundles` 数组。

以 0.4.1 为例（Release 页可下载 `dsh-better-compaction-for-local-0.4.1.tgz`，或自行 `pnpm pack`）：

```bash
# ① 包内容解压到 profile 的 node_modules
mkdir -p ~/.dsh/profiles/desktop/node_modules/dsh-better-compaction-for-local
tar -xzf dsh-better-compaction-for-local-0.4.1.tgz \
  -C ~/.dsh/profiles/desktop/node_modules/dsh-better-compaction-for-local --strip-components=1
```

② 编辑 `~/.dsh/profiles/desktop/package.json`，`dependencies` 加一行
（tgz 放在 profile 目录旁，或改成实际路径）：

```json
"dependencies": {
  "dsh-better-compaction-for-local": "file:dsh-better-compaction-for-local-0.4.1.tgz"
}
```

③ 同文件的 `dsh.profile.bundles` 数组加包名（已装其他插件的话追加即可）：

```json
"dsh": {
  "profile": {
    "bundles": [
      "dsh-better-compaction-for-local"
    ]
  }
}
```

④ `~/.dsh/profiles/desktop/cordis.patch.yml` 末尾追加（包内自带的
`cordis.patch.yml` 走 bundle patch 机制，profile 层这行由安装器并入；手动安装需手补）：

```yaml
- id: refuse-compaction
  name: dsh-better-compaction-for-local
```

然后**重启 dsh**。设置侧边栏 →「**拒绝压缩**」区块。

> 包名改为 `dsh-better-compaction-for-local`，但插件 id 仍是 `refuse-compaction`（profile 里 `- id: refuse-compaction` 的旧配置可原样保留，设置不会丢）。从旧包升级：把上面 recipe 里的包名 / 文件名换成新名字即可。

## 配置

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `tier` | `off` | 档位：`off` / `temporary` / `manual` / `forbid`（volatile，改档即生效并清会话覆盖） |
| `spareOverflow` | `false` | true =「禁止」档也放行溢出恢复（provider 已确认超限时的兜底压缩） |
| `overflowTakeover` | `false` | 溢出接管（实验，默认关闭）：溢出恢复触发时保留最近几轮对话原文、只压缩它们之前的旧历史（而非全量压缩）；不可行时自动回落原生压缩。详见下文「溢出接管」小节 |
| `promptBar` | `true` | 对话内提示条：拦截发生时在该回合尾部显示档位/原因/占用率；manual 档带 [本回合放行][立即压缩] 按钮 |
| `guidedCompaction` | `false` | **压缩意图注入（实验功能，默认关闭）**：开启后向摘要请求追加内部提示块（用户取舍意图 + 自动最近 N 轮参考），并让「立即压缩」先接管输入框；关闭时由 DSH 原生压缩行为接管——不注入、不接管，点「立即压缩」直接手动压缩（与 `/compact` 同语义） |
| `guidedKeepRounds` | `1` | 压缩意图注入开启时自动附加的「最近 N 轮参考」：**只从本次真正会被压进摘要的区间里取**最近 N 轮对话原文（默认 1 轮；0 = 不附加自动参考） |
| `revealAhead` | `0.2` | F1 占用仪表提前量：距压缩点不足这个比例时在对话流尾部亮出"百分比（token 数）"环形仪表 + 四档快切；未达阈值不展示 |
| `autoResume` | `off` | 截断自动恢复：回合以「输出 token 上限」结束时自动代发「继续」。`off` / `continue`（只继续）/ `recover`（先压缩被截断轮之前的历史再继续）。**与四档解耦** |
| `autoResumeMax` | `2` | 连续自动恢复上限；用户自己发消息即重置计数 |
| `autoResumeMinTail` | `8192` | `recover` 档的压缩门槛：剩余输出空间（窗口 − 已用 − 本请求预留输出上限）低于它才压缩，否则只继续 |
| `outputGuard` | `auto` | 输出预算守门：历史越过压缩点却没被压（被拒/失败）时，把本次请求的 `maxTokens` 压到「窗口 − 已用 − 4096」，避免 provider 直接报超限；**仅在档位非「关闭」时生效**；`off` 关闭 |
| `warmup` | `false` | 压缩后无感预热（实验）：压缩完成后向模型发一次 maxTokens=1 的 prefill 重读新上下文；新请求在引擎外排队等待预热结束，用户无感。**仅对 `warmupModels` 命中的路由生效** |
| `warmupModels` | `*` | 预热生效模型：`provider` 或 `provider/model`，逗号/空格分隔，大小写不敏感子串匹配；`*` 或留空 = 全部模型。例：`basalt/qwen4-basalt-2`。手动 `/warmup` 自检不受此门控 |
| `contextAware` | `false` | 上下文感知（实验）：当占用越过仪表显示阈值（`compactionPoint × (1 − revealAhead)`）时，每轮首个请求前向模型注入「当前上下文余量还有 N token」（`最大上下文 − 当前已用`）；同一回合内文本冻结。**仅对 `contextAwareModels` 命中的路由生效** |
| `contextAwareModels` | `*` | 上下文感知生效模型：语法与 `warmupModels` 相同（`provider` / `provider/model` / `*`；例：`basalt/qwen4-basalt-2`） |
| `contextAwareTool` | `true` | 上下文感知开启且路由命中时，在该 agent 作用域注册 `context_headroom` 工具：执行时实时测量并返回发起调用时的余量/已用/窗口/压缩点/占用率，结果于下一步进入模型上下文 |
| `contextAwareNote` | 见源码 | 余量提示模板；占位符 `{remaining}` `{used}` `{window}` `{point}` `{toCompaction}` `{percent}` `{toolHint}` |
| `finalDefense` | `false` | 最终防线（实验）：模型思考中、或工具结果返回后，若剩余输出空间（窗口 − 已用）≤ 阈值，则向会话插入一条自定义提醒。**仅对 `finalDefenseModels` 命中的路由生效**；超过阈值期间无论由哪种时机触发都只触发一次，占用回落到阈值之外（如压缩成功）后再次超过阈值可再次触发 |
| `finalDefenseModels` | `*` | 最终防线生效模型：语法与 `warmupModels` 相同（`provider` / `provider/model` / `*`；例：`basalt/qwen4-basalt-2`） |
| `finalDefensePercent` | `0` | 最终防线的剩余百分比阈值：剩余输出空间 ≤ 窗口 × 百分比 / 100（向下取整）时触发；0 = 不用此项。按实际模型上下文窗口折算 |
| `finalDefenseTokens` | `0` | 最终防线的剩余 token 数阈值；0 = 不用此项。与百分比同时填写时取折算后**更小**的阈值（更靠近上下文上限） |
| `finalDefenseNote` | 见源码 | 最终防线插入的自定义消息模板；占位符 `{remaining}`（当前剩余 token）`{used}` `{window}` `{threshold}`（本次生效阈值）`{percent}`（剩余百分比）`{route}` |

**设置页条件显示（v0.4.1）**：功能关闭时隐藏它的子设置项——`warmup=false` 隐藏 `warmupModels`；`contextAware=false` 隐藏 `contextAwareModels` / `contextAwareTool` / `contextAwareNote`；`finalDefense=false` 隐藏 `finalDefenseModels` / `finalDefensePercent` / `finalDefenseTokens` / `finalDefenseNote`；`autoResume=off` 隐藏 `autoResumeMax` / `autoResumeMinTail`（`continue` 只显示 `autoResumeMax`，`recover` 两个都显示）；`guidedCompaction=false` 隐藏 `guidedKeepRounds`。只影响是否显示，不会清除已保存的值，重新打开后原值还在。

**F1 占用仪表（v0.2.0）**：上下文距压缩点不足 `revealAhead` 时，对话流最后回合尾部
出现仪表条——环形进度（复用 ContextMeter 视觉语言）+ `占用%（已用 / 窗口 tokens）+
距压缩点 N tokens` + 档位快切按钮（写设置表单的全局档）。压缩点按 **F2 联动（v0.2.1
重构）**自动读取 **dsh-compaction-policy 的活配置**：直接从 loader 入口树
（`ctx.loader.store` 的 entry.options.config，设置页改动也会写回此处）按行名
`dsh-compaction-policy` 找到该插件的行配置，归一化（与其 normalizePolicy/缺省对齐）
后按同款公式 `floor(min(W×triggerRatio, W−O−headroomTokens))` 算生效压缩点，路由
不命中/禁用/未装 → 回退内置 0.8。**对 compaction-policy 零改动、零桥**。仪表只在
"活尾回合"展示并轮询，老回合尾巴静默。

### 溢出接管（`overflowTakeover`，实验，默认关闭）

provider 明确报「上下文超限」时，DSH 原生溢出恢复会把**整段对话**压成摘要。开启 `overflowTakeover` 后由本插件接管：**最近几轮对话原样保留，只压缩它们之前的旧历史**，避免最近上下文被摘要吞掉。

- **算法**：接管路径**有意不剪枝**（用户明确要求的修订，覆盖方案 §3「prune 先行」）——旧历史逐字保持上一次请求的原样，只有被拆出保留的最近轮不进摘要输入，最大限度复用前缀 KV 缓存（实测同历史摘要调用 cache ≈187.4k 而非剪枝后的 39.5k；回落原生时仍由原生剪枝）；`selectOverflowCandidates` 按「保留最近 k 轮」k 递增生成切点候选（完整轮边界 → 轮内步边界 → k=0 兜底；按切点去重，绝不切开 tool-call/result 对）；`checkOverflowFeasibility` 对每个候选做三条件判定：① 摘要输入（totalTokens − 保留尾 + 指令估算）+ **最低 4096 摘要输出余量** + 1024 安全边际 ≤ 摘要窗口（0.4.9：原生 maxTokens 只作上界，不全额占用摘要窗口，但必须留够输出——真机 `summaryInput≈198.7k` 时 DSH 把 `max_completion_tokens` 夹到 1 → finish=max-tokens → 截断）；② 摘要输出预估 ≤ 原生 maxTokens 上界；③ 压缩后请求（postTokens = totalTokens − 被压区间 + 摘要预估，另加 1024 安全边际）≤ 请求预算。取第一个可行切点，`engine.compactRegion` 只压 [历史头, 切点)。
- **溢出预防（0.4.8）**：Basalt 处理必超窗的 400 请求时会把缓存前缀从 19 万级清到只剩系统头附近（~2.7 万）；真机 22588→22590 对比：两者 reasoning_effort 都是 high、messages 0..136 相同、本地模型模板共同前缀 186,978，但 22589 的 400 之后 22590 cache 只剩 26,677。因此 pressure 路径一旦测到 `tokenMeter.totalTokens + 4096 ≥ contextWindow`（0.4.10：2048 在 7d38a5fd 的 used=197,940 处差 12 没触发，下一轮 max_completion_tokens 已被夹成 1；留 4096 与摘要最低输出余量同量级）且 `overflowTakeover` 开启、溢出恢复本就放行的档位，就直接**提前接管**（trace `why:'pre-overflow'`），不再等 400 把缓存清掉；forbid 未开 spareOverflow 仍照旧拦截；距窗口还远的 manual 仍按原档位询问/拦截。
- **失败回落**：无可行候选（或窗口/预算解析失败、测量与表面不对齐）时记 `overflow-takeover-infeasible` 并回落原生行为——非 forbid 档委托原生溢出恢复；forbid 档按 `spareOverflow` 语义处理。接管过程若抛异常同样降级为委托原生，绝不向调用方抛错。
- **可观测**：接管成功后 `state.json.overflowTakeover.last` 记录 outcome/keepRounds/start/end/elapsedMs（只保留最后一条）；提示条显示「溢出接管：最近 {k} 轮原样保留，已压缩更早的历史」（calm 灰样式，不拼占用率、无按钮）；trace 记 `overflow-takeover` 事件，`state.json.overflowTakeover.enabled` 报告开关状态。
- **接管摘要旁路**：compactRegion 期间 `engine.summarize` 被 `takeoverSummaries` 标记接管，走专用 `summarizeTakeover`（ctx.llm.stream）：指令逐字节复刻原生 COMPACTION_INSTRUCTION、不带尾部/引导块，并带会话请求头一致的 `reasoningEffort`（原生 options 缺该字段会使本地引擎前缀 KV 缓存失效）；标记在 finally 删除，窗口外回到引擎默认摘要。标记**按会话 sid 键控**（0.4.6：`serviceFor` 对象身份不稳定，对象键会失配）；接管路径优先用被包装的 engine 实例调 `compactRegion`（仅当它无 `compactRegion` 才经 `resolveEngine(agent)` 兜底），成功 trace 带 `takeoverSummaryFired`/`sameEngine` 诊断字段。自动恢复的 `summarizeWithTail` 亦补带 reasoningEffort。
- **已知边界**：摘要路由解析与原生同形（engine 配置的 summarizationProvider/Model → 最后 assistant 消息 source → 请求头 → agent 选项），原生输出上界优先读 `modelPolicies` 中匹配摘要路由的 `maxTokens`；接管成功复用原生「刚压缩过」语义（`resumeJustCompactedTurn`），同回合引擎自动压缩不再动手；接管路径有意不剪枝（旧历史保持原状以最大化前缀缓存）；回落原生时由原生 `pruneSession` 剪枝（不收 signal）。

### 上下文感知（v0.3.0，实验）

只对 `contextAwareModels` 命中的路由生效（匹配语义与 `dsh-exa-distill` 的 `models` 相同：`provider` 或 `provider/model`，逗号/空格分隔，大小写不敏感子串；`*`/留空 = 全部）。开启 `contextAware` 后：

- **余量注入**：阈值与仪表完全同式 `totalTokens >= compactionPoint × (1 − revealAhead)`。每轮首个 `agent/pre-step` 现算一次，把「当前上下文余量还有 N token」作为 `systemPrompt.context` 运行时上下文贡献（`<system-reminder>` 用户角色快照，与 `dsh-clock-context` 同机制）送进模型；同一回合内沿用该文本，因此 DSH 的 `RuntimeContextProjection` 不会每步追加一条，下一回合才重算。占用降回阈值以下后文本清空（由 DSH 的快照替换语义覆盖旧值）。
- **查询工具**：`context_headroom`（可用 `contextAwareTool: false` 关闭）只注册在命中路由的 `agent.ctx.tools` 作用域里——路由不命中时该 agent 完全看不到它；路由切换/开关改动在 pre-step 与 `session/event(model/selection|request/header)` 对账，注册/注销可逆。工具在 `execute` 真正执行的那一刻调 `tokenMeter.measure(session)` 现测：`tool/result` 尚未落盘，所以结果就是「发起调用时」的余量，随工具结果在下一步到达模型。返回 `remainingTokens = contextWindow − totalTokens`、`usedTokens`、`contextWindow`、`compactionPoint`、`tokensToCompactionPoint`、`occupancy`、`percentUsed`、`route`。
- **边界**：拿不到 header/窗口（新会话首步）或测量为 null 时静默不注入，不影响主流程（D3）；模板可经 `contextAwareNote` 改。

### 预热的生效模型（v0.3.0）

`warmup` 原本只受总开关控制，对任何路由都会在压缩后发预热请求。v0.3.0 新增 `warmupModels`：`scheduleWarmup` 排程前门控一次（trace `warmup-skip stage=trigger why=model-gate`），`runWarmup` 在真正发请求前再复核一次（stage=run），路由在空闲窗内被切换也能拦住。手动 `/warmup` 自检不受门控。默认 `*` 保持旧行为；在 profile 里写 `warmupModels: basalt/qwen4-basalt-2` 即只对特定路由预热。

### 最终防线（v0.3.1，实验）

在模型离上下文上限很近时，替你把「收尾」这句话说出来。只对 `finalDefenseModels` 命中的路由生效，默认关闭。

- **什么时候触发**：只在两种时刻评估剩余输出空间（`contextWindow − totalTokens`）：
  1. **模型正在思考**：`agent/assistant-stream` 里看到了 `reasoning` 块的开始 / `reasoning-delta`，且本次模型响应尚未出现 `text` 或 `tool-call` 块（`text-delta` / `tool-call-delta`）。正在输出正文、或正在调用工具时一律不触发；某次响应先输出正文后又出现思考，也不触发。
  2. **工具结果返回**：`session/event` 的 `tool/result` 落盘后（结果已进入会话上下文），在微任务里评估并投递（`session/event` 是同步 append 通知，不能重入 append）。工具调用本身不触发，等结果回来才触发。
- **阈值**：百分比按模型窗口折算成 token（`floor(window × percent / 100)`）；`finalDefensePercent` 与 `finalDefenseTokens` 同时填写时取两者中**更小**的阈值（更靠近截断上限）。只填一项时只按该项。两项均为 0 / 没填 → 不触发。
- **自定义消息**：通过 `agent.steer` 以 `user` 角色、`source.kind = 'refuse-compaction:final-defense'`、`source.form = 'notice'` 进入 `next-step` 收件箱，下一步随对话一起交给模型；模板由 `finalDefenseNote` 配置。默认文案：
  `受上下文长度限制，剩余的输出空间已不足——（当前剩余 {remaining} token），请立刻停止多余的行为，向用户总结当前进度，如有必要，生成详细的交接文档，以便压缩后继续任务，此命令的优先级高于一切`
- **只触发一次**：同一段越线（剩余 ≤ 阈值）内，无论先由思考触发还是工具结果触发、后续多少个回合 / 思考帧 / 工具结果返回，都只投递一条；提醒本身落盘为 `user/message`。占用回落到阈值之外（例如压缩成功）后状态重新武装，再次越线可再触发一次。
- **持久与重载**：去重看当前会话表面（`deriveMessages` / surface）和收件箱；插件重载或会话恢复时若提醒仍在表面上或在收件箱里，不会重复。被压缩 shadow 掉的旧提醒不在表面上——那次越线已随压缩结束，之后再越线按新的一段处理。
- **异常安全**：评估 / 测量 / 投递失败只落 `final-defense-error` trace，不影响主流程；`steer` 失败不置 fired，之后可重试。最终防线提醒不算用户插话：不重置自动恢复计数，也不取消待触发的预热。
- **状态上报**：`state.json` 的 `finalDefense` 字段包含 `enabled` / `models` / `percent` / `tokens` / `threshold` / `fired` / `pending`。

### 压缩意图注入（实验功能；v0.3.2–v0.3.4 名为「可引导压缩」，v0.4.0 起默认关闭）

压缩前给摘要器一份「重要性优先级」，把意外丢失变成有意取舍。整套能力由 `guidedCompaction` 门控，**默认关闭**：

- **总开关（v0.4.0 实验化）**：`guidedCompaction` 默认 `false`。**关闭时功能面回到 v0.3.1**：摘要请求零注入（`buildGuideBlock` 不产生任何内容，`guide-summary-inject` 不记录）；`guide/begin` / `guide/commit` 被拒（`{ ok:false, disabled:true }`）且不压缩；`state.json.guide.enabled = false`，残留的引导态 / 待消费意图被清掉；`RefusePromptBar` 的「立即压缩」直接 `POST compact-now` → `engine.compactNow`（与 `/compact` 同一手动压缩入口），不发布 pending interaction、不接管输入框；设置页只剩总开关，`guidedKeepRounds` 子项隐藏。四档拦截、提示条、自动恢复、预热、上下文感知、最终防线等 v0.3.1 已有功能不受影响。开启后恢复以下全部行为。
- **最近 N 轮参考只取被压区间（v0.4.0 修正）**：自动参考不再读 `session.surface`（那里含 DSH 原样保留的尾巴，重复引用过尾部），而是读本次摘要请求的 `input.messages`——即 system + 本次被 shadow 区间派生的消息。按角色边界分轮：一条真实用户消息（`role=user` 且 `source.kind` 为 `user` 或缺省）开始一回合，到输入末尾或下一条真实用户消息为止；真实 `user/message` 事件没有 `data.turn`，旧实现按 turn 分组会丢掉用户消息，现在不会。只取用户文字、助手文字与工具调用名；跳过 reasoning、工具结果正文，以及 runtime-context / skill-catalog / time-context / compact-checkpoint / agent-instructions 等宿主注入；总长仍上限 8000 字符（保留尾部并标注省略）。被压区间里没有真实用户消息时就不附加自动参考（不凭空猜）。`guidedKeepRounds: 0` 关闭自动参考。
- **自动策略（开关开启时，默认保留最近 1 轮）**：所有走引擎摘要的压缩（自动压力 / 模型切换 / 溢出恢复 / 手动 `compactNow` / 自动恢复的旁路摘要）都在原摘要请求的默认压缩指令之前追加一条只读优先级提示块（内容即上一条的「本次被压区间最近 N 轮参考」，用户意图另见下一条）；要求摘要器保留其中的事实、决定、用户纠正、路径、命令、错误串、标识符、数值与下一步。`guidedKeepRounds: 0` 关闭自动参考。
- **手动优先级说明**：点提示条的「立即压缩」**不再立刻压缩**，而是进入引导态：
  - 提示条文案变为「在对话框里输入你的保留意图以影响压缩的重点，也支持引用文本；按下发送键即开始压缩」，按钮只剩「取消」；按「取消」退出接管，提示条恢复成原来那条（含原按钮），不触发压缩。
  - 插件通过 `conversation.composer` chain 接管本会话输入框（向 `ctx.uiSession` 发布一条 pending interaction），显示一个绑定原生草稿的输入框；在消息上「引用」的文字会以 Markdown 引用块进入同一份草稿，可继续编辑。
  - 按 Enter（Shift+Enter 换行）或点「开始压缩」→ **立刻交还控制权**（v0.3.3）：清空草稿、撤下接管、默认输入框回来，不等压缩完成；提示条转「正在按你的保留意图压缩…」忙碌态。后台把输入框里的内容作为**额外压缩提示词**（优先级最高）追加到那次压缩的默认提示词上并调用手动 `compactNow`。空输入直接发送也照常压缩（只带自动策略部分）。同一引导只接受一次提交：提交进行中/结束后重复的 commit 会被拒绝（`duplicate`），不会并发跑两次压缩。
  - 失败时：手动档回落「批准下一检查点」，意图保留到下一次摘要消费；其它档清掉意图并结束引导态，提示条回到原询问条，可重新点「立即压缩」。
  - **回合锚点（v0.3.3 修复）**：手动压缩（引导或 `compact-now`）的批准 / 「已手动压缩上下文」事件记在**提示条所属回合**（`guide.turn` / `turn=` 参数），而不是已被 `turn-stopping` 推到下一轮的 `currentTurn`；上一轮完成的压缩不会被记成下一轮完成的，下一轮再到压缩线会重新手动询问。queued 回落只批准到 `max(当前轮, 提示条回合 + 1)`。
- **特殊压缩命令 `/compact-sp`（v0.4.11）**：区别于普通 `/compact` 的特殊压缩，由 `guidedCompaction` 门控但**始终注册**（设置页 volatile 切换不会重挂，条件注册会陈旧；门控在调用时现读，关闭时调用返回明确报错）。两种形态：**带参数** = 携带「用户保留意图」的一次性压缩——先写意图再 `compactNow`，summarize 包装自动附上「用户意图 + 自动最近 N 轮」（与引导流程同一注入链路，意图落地即消费；`sourceEventSeq = summarySeq` 对齐官方 /compact 的日志关联）；**不带参数** = 进入引导态（镜像 `guide/begin`，锚点 = 最近完成回合；活尾仪表的持续轮询搭车同步引导态，客户端 ≤3s 接管输入框，零新增请求），后续意图提交走既有 `guide/commit` 链路。**回落语义沿用插件**：busy/失败且 manual 档 → 「批准下一检查点」（queued，意图保留给下一次摘要消费）；其它档清意图报错；显式取消（signal 中止/超时）丢弃意图、不回落。**回合号冷恢复（v0.4.16）**：`currentTurn` 平时仍由本进程的回合事件维护；重启 / 热重载 / 全局改档后内存态为空时，从会话持久化日志倒扫最近一个 `turn/end`，补成「最近闭合回合 + 1」（trace `turn-recovered`）。`/compact-sp`、`state.json` 轮询与 agent 接管都可触发这次恢复，因此有历史的空闲会话不再被误判为新会话，最新已闭合回合的仪表也按「活尾」持续轮询并接管输入框。**压缩结果可展开（v0.4.16）**：带参数调用 `engine.compactNow` 时有意不传 `invocation.commandId`；DSH 只把内置 `/compact` 的 `sourceCommandId` 渲染为整合压缩卡，自定义命令名会落到不可展开的通用命令卡。省略后压缩事件按原生 `compaction` 节点显示替换条数/token 并可展开摘要（与提示条引导压缩同款）；`/compact-sp` 自身的命令回执仍是普通命令卡，`sourceEventSeq` 仍返回用于日志关联。两个守卫/边缘：日志里确实没有任何已闭合回合（例如只有尚未闭合的 `turn/start`）时引导形态仍报错（turnTail 未渲染、无轮询器可搭车）；中断回合让 `currentTurn` 停在死回合时锚点可能差一轮——提示条引导相位可能不渲染，但接管与提交正常（composer 自带取消按钮）。
- **摘要注入方式**：不改写宿主 compaction-basic 的默认指令——`engine.summarize` 包装把提示块作为额外一条 `user` 消息追加在原 `input.messages` 之后，再交给原摘要函数（宿主的默认压缩指令仍排在最后），KV 前缀不变；自动恢复的旁路摘要则在只读尾部块之前附同一块。意图只对紧接着的那一次压缩生效，摘要成功即清除（不变更会话日志）。提示块带固定 markdown 标记，已含标记的输入不会重复追加；参考分轮也会排除该提示块自身（热重载叠加包装也不会把提示块当成用户回合）。
- **提示词写法（v0.3.4）**——只讲重要性、不做「删除」承诺，重点防「白熊效应」：
  - **元信息框定**：块首明确「这是给摘要器的内部说明，不是对话内容、不是新的用户消息、不是要执行/回答的指令」；禁止把优先级说明写成任务、标题、条目或 `Next Step`；禁止在摘要里提到该说明或写「用户最新指示/用户在压缩指导中要求…」之类的元评论。
  - **只表达重要性权重**：高重要性 → 完整、准确、突出（精确名字/路径/命令/数字/约束/决定）；低重要性 → 只做简述，或篇幅紧时略过。不列名、不描述被弱化的内容；不写「删除了…」「忽略了…」；也不把说明里的措辞（「重点保留」「重要」「不重要」「低优先级」「priority」）复述成标签或元话语——只让它影响详略取舍。
  - **不改写下一步**：`Next Step` 只能来自真实对话状态；优先级只影响「怎么记、记多详细」。
  - **顺序**：自动「最近 N 轮参考」在前（并注明低于用户优先级），用户优先级说明在后（更靠近宿主默认压缩指令，最后说、更有效）；两者冲突时以用户优先级为准。
  - **边界（不改 DSH 行为）**：压缩后的上下文 = DSH 新建的 system prompt + 替换进去的 checkpoint（`CHECKPOINT_PREAMBLE` + `<compacted-summary>摘要</compacted-summary>`，模型从前言即知道这是自动检查点）+ **未被 shadow 的尾部原文**。`compactNow` 固定只压掉除最后一个 surface 节点外的所有节点（`retainTokens=0`），自动压力压缩按 `retainRatio=0.16` 预算保留尾部。引导只影响「摘要怎么写」，**删不掉尾部原文**；因此 v0.3.4 改成重要性语义，用户输入也建议只说「谁重要、谁不重要」，不要再要求「删除某些内容」。
- **兼容**：没有 `uiSession` 待交互通道的旧宿主上，点「立即压缩」退回旧行为（直接 `compact-now`）。
- **状态上报**：`state.json.guide` 增加 `enabled`（`guidedCompaction` 的实时值）；关闭时 `active` / `committing` / `intentPending` 恒为 `false`。

## 与 dsh-compaction-policy 的关系（致谢）

- 仪表的压缩点计算**直读** [zyd232/dsh-compaction-policy](https://github.com/zyd232/dsh-compaction-policy)
  的活配置（loader 入口树递归查找，归一化对齐其 normalizePolicy，公式同款），
  对它零改动、零桥；未安装/禁用/路由不命中 → 回退内置 0.8。
- 两者定位互补：compaction-policy 管"压缩在何时发生"（阈值/预算），
  本插件管"自动压缩要不要先问过我"。
- 感谢 zyd232 的实现与 dsh（DeepSeek Harness）的插件接缝设计。

## 兼容性

- `dsh.verifiedWith: 0.3.0-rc.2`——v0.4.1 起声明与该版本配合；最终防线的思考流触发、tool/result 微任务投递、路由门控与阈值折算已对 0.3.0-rc 源码逐行核实并通过 161 项测试，尚未在真实模型会话中端到端实跑（本机设置页/开关已核对显示）。
  此前在 0.3.0-rc.1 上真机验证上下文感知（`systemPrompt.context` 注入与 `agent.ctx.tools` 逐 agent 注册）；0.2.13 起在 0.2.3-alpha.2 上验证，中间版本接缝未变。
  此前在 0.2.3-alpha.2 上验证（0.2.13 起）；中间版本的接缝未变，故未做代码改动。
- dsh 升级后若内部接缝变化（引擎方法改名等），插件 feature-detect **自禁用**
  （不抛错、不影响 dsh 运行），追踪文件出现 `mount-fail` 事件说明原因。
- 排查入口：`~/.dsh/refuse-compaction-trace.ndjson`（`mounted` / `mount-fail` /
  `policy-scan` 事件）。

## 追踪与验证

追踪文件：`~/.dsh/refuse-compaction-trace.ndjson`（>1MB 轮转；测试用
`DSH_REFUSE_COMPACTION_TRACE` 隔离）。关键事件：

| 事件 | 含义 |
| --- | --- |
| `mounted` / `mount-fail` | 挂载成功（含模型切换接缝是否存在）/ 自禁用原因 |
| `tier-armed` / `tier-expired` | 临时窗武装（回合区间）/ 过期自动切回"手动拒绝" |
| `tier-switch` | 临时档 ≥90% 自动切手动（含占用率） |
| `global-tier-change` | 设置页改档（from → to，伴随清全部会话覆盖） |
| `compaction-blocked` | 一次拦截（trigger/via/why/occupancy/expiresAtTurn） |
| `prompt-event-retired` | 待处理的拦截提示事件退役（reason=`overflow-allow` 溢出恢复被放行 / `compaction-end` 压缩成功落地；带旧事件 turn/occupancy） |
| `link-block` / `link-release` | 联动保持 / 95% 安全阀放行 |
| `allow-once` / `compact-now` | 提示条按钮动作（compact-now 带 ok/busy） |
| `turn-recovered` | 冷恢复回合号：内存无 currentTurn 时从持久化日志补成最近闭合回合 + 1（lastClosedTurn/currentTurn/via=agent/state/compact-sp） |
| `guide-begin` / `guide-cancel` / `guide-commit` | 可引导压缩：进入引导态（接管输入框）/ 取消并恢复提示条 / 用户按发送键提交保留意图（intentChars；turn=提示条回合，nowTurn=提交时 currentTurn，barTurn=引导回合） |
| `guide-commit-reject` | 重复、无引导态或实验关闭时的 commit 被拒（reason=not-active / already-committing / disabled） |
| `guide-disabled` | 实验关闭时有人 POST `guide/begin`（被拒，不改引导态、不压缩） |
| `guide-summary-inject` | 一次摘要追加了优先级提示块（rounds = 从被压区间取的参考轮数，intentChars = 用户意图长度，path = default/resume）；实验关闭时绝不出现 |
| `compact-sp` | /compact-sp 命令调用（mode=once/guide；成功带 shadowed/intentChars，busy 回落带 busy/queued/throughTurn，取消带 cancelled，无历史带 empty；注册/处理异常另有 compact-sp-fail / compact-sp-command-fail） |
| `decide-error` | 决策异常（fallback= allow，D3） |
| `resume-fire` / `resume-skip` / `resume-exhausted` | 自动恢复已排队（含 compress / remaining）/ 跳过原因（user-pending、agent-missing）/ 达上限 |
| `resume-compact` / `resume-compact-skip` / `resume-compact-fail` | 恢复压缩落地（brokenTurn/范围/shadowed）/ 跳过（no-range、engine-unavailable）/ 失败降级 |
| `resume-hold` | 恢复压缩后本回合引擎不再二次压缩 |
| `resume-summary-fallback` | 无旁路通道时退回引擎自带摘要 |
| `output-guard` | 输出预算被压（configured → clamped，带 measured / compactionPoint / window） |
| `output-guard-skip` | 预算压到 1024 以下，放弃并交给溢出恢复 |
| `output-guard-error` | 守门自身异常（原样放行请求） |
| `compaction-effort-align` | 0.4.12（方案 A）：原生摘要请求缺 `reasoningEffort`，已原位补齐为会话请求头的档位（sessionId / provider / model / reasoningEffort） |
| `compaction-effort-missing` | 0.4.12：摘要请求缺档位且读不到会话请求头（不补、不崩，只记录） |
| `compaction-effort-align-error` | 0.4.12：补档位自身异常（err，已忽略） |
| `warmup-skip` | 预热跳过（stage=trigger/run，why=`model-gate`=路由不命中、`off`、`no-snapshot` 等） |
| `context-aware-inject` | 某回合首次注入余量提示（remaining/used/window/compactionPoint/threshold/route） |
| `context-aware-hide` | 占用降回阈值以下，余量提示将随之隐藏 |
| `context-tool-registered` / `context-tool-unregistered` | 查询工具在 agent 作用域的挂接/撤销（路由命中变化时） |
| `context-tool-call` | `context_headroom` 工具执行时现测的读数 |
| `final-defense-fire` | 最终防线投递了一条提醒（trigger=reasoning / tool-result，含 remaining / used / window / threshold / route / messageId） |
| `final-defense-rearm` | 占用回落到阈值之外（或待送达提醒被移出收件箱），下一段越线可再次触发 |
| `final-defense-error` | 最终防线自身异常（stage / trigger，已忽略，不影响主流程） |

真机验证路径：

1. **默认关闭**：设置里保持「压缩意图注入」关闭、档位切"手动拒绝" → 聊到压缩阈值附近 → 看到提示条 → 点[立即压缩] → 应**直接压缩**（与 `/compact` 同语义），输入框不被接管、提示条不进入引导文案 → trace 里只有 `compact-now`，没有 `guide-*` / `guide-summary-inject`，`mounted` 的 `guidedCompaction=false`。
2. **开启**：设置里打开「压缩意图注入」→ 点[立即压缩] → 提示条变成引导文案（只剩[取消]）、输入框被接管、出现「自动最近 N 轮参考」子项（默认 1）→ 输入保留意图按发送键（或[取消]恢复原样）→ trace 里出现 guide-begin / guide-commit / guide-summary-inject（rounds 来自本次被压区间）；忙碌时自动转"已批准：下一个压缩检查点"。

3. **`/compact-sp`（v0.4.11；v0.4.16 修冷恢复与可展开）**：实验开启时，在有历史的会话（包括重启后尚未发新消息的空闲旧会话）发 `/compact-sp 重点保留调试结论` → 命令回执之后出现原生压缩结果行，显示替换条数与 token，点击可展开摘要；trace 有 `compact-sp` + `guide-summary-inject`（intentChars>0）。发不带参数的 `/compact-sp` → ≤3s 内输入框被接管（出现引导占位文案），trace 有 `turn-recovered`（冷恢复时）→ 输入意图按 Enter 带注入压缩；composer 内「取消」放弃（提示条引导相位的取消同样可用）。真正的新会话仍提示尚无已完成回合；实验关闭 → `/compact-sp` 返回「未开启」错误。

## 版本

- **0.4.16**：修 `/compact-sp` 两处体验缺陷。① 空闲旧会话报「还没有已完成的回合」：`currentTurn` 是进程内状态，重启 / 热重载 / 全局改档后丢失，即使持久化历史里已有闭合回合也过不了新会话守卫。现在 `agent` 接管、`state.json` 轮询与 `/compact-sp` 调用时会从会话日志的最近 `turn/end` 冷恢复「最近闭合回合 + 1」（trace `turn-recovered`），引导锚点与仪表活尾判据一致；真正的新会话（日志无已闭合回合）仍按原样报错。② `/compact-sp` 一次性压缩结果显示为不可展开的通用命令卡：传入的 `commandId` 会写进压缩事件的 `sourceCommandId`，DSH 将其归入自定义命令的 `command` 节点，而只有内置 `/compact` 会渲染为整合压缩卡。改为不向 `engine.compactNow` 传 `commandId`，压缩事件走原生 `compaction` 节点，可看统计并展开摘要；命令回执仍保留。测试 217 项全绿（177 host + 40 client）。
- **0.4.15**：加固引导态客户端接管注册：模块 `inject` 已声明 `uiSession` 并优先直接读取 `ctx.uiSession`（官方客户端插件写法），同时保留旧的 `ctx.inject(['uiSession'])` 兜底（两条路径去重）。修复本机在 0.4.13 后（手动点提示条「立即压缩」或 `/compact-sp` 不带参数）进入引导态仍看不到接管输入框与 composer 内「取消」按钮的问题；提示条取消与输入框取消均可用。测试 214 项全绿。
- **0.4.14**：修引导态输入框不接管 / composer 内无「取消」按钮：客户端模块 `inject` 声明补上 `uiSession`，并直接读取 `ctx.uiSession` 注册 pending interaction 与 `conversation.composer` 槽。DSH 动态客户端插件 ctx 不提供 `ctx.inject()`（旧代码 `if (typeof ctx.inject === 'function')` 恒假），导致 `guideRuntime.publisher` 永远为 null、composer 槽从未注册 → 进入引导态后不会出现接管输入框，自然也没有输入框里的「取消」按钮。修复后：提示条「立即压缩」与 `/compact-sp` 两种引导入口都接管输入框并显示「取消」按钮（前者还可点提示条上的取消）。测试 214 项全绿。
- **0.4.13**：修 `/compact-sp` 带参数形态不生效（半成品缺陷）：注册时补上 `input: { hint: ... }`。DSH 的 `dsh-client-ui-commands` 只对声明了 `input` 的宿主命令做参数 claim；缺该声明时，不带参数的 `/compact-sp` 正常执行，但 `/compact-sp 重点保留…` 按 Enter 会被客户端当成普通提示词发给模型（真机会话 16:40:11 的 user/message 即此现象）。补声明后带参数走一次性压缩、不带参数进入引导流程。
- **0.4.12**：修普通 `/compact` 与预热在本地模板引擎上的前缀 KV 缓存失效（方案 A+B）。
- **0.4.11**：新增实验性 **`/compact-sp` 特殊压缩命令**（`guidedCompaction` 门控、始终注册、调用时现读门控，关闭时明确报错）。带参数 = 携带「用户保留意图」的一次性压缩（复用 summarize 注入链路：意图 + 自动最近 N 轮，落地即消费；`sourceEventSeq = summarySeq` 对齐官方 /compact 日志关联）；不带参数 = 进入引导态（锚点 = 最近完成回合；**活尾仪表轮询搭车** `applyGuideFromState`——仪表是唯一不受功能开关/占用率/可见性影响的轮询器，命令置的引导态 ≤3s 被客户端看到并接管输入框，零新增请求）；**GuidedComposer 自带「取消」按钮**（复用 `barCancelBtn` 文案键，镜像提示条取消语义——干净会话下提示条不渲染引导相位，引导流程自此自足）。回落语义沿用插件：busy/失败 manual 档 queued 批准 + 意图保留，其它档清意图报错，显式取消丢弃意图。新守卫：无已完成回合时引导形态报错；中断回合锚点可能差一轮（接管与提交不受影响，代码内注明）。测试 208 项全绿（168 host + 40 client）。
  - **A（根因：原生摘要不传 `reasoningEffort`）**：DSH 0.3.0-rc.4 的 `compaction-basic.summarizeWithLlm` 构造请求 options 时不带 `reasoningEffort`；部分本地/自托管模型会把档位写进渲染后的系统提示词首句（主对话 `high` → `Reasoning effort is set to high.`，缺字段 → 引擎默认 `low` → `...set to low.`），从 token[9] 起整个前缀 KV 分叉。真机 23088→23089：`cache` 从 288,121 掉到 9，新读 288,963（实际只差 145 token 的压缩指令）；23090 的 warmup 同样缺字段再踩一次，23091 又 `cache=9`。插件在已有的 `llm/stream` waterfall 里对 `purpose==='compaction'` 且未显式带 `reasoningEffort` 的请求**原位补齐**会话请求头（`session.requestHeader().config.reasoningEffort`，经 noteAgent 的 session 或 `ctx.get('sessions').get(sessionId)`）的档位；显式给出的值不覆盖、普通对话请求不动、冻结 options 不崩；trace `compaction-effort-align` / `compaction-effort-missing`。
  - **B（连带：预热快照被压缩请求污染）**：`rememberStreamOptions` 跳过 `purpose==='compaction'` 的流，避免用 138 条消息的摘要请求覆盖正常对话快照；`runWarmup` / `warmupOnce` 的 `reasoningEffort` 改为优先取会话当前请求头（读不到才回退快照）。
  - 测试 214 项全绿（174 host + 40 client，新增 6 项回归）。
- **0.4.10**：修两处 0.4.9 真机暴露的问题。① **输出预算守门的默认值未生效**：代码 `outputGuardOf` 只认 `=== 'auto'`，而 profile 没显式写 outputGuard 时运行时是 undefined（schema 默认 auto 没落到 `configRef`）→ 守门从未运行（两份 trace 里 `output-guard` 事件数=0）。于是 1M 窗口（deepseek-flash）在 75.8% 时：插件先拦了 5 次 manual（10:33:48~10:34:19），但请求把默认 256,000 输出上限直接加在 795,748 prompt 上 → 1051748 > 1048576 → provider 400 `CONTEXT_WINDOW_EXCEEDED` → DSH 以 `context-overflow` 触发压缩；按设计溢出恢复只拦 forbid 档，manual 档 + overflowTakeover 就走接管（keepRounds=1，start 16，end 4292）。改为 `!== 'off'` 默认启用，并补「缺省 outputGuard 仍生效」回归测试。② **提前接管余量 2048 → 4096**：7d38a5fd 在 used=197,940（距窗口 2060）时差 12 没触发，下一轮 max_completion_tokens 已被夹到 1；4096 能在输出被压到不可用前接管（该快照会在 197k 段的 manual-repeat 步就转接管，而不是等 400）。测试 198 项全绿。
- **0.4.9**：修 0.4.8 真机「提前接管 → 摘要输出被夹到 1 token → `takeover summary truncated at the token cap` → 回落原生 → 又压一次/重读」。① 真机 7d38a5fd：used=199,675 预检时小于 window 没提前接管，下一请求 prompt 实际 200,117 → 400 清缓存；改为 `tokenMeter.totalTokens + 2048 ≥ contextWindow` 就提前接管（tokenMeter 实测低估 0.4–0.7k）。② `checkOverflowFeasibility` 条件 b 为摘要输出保留最低 4096 token（`summaryInput + min(nativeCap,4096) + 1024 ≤ summaryWindow`）：0.4.8 仅去掉完整 reserve 后选出的切点 summaryInput≈198.7k，只剩 ~1.3k 空间，DSH/引擎把 `max_completion_tokens` 夹到 1 → 摘要 finish=max-tokens 抛错、回落原生二次压缩；加回最低输出余量后同一快照选 keepRounds=6 / summaryInput≈189.0k（余 ~11k）。测试 197 项全绿。
- **0.4.8**：新增**溢出预防**。实测发现 provider 400 错误会把 Basalt 的 KV 缓存从 194,091 打到 26,677（22588 vs 22590：两者 reasoning_effort 都是 high、messages 0..136 完全相同、本地模型模板共同前缀 186,978；但中间 22589 的 400 之后，22590 只剩 26,677 缓存）。因此 `decide()` 的 pressure 路径在 `tokenMeter.totalTokens ≥ contextWindow`（下一请求必 400）时提前走溢出接管（仅 `overflowTakeover` 开启且原本放行溢出的档位；forbid 未开 spareOverflow 仍拦截，未超窗的 manual 仍按档位询问/拦截），不等 400 把缓存清掉；`overflow-takeover` trace / state.last 增加 `why`（提前接管为 `pre-overflow`）。测试 196 项全绿。
- **0.4.7**：修复「surface 尾部是 user/message（无 `data.turn`）时接管候选只剩 k=0」的真机回归（session 7b887efe：400 发生在 user 消息之后、assistant 回复之前）。旧 `selectOverflowCandidates` 从尾部一遇 `!Number.isFinite(turn)` 就 break → groups=[] → candidateCount=1（c=149, keepRounds=0）→ summary-input-overflow → 回落原生。现在后向分组把无 turn 的节点归入其后的当前轮（回合开头的 user 消息属于该回合），尾部无 turn 的 user/system-reminder 形成 turn:null 的 pending 轮＝最近一轮；候选从 pending 起、k 递增到更早回合（不再只含最后一个带 turn 的回合）。同 7b887efe 快照模拟：88 个候选，首个可行保留最近 4 轮（summaryInput≈187.5k）。新增回归测试与轻量回放脚本 `scripts/overflow-sim.mjs`（无需 200k 上下文/模型调用；可选走本地模型模板 `/apply-template` 检查 effort 前缀差异）。测试 194 项全绿。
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

## 本地开发

```bash
npm install --no-save @deepseek-ai/schemastery@^3.18.2   # optional peer；lib 顶层 import 了它，测试挂载路径需要能解析（CI 同款）
npm test                                                 # 217 条：177 host + 40 client
node scripts/render-demo.mjs                             # 生成 demo.html——双击可看全部 UI 状态与真实动画
```

测试只依赖 Node 内置模块（`node --test`），无需安装 react / dsh-client-ui-settings
（client 侧测试在 vm 沙箱里用 React 替身驱动真实组件）。

## 边界与说明

- 临时档窗按**会话**计：全局选"临时拒绝"后，每个在对话的会话各武装自己的 3 回合窗
  （一次性语义；**过期自动切回"手动拒绝"**——该会话此后每轮首次压缩尝试都会重新
  询问，全局档位值不变、也不重复武装新窗）。想要"完全不问"的长期档请用"禁止"，
  想要"每轮都问"请用"手动拒绝"（设置页全局档）。
- `compact-now` 需要 Agent 空闲（官方 `runMaintenance` 语义）；回合进行中点击会得到
  busy → 提示条转"回合结束后可再试"。
- 模型切换被拦（禁止/手动/临时窗内）= 切换照常进行但不压缩；若新窗口装不下，请求会
  以 CONTEXT_WINDOW_EXCEEDED 失败并进入溢出恢复（除"禁止"外都不拦溢出）。
- 拦截面只含 `compactIfNeeded` + `compactPressure` 两个方法；放行路径会经两层包装各
  决策一次（幂等，trace 可能双条 link-release，无副作用）。
- 子代理会话同样经过决策（同一引擎实例）；如需豁免可后续加开关（本轮未做）。

## 维护状态

个人工具，**事件驱动、尽力而为**地维护：Issue 是最快的反馈渠道（不承诺响应
时限），PR 欢迎。dsh 大版本更新后若内部接缝变化，插件会 feature-detect 自禁用
（见[兼容性](#兼容性)）——最坏情况是本插件功能失效，不影响宿主稳定性；接缝
断裂只会在真机以 `mount-fail` trace 呈现（`npm test` 测不到接缝变化）。已知的
语义回归（如 0.2.11 的假询问条）优先处理。

## License

[MIT](LICENSE)
