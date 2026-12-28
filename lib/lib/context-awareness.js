import { CONTEXT_AWARE_CONTEXT_ORDER, CONTEXT_AWARE_NOTE_DEFAULT, CONTEXT_AWARE_TOOL, CONTEXT_AWARE_TOOL_HINT, TAKEOVER_ARMED_PREEMPT_MARGIN, TAKEOVER_PREEMPT_MARGIN, revealAheadOf, routeLabel } from './config.js'
import { configRef, effBoolOf, effValueOf, peekTier, safeSessionId, sessionStates, stateOf } from './state.js'
import { pressureSnapshot } from './usage.js'
import { routeOf } from './routing.js'
import { trace } from './trace.js'

/** 装配上下文感知：冻结回合余量提示、runtime-context 贡献与按 agent 作用域对账的查询工具。 */
export function installContextAwareness(ctx) {
  /* ------------------------------------------------------------------------ */
  /* 上下文感知（实验）：余量注入 + 查询工具；开关按会话有效（0.6.4 起不再读取 contextAwareModels） */
  /* ------------------------------------------------------------------------ */

  /** agent → { turn, text }：本回合冻结的余量提示（不做无用重算 / 重快照）。 */
  const contextNotes = new WeakMap()
  /** agent → 工具注销器：只在会话有效开关开启的 agent 作用域里注册工具。 */
  const contextTools = new Map()

  /** 该 agent 的会话运行时状态（取不到 sid → undefined，回退全局值）。 */
  function stateForAgent(agent) {
    const sid = safeSessionId(agent)
    return sid === '' ? undefined : stateOf(sid)
  }

  /** 按配置模板渲染余量提示（{remaining} = 最大上下文 − 当前已用）；模板/工具开关读会话有效值。 */
  function renderContextNote(snapshot, state) {
    const templateRaw = effValueOf(state, configRef, 'contextAwareNote')
    const template = typeof templateRaw === 'string' && templateRaw.trim() !== ''
      ? templateRaw : CONTEXT_AWARE_NOTE_DEFAULT
    const replacements = {
      '{remaining}': String(snapshot.contextWindow - snapshot.totalTokens),
      '{used}': String(snapshot.totalTokens),
      '{window}': String(snapshot.contextWindow),
      '{point}': String(snapshot.compactionPoint),
      '{toCompaction}': String(snapshot.compactionPoint - snapshot.totalTokens),
      '{percent}': String(Math.round(snapshot.occupancy * 100)),
      '{toolHint}': effBoolOf(state, configRef, 'contextAwareTool') !== false ? CONTEXT_AWARE_TOOL_HINT : '',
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
      const awareState = stateForAgent(agent)
      // 0.6.4：开关按会话有效（命中配置用配置值；配置显式关会压过全局开；未命中跟随全局）。
      // 旧的 contextAwareModels 生效模型门控已废弃（不再读取）：命中配置即视为对该会话生效。
      if (effBoolOf(awareState, configRef, 'contextAware') !== true) { contextNotes.delete(agent); return }
      const session = agent.session
      if (session === undefined || session === null) { contextNotes.delete(agent); return }
      const route = routeOf(agent, payload?.modelSelection)
      const turn = Number(payload?.turn)
      const previous = contextNotes.get(agent)
      if (previous !== undefined && Number.isFinite(turn) && turn > 0 && previous.turn === turn) return
      const snapshot = await pressureSnapshot(ctx, session)
      if (snapshot === null) { contextNotes.delete(agent); return }
      const threshold = snapshot.compactionPoint * (1 - revealAheadOf({ revealAhead: effValueOf(awareState, configRef, 'revealAhead') }))
      if (snapshot.totalTokens < threshold) {
        if (previous !== undefined) {
          trace({ ev: 'context-aware-hide', sessionId: sid, turn: Number.isFinite(turn) ? turn : null, used: snapshot.totalTokens, threshold: Math.floor(threshold) })
        }
        contextNotes.delete(agent)
        return
      }
      const text = renderContextNote(snapshot, awareState)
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
        sampledAt: snapshot.sampledAt,
      })
  } catch (error) {
    contextNotes.delete(agent)
    try { trace({ ev: 'context-aware-error', sessionId: sid, err: error?.message ?? String(error) }) } catch { /* 忽略 */ }
  }
}

  /** 压缩状态字段：进行中、最近一次特殊压缩、溢出接管是否武装与门槛。只读状态。 */
  function compactionStatusOf(agent, snapshot) {
    const sid = safeSessionId(agent)
    const state = sid === '' ? {} : stateOf(sid)
    let inFlight
    if (state.selfCompaction?.inFlight !== undefined) {
      inFlight = { kind: 'self-compaction', ...state.selfCompaction.inFlight }
    } else if (state.overflowTakeoverInFlight !== undefined) {
      inFlight = { kind: 'overflow-takeover', ...state.overflowTakeoverInFlight }
    }
    const last = state.selfCompaction?.last
    const armedInfo = state.takeoverArmed
    // 档位/溢出接管读数走会话有效配置（profile 覆盖优先，否则全局）。
    const takeoverOn = effBoolOf(state, configRef, 'overflowTakeover') === true
    let tier = 'off'
    try { tier = peekTier(state, configRef) } catch { tier = 'unknown' }
    const blockedByTier = tier === 'forbid' && effBoolOf(state, configRef, 'spareOverflow') !== true
    const margin = armedInfo === undefined ? TAKEOVER_PREEMPT_MARGIN : TAKEOVER_ARMED_PREEMPT_MARGIN
    const threshold = snapshot === null ? 0 : Math.max(0, snapshot.contextWindow - margin)
    const ready = takeoverOn && !blockedByTier && snapshot !== null
      && snapshot.totalTokens + margin >= snapshot.contextWindow
    return {
      compactionInFlight: inFlight !== undefined,
      compactionInFlightKind: inFlight?.kind ?? '',
      compactionInFlightSince: Number.isFinite(inFlight?.startedAt) ? inFlight.startedAt : 0,
      lastSelfCompactionOutcome: last?.outcome ?? '',
      lastSelfCompactionCause: last?.cause ?? '',
      lastSelfCompactionPhase: last?.phase ?? '',
      lastSelfCompactionAt: Number.isFinite(last?.at) ? last.at : 0,
      lastSelfCompactionElapsedMs: Number.isFinite(last?.elapsedMs) ? last.elapsedMs : 0,
      lastSelfCompactionCompactionId: last?.compactionId ?? '',
      lastSelfCompactionError: last?.error ?? '',
      takeoverEnabled: takeoverOn,
      takeoverArmed: armedInfo !== undefined,
      takeoverArmedAt: Number.isFinite(armedInfo?.at) ? armedInfo.at : 0,
      takeoverArmedReason: armedInfo?.cause ?? '',
      takeoverMarginTokens: margin,
      takeoverThresholdTokens: threshold,
      takeoverReady: ready,
      takeoverBlockedByTier: blockedByTier,
      tier,
      sampledAt: Number.isFinite(snapshot?.sampledAt) ? snapshot.sampledAt : 0,
    }
  }

  /** 构造查询工具定义：输出 JSON 值 + 文本渲染；数值在 execute 执行时现测。 */
  function buildContextTool() {
    return {
      name: CONTEXT_AWARE_TOOL,
      description: '查询当前上下文还剩多少 token，以及压缩状态。数值在本次工具调用真正执行的那一刻测量（不是上一条回复时、也不是下一步），结果下一步才会进入模型上下文。返回上下文余量（最大上下文 − 当前已用）、已用、最大窗口、压缩点与占用率，并附带：是否有压缩进行中、最近一次特殊压缩的结果/原因/阶段、溢出接管是否已武装与触发门槛、当前档位。',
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
            sampledAt: { type: 'integer', description: '本次上下文测量完成时刻（毫秒时间戳）' },
            compactionInFlight: { type: 'boolean' },
            compactionInFlightKind: { type: 'string' },
            compactionInFlightSince: { type: 'integer' },
            lastSelfCompactionOutcome: { type: 'string' },
            lastSelfCompactionCause: { type: 'string' },
            lastSelfCompactionPhase: { type: 'string' },
            lastSelfCompactionAt: { type: 'integer' },
            lastSelfCompactionElapsedMs: { type: 'integer' },
            lastSelfCompactionCompactionId: { type: 'string' },
            lastSelfCompactionError: { type: 'string' },
            takeoverEnabled: { type: 'boolean' },
            takeoverArmed: { type: 'boolean', description: '特殊压缩高占用失败后，溢出接管是否已为下一次压力检查武装' },
            takeoverArmedAt: { type: 'integer' },
            takeoverArmedReason: { type: 'string' },
            takeoverMarginTokens: { type: 'integer' },
            takeoverThresholdTokens: { type: 'integer', description: '当前触发门槛：totalTokens 达到此值后，下一次压力检查会尝试接管（仍取决于档位与可行性）' },
            takeoverReady: { type: 'boolean' },
            takeoverBlockedByTier: { type: 'boolean' },
            tier: { type: 'string' },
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
          if (Number.isFinite(v.sampledAt) && v.sampledAt > 0) parts.push('测量时间 ' + new Date(v.sampledAt).toISOString())
          if (v.compactionInFlight === true) {
            const kind = typeof v.compactionInFlightKind === 'string' && v.compactionInFlightKind !== '' ? v.compactionInFlightKind : 'compaction'
            parts.push('当前有压缩进行中（' + kind + '）')
          }
          if (typeof v.lastSelfCompactionOutcome === 'string' && v.lastSelfCompactionOutcome !== '') {
            const details = []
            if (v.lastSelfCompactionCause) details.push('原因 ' + String(v.lastSelfCompactionCause))
            if (v.lastSelfCompactionPhase) details.push('阶段 ' + String(v.lastSelfCompactionPhase))
            if (Number.isFinite(v.lastSelfCompactionElapsedMs)) details.push('耗时 ' + String(v.lastSelfCompactionElapsedMs) + 'ms')
            if (v.lastSelfCompactionCompactionId) details.push('compactionId ' + String(v.lastSelfCompactionCompactionId))
            parts.push('最近一次特殊压缩：' + String(v.lastSelfCompactionOutcome)
              + (details.length > 0 ? '（' + details.join('，') + '）' : ''))
          }
          if (v.takeoverEnabled === true) {
            const armed = v.takeoverArmed === true ? '已武装' : '已开启但未武装'
            const blocked = v.takeoverBlockedByTier === true ? '；当前档位会拦截接管' : ''
            parts.push('溢出接管' + armed
              + '；触发门槛 totalTokens ≥ ' + String(v.takeoverThresholdTokens)
              + '（预接管余量 ' + String(v.takeoverMarginTokens) + ' token）；当前'
              + (v.takeoverReady === true
                ? '已达到触发条件，条件满足时下一次压力检查会尝试接管'
                : '尚未达到触发条件') + blocked)
          } else if (v.takeoverEnabled === false) {
            parts.push('溢出接管未开启')
          }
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
            ...compactionStatusOf(exec?.agent, snapshot),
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
   * 对账查询工具的可见性：只在 agent 作用域注册 → 仅该 agent 的模型看得见。
   * 0.6.4：是否注册只看会话有效开关（不再按路由 / contextAwareModels 过滤）；
   * 开关变化时由 pre-step 与 session/event 调用；注销器同时挂到
   * agent.ctx（随 agent 释放）与插件 ctx.effect（随插件卸载）。
   */
  function syncContextTool(agent, route) {
    if (agent === undefined || agent === null) return
    try {
      const toolState = stateForAgent(agent)
      const wanted = effBoolOf(toolState, configRef, 'contextAware') === true
        && effBoolOf(toolState, configRef, 'contextAwareTool') !== false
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
            const agent = context?.agent
            if (agent === undefined || agent === null) return ''
            const textSid = safeSessionId(agent)
            const textState = textSid === '' ? undefined : sessionStates.get(textSid)
            if (effBoolOf(textState, configRef, 'contextAware') !== true) return ''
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

  function forgetContextAgent(agent) {
    contextNotes.delete(agent)
    contextTools.delete(agent)
  }

  return { updateContextAware, syncContextTool, forgetContextAgent }
}
