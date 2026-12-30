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
  COMPACT_NOW_TIMEOUT_MS, SELF_COMPACT_FINAL_DEFENSE_HINT, SELF_COMPACT_KEEP_STEPS, SELF_COMPACT_NOTICE_SOURCE_KIND,
  SELF_COMPACT_REASON_INTENT_CHARS, SELF_COMPACT_TOOL, TAKEOVER_ARMED_PREEMPT_MARGIN,
} from './config.js'
import { configRef, currentTurnOf, effBoolOf, peekTier, recordEvent, safeSessionId, stateOf } from './state.js'
import { selectTurnSafeRegion } from './surface.js'
import { subagentRegistry } from './subagent-registry.js'
import { pressureSnapshot } from './usage.js'
import { trace } from './trace.js'

/** 特殊压缩中止/错误后，模型可读原因的中文标签。 */
const SELF_COMPACT_CAUSE_LABELS = {
  'caller-cancelled': '调用方取消（可能是调用方超时）',
  'caller-timeout': '调用方超时',
  'plugin-timeout': '插件内部 120 秒超时（未收到 exec.signal）',
  'context-insufficient': '上下文空间不足',
  'provider-error': 'provider 错误',
  'no-history': '暂无可压缩历史',
  'engine-unavailable': '压缩引擎不可用',
  'approval-error': '审批服务错误',
  'unknown': '未知原因',
}

let selfCompactNoticeCounter = 0

/** 与旧实现同款：有 exec.signal 就用它，否则才创建 120s 插件自有超时。 */
function selfCompactionSignal(exec) {
  const external = exec?.signal
  if (external !== undefined && external !== null) return { signal: external, source: 'exec.signal' }
  return { signal: AbortSignal.timeout(COMPACT_NOW_TIMEOUT_MS), source: 'plugin-timeout' }
}

/** 中止原因：只有插件自己创建的 fallback 才归为 plugin-timeout。 */
function abortCauseOf(signal, source) {
  if (source === 'plugin-timeout') return 'plugin-timeout'
  const reason = signal?.reason
  const text = [reason?.name, reason?.code, reason?.message, typeof reason === 'string' ? reason : ''].filter(Boolean).join(' ')
  if (/timeout|timed out|ETIMEDOUT/i.test(text)) return 'caller-timeout'
  return 'caller-cancelled'
}

/** 非信号中止的错误分类：优先错误码，其次常见消息；绝不把普通异常当 provider 错误。 */
function errorCauseOf(error) {
  const code = String(error?.code ?? '')
  const name = String(error?.name ?? '')
  const message = String(error?.message ?? error ?? '')
  if (code === 'COMPACTION_SUMMARY_TOO_LARGE' || name === 'SummaryTooLargeError'
    || code === 'CONTEXT_WINDOW_EXCEEDED' || /context (window|length)|too large|上下文.*(超限|过大)/i.test(message)) {
    return 'context-insufficient'
  }
  if (name === 'LlmError' || code !== '' || /provider|rate limit|HTTP \d{3}|upstream/i.test(message)) return 'provider-error'
  return 'unknown'
}

function truncateText(value, max) {
  const text = String(value ?? '')
  return text.length > max ? text.slice(0, max) + '…' : text
}

/** 从压缩引擎本次调用期间追加的会话事件里取 compactionId；成功结果优先。 */
function compactionIdOf(session, fromSeq, result) {
  if (typeof result?.compactionId === 'string' && result.compactionId !== '') return result.compactionId
  try {
    const end = Number(session?.seq)
    if (!Number.isFinite(end) || typeof session?.eventAt !== 'function') return undefined
    const start = Number.isFinite(fromSeq) ? Math.max(0, Math.floor(fromSeq)) : 0
    for (let seq = end - 1; seq >= start; seq -= 1) {
      const event = session.eventAt(seq)
      if (event?.type !== 'compaction/start') continue
      const id = event?.data?.compactionId
      if (typeof id === 'string' && id !== '') return id
    }
  } catch { /* 读不到日志不影响结果 */ }
  return undefined
}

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

  /** 把一次终态写入会话运行时状态；清除 in-flight，保留最近一次结果。 */
  function noteTerminal(state, value, timing) {
    const info = {
      outcome: value.outcome,
      ...(value.cause === undefined ? {} : { cause: value.cause }),
      phase: value.phase ?? timing.phase ?? null,
      at: Date.now(),
      atTurn: Number.isFinite(timing.turn) ? timing.turn : null,
      elapsedMs: Number.isFinite(value.elapsedMs) ? value.elapsedMs : Date.now() - timing.startedAt,
      approvalMs: timing.approvalMs,
      compactionMs: timing.compactionMs,
      ...(value.compactionId === undefined ? {} : { compactionId: value.compactionId }),
      ...(value.error === undefined ? {} : { error: truncateText(value.error, 500) }),
      ...(value.signalSource === undefined ? {} : { signalSource: value.signalSource }),
      ...(value.signalReason === undefined ? {} : { signalReason: truncateText(value.signalReason, 200) }),
    }
    if (state.selfCompaction === undefined) state.selfCompaction = {}
    delete state.selfCompaction.inFlight
    state.selfCompaction.last = info
    return info
  }

  /**
   * 特殊压缩高占用失败后武装接管：仅武装，不在工具 catch 里直接压缩。
   * 真正触发仍由下一次 pressure 检查、档位约束与可行性判定决定。
   */
  async function armTakeoverIfNeeded(agent, state, sid, info) {
    // 压缩控制族读会话有效配置（profile 覆盖优先，否则全局）。
    const takeoverOn = effBoolOf(state, configRef, 'overflowTakeover') === true
    if (!takeoverOn) return { armed: false, reason: 'overflow-takeover-off' }
    try {
      const tier = peekTier(state, configRef)
      if (tier === 'forbid' && effBoolOf(state, configRef, 'spareOverflow') !== true) {
        return { armed: false, reason: 'blocked-by-tier', tier }
      }
      const session = agent?.session
      const snapshot = await pressureSnapshot(ctx, session)
      if (snapshot === null) return { armed: false, reason: 'occupancy-unavailable', tier }
      const thresholdTokens = snapshot.contextWindow - TAKEOVER_ARMED_PREEMPT_MARGIN
      if (snapshot.totalTokens < snapshot.compactionPoint) {
        return { armed: false, reason: 'below-compaction-point', tier, snapshot, thresholdTokens }
      }
      if (snapshot.totalTokens + TAKEOVER_ARMED_PREEMPT_MARGIN < snapshot.contextWindow) {
        return { armed: false, reason: 'below-armed-threshold', tier, snapshot, thresholdTokens }
      }
      const armed = {
        at: Date.now(),
        turn: info.atTurn,
        cause: info.cause ?? info.outcome,
        tier,
        usedTokens: snapshot.totalTokens,
        contextWindow: snapshot.contextWindow,
        occupancy: snapshot.occupancy,
        sampledAt: snapshot.sampledAt,
        marginTokens: TAKEOVER_ARMED_PREEMPT_MARGIN,
        thresholdTokens,
        compactionId: info.compactionId ?? null,
      }
      state.takeoverArmed = armed
      info.takeoverArmed = true
      info.takeoverMarginTokens = TAKEOVER_ARMED_PREEMPT_MARGIN
      info.takeoverThresholdTokens = thresholdTokens
      info.usedTokens = snapshot.totalTokens
      info.contextWindow = snapshot.contextWindow
      info.sampledAt = snapshot.sampledAt
      trace({ ev: 'takeover-armed', sessionId: sid || null, ...armed })
      return { armed: true, reason: 'armed', tier, snapshot, thresholdTokens, marginTokens: TAKEOVER_ARMED_PREEMPT_MARGIN }
    } catch (error) {
      trace({ ev: 'takeover-armed-error', sessionId: sid || null, err: error?.message ?? String(error) })
      return { armed: false, reason: 'error' }
    }
  }

  /**
   * 特殊压缩中止/失败后的模型侧提示：经 agent.inject 进入下一步队列，
   * 即使调用方 run_code 已超时死亡也能送达。只在终态失败时投一次。
   */
  function deliverSelfCompactNotice(agent, sid, info, arm) {
    try {
      if (agent === undefined || agent === null) return false
      const causeLabel = SELF_COMPACT_CAUSE_LABELS[info.cause] ?? SELF_COMPACT_CAUSE_LABELS.unknown
      const lines = []
      lines.push('[refuse-compaction] 上一次 request_special_compaction 未完成：' + causeLabel + '。')
      const timing = []
      if (info.phase) timing.push('阶段 ' + info.phase)
      if (Number.isFinite(info.approvalMs) && info.approvalMs > 0) timing.push('审批等待约 ' + (info.approvalMs / 1000).toFixed(1) + ' 秒')
      if (Number.isFinite(info.compactionMs) && info.compactionMs > 0) timing.push('摘要运行约 ' + (info.compactionMs / 1000).toFixed(1) + ' 秒')
      if (Number.isFinite(info.elapsedMs)) timing.push('总耗时约 ' + (info.elapsedMs / 1000).toFixed(1) + ' 秒')
      if (timing.length > 0) lines.push(timing.join('；') + '。')
      if (info.phase !== 'approval' && info.phase !== 'preflight') lines.push('审批已通过。')
      if (info.compactionId) lines.push('compactionId：' + info.compactionId + '。')
      if (info.signalSource) lines.push('取消信号来源：' + info.signalSource + (info.signalReason ? '（' + info.signalReason + '）' : '') + '。')
      if (info.error) lines.push('错误信息：' + truncateText(info.error, 240))
      lines.push('本次特殊压缩没有提交，未产生摘要替换。')
      if (arm?.armed === true) {
        const snap = arm.snapshot
        lines.push('溢出接管已武装：当上下文占用达到窗口 − ' + String(arm.marginTokens)
          + ' token（当前门槛 ' + String(arm.thresholdTokens) + ' / ' + String(snap.contextWindow)
          + '，当前已用 ' + String(snap.totalTokens) + '）时，下一次压力检查会尝试接管；'
          + '是否成功仍取决于档位约束和可行性判定。')
      } else if (arm?.reason === 'overflow-takeover-off') {
        lines.push('溢出接管当前未开启，不能据此认为稍后会自动压缩。')
      } else if (arm?.reason === 'blocked-by-tier') {
        lines.push('当前档位会拦截溢出接管（forbid 且未开启 spareOverflow），因此没有武装接管。')
      } else if (arm?.reason !== undefined) {
        lines.push('溢出接管未武装（' + arm.reason + '）。')
      }
      lines.push('不要仅凭此刻占用率仍高就判定“没有压缩”，也不要立即重试同一调用；如需确认，可在 context_headroom 可用时查看压缩状态。')
      const text = lines.join('\n')
      const summary = '特殊压缩未完成：' + causeLabel + (arm?.armed === true ? '；溢出接管已武装' : '')
      selfCompactNoticeCounter += 1
      const message = {
        id: 'refuse-compaction-self-compact-notice-' + Date.now().toString(36) + '-' + selfCompactNoticeCounter,
        role: 'user',
        content: [{ type: 'text', text }],
        source: { kind: SELF_COMPACT_NOTICE_SOURCE_KIND, form: 'notice', summary },
      }
      if (typeof agent.inject === 'function') agent.inject(message)
      else if (typeof agent.steer === 'function') agent.steer(message)
      else throw new Error('agent has no inject/steer')
      trace({
        ev: 'self-compact-notice', sessionId: sid || null, delivered: true, messageId: message.id,
        outcome: info.outcome, cause: info.cause ?? null, phase: info.phase ?? null,
        takeoverArmed: arm?.armed === true, takeoverArmReason: arm?.reason ?? null,
      })
      return true
    } catch (error) {
      trace({ ev: 'self-compact-notice-fail', sessionId: sid || null, err: error?.message ?? String(error) })
      return false
    }
  }

  /**
   * 审批决策。bypass 条件：自动放行开关开 且 有效策略为字面 'never'。bypass 时镜像服务
   * request() 的审计时序（先 asked 后 decided；信号已中止 → 'cancelled'）；append 失败 →
   * fail-closed 返回 'error'（同服务「审计不成对即拒绝」的语义）。非 bypass 时一切交给
   * approval.request()：它自己写审计、never 下确定性拒绝、request 抛错（回合未开等）转 'error'。
   */
  async function resolveApproval(approval, { caller, session, sid, state, reason, exec }) {
    const callId = exec?.callId
    const bypass = effBoolOf(state, configRef, 'selfCompactNeverAutoApprove') === true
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

  /**
   * 工具描述：按当前会话有效的最终防线开关（命中配置用配置值，否则全局值）追加英文联动句。
   * 0.6.4 起不再读取 finalDefenseModels（deprecated）；只有工具本就可注册（总开关、本开关、approval 都在场）时才会被使用。
   */
  function buildSelfCompactDescription(agent) {
    const base =
      'Request a special compaction of THIS session with a retention intent you write (the same '
        + 'intent-guided summarization as /compact-sp, addressed to your own session). '
        + 'The request goes through the session\'s approval flow first: under the "ask" policy an '
        + 'approval card is shown and the compaction runs only if approved; under the "never" policy '
        + 'the request is rejected by default, unless the user enabled auto-approval for it in this '
        + 'plugin\'s settings. '
        + 'It condenses only older history — the most recent turns stay verbatim. '
        + 'It never approves an automatic compaction (the plugin tier still governs those). '
        + 'This call can take minutes on a large history. Approval waiting and summarization both count against the caller\'s timeout '
        + '(for example run_code\'s timeoutMs), so pass a sufficiently large timeoutMs when wrapping it in a program, or call it directly. '
        + 'If the call is aborted, the result carries outcome "aborted", a cause, phase and timing; when overflow takeover is enabled, '
        + 'a high-occupancy abort can arm it, and the next pressure check will attempt takeover when its threshold is met. '
        + 'The intent is required: state which topics, decisions, paths, constraints and next steps '
        + 'must be kept complete and which are low-priority background.'
    const descSid = safeSessionId(agent)
    const descState = descSid === '' ? undefined : stateOf(descSid)
    const finalDefenseApplies = effBoolOf(descState, configRef, 'finalDefense') === true
    return finalDefenseApplies ? base + ' ' + SELF_COMPACT_FINAL_DEFENSE_HINT : base
  }

  /** 构造工具定义：输出 JSON 值 + 文本渲染（照 compact_subagent 的模式）。 */
  function buildSelfCompactTool(agent) {
    return {
      name: SELF_COMPACT_TOOL,
      description: buildSelfCompactDescription(agent),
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
            outcome: { type: 'string', description: '"compacted" (done now), "empty" (nothing compactable), "rejected" (approval denied — under the never policy this is the default unless auto-approval is enabled; do not retry immediately), "cancelled" (the request was withdrawn), "unavailable" (no answerer could decide; fails closed), "aborted" (the in-flight request was cancelled by a signal), "busy" (another compaction is already in progress; do not retry), or "error".' },
            cause: { type: 'string', description: 'Structured failure cause: "caller-cancelled", "caller-timeout", "plugin-timeout", "context-insufficient", "provider-error", "no-history", "engine-unavailable", "approval-error", "busy", or "unknown".' },
            phase: { type: 'string', description: 'Phase reached: "approval", "selection", or "summarize".' },
            elapsedMs: { type: 'integer' },
            approvalMs: { type: 'integer' },
            compactionMs: { type: 'integer' },
            compactionId: { type: 'string' },
            signalSource: { type: 'string', description: '"exec.signal" (caller/runtime cancellation) or "plugin-timeout" (the plugin\'s own fallback timeout).' },
            signalReason: { type: 'string' },
            takeoverArmed: { type: 'boolean', description: 'True when a high-occupancy failure armed overflow takeover for the next pressure check.' },
            takeoverMarginTokens: { type: 'integer' },
            takeoverThresholdTokens: { type: 'integer' },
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
            const cause = v.cause === undefined ? '' : `（${SELF_COMPACT_CAUSE_LABELS[v.cause] ?? v.cause}）`
            return [{ type: 'text', text: `无法执行特殊压缩${cause}：${v.error ?? 'unknown error'}` }]
          }
          if (v.outcome === 'aborted') {
            const cause = SELF_COMPACT_CAUSE_LABELS[v.cause] ?? v.cause ?? '未知原因'
            const extra = []
            if (v.phase) extra.push(`阶段 ${v.phase}`)
            if (v.compactionId) extra.push(`compactionId ${v.compactionId}`)
            if (Number.isFinite(v.elapsedMs)) extra.push(`耗时 ${(v.elapsedMs / 1000).toFixed(1)} 秒`)
            const suffix = v.takeoverArmed === true
              ? '溢出接管已武装：条件满足时下一次压力检查会尝试接管（仍取决于档位约束和可行性判定）。'
              : ''
            return [{ type: 'text', text: `特殊压缩已中止（${cause}${extra.length ? '，' + extra.join('，') : ''}）。本次未提交压缩，不要仅凭占用仍高就判定“没有压缩”。${suffix}${usage}` }]
          }
          if (v.outcome === 'busy') {
            return [{ type: 'text', text: `已有一次压缩正在进行，本次申请未执行：${v.error ?? 'busy'}。请等待当前压缩结束，不要立即重试。${usage}` }]
          }
          if (v.outcome === 'rejected') {
            return [{ type: 'text', text: `特殊压缩申请未被批准（审批策略拒绝）。不要立即重试；如需压缩当前会话，请让用户使用 /compact 或调整审批策略/插件设置。${usage}` }]
          }
          if (v.outcome === 'cancelled') {
            const cause = v.cause === undefined ? '' : `（${SELF_COMPACT_CAUSE_LABELS[v.cause] ?? v.cause}）`
            return [{ type: 'text', text: `特殊压缩申请已被撤回${cause}，未执行压缩。${usage}` }]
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
        const startedAt = Date.now()
        let claimed = false
        let state
        let sid = ''
        let phase = 'preflight'
        let turn = null
        let approvalMs = 0
        let compactionMs = 0
        const signalSourceAtStart = exec?.signal !== undefined && exec?.signal !== null ? 'exec.signal' : 'plugin-timeout'
        const signalReasonText = () => {
          try {
            const reason = exec?.signal?.reason
            if (reason === undefined) return undefined
            return truncateText(typeof reason === 'string' ? reason : (reason?.message ?? reason?.name ?? String(reason)), 200)
          } catch {
            return undefined
          }
        }
        try {
          // 工具挂在调用者会话上：门控读会话有效配置；配置冲突 → 压缩控制停用。
          if (caller !== undefined && caller !== null) {
            const gateSid = safeSessionId(caller)
            if (gateSid !== '') {
              sid = gateSid
              state = stateOf(gateSid)
            }
          }
          if (state?.profileConflict === true || effBoolOf(state, configRef, 'guidedCompaction') !== true) return fail('「压缩意图注入」未开启。')
          if (effBoolOf(state, configRef, 'selfCompactTool') === false) return fail('「压缩意图注入：模型自主申请特殊压缩工具」已关闭。')
          if (caller === undefined || caller === null) return fail('no calling agent')
          if (intent === '') return fail('intent is required: write what this compaction must keep')
          const approval = approvalService()
          if (approval === undefined) return fail('approval service unavailable')
          const session = caller.session
          sid = safeSessionId(caller)
          state = stateOf(sid)
          turn = currentTurnOf(state)
          // in-flight 防重试：等待审批也计入进行中；溢出接管进行中同样拒绝新申请。
          const existing = state.selfCompaction?.inFlight
          const overflowRunning = state.overflowTakeoverInFlight
          if (existing !== undefined || overflowRunning !== undefined) {
            const kind = existing !== undefined ? 'special-compaction' : 'overflow-takeover'
            trace({
              ev: 'self-compact-busy', sessionId: sid || null, kind,
              phase: existing?.phase ?? null,
              since: existing?.startedAt ?? overflowRunning?.startedAt ?? null,
            })
            return {
              outcome: 'busy', cause: 'busy', phase: kind,
              error: existing !== undefined
                ? 'another special compaction is already in progress; wait for it to finish instead of retrying'
                : 'an overflow takeover is already in progress; wait for it to finish instead of retrying',
            }
          }
          if (state.selfCompaction === undefined) state.selfCompaction = {}
          state.selfCompaction.inFlight = { phase: 'approval', startedAt, turn, callId: exec?.callId ?? null }
          claimed = true
          phase = 'approval'
          trace({
            ev: 'self-compact-start', sessionId: sid || null, turn, intentChars: intent.length,
            callId: exec?.callId ?? null, signalSource: signalSourceAtStart, startedAt,
          })
          const excerpt = intent.length > SELF_COMPACT_REASON_INTENT_CHARS
            ? intent.slice(0, SELF_COMPACT_REASON_INTENT_CHARS) + '…'
            : intent
          const reason = 'Model requests a special compaction of this session with a retention intent '
            + '(refuse-compaction). Intent: ' + excerpt
          const approvalStartedAt = Date.now()
          const decision = await resolveApproval(approval, { caller, session, sid, state, reason, exec })
          approvalMs = Date.now() - approvalStartedAt
          if (decision.outcome !== 'allowed-once') {
            // rejected / cancelled / unavailable / error——原样如实回报，绝不假装已压缩。
            const signalAborted = exec?.signal?.aborted === true
            const cancelledBySignal = decision.outcome === 'cancelled' && signalAborted
            const cause = cancelledBySignal
              ? abortCauseOf(exec.signal, 'exec.signal')
              : (decision.outcome === 'error' ? 'approval-error' : undefined)
            const value = {
              outcome: decision.outcome,
              ...(decision.error !== undefined ? { error: decision.error } : {}),
              ...(cause === undefined ? {} : { cause }),
              phase: 'approval',
              elapsedMs: Date.now() - startedAt,
              approvalMs,
              ...(cancelledBySignal ? {
                signalSource: 'exec.signal', signalReason: signalReasonText(),
              } : {}),
            }
            const info = noteTerminal(state, value, { startedAt, turn, approvalMs, compactionMs, phase: 'approval' })
            if (cancelledBySignal) {
              const arm = await armTakeoverIfNeeded(caller, state, sid, info)
              if (arm.armed) value.takeoverArmed = true
              deliverSelfCompactNotice(caller, sid, info, arm)
            }
            return value
          }
          // 批准：意图注入 + 回合内压缩（与子代理路径同款区间选择，保留最近若干步原文）。
          state.guideIntent = { text: intent, at: Date.now(), turn: currentTurnOf(state), from: 'self-compact-tool' }
          const clearGuide = () => { if (state.guideIntent?.from === 'self-compact-tool') state.guideIntent = undefined }
          const engine = serviceFor(caller)
          if (engine === undefined || typeof engine.compactRegion !== 'function') {
            clearGuide()
            phase = 'selection'
            const value = fail('compaction engine unavailable', {
              cause: 'engine-unavailable', phase, elapsedMs: Date.now() - startedAt, approvalMs,
            })
            trace({
              ev: 'self-compact-fail', sessionId: sid, outcome: 'error', cause: 'engine-unavailable',
              phase, why: 'engine-unavailable', elapsedMs: value.elapsedMs, approvalMs, compactionMs,
            })
            noteTerminal(state, value, { startedAt, turn, approvalMs, compactionMs, phase })
            return value
          }
          phase = 'selection'
          const region = selectTurnSafeRegion(session, SELF_COMPACT_KEEP_STEPS)
          if (region.ok !== true) {
            clearGuide()
            const value = fail('no compactable history: ' + region.why, {
              cause: 'no-history', phase, elapsedMs: Date.now() - startedAt, approvalMs,
            })
            trace({
              ev: 'self-compact-fail', sessionId: sid, outcome: 'error', cause: 'no-history',
              phase, why: region.why, elapsedMs: value.elapsedMs, approvalMs, compactionMs,
            })
            noteTerminal(state, value, { startedAt, turn, approvalMs, compactionMs, phase })
            return value
          }
          phase = 'summarize'
          const compactionStartedAt = Date.now()
          let fromSeq
          try { fromSeq = Number(session?.seq) } catch { fromSeq = undefined }
          const { signal, source: signalSource } = selfCompactionSignal(exec)
          try {
            const result = await engine.compactRegion(region.firstNode, region.lastNode, caller, signal)
            compactionMs = Date.now() - compactionStartedAt
            clearGuide()
            const compactionId = compactionIdOf(session, fromSeq, result)
            if (result === null || result === undefined) {
              trace({
                ev: 'self-compact', sessionId: sid, outcome: 'empty', intentChars: intent.length,
                elapsedMs: Date.now() - startedAt, approvalMs, compactionMs,
                compactionId: compactionId ?? null,
              })
              const value = {
                outcome: 'empty', phase, elapsedMs: Date.now() - startedAt, approvalMs, compactionMs,
                ...(compactionId === undefined ? {} : { compactionId }),
              }
              noteTerminal(state, value, { startedAt, turn, approvalMs, compactionMs, phase })
              return value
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
              elapsedMs: Date.now() - startedAt, approvalMs, compactionMs,
              compactionId: compactionId ?? null,
            })
            scheduleWarmup(caller, 'self-compact')
            if (state.takeoverArmed !== undefined) {
              delete state.takeoverArmed
              trace({ ev: 'takeover-disarmed', sessionId: sid || null, reason: 'self-compact-success' })
            }
            const value = {
              outcome: 'compacted', shadowed, tokens: result?.shadowedTokenCount ?? null, ...usage,
              phase, elapsedMs: Date.now() - startedAt, approvalMs, compactionMs,
              ...(compactionId === undefined ? {} : { compactionId }),
            }
            noteTerminal(state, value, { startedAt, turn, approvalMs, compactionMs, phase })
            return value
          } catch (error) {
            compactionMs = Date.now() - compactionStartedAt
            clearGuide()
            const message = String(error?.message ?? error)
            const signalAborted = signal?.aborted === true || exec?.signal?.aborted === true
            const errorName = String(error?.name ?? '')
            const cause = signalAborted
              ? abortCauseOf(signal, signalSource)
              : (signalSource === 'plugin-timeout' && (errorName === 'TimeoutError' || /timeout|timed out/i.test(message))
                ? 'plugin-timeout'
                : errorCauseOf(error))
            const outcome = signalAborted ? 'aborted' : 'error'
            const compactionId = compactionIdOf(session, fromSeq)
            const value = {
              outcome, cause, phase, elapsedMs: Date.now() - startedAt, approvalMs, compactionMs,
              ...(compactionId === undefined ? {} : { compactionId }),
              ...(signalAborted ? { signalSource, signalReason: signalReasonText() } : {}),
              error: message,
            }
            trace({
              ev: 'self-compact-fail', sessionId: sid, outcome, cause, phase,
              elapsedMs: value.elapsedMs, approvalMs, compactionMs, compactionId: compactionId ?? null,
              signalSource: signalAborted ? signalSource : null,
              signalReason: signalAborted ? signalReasonText() ?? null : null,
              err: message,
            })
            const info = noteTerminal(state, value, { startedAt, turn, approvalMs, compactionMs, phase })
            const arm = await armTakeoverIfNeeded(caller, state, sid, info)
            if (arm.armed) {
              value.takeoverArmed = true
              value.takeoverMarginTokens = arm.marginTokens
              value.takeoverThresholdTokens = arm.thresholdTokens
            }
            const shouldNotify = outcome === 'aborted' || cause === 'provider-error' || cause === 'context-insufficient'
              || cause === 'plugin-timeout' || cause === 'caller-timeout' || cause === 'caller-cancelled'
            if (shouldNotify) deliverSelfCompactNotice(caller, sid, info, arm)
            return value
          }
        } catch (error) {
          const message = String(error?.message ?? error)
          try {
            trace({
              ev: 'self-compact-fail', sessionId: sid || null, phase, cause: 'unknown',
              err: message, elapsedMs: Date.now() - startedAt,
            })
          } catch { /* 忽略 */ }
          if (claimed && state !== undefined) {
            try {
              noteTerminal(state, fail(message, {
                cause: 'unknown', phase, elapsedMs: Date.now() - startedAt, approvalMs, compactionMs,
              }), { startedAt, turn, approvalMs, compactionMs, phase })
            } catch { /* 忽略 */ }
          }
          return fail(message)
        }
      },
    }
  }

  /**
   * 对账工具可见性：只在「压缩意图注入」与「模型自主申请特殊压缩工具」都开启且 approval
   * 服务在场时、注册进调用 agent 自己的作用域（agent.ctx.tools）。子代理不装：它们是被管理者，
   * 压缩由父代理经 compact_subagent 管理（判据与 syncSubagentCompactTool 同款：登记表 + 会话头
   * origin）。关闭或 agent 释放时撤销；最终防线开关或当前路由变化导致描述变化时撤销并重注册。
   */
  const selfCompactTools = new Map()
  function syncSelfCompactTool(agent) {
    if (agent === undefined || agent === null) return
    try {
      const sid = safeSessionId(agent)
      if (sid !== '' && subagentRegistry.has(sid)) return
      if (agent?.session?.header?.origin === 'subagent') return
      const toolState = sid === '' ? undefined : stateOf(sid)
      const wanted = toolState?.profileConflict !== true
        && effBoolOf(toolState, configRef, 'guidedCompaction') === true
        && effBoolOf(toolState, configRef, 'selfCompactTool') !== false
        && approvalService() !== undefined
      const description = buildSelfCompactDescription(agent)
      const current = selfCompactTools.get(agent)
      if (wanted && current !== undefined && current.description !== description) {
        current.disposeOnce()
        trace({ ev: 'self-compact-tool-unregistered', sessionId: sid || null, reason: 'description-changed' })
      }
      const live = selfCompactTools.get(agent)
      if (wanted && live === undefined) {
        const tools = agent?.ctx?.tools
        if (tools === undefined || typeof tools.register !== 'function') {
          trace({ ev: 'self-compact-tool-skip', sessionId: sid || null, why: 'agent-scope-tools-unavailable' })
          return
        }
        let dispose
        try {
          dispose = tools.register(buildSelfCompactTool(agent))
        } catch (error) {
          trace({ ev: 'self-compact-tool-error', sessionId: sid || null, stage: 'register', err: error?.message ?? String(error) })
          return
        }
        let disposed = false
        const disposeOnce = () => {
          if (disposed) return
          disposed = true
          try { if (typeof dispose === 'function') dispose() } catch { /* 已由 agent 作用域回收 */ }
          if (selfCompactTools.get(agent)?.disposeOnce === disposeOnce) selfCompactTools.delete(agent)
        }
        selfCompactTools.set(agent, { disposeOnce, description })
        try {
          if (typeof ctx.effect === 'function') ctx.effect(() => disposeOnce, 'refuse-compaction: self compact tool')
        } catch { /* 效果登记失败时仍由 agent 作用域回收 */ }
        trace({
          ev: 'self-compact-tool-registered', sessionId: sid || null,
          ...(current !== undefined ? { reason: 'description-changed' } : {}),
        })
      } else if (!wanted && current !== undefined) {
        current.disposeOnce()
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
