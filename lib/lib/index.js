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
 * - 自动/手动 API 层天然分离：`compactIfNeeded`（自动：pre-step 压力 / DSH 0.4 的
 *   输出截断恢复 / 真实溢出恢复）与 `compactNow`（手动 /compact，runMaintenance
 *   空闲事务）互不经过；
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

import {
  COMPACT_NOW_TIMEOUT_MS, FINAL_DEFENSE_SOURCE_KIND, OUTPUT_GUARD_MIN_TOKENS, OUTPUT_GUARD_SAFETY,
  contextAwareOn, finalDefenseHasThreshold, finalDefenseOn, globalTierOf, guidedCompactionOn,
  guidedKeepRoundsOf, outputGuardOf, parseProfiles, readValue, subagentCompactToolOn, subagentExemptOn,
  selfCompactNeverAutoApproveOn, selfCompactToolOn,
} from './config.js'
import { trace } from './trace.js'
import {
  configRef, currentTurnOf, effBoolOf, effNumberOf, effTierOf, effValueOf, ensureTempWindow, lastEvents, noteAgent,
  noteAssistantFinish, peekTier, recordEvent, recoverCurrentTurn, resetGlobalTierTracking,
  resolveProfileForSession, retirePromptEvent, safeSessionId, sessionAgents, sessionStates, setConfigRef,
  stateOf, syncGlobalTier,
} from './state.js'
import { patchEngine } from './engine.js'
import { resetResumeOnUserInput } from './prompts.js'
import { pressureSnapshot, traceEnginePolicy } from './usage.js'
import { routeOf } from './routing.js'
import { installAutoResume } from './auto-resume.js'
import { installContextAwareness } from './context-awareness.js'
import { installFinalDefense } from './final-defense.js'
import { installHttp } from './http.js'
import { installSubagentCompaction } from './subagent-compaction.js'
import { installSelfCompaction } from './self-compaction.js'
import { installWarmup } from './warmup.js'
import { isSubagentSession } from './subagent-registry.js'

export { Config } from './config.js'
export { checkOverflowFeasibility, selectOverflowCandidates } from './surface.js'
export { patchEngine } from './engine.js'

/** Settings namespace == bundle row id，设置 UI 以此 join。 */
export const name = 'refuse-compaction'

/**
 * 需要解析的服务：`agentPresets` 按需解析 preset 作用域的压缩引擎
 * （serviceFor(agent, 'compaction')，与 dsh-compaction-policy 同款——桌面组合
 * 没有全局 ctx.compaction，inject 'compaction' 会让 fiber 永远 INACTIVE）；
 * `tokenMeter` 算占用率；`llm` 的 resolveModelInfo 拿 contextWindow。
 * 压缩点直接读 preset 引擎解析后的 config（thresholdRatio / headroomTokens /
 * modelPolicies），不再注入 loader、也不读取 dsh-compaction-policy 的配置。
 */
export const inject = ['agentPresets', 'tokenMeter', 'llm']

/* -------------------------------------------------------------------------- */
/* 插件装配与生命周期接线                                                      */
/* -------------------------------------------------------------------------- */

/** 已包装的引擎实例（每个 preset 作用域一份，WeakSet 去重）。 */
const instrumentedEngines = new WeakSet()

/** 会话有效 guidedKeepRounds（profile 覆盖优先，否则全局；非法/缺省回退 1，上限 20）。 */
function guidedRoundsOfState(state, config) {
  const raw = effNumberOf(state, config, 'guidedKeepRounds')
  return Number.isFinite(raw) && raw >= 0 ? Math.min(20, Math.floor(raw)) : 1
}

export function apply(ctx, config) {
  setConfigRef(config)
  resetGlobalTierTracking() // 重新挂载视为首次见档

  /** 当前配置里已解析的 profiles 列表。 */
  const profilesOf = (cfg) => parseProfiles(readValue(cfg?.profiles))
  /** 该 agent 是否是子代理会话（登记表为主，会话头 origin 兜底）。 */
  const isSubagentAgent = (agent, sid) => (sid !== '' && isSubagentSession(sid))
    || agent?.session?.header?.origin === 'subagent'
  /**
   * 解析并快照某会话的多配置（只在约定解析时机调用；会话内不重解析）。
   * trace 仅在真正命中（profile-resolved）或冲突（profile-conflict）时记录。
   */
  const resolveSessionProfile = (sid, agent, cfg, selection, via) => {
    try {
      const route = routeOf(agent, selection)
      const state = stateOf(sid)
      // 路由尚未建立（0.2.11 教训：agent/created 时 requestHeader/model 可能还没就绪）：
      // 不把「空路由」当成已解析，留待首个 pre-step 兜底再试。若挂载重解析遇到空路由，
      // 清掉旧快照回到未解析态，避免旧配置继续压着新会话。
      if (route.provider === '' || route.model === '') {
        if (via === 'mount') {
          state.profile = null
          state.profileConflict = false
          state.profileResolvedAt = undefined
        }
        return { profile: null, conflict: false, hits: [], skipped: true }
      }
      const result = resolveProfileForSession(state, profilesOf(cfg), route.provider, route.model)
      if (result.conflict) {
        trace({ ev: 'profile-conflict', sessionId: sid, names: result.hits.map(hit => hit.name), via })
      } else if (result.profile !== null) {
        trace({ ev: 'profile-resolved', sessionId: sid, name: result.profile.name, via })
      }
      return result
    } catch (error) {
      try { trace({ ev: 'profile-resolve-error', sessionId: sid || null, via, err: error?.message ?? String(error) }) } catch { /* 忽略 */ }
      return null
    }
  }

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
      subagentExempt: subagentExemptOn(config),
      profiles: profilesOf(config),
      subagentCompactTool: subagentCompactToolOn(config),
      selfCompactNeverAutoApprove: selfCompactNeverAutoApproveOn(config),
      selfCompactTool: selfCompactToolOn(config),
      contextAware: contextAwareOn(config),
      contextAwareModels: readValue(config?.contextAwareModels) ?? null,
      contextAwareTool: readValue(config?.contextAwareTool) !== false,
      finalDefense: finalDefenseOn(config),
      finalDefenseModels: readValue(config?.finalDefenseModels) ?? null,
      finalDefensePercent: readValue(config?.finalDefensePercent) ?? null,
      finalDefenseTokens: readValue(config?.finalDefenseTokens) ?? null,
    })
  }
  traceEnginePolicy(ctx, undefined, 'mount')
  // 插件热重载/重启：对已知会话按当前配置重解析多配置快照（平时会话内不重解析）。
  // 子代理仅在豁免关时参与（与 subagent/start 的解析规则一致）。
  try {
    for (const [sid, entry] of sessionAgents) {
      const entryAgent = entry?.agent
      const entrySession = entry?.session ?? entryAgent?.session
      const isSub = isSubagentSession(sid) || entrySession?.header?.origin === 'subagent'
      if (isSub && subagentExemptOn(config)) {
        // 子代理豁免开：不参与 profiles；清掉旧的解析快照/冲突，避免误导 state.json 或压住父侧意图。
        const state = stateOf(sid)
        state.profile = null
        state.profileConflict = false
        state.profileResolvedAt = undefined
        continue
      }
      resolveSessionProfile(sid, entryAgent, config, undefined, 'mount')
    }
  } catch { /* 重解析失败不影响挂载 */ }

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
   * 为什么必须加 `measured >= compactionPoint` 这道门：只有已经到达原生压缩阈值、
   * 却仍没被压（被拒绝/压缩失败）时才是真正的「该压没压」。在更早的位置就压预算
   * 会无端缩减正常回合的输出上限（旧版 DSH 的阈值还按 header 的 maxTokens 计价，
   * 更会形成「越压越不压」的正反馈）；限定在越线之后动手，正常回合完全不碰。
   * @param agent - agent whose session supplies the measured surface.
   * @param proposed - the step's resolved call config (frozen).
   * @returns the same config, or a copy with a smaller maxTokens.
   */
  async function clampOutputBudget(agent, proposed) {
    try {
      const configured = Number(proposed?.maxTokens)
      if (!Number.isFinite(configured) || configured <= 0) return proposed
      const session = agent?.session
      if (session === undefined || session === null) return proposed
      // 0.6.4：outputGuard 可按配置覆盖 → 读会话有效值（配置 off 压过全局 auto；未命中跟随全局）。
      const guardState = sessionStates.get(safeSessionId(agent))
      if (!outputGuardOf({ outputGuard: effValueOf(guardState, configRef, 'outputGuard') })) return proposed
      // 档位「关闭」= 完全放手：连输出预算也不干预（只读 peek，不武装临时窗）
      if (peekTier(guardState ?? {}, configRef) === 'off') return proposed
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

  const { updateContextAware, syncContextTool, forgetContextAgent } = installContextAwareness(ctx)
  const { warmup, rememberStreamRequest, alignCompactionReasoningEffort, warmupOnce, scheduleWarmup, holdForWarmup, abortRunningWarmup, cancelPendingWarmup } = installWarmup(ctx)

  const { liveAgentOf, rememberSubagentReading, syncSubagentCompactTool, runQueuedSubagentCompaction, syncSubagentForAgent, forgetSubagentAgent, markSubagentReleased, pendingSubagentIntent } = installSubagentCompaction(ctx, { serviceFor, scheduleWarmup })
  // 模型自主申请特殊压缩（request_special_compaction）：与子代理压缩工具同组对账。
  const { syncSelfCompactTool, forgetSelfCompactAgent } = installSelfCompaction(ctx, { serviceFor, scheduleWarmup })

  const { finalDefenseStates, requestFinalDefense, observeFinalDefenseFrame } = installFinalDefense(ctx, { liveAgentOf })
  const { scheduleResume, runResumeCompaction } = installAutoResume(ctx, { serviceFor })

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
        syncGlobalTier(config)
        const state = stateOf(sid)
        if (typeof payload.turn === 'number' && payload.turn > 0) state.currentTurn = payload.turn
        // 主会话首个 pre-step 兜底解析多配置（agent/created 时 requestHeader 可能尚未建立）。
        // 子代理不在这里解析：只在 subagent/start 且子代理豁免关时按自身路由解析（Q6）。
        if (state.profileResolvedAt === undefined && !isSubagentAgent(agent, sid)) {
          resolveSessionProfile(sid, agent, config, payload?.modelSelection, 'pre-step')
        }
        // 子代理仍在回合中：缓存最新压力读数（释放后 subagent/end 已无活 agent 可测）。
        rememberSubagentReading(agent)
        // 主模型 → 子代理：工具可见性对账（仅意图注入开启时、仅父 agent 作用域）。
        syncSubagentCompactTool(agent)
        // 模型自主申请特殊压缩：工具可见性对账（仅意图注入开启时；子代理排除在工具内部）。
        syncSelfCompactTool(agent)
        // 排队的意图压缩：子代理回合中的那一步骤边界（或已释放子代理被唤醒后的首个
        // pre-step）执行回合内 compactRegion，保留最近若干步原文。失败只 trace，绝不挡住 pre-step。
        const queued = pendingSubagentIntent(sid)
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
        if (typeof payload.turn === 'number' && payload.turn > 0 && effTierOf(state, config) === 'temporary') {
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
    rememberStreamRequest(options)
    yield* next()
  })

  // 观察 assistant 流（只读，不改写、不延迟）：
  // - 记录每次响应的 finish reason：DSH 0.4 把"被裁低输出上限的 max-tokens"当作恢复压缩的
  //   触发条件之一，后续 compactIfNeeded('context-overflow') 据此区分为截断（truncation）而非真实溢出；
  // - 最终防线：只有该次模型响应已开始思考且尚未输出正文 / 调用工具时才会触发。
  ctx.on('agent/assistant-stream', (payload) => {
    try {
      const agent = payload?.agent
      const frame = payload?.frame
      if (frame?.type === 'start') noteAssistantFinish(agent, undefined)
      else if (frame?.type === 'chunk' && frame?.chunk?.type === 'finish') noteAssistantFinish(agent, frame.chunk.reason)
      observeFinalDefenseFrame(agent, frame)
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
      // 主会话在 agent/created 解析多配置；子代理会话跳过（交给 subagent/start，且仅豁免关时）。
      const createdSid = safeSessionId(agent)
      if (createdSid !== '' && !isSubagentAgent(agent, createdSid)) {
        resolveSessionProfile(createdSid, agent, config, undefined, 'created')
      }
      syncContextTool(agent, routeOf(agent))
      // 意图压缩工具：登记子代理名称，或为普通会话（可能是父）对账工具可见性。
      syncSubagentForAgent(agent)
      // 模型自主申请特殊压缩：普通会话（非子代理）对账工具可见性。
      syncSelfCompactTool(agent)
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
      forgetContextAgent(agent)
      forgetSubagentAgent(agent)
      forgetSelfCompactAgent(agent)
      // 已释放的 agent 不再是「活的」：子代理读数/工具不得再解析到它（已释放 = 冷会话）。
      const sid = safeSessionId(agent)
      if (sid !== '' && sessionAgents.get(sid)?.agent === agent) sessionAgents.delete(sid)
      // 登记表保留（名称与父会话 id 仍需要，冷会话恢复后继续用），只标记状态。
      markSubagentReleased(sid)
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
        const sidForDefense = String(session?.id ?? '')
        const defenseAgent = sidForDefense === '' ? undefined : sessionAgents.get(sidForDefense)?.agent
        if (defenseAgent !== undefined) {
          // 0.6.4：最终防线开关/阈值按会话有效值（命中配置用配置值，配置关压过全局开；未命中跟随全局）。
          const defenseState = stateOf(sidForDefense)
          const defenseCfg = {
            finalDefensePercent: effValueOf(defenseState, configRef, 'finalDefensePercent'),
            finalDefenseTokens: effValueOf(defenseState, configRef, 'finalDefenseTokens'),
          }
          if (effBoolOf(defenseState, configRef, 'finalDefense') === true && finalDefenseHasThreshold(defenseCfg)) {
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
        const settledState = stateOf(sid)
        if (settledState.takeoverArmed !== undefined) {
          delete settledState.takeoverArmed
          trace({ ev: 'takeover-disarmed', sessionId: sid || null, reason: 'compaction-end' })
        }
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

  // HTTP 控制器只在装配时构造一次；路由注册、/warmup 与 /compact-sp 共享这些闭包。
  const { guarded, stateHandler, allowHandler, compactNowHandler, guideBeginHandler, guideCancelHandler, guideCommitHandler, refuseHandler, quietHandler, clearOverrideHandler } = installHttp(ctx, { serviceFor, scheduleWarmup, finalDefenseStates })

  // 提示条数据通道 + 按钮动作路由（与 exa-distill 状态行同款：内存 + HTTP，
  // 不写任何会话日志事件——unknown 非 ignorable 事件会被恢复校验器拒绝）。
  try {
    ctx.inject(['webServer'], (serviceCtx) => {
      const webServer = serviceCtx.webServer
      if (webServer === undefined || typeof webServer.register !== 'function') return
      serviceCtx.effect(() => {
        const routes = [
          { kind: 'exact', path: '/refuse-compaction/state.json', handler: guarded(stateHandler(config)) },
          { kind: 'exact', path: '/refuse-compaction/allow', handler: guarded(allowHandler) },
          { kind: 'exact', path: '/refuse-compaction/compact-now', handler: guarded(compactNowHandler) },
          { kind: 'exact', path: '/refuse-compaction/guide/begin', handler: guarded(guideBeginHandler) },
          { kind: 'exact', path: '/refuse-compaction/guide/cancel', handler: guarded(guideCancelHandler) },
          { kind: 'exact', path: '/refuse-compaction/guide/commit', handler: guarded(guideCommitHandler) },
          { kind: 'exact', path: '/refuse-compaction/refuse', handler: guarded(refuseHandler) },
          { kind: 'exact', path: '/refuse-compaction/quiet', handler: guarded(quietHandler) },
          { kind: 'exact', path: '/refuse-compaction/clear-override', handler: guarded(clearOverrideHandler) },
        ]
        // webServer.register 的 disposer 必须由 effect 返回：否则插件热重载时旧路由留在
        // 路由表里，新实例注册同一路径会因 duplicate route 失败，旧 handler 继续响应。
        const disposers = []
        try {
          for (const route of routes) disposers.push(webServer.register(route))
        } catch (error) {
          for (const dispose of disposers.reverse()) { try { dispose() } catch { /* 忽略 */ } }
          trace({ ev: 'route-fail', err: error?.message ?? String(error) })
          throw error
        }
        return () => {
          for (const dispose of disposers.reverse()) { try { dispose() } catch { /* 忽略 */ } }
        }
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

  // 命令 /compact-sp：区别于普通 /compact 的特殊压缩 ——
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
        description: 'Special compaction with compaction-intent injection: with an argument, compact once carrying the retention intent; without an argument, enter the guided flow to collect intent first',
        handler: async (invocation) => {
          try {
            // 调用时现读门控：volatile 单元格，设置页切换即生效。
            const target = invocation?.agent
            const sid = safeSessionId(target)
            if (sid === '') return { kind: 'error', text: '无法定位当前会话，/compact-sp 不可用。' }
            const state = stateOf(sid)
            // 会话有效值：profileConflict → 压缩控制全部停用（回退原生）；否则读会话有效 guidedCompaction。
            if (state.profileConflict === true) {
              return { kind: 'error', text: '当前会话命中的多配置存在冲突，压缩控制已回退 DSH 原生，/compact-sp 不可用。' }
            }
            if (effBoolOf(state, configRef, 'guidedCompaction') !== true) {
              return { kind: 'error', text: '「压缩意图注入」未开启，/compact-sp 不可用（设置 → refuse-compaction → 压缩意图注入）。' }
            }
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
                + guidedRoundsOfState(state, configRef) + ' 轮参考。',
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
}
