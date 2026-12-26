import { CONTEXT_AWARE_CONTEXT_ORDER, CONTEXT_AWARE_NOTE_DEFAULT, CONTEXT_AWARE_TOOL, CONTEXT_AWARE_TOOL_HINT, contextAwareOn, modelAllowedFor, readValue, revealAheadOf, routeLabel } from './config.js'
import { configRef, safeSessionId } from './state.js'
import { pressureSnapshot } from './usage.js'
import { routeOf } from './routing.js'
import { trace } from './trace.js'

/** 装配上下文感知：冻结回合余量提示、runtime-context 贡献与按 agent 作用域对账的查询工具。 */
export function installContextAwareness(ctx) {
  /* ------------------------------------------------------------------------ */
  /* 上下文感知（实验）：余量注入 + 查询工具，仅对 contextAwareModels 命中的路由 */
  /* ------------------------------------------------------------------------ */

  /** agent → { turn, text }：本回合冻结的余量提示（不做无用重算 / 重快照）。 */
  const contextNotes = new WeakMap()
  /** agent → 工具注销器：只在路由命中且功能开启的 agent 作用域里注册工具。 */
  const contextTools = new Map()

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

  function forgetContextAgent(agent) {
    contextNotes.delete(agent)
    contextTools.delete(agent)
  }

  return { updateContextAware, syncContextTool, forgetContextAgent }
}
