/**
 * 模型自主申请特殊压缩（request_special_compaction，v0.6.0）：主模型对自己的会话发起一次
 * 带保留意图的特殊压缩（与 /compact-sp 相同的意图注入，只是由模型自己发起）。子代理不提供
 * 此工具（它们的压缩由父代理经 compact_subagent 管理）。
 *
 * 审批决策两条路（审批服务 dsh-user-approval 的语义逐行核实过）：
 * - 自动放行开关开 且 有效审批策略为字面 'never' → 插件旁路：服务在 never 策略下会在 answerer
 *   派发之前确定性拒绝，监听器拦不住，所以「开启时审批直接通过」只能插件侧自判放行，并镜像
 *   服务的审计时序自写 approval/asked + approval/decided 审计对（仅日志类型，真实会话日志实证
 *   可安全 append：本机 597 个日志 203 对同款事件均正常恢复）。任一 append 失败 → fail-closed。
 * - 其余一切情况（策略 'ask'、策略读不到、开关关）→ approval.request() 照常；never + 开关关时
 *   服务自然返回 'rejected'（=「和目前设计行为对应」），审计由服务自写。
 *
 * 批准后：state.guideIntent 注入意图 → 回合内 engine.compactRegion（与子代理路径同款区间选择，
 * 保留最近 SELF_COMPACT_KEEP_STEPS 步原文）→ 收尾三件套（resumeJustCompactedTurn / recordEvent /
 * scheduleWarmup）。绝不向调用方抛错：一切失败都转成如实回报的 outcome。
 */
import { randomUUID } from 'node:crypto'
import {
  COMPACT_NOW_TIMEOUT_MS, SELF_COMPACT_KEEP_STEPS, SELF_COMPACT_REASON_INTENT_CHARS, SELF_COMPACT_TOOL,
  guidedCompactionOn, selfCompactNeverAutoApproveOn,
} from './config.js'
import { configRef, currentTurnOf, recordEvent, safeSessionId, stateOf } from './state.js'
import { selectTurnSafeRegion } from './surface.js'
import { subagentRegistry } from './subagent-registry.js'
import { pressureSnapshot } from './usage.js'
import { trace } from './trace.js'

/** 装配模型自主申请特殊压缩：注册对账、审批决策、回合内压缩执行。 */
export function installSelfCompaction(ctx, { serviceFor, scheduleWarmup }) {
  /**
   * 取宿主的 approval 服务（未 inject：按 ctx.get 现取，缺席时整个功能静默停用——
   * 与 subagentsService() 同款取法）。
   */
  function approvalService() {
    try {
      const service = typeof ctx.get === 'function' ? ctx.get('approval') : undefined
      return service !== undefined && service !== null && typeof service.request === 'function'
        ? service : undefined
    } catch {
      return undefined
    }
  }

  /**
   * 会话的有效审批策略：先会话覆盖（overrideOf 公开），再部署默认（config.policy 公开）。
   * 只返回 'ask'/'never' 两个合法值；读不到（抛错/未知值）→ undefined——调用方此时绝不旁路，
   * 回落给服务裁决（fail closed）。
   */
  function effectiveApprovalPolicy(approval, session) {
    try {
      const override = typeof approval.overrideOf === 'function' ? approval.overrideOf(session) : undefined
      if (override === 'ask' || override === 'never') return override
    } catch { /* 覆盖读取失败：回落部署默认 */ }
    try {
      const policy = approval.config?.policy
      if (policy === 'ask' || policy === 'never') return policy
    } catch { /* 忽略 */ }
    return undefined
  }

  /** 压缩后的上下文读数（occupancy/usedTokens/contextWindow/remainingTokens）；读不到 → {}。 */
  async function usageFields(session) {
    try {
      const snapshot = await pressureSnapshot(ctx, session)
      if (snapshot === null) return {}
      return {
        occupancy: snapshot.occupancy,
        usedTokens: snapshot.totalTokens,
        contextWindow: snapshot.contextWindow,
        remainingTokens: snapshot.contextWindow - snapshot.totalTokens,
      }
    } catch {
      return {}
    }
  }

  /**
   * 审批决策。bypass 条件：自动放行开关开 且 有效策略为字面 'never'。bypass 时镜像服务
   * request() 的审计时序（先 asked 后 decided；信号已中止 → 'cancelled'）；append 失败 →
   * fail-closed 返回 'error'（同服务「审计不成对即拒绝」的语义）。非 bypass 时一切交给
   * approval.request()：它自己写审计、never 下确定性拒绝、request 抛错（回合未开等）转 'error'。
   */
  async function resolveApproval(approval, { caller, session, sid, reason, exec }) {
    const callId = exec?.callId
    const bypass = selfCompactNeverAutoApproveOn(configRef)
      && effectiveApprovalPolicy(approval, session) === 'never'
    if (!bypass) {
      try {
        const outcome = await approval.request({
          agent: caller,
          toolName: SELF_COMPACT_TOOL,
          ...(callId !== undefined ? { callId } : {}),
          reason,
          ...(exec?.signal !== undefined ? { signal: exec.signal } : {}),
        })
        trace({ ev: 'self-compact-approval', sessionId: sid, outcome, via: 'service' })
        return { outcome }
      } catch (error) {
        const message = String(error?.message ?? error)
        trace({ ev: 'self-compact-approval-error', sessionId: sid, err: message })
        return { outcome: 'error', error: message }
      }
    }
    // 插件旁路（never + 开关开）：自写审计对，镜像服务的提交时序。
    const id = randomUUID()
    try {
      session.append('approval/asked', {
        id,
        toolName: SELF_COMPACT_TOOL,
        ...(callId !== undefined ? { callId } : {}),
        ...(reason !== undefined ? { reason } : {}),
      })
    } catch (error) {
      const message = String(error?.message ?? error)
      trace({ ev: 'self-compact-audit-fail', sessionId: sid, stage: 'asked', err: message })
      return { outcome: 'error', error: 'approval audit failed: ' + message }
    }
    const outcome = exec?.signal?.aborted === true ? 'cancelled' : 'allowed-once'
    try {
      session.append('approval/decided', { id, outcome })
    } catch (error) {
      const message = String(error?.message ?? error)
      // asked 已提交而 decided 失败：审计对不完整 → fail-closed（绝不放行未落档的批准）。
      trace({ ev: 'self-compact-audit-fail', sessionId: sid, stage: 'decided', err: message })
      return { outcome: 'error', error: 'approval audit failed: ' + message }
    }
    trace({ ev: 'self-compact-approval', sessionId: sid, outcome, via: 'plugin-bypass', why: 'never-policy-auto-approve' })
    return { outcome }
  }

  /** 构造工具定义：输出 JSON 值 + 文本渲染（照 compact_subagent 的模式）。 */
  function buildSelfCompactTool() {
    return {
      name: SELF_COMPACT_TOOL,
      description:
        'Request a special compaction of THIS session with a retention intent you write (the same '
        + 'intent-guided summarization as /compact-sp, addressed to your own session). '
        + 'The request goes through the session\'s approval flow first: under the "ask" policy an '
        + 'approval card is shown and the compaction runs only if approved; under the "never" policy '
        + 'the request is rejected by default, unless the user enabled auto-approval for it in this '
        + 'plugin\'s settings. '
        + 'It condenses only older history — the most recent turns stay verbatim. '
        + 'It never approves an automatic compaction (the plugin tier still governs those). '
        + 'The intent is required: state which topics, decisions, paths, constraints and next steps '
        + 'must be kept complete and which are low-priority background.',
      parameters: {
        type: 'object',
        properties: {
          intent: { type: 'string', description: 'Retention priority for this compaction\'s summary: what must be kept complete and accurate, what is low priority. Importance weighting only — not a task and not the next step.' },
        },
        required: ['intent'],
        additionalProperties: false,
      },
      host: 'independent',
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            outcome: { type: 'string', description: '"compacted" (done now), "empty" (nothing compactable), "rejected" (approval denied — under the never policy this is the default unless auto-approval is enabled; do not retry immediately), "cancelled" (the request was withdrawn), "unavailable" (no answerer could decide; fails closed), or "error".' },
            shadowed: { type: 'integer' },
            tokens: { type: 'integer' },
            occupancy: { type: 'number' },
            usedTokens: { type: 'integer' },
            contextWindow: { type: 'integer' },
            remainingTokens: { type: 'integer' },
            error: { type: 'string' },
          },
          required: ['outcome'],
        },
        render(_args, value) {
          const v = value ?? {}
          const usage = Number.isFinite(v.usedTokens)
            ? `（上下文占用 ${Math.round(Number(v.occupancy) * 100)}%：${v.usedTokens} / ${v.contextWindow} token，余量 ${v.remainingTokens}）`
            : ''
          if (v.outcome === 'error') {
            return [{ type: 'text', text: `无法执行特殊压缩：${v.error ?? 'unknown error'}` }]
          }
          if (v.outcome === 'rejected') {
            return [{ type: 'text', text: `特殊压缩申请未被批准（审批策略拒绝）。不要立即重试；如需压缩当前会话，请让用户使用 /compact 或调整审批策略/插件设置。${usage}` }]
          }
          if (v.outcome === 'cancelled') {
            return [{ type: 'text', text: '特殊压缩申请已被撤回（信号已中止），未执行压缩。' }]
          }
          if (v.outcome === 'unavailable') {
            return [{ type: 'text', text: '特殊压缩申请无法得到裁决（无可用应答者），按 fail-closed 未执行压缩。' }]
          }
          if (v.outcome === 'compacted') {
            return [{ type: 'text', text: `已按你的保留意图完成本会话的特殊压缩：替换 ${v.shadowed} 条历史（约 ${v.tokens} token）。${usage}` }]
          }
          if (v.outcome === 'empty') {
            return [{ type: 'text', text: '暂无可压缩的历史（历史太短），未执行压缩。' }]
          }
          return [{ type: 'text', text: `特殊压缩申请结果：${v.outcome}${usage}` }]
        },
      },
      async execute(args, exec) {
        const caller = exec?.agent
        const intent = typeof args?.intent === 'string' ? args.intent.trim() : ''
        const fail = (error, extra = {}) => ({ outcome: 'error', error, ...extra })
        try {
          if (!guidedCompactionOn(configRef)) return fail('「压缩意图注入」实验功能未开启。')
          if (caller === undefined || caller === null) return fail('no calling agent')
          if (intent === '') return fail('intent is required: write what this compaction must keep')
          const approval = approvalService()
          if (approval === undefined) return fail('approval service unavailable')
          const session = caller.session
          const sid = safeSessionId(caller)
          const excerpt = intent.length > SELF_COMPACT_REASON_INTENT_CHARS
            ? intent.slice(0, SELF_COMPACT_REASON_INTENT_CHARS) + '…'
            : intent
          const reason = 'Model requests a special compaction of this session with a retention intent '
            + '(refuse-compaction). Intent: ' + excerpt
          const decision = await resolveApproval(approval, { caller, session, sid, reason, exec })
          if (decision.outcome !== 'allowed-once') {
            // rejected / cancelled / unavailable / error——原样如实回报，绝不假装已压缩。
            return { outcome: decision.outcome, ...(decision.error !== undefined ? { error: decision.error } : {}) }
          }
          // 批准：意图注入 + 回合内压缩（与子代理路径同款区间选择，保留最近若干步原文）。
          const state = stateOf(sid)
          state.guideIntent = { text: intent, at: Date.now(), turn: currentTurnOf(state), from: 'self-compact-tool' }
          const clearGuide = () => { if (state.guideIntent?.from === 'self-compact-tool') state.guideIntent = undefined }
          const engine = serviceFor(caller)
          if (engine === undefined || typeof engine.compactRegion !== 'function') {
            clearGuide()
            trace({ ev: 'self-compact-fail', sessionId: sid, why: 'engine-unavailable' })
            return fail('compaction engine unavailable')
          }
          const region = selectTurnSafeRegion(session, SELF_COMPACT_KEEP_STEPS)
          if (region.ok !== true) {
            clearGuide()
            trace({ ev: 'self-compact-fail', sessionId: sid, why: region.why })
            return fail('no compactable history: ' + region.why)
          }
          try {
            const signal = exec?.signal ?? AbortSignal.timeout(COMPACT_NOW_TIMEOUT_MS)
            const result = await engine.compactRegion(region.firstNode, region.lastNode, caller, signal)
            clearGuide()
            if (result === null || result === undefined) {
              trace({ ev: 'self-compact', sessionId: sid, outcome: 'empty', intentChars: intent.length })
              return { outcome: 'empty' }
            }
            // 本回合余下的步骤不再让引擎二次自动压缩（justRecovered 语义）；下一回合恢复档位治理。
            state.resumeJustCompactedTurn = currentTurnOf(state)
            recordEvent(sid, { kind: 'compacted', phase: 'compacted', turn: currentTurnOf(state), ts: Date.now() })
            const usage = await usageFields(session)
            const shadowed = Array.isArray(result?.shadowedSeqs) ? result.shadowedSeqs.length : 0
            trace({
              ev: 'self-compact', sessionId: sid, outcome: 'compacted', shadowed,
              tokens: result?.shadowedTokenCount ?? null, intentChars: intent.length,
              usedAfter: usage.usedTokens ?? null,
            })
            scheduleWarmup(caller, 'self-compact')
            return { outcome: 'compacted', shadowed, tokens: result?.shadowedTokenCount ?? null, ...usage }
          } catch (error) {
            clearGuide()
            const message = String(error?.message ?? error)
            trace({ ev: 'self-compact-fail', sessionId: sid, err: message })
            return fail(message)
          }
        } catch (error) {
          try { trace({ ev: 'self-compact-fail', err: error?.message ?? String(error) }) } catch { /* 忽略 */ }
          return fail(String(error?.message ?? error))
        }
      },
    }
  }

  /**
   * 对账工具可见性：只在「压缩意图注入」开启且 approval 服务在场时、注册进调用 agent 自己的
   * 作用域（agent.ctx.tools）。子代理不装：它们是被管理者，压缩由父代理经 compact_subagent
   * 管理（判据与 syncSubagentCompactTool 同款：登记表 + 会话头 origin）。关闭或 agent 释放时撤销。
   */
  const selfCompactTools = new Map()
  function syncSelfCompactTool(agent) {
    if (agent === undefined || agent === null) return
    try {
      const sid = safeSessionId(agent)
      if (sid !== '' && subagentRegistry.has(sid)) return
      if (agent?.session?.header?.origin === 'subagent') return
      const wanted = guidedCompactionOn(configRef) && approvalService() !== undefined
      const current = selfCompactTools.get(agent)
      if (wanted && current === undefined) {
        const tools = agent?.ctx?.tools
        if (tools === undefined || typeof tools.register !== 'function') {
          trace({ ev: 'self-compact-tool-skip', sessionId: sid || null, why: 'agent-scope-tools-unavailable' })
          return
        }
        let dispose
        try {
          dispose = tools.register(buildSelfCompactTool())
        } catch (error) {
          trace({ ev: 'self-compact-tool-error', sessionId: sid || null, stage: 'register', err: error?.message ?? String(error) })
          return
        }
        let disposed = false
        const disposeOnce = () => {
          if (disposed) return
          disposed = true
          try { if (typeof dispose === 'function') dispose() } catch { /* 已由 agent 作用域回收 */ }
          if (selfCompactTools.get(agent) === disposeOnce) selfCompactTools.delete(agent)
        }
        selfCompactTools.set(agent, disposeOnce)
        try {
          if (typeof ctx.effect === 'function') ctx.effect(() => disposeOnce, 'refuse-compaction: self compact tool')
        } catch { /* 效果登记失败时仍由 agent 作用域回收 */ }
        trace({ ev: 'self-compact-tool-registered', sessionId: sid || null })
      } else if (!wanted && current !== undefined) {
        current()
        trace({ ev: 'self-compact-tool-unregistered', sessionId: sid || null })
      }
    } catch (error) {
      trace({ ev: 'self-compact-tool-error', sessionId: safeSessionId(agent) || null, err: error?.message ?? String(error) })
    }
  }

  function forgetSelfCompactAgent(agent) {
    selfCompactTools.delete(agent)
  }

  return { syncSelfCompactTool, forgetSelfCompactAgent }
}
