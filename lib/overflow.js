import { TAKEOVER_FALLBACK_SUMMARY_MAX_TOKENS } from './config.js'
import { currentTurnOf, recordEvent, safeSessionId, stateOf, takeoverSummaries } from './state.js'
import { checkOverflowFeasibility, selectOverflowCandidates } from './surface.js'
import { compactionPointFor } from './usage.js'
import { trace } from './trace.js'

/* -------------------------------------------------------------------------- */
/* 溢出接管：路由/窗口解析与接管执行                                             */
/* -------------------------------------------------------------------------- */

/** 从类配置对象读完整路由（与 compaction-basic 的 completeRoute 同形）。 */
function completeRouteOf(route) {
  if (route === undefined || route === null) return undefined
  if (typeof route.provider !== 'string' || route.provider === ''
    || typeof route.model !== 'string' || route.model === '') return undefined
  return { provider: route.provider, model: route.model }
}

/**
 * 摘要路由解析（对齐 compaction-basic 的 summarize 目标链）：
 *   ① engine.config.summarizationProvider/Model（两者都非空时原生优先用它，
 *      见 summarizer.ts：configured ?? conversation）
 *   → ② 最后一条 assistant/message 的 data.message.source（answered-route.ts
 *      投影的等价实现；插件不注册那个投影，倒扫 surface 即同折叠）
 *   → ③ session.requestHeader().config → ④ agent.options。
 */
function summaryRouteOf(engine, session, agent) {
  try {
    const configured = completeRouteOf({
      provider: engine?.config?.summarizationProvider,
      model: engine?.config?.summarizationModel,
    })
    if (configured !== undefined) return configured
  } catch {
    // engine 配置不可读 → 走会话路由链
  }
  try {
    const nodes = session?.surface?.nodes
    if (Array.isArray(nodes) && typeof session.eventAt === 'function') {
      for (let index = nodes.length - 1; index >= 0; index -= 1) {
        const event = session.eventAt(nodes[index])
        if (event?.type !== 'assistant/message') continue
        const answered = completeRouteOf(event?.data?.message?.source)
        if (answered !== undefined) return answered
      }
    }
  } catch {
    // surface 不可读 → 走请求头路由
  }
  const header = completeRouteOf(session?.requestHeader?.()?.config)
  if (header !== undefined) return header
  return completeRouteOf(agent?.options)
}

/** 重试/压缩后请求路由：requestHeader().config → agent.options → 摘要路由。 */
function requestRouteOf(session, agent, summaryRoute) {
  return completeRouteOf(session?.requestHeader?.()?.config)
    ?? completeRouteOf(agent?.options)
    ?? summaryRoute ?? undefined
}

/** resolveModelInfo 取窗口 + defaultMaxTokens；feature-detect + try/catch，任何失败 → null（D3）。 */
async function resolveRouteInfo(ctx, route) {
  if (route === undefined || typeof ctx?.llm?.resolveModelInfo !== 'function') return null
  try {
    const info = await ctx.llm.resolveModelInfo(route.provider, route.model, undefined)
    const window = info?.context?.contextWindow
    if (!Number.isFinite(window) || window <= 0) return null
    const defaultMaxTokens = Number(info?.defaultMaxTokens)
    return {
      contextWindow: window,
      ...(Number.isFinite(defaultMaxTokens) && defaultMaxTokens > 0 ? { defaultMaxTokens } : {}),
    }
  } catch {
    return null
  }
}

/** 不可行回落：forbid 档 → 拦截（不调 native）；其余档 → 委托原生。只留最后一条诊断到 state。 */
function takeoverInfeasible(sid, tier, why, verdict, startedAt, diags) {
  // 逐候选诊断（Bug D 排查用）：一次溢出事件只应产生一条 infeasible 判定；
  // 带上候选明细，trace 不再只看到 lastVerdict（k=0 兜底）。
  const diagFields = Array.isArray(diags) && diags.length > 0
    ? { candidateCount: diags.length, candidates: diags }
    : {}
  const last = {
    at: Date.now(),
    outcome: 'infeasible',
    tier,
    why,
    elapsedMs: Date.now() - startedAt,
    ...(verdict === null ? {} : { reasons: verdict.reasons, readings: verdict.readings }),
    ...diagFields,
  }
  try {
    stateOf(sid).overflowTakeover = last
  } catch { /* 状态写入失败不影响回落 */ }
  trace({
    ev: 'overflow-takeover-infeasible',
    sessionId: sid || null,
    tier,
    why,
    elapsedMs: last.elapsedMs,
    ...(verdict === null ? {} : { reasons: verdict.reasons, readings: verdict.readings }),
    ...diagFields,
  })
  return tier === 'forbid'
    ? { kind: 'blocked', why: 'takeover-infeasible' }
    : { kind: 'native' }
}

/**
 * 溢出接管执行：测量 → 选区 + 逐候选可行性判定 → compactRegion（有意不剪枝，见文内注）。
 * 成功返回 {kind:'done', result}（result 前进 replaceGeneration，原生 request-error
 * 处理器据此授予重试）；不可行按档位 {kind:'blocked'}（forbid）或 {kind:'native'}；
 * 任何异常一律降级 {kind:'native'}（D3：绝不向调用方抛错、绝不假装成功）。
 * 注意：不走 resumeSummaries/summarizeWithTail——接管的摘要不得附带最近轮尾部
 * （最近对话逐字保留、不进摘要，方案 §1.3；附尾会放大摘要调用）；改走专用
 * summarizeTakeover 旁路（指令 = 原生 COMPACTION_INSTRUCTION，带会话请求头一致的
 * reasoningEffort，见 takeoverSummaries）。
 */
async function runOverflowTakeover(ctx, resolveEngine, engine, agent, signal, decision) {
  const sid = safeSessionId(agent)
  const tier = decision?.tier
  const startedAt = Date.now()
  const flightState = sid === '' ? undefined : stateOf(sid)
  if (flightState !== undefined) {
    flightState.overflowTakeoverInFlight = {
      startedAt,
      turn: currentTurnOf(flightState),
      why: decision?.why ?? null,
    }
  }
  try {
    const session = agent?.session
    if (session === undefined || session === null) return { kind: 'native' }
    // ① 接管路径有意不剪枝（用户明确要求的修订，覆盖方案 §3「prune 先行」）：
    //    为最大化前缀 KV 缓存命中，旧历史逐字保持上一次请求的原样，只有被拆出
    //    保留的最近轮不进摘要输入。回落原生时，native compactIfNeeded 自己会剪枝。
    // ② 测量（当前口径，无剪枝介入）
    const meter = ctx.tokenMeter
    if (meter === undefined || typeof meter.measure !== 'function') return { kind: 'native' }
    const measurement = meter.measure(session)
    if (measurement === null || measurement === undefined) return { kind: 'native' }
    // 引擎（0.4.6 修复）：优先用入参 engine——它就是 patchEngine 包装过 summarize 的对象，
    // 旁路标记的 set/get 两侧（含包装闭包）都落在它身上。实测 serviceFor 可能每次调用
    // 返回不同的 engine 对象（trace 里多条 engine-instrumented），再解析一次会拿到未包装
    // 的实例 → 旁路静默失配、走了原生摘要。仅当入参 engine 无 compactRegion 才兜底。
    let target = engine
    if (target === undefined || target === null || typeof target.compactRegion !== 'function') {
      try {
        if (typeof resolveEngine === 'function') target = resolveEngine(agent) ?? engine
      } catch {
        // 保持入参 engine（下面的守卫兜底回落原生）
      }
    }
    const sameEngine = target === engine
    if (target === undefined || target === null || typeof target.compactRegion !== 'function') {
      return { kind: 'native' }
    }
    // 路由 + 窗口：任何一路解析失败 → 不可行 → 按档位回落
    const summaryRoute = summaryRouteOf(target, session, agent)
    const requestRoute = requestRouteOf(session, agent, summaryRoute)
    const summaryInfo = await resolveRouteInfo(ctx, summaryRoute)
    const requestInfo = await resolveRouteInfo(ctx, requestRoute)
    if (summaryInfo === null || requestInfo === null) {
      return takeoverInfeasible(sid, tier, 'window-unresolved', null, startedAt)
    }
    // ③ 选区 + 逐候选可行性判定
    const plan = selectOverflowCandidates(session)
    if (plan === null) return takeoverInfeasible(sid, tier, 'no-range', null, startedAt)
    const nodes = session.surface.nodes
    const priced = measurement.nodes
    if (!Array.isArray(priced) || priced.length !== nodes.length
      || priced.some((node, index) => node?.seq !== nodes[index])) {
      // 与原生 selectCompactableRange 同款对齐校验：测量节点必须与当前表面对齐
      return takeoverInfeasible(sid, tier, 'measure-mismatch', null, startedAt)
    }
    // 守卫：totalTokens 缺失/非法（NaN/负/0）时给可行性函数喂 0 会让条件 b/c
    // 偏松而误判通过、错调 compactRegion → 直接判不可行，按档位回落。
    const totalTokens = measurement.totalTokens
    if (!Number.isFinite(totalTokens) || totalTokens <= 0) {
      return takeoverInfeasible(sid, tier, 'total-tokens-invalid', null, startedAt)
    }
    const sumTokens = (fromIdx, toIdx) => {
      let sum = 0
      for (let index = fromIdx; index <= toIdx; index += 1) {
        const tokens = Number(priced[index]?.tokens)
        sum += Number.isFinite(tokens) ? tokens : 0
      }
      return sum
    }
    // 压缩后预算：读活引擎解析后的配置（thresholdRatio / headroomTokens + modelPolicies 覆盖），
    // 与宿主当前公式一致；不依赖 dsh-compaction-policy。
    const headerConfig = session.requestHeader?.()?.config
    const headerMax = Number(headerConfig?.maxTokens)
    const reservedTokens = Number.isFinite(headerMax) && headerMax >= 0
      ? headerMax
      : (requestInfo.defaultMaxTokens ?? 0)
    const budget = compactionPointFor(ctx, target, requestRoute, requestInfo.contextWindow, reservedTokens)
    if (budget === null) return takeoverInfeasible(sid, tier, 'request-budget-unresolved', null, startedAt)
    // 原生摘要输出上限（engine.config 公开 readonly）：modelPolicies 精确覆盖优先
    // （与原生 resolveTargetPolicy 的 override?.maxTokens ?? config.maxTokens 同形，
    // 匹配摘要路由），回退服务默认 maxTokens；读不到 → 判定函数内用保守值
    let nativeSummaryMax = null
    try {
      const policies = Array.isArray(target.config?.modelPolicies) ? target.config.modelPolicies : []
      const override = summaryRoute === undefined ? undefined : policies.find((policy) => (
        policy?.provider === summaryRoute.provider && policy?.model === summaryRoute.model
      ))
      const raw = Number(override?.maxTokens ?? target.config?.maxTokens)
      if (Number.isFinite(raw) && raw > 0) nativeSummaryMax = raw
    } catch {
      // 用保守值
    }
    let lastVerdict = null
    const candidateDiags = []
    for (const candidate of plan.candidates) {
      const rangeTokens = sumTokens(plan.firstIdx, candidate.c - 1)
      const keptTokens = sumTokens(candidate.c, nodes.length - 1)
      const verdict = checkOverflowFeasibility({
        rangeTokens,
        keptTokens,
        totalTokens,
        summaryWindow: summaryInfo.contextWindow,
        requestBudget: budget,
        nativeSummaryMax,
      })
      lastVerdict = verdict
      if (verdict.ok !== true) {
        candidateDiags.push({ c: candidate.c, keepRounds: candidate.keepRounds, rangeTokens, keptTokens, reasons: verdict.reasons })
        continue
      }
      // ④ 落地：压缩区间 = [firstIdx, c-1]；最近 k 轮原样留在 surface 上（= 拼回）
      const start = nodes[plan.firstIdx]
      const end = nodes[candidate.c - 1]
      // 溢出接管摘要旁路（Bug C）：compactRegion 前 set（engine.summarize 包装优先命中），
      // finally delete。路由 = 摘要路由；reasoningEffort 与会话请求头一致。
      // 键按会话 sid（0.4.6：serviceFor 对象身份不稳定，对象键会失配）；sid 空回退 engine 键。
      let reasoningEffort
      try { reasoningEffort = agent?.session?.requestHeader?.()?.config?.reasoningEffort } catch { reasoningEffort = undefined }
      const takeoverKey = sid !== '' ? sid : engine
      const takeoverPayload = {
        provider: summaryRoute.provider,
        model: summaryRoute.model,
        maxTokens: nativeSummaryMax ?? TAKEOVER_FALLBACK_SUMMARY_MAX_TOKENS,
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
        used: false,
      }
      takeoverSummaries.set(takeoverKey, takeoverPayload)
      let result
      try {
        result = await target.compactRegion(start, end, agent, signal)
      } finally {
        takeoverSummaries.delete(takeoverKey)
      }
      // ⑤ 与 autoResume 同语义标记（镜像 runResumeCompaction 的 resumeJustCompactedTurn）：
      //    本回合引擎的自动压缩不再动手（justRecovered 门）。
      const state = stateOf(sid)
      const turn = currentTurnOf(state)
      state.resumeJustCompactedTurn = turn
      const elapsedMs = Date.now() - startedAt
      // 预检估算（verdict.readings.postTokens）与提交后实测分开记录。
      let postMeasuredTokens = null
      let postMeasuredAt = null
      try {
        const after = typeof ctx?.tokenMeter?.measure === 'function' ? ctx.tokenMeter.measure(session) : null
        if (Number.isFinite(after?.totalTokens)) {
          postMeasuredTokens = after.totalTokens
          postMeasuredAt = Date.now()
        }
      } catch { /* 提交后测量失败不影响接管结果 */ }
      const { postTokens: postTokensEstimate, ...verdictReadings } = verdict.readings ?? {}
      const last = {
        at: Date.now(),
        outcome: 'success',
        tier,
        turn,
        keepRounds: candidate.keepRounds,
        start,
        end,
        rangeTokens,
        keptTokens,
        summaryEstimate: verdict.readings?.summaryEstimate ?? null,
        elapsedMs,
        postTokensEstimate: postTokensEstimate ?? null,
        postTokensMeasured: postMeasuredTokens,
        postMeasuredAt,
        armed: decision?.armed === true,
        takeoverSummaryFired: takeoverPayload.used === true,
        sameEngine,
        why: decision?.why ?? null,
      }
      state.overflowTakeover = last // 只保留最后一条，不累积
      trace({
        ev: 'overflow-takeover',
        sessionId: sid || null,
        tier,
        keepRounds: candidate.keepRounds,
        start,
        end,
        shadowed: result?.shadowedSeqs?.length ?? null,
        summaryWindow: summaryInfo.contextWindow,
        requestWindow: requestInfo.contextWindow,
        budget,
        elapsedMs,
        takeoverSummaryFired: takeoverPayload.used === true,
        sameEngine,
        why: decision?.why ?? null,
        ...verdictReadings,
        postTokensEstimate: postTokensEstimate ?? null,
        postTokensMeasured: postMeasuredTokens,
        postMeasuredAt,
        armed: decision?.armed === true,
        preemptMargin: decision?.preemptMargin ?? null,
      })
      // ⑥ 提示条复用现有事件通道：phase='takeover' 非 pending（retirePromptEvent
      //    只清 ask/blocked，不会误退役；压缩落地后也不被清掉）。
      recordEvent(sid, {
        kind: 'overflow-takeover',
        phase: 'takeover',
        turn,
        keepRounds: candidate.keepRounds,
        start,
        end,
        tier,
        ts: Date.now(),
      })
      return { kind: 'done', result }
    }
    return takeoverInfeasible(sid, tier, lastVerdict?.reasons?.join('+') ?? 'no-feasible-range', lastVerdict, startedAt, candidateDiags)
  } catch (error) {
    // D3：接管路径任何异常 → 委托原生，绝不向调用方抛错、绝不假装成功
    const elapsedMs = Date.now() - startedAt
    try {
      stateOf(sid).overflowTakeover = { at: Date.now(), outcome: 'error', tier, elapsedMs }
    } catch { /* 状态写入失败不影响降级 */ }
    trace({
      ev: 'overflow-takeover-error',
      sessionId: sid || null,
      tier,
      err: error?.message ?? String(error),
      fallback: 'native',
      elapsedMs,
    })
    return { kind: 'native' }
  } finally {
    if (flightState !== undefined) delete flightState.overflowTakeoverInFlight
  }
}

export { runOverflowTakeover }
