# dsh-better-compaction-for-local

**拒绝压缩**：拦截 dsh **自动**触发的上下文压缩，手动 `/compact` 结构性不受影响。
四个档位 + 与 dsh-exa-distill（同一作者的另一个 dsh 插件：检索结果的精简落盘；
未安装时联动静默不生效，两插件各自完整可用）的"精简结果替换前不压缩"联动。
v0.4.0 起还带**压缩意图注入**（0.6.2 起正式功能，**0.6.3 起默认关闭**）：开启后每次压缩自动附上本次被压缩区间里
最近 1 轮对话原文，并在点「立即压缩」后接管输入框，让你写下取舍意图并作为额外压缩提示词追加。**开启会改变压缩语义**：
摘要请求会附加保留意图与最近 N 轮参考块，摘要与压缩行为不再等于 DSH 原生；关闭时由 DSH 原生压缩行为接管（摘要零注入、「立即压缩」直接手动压缩，不接管输入框）。
0.6.3 起另带**子代理豁免**（`subagentExempt`，默认开启：子代理的引擎自动压缩完全交给 DSH 原生）与**多配置**（`profiles`：按精确 `provider/model` 路由把压缩控制族覆盖到单个会话，无命中回退全局、同路由多命中冲突回退原生）。

## 最近更新

- **0.6.5**：多配置（profiles）路由令牌改三档粒度：`*` 匹配任意路由、不含 `/` 的令牌匹配该 provider 下全部模型、含 `/` 的令牌精确匹配整串；特异性 精确>前缀>通配，同特异性跨配置并列仍计冲突；修复命名配置 models 只写 provider 名时永不命中的问题（如 promptBar/spareOverflow 覆盖不生效）。
- **0.6.4**：设置页重构为「快速配置 / 自定义配置」两页：快速页最上方为全局子代理豁免开关 + 提醒句 + 多配置编辑器（12 个覆盖字段、命名配置上限 4）；自定义页顶部「当前修改的配置」选择器（默认全局、与快速页双向同步）+ 九块折叠（头部实时摘要、展开才渲染），选中配置直接显示生效值并逐项「重置回跟随全局」；三个「生效模型」字段隐藏且门控不读（deprecated）；warmup/contextAware/finalDefense/autoResume/revealAhead/outputGuard 改会话有效语义（命名配置开=命中路由生效、配置关压过全局开、全局开=全部模型）；profiles 可覆盖键扩展为 24。测试 295 全绿（241 host + 54 client）。
- **0.6.3**：压缩意图注入（`guidedCompaction`）默认值改回**关闭**（仅显式 `true` 开启；schema 与设置页声明「开启会改变压缩语义」）；新增**子代理豁免**开关（`subagentExempt`，默认开：子代理引擎自动压缩完全交给 DSH 原生，父侧工具/读数上报/上下文感知/最终防线不受影响）；新增**多配置**（`profiles`，volatile 数组 + 设置页自定义编辑器）：按精确 `provider/model` 路由覆盖压缩控制族（单命中单独生效、无命中回退全局、同路由多命中冲突→该会话压缩控制全部停用回退原生，设置页警示横幅不阻断保存）。测试 282 项全绿（235 host + 47 client）。
- **0.6.2**：压缩意图注入转为正式功能并**默认开启**（仅显式 `guidedCompaction: false` 关闭）；新增子开关 `selfCompactTool`（默认开）控制模型可见的 `request_special_compaction`，最终防线开启且命中当前路由时，工具描述会额外提示先完成交接、收尾再申请特殊压缩；README 增加插件市场 / npm / 内置插件管理器三种安装方式。
- **0.6.1**：修正特殊压缩的失败反馈——中止/失败后下一个模型 step 会收到一次性提示（原因、阶段、耗时、compactionId、溢出接管是否已武装及门槛），`request_special_compaction` 返回结构化 `aborted`/`busy` 结果，`context_headroom` 增加压缩状态；高占用失败会为下一次压力检查武装更宽的预接管余量，进行中的特殊压缩会阻止重复申请与并发压缩。
- **0.6.0**：模型自主申请特殊压缩（`request_special_compaction`，压缩意图注入子项，子代理不提供）：主模型可对自己的会话发起带保留意图的特殊压缩，先过会话审批（`ask` 出审批卡；`never` 默认拒绝，可经新开关 `selfCompactNeverAutoApprove` 配置自动放行，默认关）；批准后只压较旧历史、最近 2 步原样保留，不放行自动压缩。

[查看完整更新日志](https://github.com/mizuki5101/dsh-better-compaction-for-local/blob/main/CHANGELOG.md)

> **更名（v0.4.1）**：`dsh-refuse-compaction` → **`dsh-better-compaction-for-local`**。功能不变、包内设置 id / 路由 / trace 文件仍叫 `refuse-compaction`（保留已保存的设置）。npm 旧包仍在但不再更新，GitHub 旧仓库地址自动跳转。

![占用仪表](screenshots/gauge.png)

```
dsh 自动压缩的触发点（DSH 0.4.0-rc.1 源码核实）
  ① agent/pre-step        → compactIfNeeded(agent, 'pressure')
  ② agent/request 模型切换 → compactPressure(agent, header, signal, true) 直调
  ③ agent/request-finish  provider 确认的溢出恢复 → compactIfNeeded(agent, 'context-overflow')
  ④ agent/request-finish  输出被裁低后 max-tokens 截断的恢复压缩 → compactIfNeeded(agent, 'context-overflow')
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
  ③ 溢出特判（D2，仅真实溢出）→ 联动分支（仅 pressure）→ 压力门（占用未知/低于压缩点放行）→ 档位状态机
  ④ 截断识别（最近 finish = max-tokens 且带 maxTokens）→ 不走溢出/提前接管，直接按档位状态机治理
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
动机同源（都不满足引擎默认的压缩时机），但做法更激进：它只抑制低于自身阈值的原生
压缩检查；本插件直接把"要不要压缩"变成显式决策。v0.5.0 起本插件不再读取
compaction-policy 的配置（压缩点一律取当前压缩引擎的生效配置），两者可以各自安装/
停用；同时安装时各自生效。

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
| **禁止** | 驳回所有自动压缩（含溢出恢复），只放行手动压缩——后果是当轮可能报"上下文超限"错误、需手动 /compact，这是该档的诚实语义。`spareOverflow` 开启后放行真实溢出恢复兜底 |

![手动档询问条](screenshots/ask-bar.png)

- **DSH 0.4 截断恢复**：响应在 DSH 自动裁低后的输出上限处 `max-tokens` 截断、DSH 想在重发前压缩恢复时，本插件把它当作一次自动压缩尝试按当前档位治理（off 放行原生、temporary/manual/forbid 拦截或询问）；它**不算**溢出恢复，不触发 `overflowTakeover`、`spareOverflow`，也不受"溢出恢复只被禁止档拦截"的特例影响。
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

DSH 0.4.0-rc.1 的压缩点就是当前路由活引擎的生效阈值：`floor(min(W × thresholdRatio, W − headroomTokens))`
（默认 0.9 / 32768；0.4.0-alpha.1 及以前是 `floor(min(W × thresholdRatio, W − O − headroomTokens))`，
默认 0.8 / 65536，`O` 是请求预留的输出上限）。只要压缩正常工作，历史到达压缩点就会被压；
**只有压缩被拦住或失败时**，历史才会继续增长，最终可能由 provider 报 `CONTEXT_WINDOW_EXCEEDED`
（或者 DSH 先把本次请求的输出上限自动裁低，回复在裁低后的上限处 `max-tokens` 截断）。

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

**为什么门要开在压缩点之后**：只有已经到达原生压缩阈值却仍没被压（被拒绝/压缩失败）时，
才是真正的「该压没压」。在更早的位置压低预算会无端缩减正常回合的输出上限；旧版 DSH 的阈值
还按 header 里的 `maxTokens` 计价，越压越会把压缩点推后。限定在越线之后动手，正常回合完全不碰。

仪表会提前告知：「上下文余量已贴近输出上限，将自动压低允许的上限值」。
仪表的出现阈值（`compactionPoint × (1 − revealAhead)`）早于守门触发点，所以这句提醒不会晚于仪表出现。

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

## 安装

本插件是 DSH bundle，安装到当前 profile。不要把它装进普通 Node 项目，也不要手动对 profile 运行 `npm` / `pnpm install`——DSH 内置插件管理器会维护 profile 的依赖树。

### 从插件市场安装

1. 打开 DSH 侧边栏 **Plugins** 页面，切到 **Discover** 标签（首次使用需先添加可信的插件市场索引源）。
2. 搜索 `dsh-better-compaction-for-local`，打开条目并选择版本。
3. 点 **Install**，按确认框完成安装并启用。
4. 设置侧边栏应出现「**拒绝压缩**」区块。

若当前市场索引尚未收录本插件，请使用下方的 npm 安装或内置插件管理器安装方式。

### npm 安装

本包已发布到 npm：`dsh-better-compaction-for-local`。由 DSH 内置插件管理器从 npm 拉取并写入 profile：

1. 打开 **Plugins → Installed → Add plugin**。
2. 填 npm 包名 `dsh-better-compaction-for-local`（可写 `dsh-better-compaction-for-local@0.6.3` 固定版本，或在安装对话框选择对应 registry）。
3. 按提示确认安装并启用。

> 不要直接在 `~/.dsh/profiles/...` 里运行 `npm install` 或 `pnpm add`；那会绕过插件管理器、重建整棵 profile 依赖树。

### 从 dsh 自带的插件管理器安装（本地目录 / tgz）

1. 从 [GitHub Releases](https://github.com/mizuki5101/dsh-better-compaction-for-local/releases) 下载 `dsh-better-compaction-for-local-0.6.3.tgz`，或自行 `pnpm pack`；也可以直接指向本地克隆的源码目录。
2. 打开 **Plugins → Installed → Add plugin**，填写 tgz 或源码目录的绝对路径。
3. 按提示安装并启用。目录安装是 link 开发模式（改源码后可热重载）；tgz 是固定版本的 `file:` 安装。

### 手动 / 离线安装（dsh 桌面 profile）

dsh 桌面 profile 的插件加载是"**三件套 + bundle patch**"，缺一不可：
`node_modules` 包内容、profile `package.json` 的依赖行、`dsh.profile.bundles` 数组。

以 0.6.3 为例（Release 页可下载 `dsh-better-compaction-for-local-0.6.3.tgz`，或自行 `pnpm pack`）：

```bash
# ① 包内容解压到 profile 的 node_modules
mkdir -p ~/.dsh/profiles/desktop/node_modules/dsh-better-compaction-for-local
tar -xzf dsh-better-compaction-for-local-0.6.3.tgz \
  -C ~/.dsh/profiles/desktop/node_modules/dsh-better-compaction-for-local --strip-components=1
```

② 编辑 `~/.dsh/profiles/desktop/package.json`，`dependencies` 加一行
（tgz 放在 profile 目录旁，或改成实际路径）：

```json
"dependencies": {
"dsh-better-compaction-for-local": "file:dsh-better-compaction-for-local-0.6.3.tgz"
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
| `spareOverflow` | `true` | **溢出兜底放行（v0.6.4 起默认开启）**：禁止档下该开关关闭时，DSH 原生溢出恢复与溢出接管均会被拦截，上下文超限后对话只能靠手动 /compact 挽回；推荐开启（开启后禁止档的溢出走原生恢复，溢出接管开启时则走接管）。不影响 DSH 0.4 的 `max-tokens` 截断恢复 |
| `overflowTakeover` | `false` | 溢出接管（实验，默认关闭）：真实溢出恢复触发时保留最近几轮对话原文、只压缩它们之前的旧历史（而非全量压缩）；不可行时自动回落原生压缩。该功能仅为了防止上下文过短时原生溢出恢复失效而导致的对话不可用；开启会改变压缩语义，其压缩行为不再等于 DSH 原生。DSH 0.4 的 `max-tokens` 截断恢复不会触发接管。详见下文「溢出接管」小节 |
| `promptBar` | `true` | 对话内提示条：拦截发生时在该回合尾部显示档位/原因/占用率；manual 档带 [本回合放行][立即压缩] 按钮 |
| `subagentExempt` | `true` | **子代理豁免（v0.6.3，默认开启）**：开启时子代理会话的引擎自动压缩完全交给 DSH 原生——不做档位拦截/询问、不做溢出接管、摘要不做压缩意图注入；父侧 `compact_subagent` 工具与意图、子代理读数上报、上下文感知、最终防线、截断自动恢复均不受影响。关闭后子代理会话与主会话一样受档位治理，并在每次子代理运行开始（`subagent/start`）按自身路由参与多配置匹配 |
| `guidedCompaction` | `false` | **压缩意图注入（0.6.3 起默认关闭；仅显式 `true` 开启）**：开启后向摘要请求追加内部提示块（用户取舍意图 + 自动最近 N 轮参考），并让「立即压缩」先接管输入框。**开启会改变压缩语义**：摘要请求会附加保留意图与最近 N 轮参考块，摘要与压缩行为不再等于 DSH 原生；关闭时由 DSH 原生压缩行为接管——不注入、不接管，点「立即压缩」直接手动压缩（与 `/compact` 同语义）。缺省 / `undefined` / `false` 均视为关闭 |
| `guidedKeepRounds` | `1` | 压缩意图注入开启时自动附加的「最近 N 轮参考」：**只从本次真正会被压进摘要的区间里取**最近 N 轮对话原文（默认 1 轮；0 = 不附加自动参考） |
| `subagentCompactTool` | `true` | 压缩意图注入的子项（v0.4.19）：开放给主模型的「子代理压缩工具」（`compact_subagent`）。仅「压缩意图注入」开启且本开关为开时注册到父 agent 作用域并可用；默认开启，关闭后工具不可用、已排队待执行的意图在下一个 pre-step 丢弃（why=`tool-disabled`）；总开关关闭时同样失效（why=`guided-disabled`） |
| `selfCompactNeverAutoApprove` | `false` | 压缩意图注入的子项（v0.6.0）：会话审批策略为 `never` 时，模型的特殊压缩申请（`request_special_compaction`）的实际行为——开启时审批直接通过（插件自行写入 `approval/asked` + `approval/decided` 审计对），特殊压缩随即执行；关闭时审批直接拒绝（与审批服务在 `never` 策略下的确定性行为一致）。策略为 `ask` 时无论此开关如何都走正常审批流程。仅在「压缩意图注入」开启时生效 |
| `selfCompactTool` | `true` | 压缩意图注入的子项（v0.6.2）：模型自主申请特殊压缩工具（`request_special_compaction`）。仅总开关开启、本开关为开且审批服务在场时注册到主 agent 作用域；默认开启（仅字面 `false` 关闭），关闭后工具不可用、已持有旧定义的调用返回「已关闭」。当本开关与「最终防线」一同开启且当前路由命中「最终防线生效模型」时，工具描述追加英文句「When context headroom is low, prioritize completing the handoff first, then try calling this tool to steer the compaction direction.」 |
| `profiles` | `[]` | **多配置（v0.6.3，volatile 数组 + 设置页自定义编辑器）**：每条配置含名称、路由令牌（逗号/空格分隔，大小写不敏感；三档：`*` 匹配任意路由、不含 `/` 的令牌匹配该 provider 下全部模型、含 `/` 的令牌精确匹配 `provider/model` 整串；特异性 精确>前缀>通配，多配置命中取最高特异性；留空=永不命中）与压缩控制族覆盖（`tier`/`spareOverflow`/`overflowTakeover`/`promptBar`/`guidedCompaction` 及四子项；未填=跟随全局）。命中单条→该会话单独生效；无命中→回退全局；同一路由以最高特异性命中多条→冲突，该会话压缩控制全部停用并回退 DSH 原生（设置页警示横幅，不阻断保存）。主会话在创建/首个 pre-step/插件挂载时解析，子代理仅在豁免关闭时于 `subagent/start` 解析；会话内不重解析，配置改动只影响新对话/重载 |
| `revealAhead` | `0.2` | F1 占用仪表提前量：距压缩点不足这个比例时在对话流尾部亮出"百分比（token 数）"环形仪表 + 四档快切；未达阈值不展示 |
| `autoResume` | `off` | 截断自动恢复：回合以「输出 token 上限」结束时自动代发「继续」。`off` / `continue`（只继续）/ `recover`（先压缩被截断轮之前的历史再继续）。**与四档解耦** |
| `autoResumeMax` | `2` | 连续自动恢复上限；用户自己发消息即重置计数 |
| `autoResumeMinTail` | `8192` | `recover` 档的压缩门槛：剩余输出空间（窗口 − 已用 − 本请求预留输出上限）低于它才压缩，否则只继续 |
| `outputGuard` | `auto` | 输出预算守门：历史越过压缩点却没被压（被拒/失败）时，把本次请求的 `maxTokens` 压到「窗口 − 已用 − 4096」，避免 provider 直接报超限；**仅在档位非「关闭」时生效**；`off` 关闭 |
| `warmup` | `false` | 压缩后无感预热（实验）：压缩完成后向模型发一次 maxTokens=1 的 prefill 重读新上下文；新请求在引擎外排队等待预热结束，用户无感。**仅对 `warmupModels` 命中的路由生效** |
| `warmupModels` | `*` | 预热生效模型：`provider` 或 `provider/model`，逗号/空格分隔，大小写不敏感子串匹配；`*` 或留空 = 全部模型。例：`basalt/qwen4-basalt-2`。手动 `/warmup` 自检不受此门控 |
| `contextAware` | `false` | 上下文感知（实验）：当占用越过仪表显示阈值（`compactionPoint × (1 − revealAhead)`）时，每轮首个请求前向模型注入「当前上下文余量还有 N token」（`最大上下文 − 当前已用`）；同一回合内文本冻结。**仅对 `contextAwareModels` 命中的路由生效** |
| `contextAwareModels` | `*` | 上下文感知生效模型：语法与 `warmupModels` 相同（`provider` / `provider/model` / `*`；例：`basalt/qwen4-basalt-2`） |
| `contextAwareTool` | `true` | 上下文感知开启且路由命中时，在该 agent 作用域注册 `context_headroom` 工具：执行时实时测量并返回发起调用时的余量/已用/窗口/压缩点/占用率，并附带压缩状态（进行中/最近特殊压缩结果/溢出接管是否武装与触发门槛/档位）与测量时间；结果于下一步进入模型上下文 |
| `contextAwareNote` | 见源码 | 余量提示模板；占位符 `{remaining}` `{used}` `{window}` `{point}` `{toCompaction}` `{percent}` `{toolHint}` |
| `finalDefense` | `false` | 最终防线（实验）：模型思考中、或工具结果返回后，若剩余输出空间（窗口 − 已用）≤ 阈值，则向会话插入一条自定义提醒。**仅对 `finalDefenseModels` 命中的路由生效**；超过阈值期间无论由哪种时机触发都只触发一次，占用回落到阈值之外（如压缩成功）后再次超过阈值可再次触发 |
| `finalDefenseModels` | `*` | 最终防线生效模型：语法与 `warmupModels` 相同（`provider` / `provider/model` / `*`；例：`basalt/qwen4-basalt-2`） |
| `finalDefensePercent` | `0` | 最终防线的剩余百分比阈值：剩余输出空间 ≤ 窗口 × 百分比 / 100（向下取整）时触发；0 = 不用此项。按实际模型上下文窗口折算 |
| `finalDefenseTokens` | `0` | 最终防线的剩余 token 数阈值；0 = 不用此项。与百分比同时填写时取折算后**更小**的阈值（更靠近上下文上限） |
| `finalDefenseNote` | 见源码 | 最终防线插入的自定义消息模板；占位符 `{remaining}`（当前剩余 token）`{used}` `{window}` `{threshold}`（本次生效阈值）`{percent}`（剩余百分比）`{route}` |

**设置页条件显示（v0.4.1）**：功能关闭时隐藏它的子设置项——`warmup=false` 隐藏 `warmupModels`；`contextAware=false` 隐藏 `contextAwareModels` / `contextAwareTool` / `contextAwareNote`；`finalDefense=false` 隐藏 `finalDefenseModels` / `finalDefensePercent` / `finalDefenseTokens` / `finalDefenseNote`；`autoResume=off` 隐藏 `autoResumeMax` / `autoResumeMinTail`（`continue` 只显示 `autoResumeMax`，`recover` 两个都显示）；`guidedCompaction=false` 隐藏 `guidedKeepRounds`、`subagentCompactTool`（v0.4.19）、`selfCompactNeverAutoApprove`（v0.6.0）与 `selfCompactTool`（v0.6.2）。只影响是否显示，不会清除已保存的值，重新打开后原值还在。

**F1 占用仪表（v0.2.0）**：上下文距压缩点不足 `revealAhead` 时，对话流最后回合尾部
出现仪表条——环形进度（复用 ContextMeter 视觉语言）+ `占用%（已用 / 窗口 tokens）+
距压缩点 N tokens` + 档位快切按钮（写设置表单的全局档）。压缩点（v0.5.0 起）直接读
**当前压缩引擎的生效配置**：`engine.config.thresholdRatio / headroomTokens`，精确命中
`modelPolicies` 的 provider/model 时按原生覆盖语义取值。0.4.0-alpha.2+ 用新公式
`floor(min(W×ratio, W−headroomTokens))`；旧宿主（用 `timer` / `std:timer` 服务键探测）
沿用 `floor(min(W×ratio, W−O−headroomTokens))`。引擎配置读不到时回退当前宿主默认
（0.9/32768；旧宿主 0.8/65536）。**不再读取或依赖 `dsh-compaction-policy`**，它装不装、
开不开都不影响这里。仪表只在"活尾回合"展示并轮询，老回合尾巴静默。

### 溢出接管（`overflowTakeover`，实验，默认关闭）

provider 明确报「上下文超限」时，DSH 原生溢出恢复会把**整段对话**压成摘要。开启 `overflowTakeover` 后由本插件接管：**最近几轮对话原样保留，只压缩它们之前的旧历史**，避免最近上下文被摘要吞掉。

- **触发边界（v0.5.0）**：接管只针对 provider 已确认的真实溢出恢复；DSH 0.4 在输出被裁低后 `max-tokens` 截断发起的恢复压缩按普通档位治理，不触发接管、`spareOverflow` 或提前接管。

- **算法**：接管路径**有意不剪枝**（用户明确要求的修订，覆盖方案 §3「prune 先行」）——旧历史逐字保持上一次请求的原样，只有被拆出保留的最近轮不进摘要输入，最大限度复用前缀 KV 缓存（实测同历史摘要调用 cache ≈187.4k 而非剪枝后的 39.5k；回落原生时仍由原生剪枝）；`selectOverflowCandidates` 按「保留最近 k 轮」k 递增生成切点候选（完整轮边界 → 轮内步边界 → k=0 兜底；按切点去重，绝不切开 tool-call/result 对）；`checkOverflowFeasibility` 对每个候选做三条件判定：① 摘要输入（totalTokens − 保留尾 + 指令估算）+ **最低 4096 摘要输出余量** + 1024 安全边际 ≤ 摘要窗口（0.4.9：原生 maxTokens 只作上界，不全额占用摘要窗口，但必须留够输出——真机 `summaryInput≈198.7k` 时 DSH 把 `max_completion_tokens` 夹到 1 → finish=max-tokens → 截断）；② 摘要输出预估 ≤ 原生 maxTokens 上界；③ 压缩后请求（postTokens = totalTokens − 被压区间 + 摘要预估，另加 1024 安全边际）≤ 请求预算。取第一个可行切点，`engine.compactRegion` 只压 [历史头, 切点)。
- **溢出预防（0.4.8）**：Basalt 处理必超窗的 400 请求时会把缓存前缀从 19 万级清到只剩系统头附近（~2.7 万）；真机 22588→22590 对比：两者 reasoning_effort 都是 high、messages 0..136 相同、本地模型模板共同前缀 186,978，但 22589 的 400 之后 22590 cache 只剩 26,677。因此 pressure 路径一旦测到 `tokenMeter.totalTokens + 4096 ≥ contextWindow`（0.4.10：2048 在 7d38a5fd 的 used=197,940 处差 12 没触发，下一轮 max_completion_tokens 已被夹成 1；留 4096 与摘要最低输出余量同量级）且 `overflowTakeover` 开启、溢出恢复本就放行的档位，就直接**提前接管**（trace `why:'pre-overflow'`），不再等 400 把缓存清掉；forbid 未开 spareOverflow 仍照旧拦截；距窗口还远的 manual 仍按原档位询问/拦截。
- **特殊压缩失败后的武装（0.6.1）**：`request_special_compaction` 在高占用下因调用方超时/provider 错误等失败时，若当前档位放行溢出接管，插件会把 `takeoverArmed` 置位；下一个 pressure 检查用 **8192** token 预接管余量（普通 4096；`TAKEOVER_ARMED_PREEMPT_MARGIN`）判断是否提前接管，仍完整走档位约束（forbid 且未开 spareOverflow 不武装）与可行性判定。该放宽只消费一次；成功压缩后解除武装（trace `takeover-armed` / `takeover-arm-check` / `takeover-disarmed`）。
- **失败回落**：无可行候选（或窗口/预算解析失败、测量与表面不对齐）时记 `overflow-takeover-infeasible` 并回落原生行为——非 forbid 档委托原生溢出恢复；forbid 档按 `spareOverflow` 语义处理。接管过程若抛异常同样降级为委托原生，绝不向调用方抛错。
- **可观测**：接管成功后 `state.json.overflowTakeover.last` 记录 outcome/keepRounds/start/end/elapsedMs（只保留最后一条）；提示条显示「溢出接管：最近 {k} 轮原样保留，已压缩更早的历史」（calm 灰样式，不拼占用率、无按钮）；trace 记 `overflow-takeover` 事件，`state.json.overflowTakeover.enabled` 报告开关状态。0.6.1 起 `overflow-takeover` trace 区分预检估算 `postTokensEstimate` 与提交后实测 `postTokensMeasured`/`postMeasuredAt`，并带 `armed`/`preemptMargin`。
- **接管摘要旁路**：compactRegion 期间 `engine.summarize` 被 `takeoverSummaries` 标记接管，走专用 `summarizeTakeover`（ctx.llm.stream）：指令逐字节复刻原生 COMPACTION_INSTRUCTION、不带尾部/引导块，并带会话请求头一致的 `reasoningEffort`（原生 options 缺该字段会使本地引擎前缀 KV 缓存失效）；标记在 finally 删除，窗口外回到引擎默认摘要。标记**按会话 sid 键控**（0.4.6：`serviceFor` 对象身份不稳定，对象键会失配）；接管路径优先用被包装的 engine 实例调 `compactRegion`（仅当它无 `compactRegion` 才经 `resolveEngine(agent)` 兜底），成功 trace 带 `takeoverSummaryFired`/`sameEngine` 诊断字段。自动恢复的 `summarizeWithTail` 亦补带 reasoningEffort。
- **已知边界**：摘要路由解析与原生同形（engine 配置的 summarizationProvider/Model → 最后 assistant 消息 source → 请求头 → agent 选项），原生输出上界优先读 `modelPolicies` 中匹配摘要路由的 `maxTokens`；接管成功复用原生「刚压缩过」语义（`resumeJustCompactedTurn`），同回合引擎自动压缩不再动手；接管路径有意不剪枝（旧历史保持原状以最大化前缀缓存）；回落原生时由原生 `pruneSession` 剪枝（不收 signal）。

### 上下文感知（v0.3.0，实验）

只对 `contextAwareModels` 命中的路由生效（匹配语义与 `dsh-exa-distill` 的 `models` 相同：`provider` 或 `provider/model`，逗号/空格分隔，大小写不敏感子串；`*`/留空 = 全部）。开启 `contextAware` 后：

- **余量注入**：阈值与仪表完全同式 `totalTokens >= compactionPoint × (1 − revealAhead)`。每轮首个 `agent/pre-step` 现算一次，把「当前上下文余量还有 N token」作为 `systemPrompt.context` 运行时上下文贡献（`<system-reminder>` 用户角色快照，与 `dsh-clock-context` 同机制）送进模型；同一回合内沿用该文本，因此 DSH 的 `RuntimeContextProjection` 不会每步追加一条，下一回合才重算。占用降回阈值以下后文本清空（由 DSH 的快照替换语义覆盖旧值）。
- **查询工具**：`context_headroom`（可用 `contextAwareTool: false` 关闭）只注册在命中路由的 `agent.ctx.tools` 作用域里——路由不命中时该 agent 完全看不到它；路由切换/开关改动在 pre-step 与 `session/event(model/selection|request/header)` 对账，注册/注销可逆。工具在 `execute` 真正执行的那一刻调 `tokenMeter.measure(session)` 现测：`tool/result` 尚未落盘，所以结果就是「发起调用时」的余量，随工具结果在下一步到达模型。返回 `remainingTokens = contextWindow − totalTokens`、`usedTokens`、`contextWindow`、`compactionPoint`、`tokensToCompactionPoint`、`occupancy`、`percentUsed`、`route`、`sampledAt`；0.6.1 起还附带 `compactionInFlight`/`compactionInFlightKind`、最近一次特殊压缩的 outcome/cause/phase/elapsedMs/compactionId/error，以及 `takeoverEnabled`/`takeoverArmed`/`takeoverMarginTokens`/`takeoverThresholdTokens`/`takeoverReady`/`takeoverBlockedByTier`/`tier`。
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

### 压缩意图注入（正式功能；v0.3.2–v0.3.4 名为「可引导压缩」；v0.6.2 起默认开启，0.6.3 起默认关闭）

压缩前给摘要器一份「重要性优先级」，把意外丢失变成有意取舍。整套能力由 `guidedCompaction` 门控，**默认关闭**（仅显式 `true` 开启；配置缺省 / `undefined` / `false` 均视为关闭；**开启会改变压缩语义**——摘要请求会附加保留意图与最近 N 轮参考块，摘要与压缩行为不再等于 DSH 原生）：

- **总开关（v0.6.2 转正，0.6.3 起默认关闭）**：`guidedCompaction` 默认 `false`，仅显式 `true` 开启（**开启会改变压缩语义**）。**关闭时功能面回到 v0.3.1**：摘要请求零注入（`buildGuideBlock` 不产生任何内容，`guide-summary-inject` 不记录）；`guide/begin` / `guide/commit` 被拒（`{ ok:false, disabled:true }`）且不压缩；`state.json.guide.enabled = false`，残留的引导态 / 待消费意图被清掉；`RefusePromptBar` 的「立即压缩」直接 `POST compact-now` → `engine.compactNow`（与 `/compact` 同一手动压缩入口），不发布 pending interaction、不接管输入框；设置页关掉总开关时子项全部隐藏（`guidedKeepRounds`、`subagentCompactTool`（v0.4.19）、`selfCompactNeverAutoApprove`（v0.6.0）、`selfCompactTool`（v0.6.2））。四档拦截、提示条、自动恢复、预热、上下文感知、最终防线等 v0.3.1 已有功能不受影响。开启后恢复以下全部行为。
- **模型自主申请特殊压缩工具开关（v0.6.2）**：`selfCompactTool` 默认 `true`，仅 `guidedCompaction` 开启时生效，控制主模型是否能看到并调用 `request_special_compaction`。关闭后下一次对账撤销工具，已持有旧定义的调用也返回「已关闭」（详见下文该工具章节）。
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
- **状态上报**：`state.json.guide` 包含 `enabled`（`guidedCompaction` 的实时值）以及子项 `subagentCompactTool` / `selfCompactNeverAutoApprove` / `selfCompactTool`（总开关关闭时子项恒为 `false`）；关闭时 `active` / `committing` / `intentPending` 恒为 `false`。

### 主模型 → 子代理：`compact_subagent`（v0.4.17，意图注入的子项）

子代理的上下文压力过去对主模型是盲的：它的自动压缩照常被档位拦截，但拦截提示条挂在会话界面上，主模型既不知道也无权处理，连续接任务的子代理只能一路顶到溢出恢复。这个功能把「这次摘要保留什么」的决定权交给主模型，**不给它放行权**。

- **可见性**：只在「压缩意图注入」开启**且其子开关「子代理压缩工具」（`subagentCompactTool`，默认开）为开**时注册，且只注册进**父 agent 的作用域**（`agent.ctx.tools`）——子代理自己看不到这个工具，它是被管理者。设置页中「压缩意图注入：子代理压缩工具」与「自动最近 N 轮参考」同一显示条件（总开关开启才可见），默认开启；运行中关闭总开关或子开关，下一次对账（pre-step）即撤销工具，旧定义即使被调用也会拒绝；关闭前已排队但尚未执行的意图在下一个 pre-step 丢弃（trace `subagent-compact outcome=dropped why=tool-disabled|guided-disabled`），之后重新开启也不会复活。
- **参数**：`agent`（`list_agents` 里的子代理名，全名路径可指向更深的后代）、`intent`（**必填**：这次摘要要完整保留与可以略过的内容，只表达重要性权重）。工具描述里写明了使用时机：子代理报告高占用、子代理触发最终防线、给长寿命子代理派下一个任务之前。
- **没有放行动作**：工具不做 `allow`，不写 `allowOnceTurn`。子代理的自动压缩仍完全由档位决定；特殊压缩走 `compactNow` / `compactRegion`，本来就不经过拦截面。
- **执行时机（以 DSH 0.3.0-rc.4 的实际时序为准）**：
  - 子代理**仍常驻且空闲**（agent 还在 registry、status=idle）：立即 `engine.compactNow`，与 `/compact-sp 带参数` 同一条链路，意图经 `engine.summarize` 包装注入。
  - **已释放（冷会话）——主模型读完一轮结果后再调用时的常态**：DSH 的自然结算顺序是 `handle.dispose()` → 通知父代理 → `subagent/end`，所以轮到主模型行动时子代理的活 agent 通常已经销毁。工具返回 `outcome=queued, reason=released` 并说明；意图保存在登记行上（不在会被改档清空的 `sessionStates` 里）。**下次给这个子代理派发新任务把它唤醒时，它的首个 `agent/pre-step` 先执行回合内压缩，然后新任务才进入模型**——新任务不会进摘要，压缩后的检查点 + 新任务一起送给模型。
  - 子代理**回合中**（例如它触发最终防线后主模型被立刻唤醒）：工具返回 `queued, reason=running`；下一个步骤边界执行回合内 `compactRegion`，当前回合不等结束。若恰逢边界释放中/引擎忙，返回 `reason=busy`，同样排队待下一个 pre-step。
  - 回合内 `compactRegion` 的范围：保留最近 2 个 `(turn, step)` 的原文（跨回合时把该回合开头的 user 消息一并保留；同一回合多步时从最早保留步的首个节点起留），只压更早的历史；切点来自 `selectOverflowCandidates`，不切开 tool-call/result。成功后本回合余下步骤不再触发引擎自动压缩（`resumeJustCompactedTurn`），下一回合恢复档位治理。
- **排队意图的生命周期**：同一子代理同时只有一条，未执行时再次调用会被拒（等它执行完或过期）。失败保留意图重试 1 次，再失败丢弃并 trace；30 分钟没等到 pre-step 则过期丢弃。
- **读数上报**（信号，不是放行）：
  - 读取时机：读数必须在 agent 存活时采样——`agent/turn-stopping`（回合关闭前，等待提交的边界）同步测一次存入 `lastReading` 并 trace `subagent-reading`；每个 pre-step 也会刷新缓存。`subagent/end` 到达时活 agent 已销毁，`inject` 给父代理的上下文占用读数与 trace `subagent-settled` 使用这份缓存（仍存活则现测，`readingSource=live`）。父空闲时不唤醒——完成通知本身会唤醒它。
  - 子代理触发**最终防线**时 `steer` 父代理（空闲则开新回合），提示用 `compact_subagent`。同一段越线只通知一次。普通会话的最终防线不通知任何人。
  - 两类消息的 `source.kind` 都是 `refuse-compaction:subagent-notice`，**不算用户插话**（不重置自动恢复计数、不取消预热）。
- **后代校验**：目标经宿主 `subagents.resolveName` 按调用者的树解析，再要求它在登记表里且（直接子代理，或与调用者同属一棵活树）。主模型不能对别的会话或自己发起。
- **边界**：外部后端（ACP / Codex / Claude Code）的子代理没有本地会话，工具对其返回 error。二级子代理（子代理的子代理）由根代理经全名路径管理——子代理自己不装工具。登记表、排队意图与缓存读数都是进程内存，重启即清。已释放子代理的「立即压缩」没有走插件自行 `agents.resume`（会绕过 subagent 管理器的归属与容量）；只通过排队 + 下次唤醒的 pre-step 落地。

### 模型自主申请：request_special_compaction（v0.6.0；v0.6.2 起由 selfCompactTool 控制）

主模型可以对**自己的会话**发起一次带保留意图的特殊压缩（与 `/compact-sp` 同类的意图注入，只是由模型自己申请）；子代理不提供（它们的压缩由父代理经 `compact_subagent` 管理）。

- **可见性**：只在「压缩意图注入」**且其子开关「模型自主申请特殊压缩工具」（`selfCompactTool`，默认开）开启、审批服务（dsh-user-approval）在场**时注册，且只注册进主 agent 的作用域（host: `independent`）；子代理会话按会话 origin 与登记表双判据排除（不给它们装这个工具）。运行中关闭总开关或子开关，下一次对账即撤销工具；即使还持有旧定义，调用也返回「已关闭」，不进入审批、不压缩。`state.json` 的 `guide.selfCompactTool` 暴露实时状态（总开关关闭时恒为 false）。
- **最终防线联动（v0.6.2）**：当本工具开关与「最终防线」（`finalDefense`）一同开启，且当前路由命中 `finalDefenseModels`（`routeOf(agent)` 解析 provider/model；`*` / 留空全放行）时，工具描述追加英文句：`When context headroom is low, prioritize completing the handoff first, then try calling this tool to steer the compaction direction.` 最终防线开关或路由/生效模型变化导致描述变化时，下一次对账先撤销旧注册、再按新描述重注册（trace `self-compact-tool-unregistered` / `self-compact-tool-registered` 带 `reason=description-changed`）。设置页开关的中文说明只负责把这一联动告知用户，不改变工具定义本身。
- **审批决策**：申请先过会话审批——策略 `ask` 时出审批卡（带 `callId`，卡可挂到流式工具调用上），批准后才执行压缩；策略 `never` 时审批服务默认确定性拒绝，此时若子开关 `selfCompactNeverAutoApprove` 开启，由插件侧旁路自动放行（插件自行写入 `approval/asked` + `approval/decided` 审计对——与服务同款事件类型，经真实会话日志实证可安全落盘），否则照旧拒绝（现状行为）。策略读不到时不旁路、回落审批请求（fail-closed）；审计写入失败同样 fail-closed 报 error。
- **参数**：`intent` 必填（保留优先级：什么必须保持完整准确、什么是低优先背景）；审批 reason 里带 ≤160 字符的意图摘录（完整意图进摘要提示，审批卡只放摘录）。
- **执行**：批准后回合内压缩（`engine.compactRegion`），与子代理路径共享 `selectTurnSafeRegion`——只压较旧历史，最近 2 步原文保留；意图经 guideIntent 包装注入摘要请求（`from: 'self-compact-tool'`）；成功后记录 `resumeJustCompactedTurn` / `compacted` 事件并安排预热。**不放行自动压缩**（档位治理照常；本工具只管「模型自己申请的特殊压缩」）。
- **outcome 如实回报**：`compacted` / `empty`（无可压历史）/ `rejected` / `cancelled` / `unavailable` / `aborted`（执行阶段被信号中止）/ `busy`（已有压缩进行中）/ `error`（区间失败、审计失败、审批调用异常、上下文不足、provider 错误等），绝不向调用方抛错。0.6.1 起中止/错误返回 `cause`（caller-cancelled / caller-timeout / plugin-timeout / context-insufficient / provider-error 等）、`phase`、`elapsedMs`、`approvalMs`、`compactionMs`、`compactionId`、`signalSource`（exec.signal 或 plugin-timeout）、`takeoverArmed` 等字段。
- **失败反馈（0.6.1）**：终态会写入会话运行时状态（进程内存，插件热重载/DSH 重启后清空）；中止/高占用失败的下一模型 step 会经 `agent.inject` 收到一次提示（source.kind=`refuse-compaction:self-compact-notice`），说明原因、阶段、审批是否通过、摘要运行时长、compactionId、溢出接管是否已武装与门槛，提醒不要仅凭占用仍高判定「没有压缩」。工具调用本身被 `run_code` 超时掐死时，这条提示仍能送达；上下文不足/provider 错误在工具正常返回时也会收到该提示（设计上让模型统一看到失败上下文）。
- **调用预算**：大历史下该工具可能运行数分钟；经 `run_code` 调用时，审批等待与摘要都计入其 `timeoutMs`，应给足（例如 300000–600000，受宿主上限约束）或直接从顶层调用；不要用短预算包住它。
- **边界**：在 `tools.execute` 内调 `compactRegion` 是结构上安全的新路径（既有调用都在 pre-step）；单元测试覆盖 mock 行为。0.6.0 真机验证（2026-12-27）：`ask` 审批卡、`never` 默认拒绝、`never` + 开关开旁路三条审批路径均在真实会话通过，`tools.execute` 内调 `compactRegion` 的真机时序亦确认；0.6.1 的中止反馈/接管武装、0.6.2 的 `selfCompactTool` 开关与最终防线描述联动由单元测试覆盖，尚未真机端到端复测。

## 与 dsh-compaction-policy 的关系（致谢）

- v0.5.0 起本插件与 [zyd232/dsh-compaction-policy](https://github.com/zyd232/dsh-compaction-policy)
  **解耦**：压缩点只读当前压缩引擎的活配置，不再读取该插件的 loader 行，也不再注入 `loader`。
  禁用或卸载 dsh-compaction-policy 不影响本插件；同时安装时两者各自生效（policy 可在引擎阈值基础上
  进一步延迟原生压缩，本插件按引擎真实阈值做拦截/询问）。
- 两者定位互补：compaction-policy 管"压缩在何时发生"（阈值/预算），
  本插件管"自动压缩要不要先问过我"。
- 感谢 zyd232 的实现与 dsh（DeepSeek Harness）的插件接缝设计。

## 兼容性

- `dsh.verifiedWith: 0.4.0-rc.1`——v0.6.1 在 DSH 0.4.0-rc.1 的安装源码与自动化测试上核实；v0.6.2 基于同版本源码继续开发，通过 264 项自动化测试（221 host + 43 client），尚未重新做真机安装验证。压缩点按宿主当前公式与活引擎配置计算；0.4.0-alpha.1 及以前使用旧公式与旧默认（由 `timer` / `std:timer` 服务键特征自动区分）。
- 0.6.1 的中止反馈与接管武装、0.6.2 的 `selfCompactTool` 开关与最终防线描述联动仅经自动化测试，未在真实模型会话上端到端复跑；0.6.0 的三条审批路径真机验证记录见更新日志。具体以对应版本的变更记录为准。dsh 升级后若内部接缝变化（引擎方法改名等），插件 feature-detect **自禁用**（不抛错、不影响 dsh 运行），追踪文件出现 `mount-fail` 事件说明原因。
- 排查入口：`~/.dsh/refuse-compaction-trace.ndjson`（`mounted` / `mount-fail` / `engine-policy` / `truncation-recovery` 事件）。

## 追踪与验证

追踪文件：`~/.dsh/refuse-compaction-trace.ndjson`（>1MB 轮转；测试用
`DSH_REFUSE_COMPACTION_TRACE` 隔离）。关键事件：

| 事件 | 含义 |
| --- | --- |
| `mounted` / `mount-fail` | 挂载成功（含模型切换接缝是否存在）/ 自禁用原因 |
| `engine-policy` | 压缩点来源自诊断（when=mount/state）：阈值公式新旧口径（legacyThreshold）、引擎配置是否可读、thresholdRatio/headroomTokens、modelPolicies 数量 |
| `truncation-recovery` | DSH 0.4 的 `max-tokens` 截断触发了恢复压缩（已按普通档位治理，不进溢出接管） |
| `tier-armed` / `tier-expired` | 临时窗武装（回合区间）/ 过期自动切回"手动拒绝" |
| `tier-switch` | 临时档 ≥90% 自动切手动（含占用率） |
| `global-tier-change` | 设置页改档（from → to，伴随清全部会话覆盖） |
| `compaction-blocked` | 一次拦截（trigger/via/why/occupancy/expiresAtTurn/sampledAt） |
| `prompt-event-retired` | 待处理的拦截提示事件退役（reason=`overflow-allow` 溢出恢复被放行 / `compaction-end` 压缩成功落地 / `pre-overflow-takeover` 提前接管；pre-overflow 使用新鲜快照，带 `usedTokens`/`contextWindow`/`sampledAt`/`occupancySource='fresh-snapshot'`） |
| `link-block` / `link-release` | 联动保持 / 95% 安全阀放行 |
| `allow-once` / `compact-now` | 提示条按钮动作（compact-now 带 ok/busy） |
| `turn-recovered` | 冷恢复回合号：内存无 currentTurn 时从持久化日志补成最近闭合回合 + 1（lastClosedTurn/currentTurn/via=agent/state/compact-sp） |
| `guide-begin` / `guide-cancel` / `guide-commit` | 可引导压缩：进入引导态（接管输入框）/ 取消并恢复提示条 / 用户按发送键提交保留意图（intentChars；turn=提示条回合，nowTurn=提交时 currentTurn，barTurn=引导回合） |
| `guide-commit-reject` | 重复、无引导态或压缩意图注入关闭时的 commit 被拒（reason=not-active / already-committing / disabled） |
| `guide-disabled` | 压缩意图注入关闭时有人 POST `guide/begin`（被拒，不改引导态、不压缩） |
| `guide-summary-inject` | 一次摘要追加了优先级提示块（rounds = 从被压区间取的参考轮数，intentChars = 用户意图长度，path = default/resume）；关闭时绝不出现 |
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
| `subagent-registered` | `subagent/start`：子代理进入登记表（sessionId / parentSessionId / name / provider） |
| `subagent-reading` | `agent/turn-stopping`：子代理回合关闭前（agent 仍存活）缓存压力读数（used / window / occupancy / remaining） |
| `subagent-settled` | `subagent/end`：子代理一轮结束。`used` / `occupancy` / `remaining` 来自存活期缓存（readingSource=`cached`）或仍存活时现测（`live`）；带 stopReason |
| `subagent-usage-notice` | 子代理返回一整轮结果时向父代理投递读数（inject，不唤醒空闲父；任务完成通知本身会唤醒它） |
| `subagent-defense-notice` | 子代理触发最终防线 → steer 唤醒父代理（delivered 表示是否投递成功） |
| `subagent-tool-registered` / `subagent-tool-unregistered` / `subagent-tool-skip` / `subagent-tool-error` | `compact_subagent` 工具在父 agent 作用域的挂接 / 撤销 / 跳过（无 agent 级 tools 服务）/ 异常 |
| `subagent-compact` | 一次工具调用或排队执行：outcome=`compacted`（via=compactNow 立即 / compactRegion 回合内）/ `queued`（why=running / released / busy）/ `empty` / `dropped`（too-many-attempts / expired / tool-disabled / guided-disabled）；带 intentChars、shadowed、tokens、usedBefore / usedAfter |
| `subagent-compact-fail` | 排队压缩失败（attempts、dropped 表示是否已丢弃、err） |
| `subagent-register-error` / `subagent-settle-error` / `subagent-defense-notice-error` | 登记与通知自身异常（已忽略，不影响主流程） |
| `self-compact-tool-registered` / `self-compact-tool-unregistered` / `self-compact-tool-skip` / `self-compact-tool-error` | `request_special_compaction` 工具在 agent 作用域的挂接 / 撤销 / 跳过（无 agent 级 tools 服务）/ 异常；最终防线开关或路由变化导致描述变化时撤销并重注册，带 `reason=description-changed` |
| `self-compact-start` / `self-compact-busy` | 特殊压缩开始（意图长度、信号来源、callId）；已有特殊压缩或溢出接管进行中时拒绝新申请（kind/phase/since） |
| `self-compact` / `self-compact-fail` | 特殊压缩终态：success 带 shadowed/tokens/usedAfter/compactionId/耗时；失败/中止带 outcome、cause、phase、approvalMs、compactionMs、compactionId、signalSource/signalReason |
| `self-compact-notice` / `self-compact-notice-fail` | 中止/失败后向下一步注入一次性提示（delivered、outcome、cause、takeoverArmed、takeoverArmReason） |
| `takeover-armed` / `takeover-arm-check` / `takeover-disarmed` | 特殊压缩失败后武装接管（used/window/threshold/margin/sampledAt）；下一个压力检查消费更宽余量（preemptMargin/totalTokens）；压缩成功后解除 |
| `compaction-defer` | 特殊压缩进行中（含等待审批）时，自动压力/模型切换压缩延后（why=`self-compaction-in-flight`） |

真机验证路径：

1. **显式关闭**：设置里把「压缩意图注入」关闭、档位切"手动拒绝" → 聊到压缩阈值附近 → 看到提示条 → 点[立即压缩] → 应**直接压缩**（与 `/compact` 同语义），输入框不被接管、提示条不进入引导文案 → trace 里只有 `compact-now`，没有 `guide-*` / `guide-summary-inject`，`mounted` 的 `guidedCompaction=false`。
2. **显式开启**：显式打开开关（`guidedCompaction: true`；0.6.3 起缺省 = 关闭、子项不显示）→ 设置页直接显示「自动最近 N 轮参考」（默认 1）与各子开关（含「模型自主申请特殊压缩工具」，默认开）；点[立即压缩] → 提示条变成引导文案（只剩[取消]）、输入框被接管 → 输入保留意图按发送键（或[取消]恢复原样）→ trace 里出现 guide-begin / guide-commit / guide-summary-inject（rounds 来自本次被压区间）；忙碌时自动转"已批准：下一个压缩检查点"。

3. **`/compact-sp`（v0.4.11；v0.4.16 修冷恢复与可展开）**：压缩意图注入开启时，在有历史的会话（包括重启后尚未发新消息的空闲旧会话）发 `/compact-sp 重点保留调试结论` → 命令回执之后出现原生压缩结果行，显示替换条数与 token，点击可展开摘要；trace 有 `compact-sp` + `guide-summary-inject`（intentChars>0）。发不带参数的 `/compact-sp` → ≤3s 内输入框被接管（出现引导占位文案），trace 有 `turn-recovered`（冷恢复时）→ 输入意图按 Enter 带注入压缩；composer 内「取消」放弃（提示条引导相位的取消同样可用）。真正的新会话仍提示尚无已完成回合；压缩意图注入关闭 → `/compact-sp` 返回「未开启」错误。

4. **`compact_subagent`（v0.4.17；v0.4.18 按真机时序修正）**：开启「压缩意图注入」后，带子代理的会话里主模型多一个工具。真机路径：开一个会连续接任务的子代理（同一个子代理 `send_message` 多次），让它跑到上下文过压缩点 → 子代理的自动压缩照常被档位拦截（trace 里子会话 id 有 `compaction-blocked`）→ 子代理每返回一轮：`agent/turn-stopping` 时 trace `subagent-reading`（used/window/occupancy/remaining）；随后 `subagent-settled` 带同样读数（`readingSource: cached`）与 `subagent-usage-notice`（父收到 `inject` 读数）→ 主模型调 `compact_subagent({ agent: "<子代理名>", intent: "…" })`：通常此时子代理已释放，工具返回 `reason=released`、trace `subagent-compact` outcome=queued why=released → 主模型再用 `send_message` 给它派新任务：该子会话的首个 pre-step 出现 `subagent-compact` outcome=compacted via=compactRegion + `guide-summary-inject` intentChars>0，新任务在压缩后才进入模型。若工具恰在子代理**回合中**调用（如最终防线唤醒后立刻调用）：返回 `reason=running` → 它下一个 pre-step 就出现 outcome=compacted via=compactRegion。若调用时子代理仍常驻且空闲：立即 outcome=compacted via=compactNow、`guide-summary-inject`。三种路径都**不写** `allowOnceTurn`（无 `allow-once`）；子代理之后的自动压缩仍被档位拦截。开启「最终防线」后让子代理顶到阈值 → trace `subagent-defense-notice` delivered=true，父代理被 `steer` 唤醒并收到提示。**设置页开关（v0.4.19）**：设置 →「拒绝压缩」→「压缩意图注入」开启后，下方出现「压缩意图注入：子代理压缩工具」开关且默认显示「开启」；关闭它后父会话的下一次请求工具列表里不再有 `compact_subagent`（trace 有 `subagent-tool-unregistered`），再次开启后重新出现（`subagent-tool-registered`）；关闭「压缩意图注入」总开关时该子开关与其保存值一并隐藏，工具同样不可用。

5. **模型自主申请特殊压缩工具开关（v0.6.2）**：设置 →「拒绝压缩」→「压缩意图注入」显式开启后（0.6.3 起默认关闭），下方可见「模型自主申请特殊压缩工具」开关（默认开）。关闭后父会话下一次请求的工具列表不再有 `request_special_compaction`（trace 有 `self-compact-tool-unregistered`）；再次开启后重新出现（`self-compact-tool-registered`）。开启「最终防线」并让当前路由命中 `finalDefenseModels` 时，工具描述末尾出现英文提示；改变最终防线开关或路由/生效模型后，下一次对账触发 `reason=description-changed` 的撤销 + 重注册。关闭子开关后调用已持有的旧定义返回「已关闭」，不进入审批、不压缩。

## 本地开发

```bash
npm install --no-save @deepseek-ai/schemastery@^3.18.2   # optional peer；lib 顶层 import 了它，测试挂载路径需要能解析（CI 同款）
npm test                                                 # 282 条：235 host + 47 client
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
