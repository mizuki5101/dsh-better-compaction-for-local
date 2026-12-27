import {
  DEFAULT_HEADROOM_TOKENS, DEFAULT_THRESHOLD_RATIO,
  LEGACY_DEFAULT_HEADROOM_TOKENS, LEGACY_DEFAULT_THRESHOLD_RATIO,
  OUTPUT_GUARD_MIN_TOKENS, OUTPUT_GUARD_SAFETY, outputGuardOf,
} from './config.js'
import { sessionAgents } from './state.js'
import { trace } from './trace.js'

/** engine-policy 追踪节流（state.json 轮询 3s 一次，记录 30s 一次）。 */
let lastEnginePolicyTraceAt = 0

/** 可选查询宿主服务（沙箱 façade 的 ctx.get 允许未声明查询；失败按缺失处理）。 */
function serviceOf(ctx, name) {
  try {
    return typeof ctx?.get === 'function' ? ctx.get(name) : undefined
  } catch {
    return undefined
  }
}

/**
 * DSH 0.4.0-alpha.2 同时改了压力阈值公式（不再扣请求输出预留）并把 timer 服务键迁到
 * std:timer；旧宿主仍有 timer、没有 std:timer。用这对公开能力区分新旧口径；
 * 两者都读不到时按当前验证版本（新公式）处理。
 */
function usesLegacyThreshold(ctx) {
  const legacyTimer = serviceOf(ctx, 'timer')
  const stdTimer = serviceOf(ctx, 'std:timer')
  return legacyTimer !== undefined && stdTimer === undefined
}

function defaultThresholdRatio(ctx) {
  return usesLegacyThreshold(ctx) ? LEGACY_DEFAULT_THRESHOLD_RATIO : DEFAULT_THRESHOLD_RATIO
}

function finiteNumber(value) {
  const number = Number(value)
  return Number.isFinite(number) ? number : undefined
}

/**
 * 取会话当前 agent 的 preset 作用域压缩引擎（与拦截包装同一个 serviceFor 入口）。
 * 优先用插件自己记录的 agent，其次问宿主 agents 注册表；找不到返回 undefined。
 */
function engineForSession(ctx, session) {
  try {
    const sid = String(session?.id ?? '')
    if (sid === '') return undefined
    let agent = sessionAgents.get(sid)?.agent
    if (agent === undefined || agent === null) {
      const agents = serviceOf(ctx, 'agents')
      agent = agents !== undefined && agents !== null && typeof agents.get === 'function' ? agents.get(sid) : undefined
    }
    if (agent === undefined || agent === null) return undefined
    return ctx?.agentPresets?.serviceFor?.(agent, 'compaction')
  } catch {
    return undefined
  }
}

/**
 * 当前路由的生效阈值策略：直接读活引擎解析后的 config（thresholdRatio / headroomTokens），
 * 精确命中 modelPolicies（provider + model）时按原生 resolveTargetPolicy 语义覆盖。
 * 不再读取 dsh-compaction-policy 的配置行——两个插件可以各自安装/停用。
 */
function compactionPolicyFor(ctx, engine, target) {
  const legacy = usesLegacyThreshold(ctx)
  let thresholdRatio = legacy ? LEGACY_DEFAULT_THRESHOLD_RATIO : DEFAULT_THRESHOLD_RATIO
  let headroomTokens = legacy ? LEGACY_DEFAULT_HEADROOM_TOKENS : DEFAULT_HEADROOM_TOKENS
  let source = 'default'
  const config = engine?.config
  if (config !== null && typeof config === 'object') {
    let ratioValue = config.thresholdRatio
    let headroomValue = config.headroomTokens
    const policies = Array.isArray(config.modelPolicies) ? config.modelPolicies : []
    const exact = policies.find(policy => policy?.provider === target.provider && policy?.model === target.model)
    if (exact !== undefined) {
      ratioValue = exact.thresholdRatio ?? ratioValue
      headroomValue = exact.headroomTokens ?? headroomValue
    }
    const ratio = finiteNumber(ratioValue)
    const headroom = finiteNumber(headroomValue)
    if (ratio !== undefined && ratio > 0 && headroom !== undefined && headroom >= 0) {
      thresholdRatio = ratio
      headroomTokens = headroom
      source = 'engine'
    }
  }
  return { thresholdRatio, headroomTokens, legacy, source }
}

/**
 * 该路由的压力触发点（与当前 DSH 引擎同式）：
 *   0.4.0-alpha.2+：floor(min(W × thresholdRatio, W − headroomTokens))
 *   <=0.4.0-alpha.1：floor(min(W × thresholdRatio, W − reservedCompletionTokens − headroomTokens))
 * 引擎配置不可读时回退宿主默认值；预算非正时退回窗口比例（不抛错，与旧版回退一致）。
 * @returns {number|null} 窗口/路由无效时为 null。
 */
function compactionPointFor(ctx, engine, target, window, reservedCompletionTokens) {
  if (!Number.isFinite(window) || window <= 0) return null
  if (target === undefined || target === null
    || typeof target.provider !== 'string' || target.provider === ''
    || typeof target.model !== 'string' || target.model === '') return null
  const policy = compactionPolicyFor(ctx, engine, target)
  const reserved = policy.legacy && Number.isFinite(reservedCompletionTokens) && reservedCompletionTokens >= 0
    ? reservedCompletionTokens : 0
  const budget = window - policy.headroomTokens - reserved
  const fraction = Math.floor(window * policy.thresholdRatio)
  if (!Number.isFinite(fraction) || fraction <= 0) return null
  if (!Number.isFinite(budget) || budget <= 0) return fraction
  return Math.floor(Math.min(fraction, budget))
}

function compactionPointForSession(ctx, session, target, window, reservedCompletionTokens) {
  return compactionPointFor(ctx, engineForSession(ctx, session), target, window, reservedCompletionTokens)
}

/** 自诊断：记录阈值公式口径与当前路由实际读到的引擎策略（mount 一次 + state 轮询 30s 节流）。 */
function traceEnginePolicy(ctx, session, when) {
  try {
    const legacy = usesLegacyThreshold(ctx)
    const engine = session === undefined ? undefined : engineForSession(ctx, session)
    const config = engine?.config
    const headerConfig = session?.requestHeader?.()?.config
    const route = headerConfig !== undefined && headerConfig !== null
      && typeof headerConfig.provider === 'string' && headerConfig.provider !== ''
      && typeof headerConfig.model === 'string' && headerConfig.model !== ''
      ? { provider: headerConfig.provider, model: headerConfig.model }
      : undefined
    const policy = route === undefined ? undefined : compactionPolicyFor(ctx, engine, route)
    trace({
      ev: 'engine-policy',
      when,
      legacyThreshold: legacy,
      source: policy?.source ?? 'default',
      ...(route === undefined ? {} : { route: `${route.provider}/${route.model}` }),
      ...(policy === undefined ? {} : { thresholdRatio: policy.thresholdRatio, headroomTokens: policy.headroomTokens }),
      hasEngine: engine !== undefined && engine !== null,
      hasEngineConfig: config !== null && typeof config === 'object',
      modelPolicies: Array.isArray(config?.modelPolicies) ? config.modelPolicies.length : 0,
    })
  } catch (error) {
    try { trace({ ev: 'engine-policy', when, err: String(error?.message ?? error) }) } catch { /* 忽略 */ }
  }
}

function traceEnginePolicyThrottled(ctx, session, now = Date.now()) {
  if (now - lastEnginePolicyTraceAt <= 30000) return false
  lastEnginePolicyTraceAt = now
  traceEnginePolicy(ctx, session, 'state')
  return true
}

/* -------------------------------------------------------------------------- */
/* 占用率（tokenMeter 活表面口径 + llm.resolveModelInfo 的 contextWindow）       */
/* -------------------------------------------------------------------------- */

/**
 * 压力快照：measure(session[, header]).totalTokens + contextWindow + 压缩点。
 * header 传入（compactPressure 的模型切换路径）按拟议 header 计价，与 basic
 * 引擎同款。压缩点读该会话活引擎的 config（不再依赖 dsh-compaction-policy）。
 * 算不出（无路由/无窗口/meter 缺席）→ null。
 */
async function pressureSnapshot(ctx, session, header) {
  try {
    const cfg = header?.config ?? session?.requestHeader?.()?.config
    if (cfg === undefined || typeof cfg.provider !== 'string' || cfg.provider === ''
      || typeof cfg.model !== 'string' || cfg.model === '') return null
    const meter = ctx.tokenMeter
    if (meter === undefined || typeof meter.measure !== 'function') return null
    if (typeof ctx.llm?.resolveModelInfo !== 'function') return null
    const info = await ctx.llm.resolveModelInfo(cfg.provider, cfg.model, undefined)
    const window = info?.context?.contextWindow
    if (!Number.isFinite(window) || window <= 0) return null
    const measure = header === undefined ? meter.measure(session) : meter.measure(session, header)
    const total = measure?.totalTokens
    if (!Number.isFinite(total)) return null
    const reserved = cfg.maxTokens ?? info?.defaultMaxTokens ?? 0
    const computed = compactionPointForSession(ctx, session, { provider: cfg.provider, model: cfg.model }, window, reserved)
    const compactionPoint = computed ?? Math.floor(window * defaultThresholdRatio(ctx))
    return {
      totalTokens: total,
      contextWindow: window,
      compactionPoint,
      occupancy: total / window,
      toCompaction: compactionPoint / window,
      /** 本次测量完成时刻（毫秒）：关键事件记录这个时间，避免把旧 occupancy 当现值。 */
      sampledAt: Date.now(),
    }
  } catch {
    return null
  }
}

/**
 * 占用率 = measure(session[, header]).totalTokens / contextWindow。
 * 调用方视作"占用率未知"（null）时不触发 90% 切档与 95% 安全阀。
 */
async function occupancyOf(ctx, session, header) {
  const snapshot = await pressureSnapshot(ctx, session, header)
  return snapshot === null ? null : snapshot.occupancy
}

/**
 * 输出预算守门的读数（state.json 现算，不落状态）：armed = 下次请求会真的被压。
 * 与 clampOutputBudget 的判定保持同一套条件，仪表据此提前告知用户。
 */
function outputGuardSnapshot(config, session, snapshot, tier) {
  if (snapshot === null) return null
  let configured
  try {
    configured = Number(session?.requestHeader?.()?.config?.maxTokens)
  } catch {
    configured = Number.NaN
  }
  const remaining = snapshot.contextWindow - snapshot.totalTokens
  const budget = Math.floor(remaining - OUTPUT_GUARD_SAFETY)
  const enabled = outputGuardOf(config)
  const usable = Number.isFinite(configured) && configured > 0
  // 「关闭」档 = 完全放手，守门一并停用（与实际请求路径同一套条件）
  const armed = enabled && tier !== 'off' && usable
    && snapshot.totalTokens >= snapshot.compactionPoint
    && budget < configured
    && budget >= OUTPUT_GUARD_MIN_TOKENS
  return {
    enabled,
    armed,
    tier: tier ?? null,
    configured: usable ? configured : null,
    effective: armed ? budget : (usable ? configured : null),
    remaining,
    safety: OUTPUT_GUARD_SAFETY,
    compactionPoint: snapshot.compactionPoint,
  }
}

export {
  compactionPointFor, compactionPointForSession, compactionPolicyFor, defaultThresholdRatio,
  usesLegacyThreshold, pressureSnapshot, occupancyOf, outputGuardSnapshot, traceEnginePolicy,
  traceEnginePolicyThrottled,
}
