import { FINAL_DEFENSE_SOURCE_KIND, SUBAGENT_COMPACT_TOOL, finalDefenseHasThreshold, finalDefenseThresholdTokens, renderFinalDefenseNote, routeLabel } from './config.js'
import { configRef, effBoolOf, effValueOf, safeSessionId, stateOf } from './state.js'
import { notifyParentOfSubagent, subagentRegistry } from './subagent-registry.js'
import { pressureSnapshot } from './usage.js'
import { routeOf } from './routing.js'
import { trace } from './trace.js'

/** 装配最终防线：观察思考流与工具结果、越线时只投递一次收尾提醒，并通知子代理的父会话。 */
export function installFinalDefense(ctx, { liveAgentOf }) {
  /* ------------------------------------------------------------------------ */
  /* 最终防线（实验）：思考中 / 工具结果返回后 → 每段超限只插入一次自定义提醒           */
  /* ------------------------------------------------------------------------ */

  /** agent → { fired, pending, messageId, seeded, attempt, busy, rerun }。 */
  const finalDefenseStates = new WeakMap()

  /** 该 agent 的会话运行时状态（取不到 sid → undefined，回退全局值）。 */
  function defenseStateOf(agent) {
    const sid = safeSessionId(agent)
    return sid === '' ? undefined : stateOf(sid)
  }

  /** 会话有效的最终防线配置视图：阈值/模板都走 eff*（命中配置优先，未填跟随全局）。 */
  function defenseConfigOf(state) {
    return {
      finalDefensePercent: effValueOf(state, configRef, 'finalDefensePercent'),
      finalDefenseTokens: effValueOf(state, configRef, 'finalDefenseTokens'),
      finalDefenseNote: effValueOf(state, configRef, 'finalDefenseNote'),
    }
  }

  /** 会话有效开关为开（命中配置用配置值，配置关压过全局开）且至少填了一项阈值。 */
  function finalDefenseActive(state, cfg) {
    return effBoolOf(state, configRef, 'finalDefense') === true && finalDefenseHasThreshold(cfg)
  }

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
      if (agent === undefined || agent === null) return false
      const defenseState = defenseStateOf(agent)
      if (!finalDefenseActive(defenseState, defenseConfigOf(defenseState))) return false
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
      // 0.6.4：finalDefenseModels 已废弃不再读取；是否生效只看会话有效开关（已在上方判定）。
      if (trigger === 'reasoning' && !finalDefenseAttemptThinking(st, attemptId)) return false

      const applyReading = (window) => {
        try {
          if (!Number.isFinite(window) || window <= 0) return false
          // 异步解析窗口期间流可能已经转入正文/工具调用，或别的触发点已先触发。
          // 会话有效配置可能在异步期间被全局改动：现读一次。
          const freshCfg = defenseConfigOf(defenseState)
          if (!finalDefenseActive(defenseState, freshCfg)) return false
          if (st.pending === true) return false
          if (trigger === 'reasoning' && !finalDefenseAttemptThinking(st, attemptId)) return false
          const meter = ctx.tokenMeter
          if (meter === undefined || typeof meter.measure !== 'function') return false
          const measured = meter.measure(session)
          const used = measured?.totalTokens
          if (!Number.isFinite(used)) return false
          const threshold = finalDefenseThresholdTokens(freshCfg, window)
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
          const text = renderFinalDefenseNote(freshCfg, {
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
      if (agent === undefined || agent === null) return
      const defenseState = defenseStateOf(agent)
      if (!finalDefenseActive(defenseState, defenseConfigOf(defenseState))) return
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
      if (agent === undefined || agent === null || frame === undefined || frame === null) return
      if (effBoolOf(defenseStateOf(agent), configRef, 'finalDefense') !== true) return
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

  return { finalDefenseStates, requestFinalDefense, observeFinalDefenseFrame }
}
