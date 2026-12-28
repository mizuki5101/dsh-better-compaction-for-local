import { COMPACT_NOW_TIMEOUT_MS, TEMP_TURNS, autoResumeMaxOf, autoResumeOf, clearGuideStateOf, finalDefenseThresholdTokens, globalTierOf, parseProfiles, readValue, revealAheadOf, subagentExemptOn } from './config.js'
import { configRef, currentTurnOf, effBoolOf, effNumberOf, effValueOf, lastEvents, peekTier, recordEvent, recoverCurrentTurn, sessionAgents, stateOf } from './state.js'
import { outputGuardSnapshot, pressureSnapshot, traceEnginePolicyThrottled } from './usage.js'
import { trace } from './trace.js'

/** 装配提示条数据通道与按钮动作的 HTTP 路由实现；宿主网关与回环栅栏均在此收口。 */
export function installHttp(ctx, { serviceFor, scheduleWarmup, finalDefenseStates }) {
  /**
   * 入口准入：先问宿主连接服务的栅栏，再退回插件自带的回环校验。
   *
   * 宿主的 `connection.requestRejection(req)` 就是它给自己每条路由用的那一关：
   * Host/Origin 栅栏挡住 DNS 重绑定与跨站调用，浏览器登录态挡住未认证的调用者，
   * 返回 403 / 401，放行时返回 undefined。本插件此前六条路由只检查了 method，
   * 于是本机任意网页都能改写档位、放行压缩——市场收录时维护者如实标注了这一点。
   *
   * 两条兜底：
   * - 旧版 dsh 没有这个方法 → 走下面的回环/同源校验；
   * - 栅栏自己抛异常 → 按 403 拒绝（fail-closed），绝不静默放行。
   */
  function admissionRejection(req) {
    const gate = connectionGate()
    if (gate !== null) {
      try {
        const status = gate.requestRejection.call(gate.service, req)
        return typeof status === 'number' ? status : null
      } catch (error) {
        trace({ ev: 'route-fence-error', err: error?.message ?? String(error) })
        return 403
      }
    }
    return localRejection(req)
  }

  /**
   * 取宿主的 connection 服务。插件没有 inject 它（inject 一个缺席的服务会让整个
   * 回调不执行、仪表直接消失），所以这里按 ctx → ctx.root 逐层尝试，取到有
   * requestRejection 的那个为止。
   */
  function connectionGate() {
    // cordis 4（DSH 0.2.3+）对**未 inject 的属性**读取会直接抛
    // "cannot get property X without inject"——`ctx.root` 和 `ctx.connection`
    // 都在此列。所以每一次取值都必须单独兜住，包括 `ctx.root` 本身；
    // 早期版本允许直接读，这里两种语义都兼容。
    const scopes = [ctx]
    try {
      if (ctx.root !== undefined && ctx.root !== null) scopes.push(ctx.root)
    } catch {
      // 未 inject `root`：新版直接抛，旧版可读。跳过更外层即可
    }
    for (const scope of scopes) {
      if (scope === undefined || scope === null) continue
      try {
        const service = typeof scope.get === 'function' ? scope.get('connection') : scope.connection
        if (service !== undefined && service !== null && typeof service.requestRejection === 'function') {
          return { service, requestRejection: service.requestRejection }
        }
      } catch {
        // 该作用域看不到 connection，继续试下一个
      }
    }
    return null
  }

  /**
   * 宿主没有栅栏时的轻量校验（仅在回环部署下成立）：
   * Host 必须是回环权威，带 Origin 时必须与 Host 同源。
   * Host 缺失时放行——桌面端代理会剥掉它再注入只有宿主能签的 cookie。
   */
  function localRejection(req) {
    const headers = req?.headers ?? {}
    const authority = String(headers.host ?? '').toLowerCase()
    if (authority !== '' && !isLoopbackAuthority(authority)) return 403
    const origin = headers.origin
    if (typeof origin === 'string' && origin !== '') {
      if (origin === 'null') return 403
      let originAuthority = null
      try {
        originAuthority = new URL(origin).host.toLowerCase()
      } catch {
        return 403
      }
      if (originAuthority !== authority) return 403
    }
    return null
  }

  /** `localhost` / `*.localhost` / `::1` / 127.0.0.0-8（逐段校验，防 127.0.0.1.evil.com）。 */
  function isLoopbackAuthority(authority) {
    const host = authority.replace(/:\d+$/, '').replace(/^\[/, '').replace(/\]$/, '')
    if (host === 'localhost' || host.endsWith('.localhost')) return true
    if (host === '::1') return true
    const octets = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
    return octets !== null
      && Number(octets[1]) <= 255 && Number(octets[2]) <= 255 && Number(octets[3]) <= 255
  }

  /** 把 handler 包成"先过准入、被拒就回绝"的形态。 */
  function guarded(handler) {
    return async (req, res) => {
      let stage = 'admission'
      try {
        const status = admissionRejection(req)
        if (status !== null) {
          trace({ ev: 'route-rejected', status, path: String(req?.url ?? '') })
          try {
            res.writeHead(status, {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': 'no-store',
            })
            res.end(JSON.stringify({ ok: false, error: status === 401 ? 'unauthorized' : 'forbidden' }))
          } catch {
            // 连接可能已被对端关掉，回绝失败也只当这条请求作废
          }
          return
        }
        stage = 'handler'
        return await handler(req, res)
      } catch (error) {
        // 宿主的分发层会把任何冒泡异常压成 400 + 空 body（logger 只进主进程
        // stderr，插件侧看不到）。这里自己接住，留下痕迹并回传原文。
        const message = String(error?.stack ?? error?.message ?? error).slice(0, 400)
        trace({ ev: 'route-throw', stage, err: message })
        try {
          if (!res.headersSent) {
            res.writeHead(500, {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': 'no-store',
            })
          }
          res.end(JSON.stringify({ ok: false, stage, error: message }))
        } catch {
          // 对端已断开
        }
      }
    }
  }

  /** GET state.json?sessionId=&turn=：最近拦截事件 + 生效档位 + 现算压力快照。 */
  function stateHandler(configAtMount) {
    return async (req, res) => {
      try {
        const url = new URL(req.url ?? '/', 'http://localhost')
        const sid = url.searchParams.get('sessionId') ?? ''
        const turnParam = url.searchParams.get('turn')
        const turn = turnParam === null || turnParam === '' ? undefined : Number(turnParam)
        const state = sid !== '' ? stateOf(sid) : {}
        // 冷恢复：轮询本身可能早于任何回合事件到达；先从持久化历史补齐 currentTurn，
        // RefuseGauge 才能把最新已闭合回合认成活尾并开始持续轮询。
        if (sid !== '') {
          let session = sessionAgents.get(sid)?.session
          if (session === undefined) {
            try {
              const sessions = typeof ctx.get === 'function' ? ctx.get('sessions') : undefined
              session = sessions !== undefined && sessions !== null && typeof sessions.get === 'function'
                ? sessions.get(sid)
                : undefined
            } catch { /* 宿主会话表不可读：按无历史处理 */ }
          }
          recoverCurrentTurn(state, session, sid, 'state')
        }
        const currentTurn = currentTurnOf(state)
        const currentConfig = configRef ?? configAtMount
        const effectiveTier = peekTier(state, currentConfig)
        // 0.6.4：新纳入可覆盖范围的键按会话有效值上报（命中配置用配置值，未填跟随全局）。
        const effectiveResume = {
          autoResume: effValueOf(state, currentConfig, 'autoResume'),
          autoResumeMax: effNumberOf(state, currentConfig, 'autoResumeMax'),
        }
        const effectiveFinalDefense = {
          finalDefensePercent: effValueOf(state, currentConfig, 'finalDefensePercent'),
          finalDefenseTokens: effValueOf(state, currentConfig, 'finalDefenseTokens'),
        }
        let event = sid !== '' ? lastEvents.get(sid) : undefined
        // 压缩意图注入总开关：关闭时清掉残留引导态并强制呈现「未引导」。
        // 读会话有效配置（profile 覆盖优先，否则全局）；配置冲突 → 压缩控制停用，guide 视为关闭。
        const guideEnabled = state.profileConflict !== true
          && effBoolOf(state, currentConfig, 'guidedCompaction') === true
        if (!guideEnabled) clearGuideStateOf(state)
        // 引导态（点了「立即压缩」、正在输入保留意图）：提示条显示引导文案，只留「取消」。
        // 不改写 lastEvents——取消时清掉 state.guide 就自动恢复成原来那条。
        const guideActive = guideEnabled && state.guide?.active === true
        if (guideActive) {
          const guideTurn = Number.isFinite(state.guide.turn) ? state.guide.turn : currentTurn
          event = event !== undefined && event.turn === guideTurn
            ? { ...event, phase: 'guide' }
            : { kind: 'guide', phase: 'guide', turn: guideTurn, occupancy: Number.isFinite(state.occ) ? state.occ : null, ts: state.guide.at ?? Date.now() }
        }
        // 压缩点的自诊断：30s 节流，记录引擎配置是否读到、当前路由的生效阈值口径
        // 压力快照现算（F1 仪表的数据源）：无拦截事件时仪表也要有数——
        // 用回合追踪记下的 session 现场 measure + 活引擎配置算压缩点
        const entry = sessionAgents.get(sid)
        if (sid !== '') traceEnginePolicyThrottled(ctx, entry?.session)
        const snapshot = entry?.session !== undefined && sid !== ''
          ? await pressureSnapshot(ctx, entry.session)
          : null
        const payload = {
          phase: event === undefined ? 'none' : (event.phase ?? 'blocked'),
          event: event ?? null,
          eventTurn: event?.turn,
          tier: effectiveTier,
          globalTier: globalTierOf(currentConfig),
          // 多配置解析快照（per-session）与全局配置状态（顶层）。
          profile: state.profile?.name ?? null,
          profileConflict: state.profileConflict === true,
          subagentExempt: subagentExemptOn(currentConfig),
          profiles: parseProfiles(readValue(currentConfig?.profiles)),
          occupancy: snapshot !== null ? snapshot.occupancy : (Number.isFinite(state.occ) ? state.occ : null),
          occupancyTokens: snapshot?.totalTokens ?? null,
          contextWindow: snapshot?.contextWindow ?? null,
          compactionPoint: snapshot?.compactionPoint ?? null,
          effectiveRatio: snapshot !== null ? snapshot.compactionPoint / snapshot.contextWindow : null,
          occupancyAt: snapshot !== null ? Date.now() : state.occAt,
          currentTurn,
          allowOnce: Number.isFinite(state.allowOnceTurn) && currentTurn <= state.allowOnceTurn,
          repeatCount: state.refusedTurn === turn && Number.isFinite(state.repeatCount) ? state.repeatCount : null,
          promptBar: effBoolOf(state, currentConfig, 'promptBar') !== false,
          // 0.6.4：会话有效仪表提前量（profile 覆盖优先，否则全局）；客户端 gauge 可优先用它。
          revealAhead: revealAheadOf({ revealAhead: effValueOf(state, currentConfig, 'revealAhead') }),
          guide: {
            enabled: guideEnabled,
            active: guideActive,
            turn: guideActive && Number.isFinite(state.guide?.turn) ? state.guide.turn : null,
            committing: guideActive && state.guide?.committing === true,
            intentPending: guideEnabled && typeof state.guideIntent?.text === 'string' && state.guideIntent.text.trim() !== '',
            // 子项「子代理压缩工具」实时状态：总开关或子开关任一关闭 → false。
            subagentCompactTool: guideEnabled && effBoolOf(state, currentConfig, 'subagentCompactTool') !== false,
            // 子项「never 策略自动放行」实时状态：总开关关闭 → false。
            selfCompactNeverAutoApprove: guideEnabled && effBoolOf(state, currentConfig, 'selfCompactNeverAutoApprove') === true,
            // 子项「模型自主申请特殊压缩工具」实时状态：总开关或子开关任一关闭 → false。
            selfCompactTool: guideEnabled && effBoolOf(state, currentConfig, 'selfCompactTool') !== false,
          },
          resume: {
            mode: autoResumeOf(effectiveResume),
            attempt: Number.isFinite(state.resume?.attempts) ? state.resume.attempts : 0,
            max: autoResumeMaxOf(effectiveResume),
            brokenTurn: Number.isFinite(state.resume?.turn) ? state.resume.turn : null,
            compress: state.resume?.compress === true,
          },
          overflowTakeover: {
            enabled: effBoolOf(state, currentConfig, 'overflowTakeover') === true,
            last: state.overflowTakeover ?? null,
          },
          outputGuard: outputGuardSnapshot({ outputGuard: effValueOf(state, currentConfig, 'outputGuard') }, entry?.session, snapshot, effectiveTier),
          contextAware: {
            enabled: effBoolOf(state, currentConfig, 'contextAware') === true,
            models: readValue(currentConfig?.contextAwareModels) ?? null,
            tool: effBoolOf(state, currentConfig, 'contextAwareTool') !== false,
          },
          finalDefense: (() => {
            const st = entry?.agent !== undefined ? finalDefenseStates.get(entry.agent) : undefined
            const threshold = snapshot !== null ? finalDefenseThresholdTokens(effectiveFinalDefense, snapshot.contextWindow) : null
            return {
              enabled: effBoolOf(state, currentConfig, 'finalDefense') === true,
              models: readValue(currentConfig?.finalDefenseModels) ?? null,
              percent: effValueOf(state, currentConfig, 'finalDefensePercent') ?? 0,
              tokens: effValueOf(state, currentConfig, 'finalDefenseTokens') ?? 0,
              threshold,
              fired: st?.fired === true,
              pending: st?.pending === true,
            }
          })(),
          ts: Date.now(),
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify(payload))
      } catch (error) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ phase: 'none', error: String(error?.message ?? error) }))
      }
    }
  }

  /** POST allow?sessionId=：本回合放行（写 allowOnceTurn，回合切换自动清除）。 */
  async function allowHandler(req, res) {
    try {
      if (req.method !== 'POST') {
        res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'POST only' }))
        return
      }
      const url = new URL(req.url ?? '/', 'http://localhost')
      const sid = url.searchParams.get('sessionId') ?? ''
      if (sid === '') {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'sessionId required' }))
        return
      }
      const state = stateOf(sid)
      // 放行的回合锚点：客户端带上提示条回合号时以它为准（点的是哪一轮，就只放行那一轮），
      // 不带时与旧行为一致用 currentTurn。
      const nowTurn = currentTurnOf(state)
      const barTurn = Number(url.searchParams.get('turn'))
      const turn = Number.isFinite(barTurn) && barTurn > 0 ? barTurn : nowTurn
      state.allowOnceTurn = turn
      trace({ ev: 'allow-once', sessionId: sid, turn })
      recordEvent(sid, { kind: 'allow-once', phase: 'allowed', turn, ts: Date.now() })
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify({ ok: true, turn }))
    } catch (error) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: String(error?.message ?? error) }))
    }
  }

  /**
   * POST refuse?sessionId=：本回合拒绝（提示条翻"已拒绝"灰态；回合内后续尝试
   * 本就静默拦，下一回合 manual 档再次询问）。不写 allowOnce——拒绝就是不放行。
   */
  async function refuseHandler(req, res) {
    try {
      if (req.method !== 'POST') {
        res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'POST only' }))
        return
      }
      const url = new URL(req.url ?? '/', 'http://localhost')
      const sid = url.searchParams.get('sessionId') ?? ''
      if (sid === '') {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'sessionId required' }))
        return
      }
      const state = stateOf(sid)
      const turn = currentTurnOf(state)
      trace({ ev: 'refused', sessionId: sid, turn })
      recordEvent(sid, { kind: 'refused', phase: 'refused', turn, ts: Date.now() })
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify({ ok: true, turn }))
    } catch (error) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: String(error?.message ?? error) }))
    }
  }

  /**
   * POST quiet?sessionId=&mode=temporary|forbid：提示条按钮发起的**会话级**
   * 档位覆盖（本回合不放行 + 静默后续自动压缩）。
   *   temporary → 从当前回合起拦 TEMP_TURNS 个回合，到期自动切回 manual；
   *   forbid    → 本会话驳回全部自动压缩（无到期；全局改档会在 syncGlobalTier
   *               清覆盖时解除）。
   * 覆盖写进会话运行时状态（不动全局配置）——当前会话立即生效。
   */
  async function quietHandler(req, res) {
    try {
      if (req.method !== 'POST') {
        res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'POST only' }))
        return
      }
      const url = new URL(req.url ?? '/', 'http://localhost')
      const sid = url.searchParams.get('sessionId') ?? ''
      if (sid === '') {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'sessionId required' }))
        return
      }
      const mode = url.searchParams.get('mode') === 'forbid' ? 'forbid' : 'temporary'
      const state = stateOf(sid)
      const turn = currentTurnOf(state)
      // 武装基准以**点击的询问条所在回合**为准（v0.2.10）：中断回合不走
      // turn-stopping（dsh-agent-loop agent.ts 中止路径直接 rethrow），currentTurn
      // 停在死回合上——按 currentTurn+2 武装会让死回合吃掉一个名额，"三回合"
      // 只拦 2 个、条上倒数从 3 跳 1。base = max(currentTurn, 条回合+1)：
      //   正常完成点击（currentTurn=条回合+1）→ base=条回合+1，行为不变；
      //   中断回合点击（currentTurn=条回合）→ base=条回合+1，跳过死回合；
      //   迟到点击（新回合已在跑，currentTurn>条回合+1）→ base=currentTurn，不变。
      const barTurn = Number(url.searchParams.get('turn'))
      const base = Number.isFinite(barTurn) && barTurn > 0 ? Math.max(turn, barTurn + 1) : turn
      if (mode === 'temporary') {
        state.ov = { tier: 'temporary', expiresAtTurn: base + TEMP_TURNS - 1 }
      } else {
        state.ov = { tier: 'forbid' }
      }
      trace({ ev: 'quiet', sessionId: sid, mode, turn, base, expiresAtTurn: state.ov.expiresAtTurn ?? null })
      recordEvent(sid, {
        kind: 'blocked',
        phase: 'blocked',
        why: mode === 'forbid' ? 'forbid' : 'temporary',
        turn,
        occupancy: Number.isFinite(state.occ) ? state.occ : null,
        expiresAtTurn: state.ov.expiresAtTurn,
        ts: Date.now(),
      })
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify({ ok: true, mode, turn, expiresAtTurn: state.ov.expiresAtTurn ?? null }))
    } catch (error) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: String(error?.message ?? error) }))
    }
  }

  /**
   * POST clear-override?sessionId=：清除本会话的运行时档位覆盖（v0.2.9，仪表
   * 档位快切配套——覆盖生效中点击任意档位 = 写全局档 + 清覆盖，否则覆盖继续
   * 压着生效档，全局档没变时 syncGlobalTier 不清，点击"看不出效果"）。
   */
  async function clearOverrideHandler(req, res) {
    try {
      if (req.method !== 'POST') {
        res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'POST only' }))
        return
      }
      const url = new URL(req.url ?? '/', 'http://localhost')
      const sid = url.searchParams.get('sessionId') ?? ''
      if (sid === '') {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'sessionId required' }))
        return
      }
      const state = stateOf(sid)
      const had = state.ov !== undefined
      if (had) {
        state.ov = undefined
        state.refusedTurn = undefined
        state.allowOnceTurn = undefined
        state.repeatCount = undefined
        trace({ ev: 'override-clear', sessionId: sid, turn: currentTurnOf(state) })
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify({ ok: true, cleared: had }))
    } catch (error) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: String(error?.message ?? error) }))
    }
  }

  /**
   * POST compact-now?sessionId=：立即手动压缩（公开手动 API compactNow，
   * 不经过本插件拦截面）。agent 忙（runMaintenance throws）或压缩失败时，
   * 手动档回落"批准下一检查点"（queued: true，allowOnceTurn = 当前回合+1），
   * 下一次自动尝试在引擎自己的 step 边界执行——批准不静默丢弃；非手动档
   * 维持 busy 标记。成功后本回合放行后续自动尝试（allowOnce）。
   */
  async function compactNowHandler(req, res) {
    try {
      if (req.method !== 'POST') {
        res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'POST only' }))
        return
      }
      const url = new URL(req.url ?? '/', 'http://localhost')
      const sid = url.searchParams.get('sessionId') ?? ''
      if (sid === '') {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'sessionId required' }))
        return
      }
      const entry = sessionAgents.get(sid)
      const target = entry?.agent
      const engine = serviceFor(target)
      if (target === undefined || engine === undefined || typeof engine.compactNow !== 'function') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ ok: false, error: 'agent or engine unavailable' }))
        return
      }
      const state = stateOf(sid)
      // 提示条回合号（客户端点击时带上）：点的是哪一轮的条，就把这次手动压缩的批准/事件
      // 记在那一轮。不能用 currentTurn——回合结束后 turn-stopping 已把 currentTurn 推到
      // 下一轮，用它会把上一轮的压缩记成下一轮（下一轮灰条「已手动压缩上下文」、不再询问）。
      const nowTurn = currentTurnOf(state)
      const barTurn = Number(url.searchParams.get('turn'))
      const turn = Number.isFinite(barTurn) && barTurn > 0 ? barTurn : nowTurn
      try {
        const result = await engine.compactNow(target, AbortSignal.timeout(COMPACT_NOW_TIMEOUT_MS))
        state.allowOnceTurn = turn
        trace({ ev: 'compact-now', sessionId: sid, turn, ok: true, shadowed: result?.shadowedSeqs?.length ?? null })
        recordEvent(sid, { kind: 'compacted', phase: 'compacted', turn, ts: Date.now() })
        // 兜底触发：session/event 的 compaction/end 若没到（事件被过滤/顺序问题），
        // 这里补一次。scheduleWarmup 内部会取消前一次的 pending，不会双发。
        scheduleWarmup(target, 'compact-now')
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ ok: true, turn, shadowed: result?.shadowedSeqs?.length ?? null }))
      } catch (error) {
        const message = String(error?.message ?? error)
        const busy = error?.kind === 'busy' || message.includes('busy')
        // 忙碌/失败回落（v0.2.7）：手动档下不把批准静默丢弃——写"批准到下一
        // 回合"（allowOnceTurn 的 <= 语义），下一次压缩尝试在引擎自己的 step
        // 边界自动执行，批准必然物化成一次真压缩。仅手动档回落：forbid/
        // temporary 分支不查 allowOnceTurn，落了也不生效。queued 事件回写到
        // 原询问条所在的回合（lastEvent.turn），点的那条条原地翻"已批准"。
        let queued = false
        if (peekTier(state, configRef) === 'manual') {
          // 批准到「提问轮之后」且不早于当前轮：把引擎紧接着的自动尝试放行一次，
          // 但不会因为 currentTurn 已推进而多批准到再下一轮。
          state.allowOnceTurn = Math.max(nowTurn, turn + 1)
          queued = true
          const lastEvent = lastEvents.get(sid)
          recordEvent(sid, {
            kind: 'queued',
            phase: 'queued',
            turn: Number.isFinite(lastEvent?.turn) ? lastEvent.turn : turn,
            ts: Date.now(),
          })
          trace({ ev: 'compact-queued', sessionId: sid, turn, throughTurn: state.allowOnceTurn, busy })
        }
        trace({ ev: 'compact-now', sessionId: sid, turn, ok: false, busy, queued, err: message })
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ ok: false, busy, queued, error: message }))
      }
    } catch (error) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: String(error?.message ?? error) }))
    }
  }

  /** 读取 POST JSON body。Node IncomingMessage 可异步迭代；测试可直接给 req.body 字符串。 */
  async function readJsonBody(req, limit = 128 * 1024) {
    try {
      if (typeof req?.body === 'string') {
        if (req.body.trim() === '') return {}
        const parsed = JSON.parse(req.body)
        return parsed !== null && typeof parsed === 'object' ? parsed : {}
      }
      if (req?.body !== undefined && req.body !== null && typeof req.body === 'object') return req.body
      if (req === null || req === undefined || typeof req[Symbol.asyncIterator] !== 'function') return {}
      let raw = ''
      let bytes = 0
      for await (const chunk of req) {
        const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
        bytes += Buffer.byteLength(text)
        if (bytes > limit) throw new Error('request body too large')
        raw += text
      }
      if (raw.trim() === '') return {}
      const parsed = JSON.parse(raw)
      return parsed !== null && typeof parsed === 'object' ? parsed : {}
    } catch (error) {
      if (String(error?.message ?? '').includes('too large')) throw error
      return {}
    }
  }

  /**
   * POST guide/begin?sessionId=&turn=：点击提示条「立即压缩」后进入引导态
   * （不立刻压缩）。提示条显示引导文案 + 只留「取消」；客户端接管输入框。
   * 不改写 lastEvents——取消时清掉 state.guide，提示条就恢复成原来那条。
   */
  async function guideBeginHandler(req, res) {
    try {
      if (req.method !== 'POST') {
        res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'POST only' }))
        return
      }
      const url = new URL(req.url ?? '/', 'http://localhost')
      const sid = url.searchParams.get('sessionId') ?? ''
      if (sid === '') {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'sessionId required' }))
        return
      }
      const state = stateOf(sid)
      if (state.profileConflict === true || effBoolOf(state, configRef, 'guidedCompaction') !== true) {
        clearGuideStateOf(state)
        trace({ ev: 'guide-disabled', sessionId: sid, route: 'begin' })
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ ok: false, disabled: true, error: 'disabled' }))
        return
      }
      const barTurn = Number(url.searchParams.get('turn'))
      const guideTurn = Number.isFinite(barTurn) && barTurn > 0 ? barTurn : currentTurnOf(state)
      state.guide = { active: true, turn: guideTurn, at: Date.now(), committing: false }
      trace({ ev: 'guide-begin', sessionId: sid, turn: guideTurn })
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify({ ok: true, guide: { active: true, turn: guideTurn } }))
    } catch (error) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: String(error?.message ?? error) }))
    }
  }

  /** POST guide/cancel?sessionId=：退出引导态（不压缩），提示条恢复原样。 */
  async function guideCancelHandler(req, res) {
    try {
      if (req.method !== 'POST') {
        res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'POST only' }))
        return
      }
      const url = new URL(req.url ?? '/', 'http://localhost')
      const sid = url.searchParams.get('sessionId') ?? ''
      if (sid === '') {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'sessionId required' }))
        return
      }
      const state = stateOf(sid)
      const had = state.guide?.active === true
      const wasEnabled = state.profileConflict !== true && effBoolOf(state, configRef, 'guidedCompaction') === true
      // 关闭态下也允许清理（幂等），但不暴露引导能力。
      clearGuideStateOf(state)
      trace({ ev: 'guide-cancel', sessionId: sid, turn: currentTurnOf(state), had, ...(wasEnabled ? {} : { disabled: true }) })
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify({ ok: true, cancelled: had, ...(wasEnabled ? {} : { disabled: true }) }))
    } catch (error) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: String(error?.message ?? error) }))
    }
  }

  /**
   * POST guide/commit?sessionId=  body { intent }：用户按发送键后，把输入框里的保留意图
   * 作为额外压缩提示词记到本会话，随即走手动压缩（compactNow）。摘要由 patchEngine 的
   * engine.summarize 包装追加「用户意图 + 自动保留最近 N 轮」提示块。
   * 成功 → 清意图、清引导态；忙碌/失败且为 manual 档 → 同 compact-now 回落批准下一检查点
   * （保留意图等下一次摘要消费）；其它失败 → 清意图但保持引导态让用户可重试或取消。
   */
  async function guideCommitHandler(req, res) {
    try {
      if (req.method !== 'POST') {
        res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'POST only' }))
        return
      }
      const url = new URL(req.url ?? '/', 'http://localhost')
      const sid = url.searchParams.get('sessionId') ?? ''
      if (sid === '') {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'sessionId required' }))
        return
      }
      const state = stateOf(sid)
      if (state.profileConflict === true || effBoolOf(state, configRef, 'guidedCompaction') !== true) {
        clearGuideStateOf(state)
        trace({ ev: 'guide-commit-reject', sessionId: sid, reason: 'disabled' })
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ ok: false, disabled: true, busy: false, queued: false, duplicate: false, error: 'disabled' }))
        return
      }
      const body = await readJsonBody(req)
      const intent = typeof body?.intent === 'string' ? body.intent.trim() : ''
      const guide = state.guide?.active === true ? state.guide : undefined
      // 一次引导只接受一次提交：没有引导态（已提交/已取消）或上一次提交还在跑 → 拒绝。
      // 客户端按下发送键即交还控制权；这里挡住另一窗口/旧页面的重复提交，避免同时跑两次压缩。
      if (guide === undefined || guide.committing === true) {
        trace({ ev: 'guide-commit-reject', sessionId: sid, reason: guide === undefined ? 'not-active' : 'already-committing' })
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({
          ok: false,
          busy: guide !== undefined,
          queued: false,
          duplicate: true,
          error: guide === undefined ? 'guide is not active' : 'compaction already in progress',
        }))
        return
      }
      guide.committing = true
      const nowTurn = currentTurnOf(state)
      // 压缩记在「点立即压缩那一轮」= guide.turn（提示条回合）头上；不能用 currentTurn（回合
      // 结束后 turn-stopping 已把它推进到下一轮，会把上一轮的压缩算成下一轮完成的）。
      const turn = Number.isFinite(guide.turn) && guide.turn > 0 ? guide.turn : nowTurn
      const entry = sessionAgents.get(sid)
      const target = entry?.agent
      const engine = serviceFor(target)
      if (target === undefined || engine === undefined || typeof engine.compactNow !== 'function') {
        state.guide = undefined
        state.guideIntent = undefined
        trace({ ev: 'guide-commit', sessionId: sid, ok: false, reason: 'agent or engine unavailable' })
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ ok: false, error: 'agent or engine unavailable' }))
        return
      }
      if (intent !== '') state.guideIntent = { text: intent, at: Date.now(), turn }
      else state.guideIntent = undefined
      trace({ ev: 'guide-commit', sessionId: sid, turn, barTurn: guide.turn, nowTurn, intentChars: intent.length })
      try {
        const result = await engine.compactNow(target, AbortSignal.timeout(COMPACT_NOW_TIMEOUT_MS))
        state.allowOnceTurn = turn
        state.guideIntent = undefined
        state.guide = undefined
        trace({ ev: 'compact-now', sessionId: sid, turn, ok: true, shadowed: result?.shadowedSeqs?.length ?? null, guided: true })
        recordEvent(sid, { kind: 'compacted', phase: 'compacted', turn, ts: Date.now() })
        scheduleWarmup(target, 'compact-now')
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ ok: true, turn, shadowed: result?.shadowedSeqs?.length ?? null }))
      } catch (error) {
        const message = String(error?.message ?? error)
        const busy = error?.kind === 'busy' || message.includes('busy')
        let queued = false
        if (peekTier(state, configRef) === 'manual') {
          state.allowOnceTurn = Math.max(nowTurn, turn + 1)
          queued = true
          state.guide = undefined
          const lastEvent = lastEvents.get(sid)
          recordEvent(sid, {
            kind: 'queued',
            phase: 'queued',
            turn: Number.isFinite(lastEvent?.turn) ? lastEvent.turn : turn,
            ts: Date.now(),
          })
          trace({ ev: 'compact-queued', sessionId: sid, turn, throughTurn: state.allowOnceTurn, busy })
        } else {
          // 失败且不回落：结束引导态（客户端已交还输入框），提示条回到原询问条，可重新点「立即压缩」。
          state.guideIntent = undefined
          state.guide = undefined
        }
        trace({ ev: 'compact-now', sessionId: sid, turn, ok: false, busy, queued, err: message, guided: true })
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ ok: false, busy, queued, error: message }))
      }
    } catch (error) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: String(error?.message ?? error) }))
    }
  }

  return { guarded, stateHandler, allowHandler, compactNowHandler, guideBeginHandler, guideCancelHandler, guideCommitHandler, refuseHandler, quietHandler, clearOverrideHandler }
}
