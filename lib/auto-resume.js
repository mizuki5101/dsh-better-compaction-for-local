import { autoResumeMaxOf, autoResumeMinTailOf, autoResumeOf } from './config.js'
import { configRef, effNumberOf, effValueOf, recordEvent, resumeSummaries, sessionAgents, sessionStates, stateOf } from './state.js'
import { buildResumeMessage, remainingOutputTokens } from './prompts.js'
import { collectBrokenTurnTail, selectResumeRange } from './surface.js'
import { pressureSnapshot } from './usage.js'
import { trace } from './trace.js'

/** 装配截断自动恢复：max-tokens 后排队「继续」，recover 档在下一轮边界只压被截断轮之前的历史。 */
export function installAutoResume(ctx, { serviceFor }) {
  /**
   * `turn/end(max-tokens)` → 自动恢复。异步：先算剩余输出空间，再 followup。
   * 任何异常只 trace，绝不影响会话本身；用户已排队的输入优先（绝不抢话）。
   */
  async function scheduleResume(session, turn) {
    const sid = String(session?.id ?? '')
    if (sid === '') return
    // 0.6.4：模式按会话有效（命中配置用配置值，未填跟随全局）；autoResumeMax / autoResumeMinTail 同样可按配置覆盖。
    const known = sessionStates.get(sid)
    const mode = autoResumeOf({ autoResume: effValueOf(known, configRef, 'autoResume') })
    if (mode === 'off') return
    const state = stateOf(sid)
    const attempts = Number.isFinite(state.resume?.attempts) ? state.resume.attempts : 0
    const max = autoResumeMaxOf({ autoResumeMax: effNumberOf(state, configRef, 'autoResumeMax') })
    if (attempts >= max) {
      trace({ ev: 'resume-exhausted', sessionId: sid, turn, attempts, max })
      recordEvent(sid, { kind: 'resume', phase: 'exhausted', turn, attempt: attempts, max, ts: Date.now() })
      return
    }
    const agent = sessionAgents.get(sid)?.agent
    if (agent === undefined || typeof agent.followup !== 'function') {
      trace({ ev: 'resume-skip', sessionId: sid, turn, reason: 'agent-missing' })
      return
    }
    const queuedNow = () => {
      const inbox = agent.inbox
      if (inbox === undefined) return 0
      return (inbox.nextTurn?.length ?? 0) + (inbox.nextStep?.length ?? 0)
    }
    // 用户（或别的插件）已经排了输入 → 让用户先说话，本轮不自动继续。
    const queued = queuedNow()
    if (queued > 0) {
      trace({ ev: 'resume-skip', sessionId: sid, turn, reason: 'user-pending', queued })
      return
    }

    const snapshot = await pressureSnapshot(ctx, session)
    // 快照是异步的：等待期间用户可能刚发了消息——再确认一次，绝不抢话。
    const queuedAfter = queuedNow()
    if (queuedAfter > 0) {
      trace({ ev: 'resume-skip', sessionId: sid, turn, reason: 'user-pending', queued: queuedAfter })
      return
    }
    const remaining = remainingOutputTokens(snapshot, session)
    const minTail = autoResumeMinTailOf({ autoResumeMinTail: effNumberOf(state, configRef, 'autoResumeMinTail') })
    const compress = mode === 'recover' && remaining !== null && remaining < minTail

    state.resume = { attempts: attempts + 1, turn, compress, at: Date.now() }
    trace({
      ev: 'resume-fire',
      sessionId: sid,
      turn,
      mode,
      attempt: attempts + 1,
      max,
      compress,
      remaining,
      minTail,
    })
    recordEvent(sid, {
      kind: 'resume',
      phase: 'resumed',
      turn,
      compress,
      attempt: attempts + 1,
      max,
      ts: Date.now(),
    })
    try {
      agent.followup(buildResumeMessage())
    } catch (error) {
      state.resume = undefined
      trace({ ev: 'resume-fail', sessionId: sid, turn, err: error?.message ?? String(error) })
    }
  }

  /**
   * 恢复轮的第一个 pre-step：把「被截断回合之前」的历史压成一个摘要，
   * 被截断的那一轮原样留在 surface 上（外层拼接 = surface 顺序本身）。
   * 失败一律降级为「只继续」——绝不因为压缩失败而卡死会话。
   */
  async function runResumeCompaction(agent, turn, signal) {
    const sid = String(agent?.session?.id ?? '')
    const state = stateOf(sid)
    const resume = state.resume
    if (resume === undefined || resume.compress !== true) return
    const brokenTurn = Number(resume.turn)
    resume.compress = false // 只尝试一次，无论成败
    if (!Number.isFinite(brokenTurn) || turn !== brokenTurn + 1) return
    if (signal?.aborted === true) return

    const engine = serviceFor(agent)
    if (engine === undefined || typeof engine.compactRegion !== 'function') {
      trace({ ev: 'resume-compact-skip', sessionId: sid, turn, reason: 'engine-unavailable' })
      return
    }
    const session = agent.session
    let range = null
    try {
      range = selectResumeRange(session, brokenTurn)
    } catch (error) {
      trace({ ev: 'resume-compact-skip', sessionId: sid, turn, reason: 'range-error', err: error?.message ?? String(error) })
      return
    }
    if (range === null) {
      trace({ ev: 'resume-compact-skip', sessionId: sid, turn, reason: 'no-range' })
      return
    }
    let tail = ''
    try {
      tail = collectBrokenTurnTail(session, brokenTurn)
    } catch {
      tail = ''
    }
    const resumeKey = sid !== '' ? sid : engine // sid 键控（同 takeoverSummaries），sid 空回退 engine 键
    resumeSummaries.set(resumeKey, { tail, turn: brokenTurn })
    try {
      const result = await engine.compactRegion(range.start, range.end, agent, signal)
      state.resumeJustCompactedTurn = turn
      trace({
        ev: 'resume-compact',
        sessionId: sid,
        turn,
        brokenTurn,
        start: range.start,
        end: range.end,
        shadowed: result?.shadowedSeqs?.length ?? null,
        tailChars: tail.length,
      })
      recordEvent(sid, {
        kind: 'resumed',
        phase: 'recovered',
        turn,
        shadowed: result?.shadowedSeqs?.length ?? null,
        ts: Date.now(),
      })
    } catch (error) {
      trace({ ev: 'resume-compact-fail', sessionId: sid, turn, brokenTurn, err: error?.message ?? String(error) })
    } finally {
      resumeSummaries.delete(resumeKey)
    }
  }

  return { scheduleResume, runResumeCompaction }
}
