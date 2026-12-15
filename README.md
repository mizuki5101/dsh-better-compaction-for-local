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
| `link-block` / `link-release` | 联动保持 / 95% 安全阀放行 |
| `allow-once` / `compact-now` | 提示条按钮动作（compact-now 带 ok/busy） |
| `guide-begin` / `guide-cancel` / `guide-commit` | 可引导压缩：进入引导态（接管输入框）/ 取消并恢复提示条 / 用户按发送键提交保留意图（intentChars；turn=提示条回合，nowTurn=提交时 currentTurn，barTurn=引导回合） |
| `guide-commit-reject` | 重复、无引导态或实验关闭时的 commit 被拒（reason=not-active / already-committing / disabled） |
| `guide-disabled` | 实验关闭时有人 POST `guide/begin`（被拒，不改引导态、不压缩） |
| `guide-summary-inject` | 一次摘要追加了优先级提示块（rounds = 从被压区间取的参考轮数，intentChars = 用户意图长度，path = default/resume）；实验关闭时绝不出现 |
| `decide-error` | 决策异常（fallback= allow，D3） |
| `resume-fire` / `resume-skip` / `resume-exhausted` | 自动恢复已排队（含 compress / remaining）/ 跳过原因（user-pending、agent-missing）/ 达上限 |
| `resume-compact` / `resume-compact-skip` / `resume-compact-fail` | 恢复压缩落地（brokenTurn/范围/shadowed）/ 跳过（no-range、engine-unavailable）/ 失败降级 |
| `resume-hold` | 恢复压缩后本回合引擎不再二次压缩 |
| `resume-summary-fallback` | 无旁路通道时退回引擎自带摘要 |
| `output-guard` | 输出预算被压（configured → clamped，带 measured / compactionPoint / window） |
| `output-guard-skip` | 预算压到 1024 以下，放弃并交给溢出恢复 |
| `output-guard-error` | 守门自身异常（原样放行请求） |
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

## 版本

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
npm test                                                 # 161 条：126 host + 35 client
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
