import { COMPACT_NOW_TIMEOUT_MS, SUBAGENT_COMPACT_KEEP_STEPS, SUBAGENT_COMPACT_MAX_RETRIES, SUBAGENT_COMPACT_TOOL, SUBAGENT_COMPACT_TTL_MS, guidedCompactionOn, subagentCompactToolOn } from './config.js'
import { configRef, currentTurnOf, noteAgent, recordEvent, safeSessionId, sessionAgents, stateOf } from './state.js'
import { notifyParentOfSubagent, subagentRegistry } from './subagent-registry.js'
import { selectOverflowCandidates, surfaceBalance } from './surface.js'
import { compactionPointForSession, defaultThresholdRatio, pressureSnapshot } from './usage.js'
import { trace } from './trace.js'

/** 装配主模型管理子代理的带意图压缩：生命周期登记、读数缓存、工具对账与排队执行。 */
export function installSubagentCompaction(ctx, { serviceFor, scheduleWarmup }) {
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
      const compactionPoint = compactionPointForSession(ctx, session, { provider: cfg.provider, model: cfg.model }, window, reserved)
        ?? Math.floor(window * defaultThresholdRatio(ctx))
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

  function syncSubagentForAgent(agent) {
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
  }

  function forgetSubagentAgent(agent) {
    subagentCompactTools.delete(agent)
  }

  function markSubagentReleased(sid) {
    if (sid === '') return
    const row = subagentRegistry.get(sid)
    if (row !== undefined) { row.status = 'released'; row.releasedAt = Date.now() }
  }

  function pendingSubagentIntent(sid) {
    return subagentRegistry.get(sid)?.pending
  }

  return { liveAgentOf, rememberSubagentReading, syncSubagentCompactTool, runQueuedSubagentCompaction, syncSubagentForAgent, forgetSubagentAgent, markSubagentReleased, pendingSubagentIntent }
}
