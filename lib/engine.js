import { EXA_BRIDGE, LINK_RELEASE_OCCUPANCY, SWITCH_OCCUPANCY, TAKEOVER_ARMED_PREEMPT_MARGIN, TAKEOVER_PREEMPT_MARGIN, clearGuideStateOf, subagentExemptOn } from './config.js'
import { configRef, currentTurnOf, effBoolOf, justRecovered, noteAgent, recordEvent, resumeSummaries, retirePromptEvent, safeSessionId, sessionStates, sessionTier, stateOf, syncGlobalTier, takeTruncationFinish, takeoverSummaries } from './state.js'
import { augmentSummaryInput, buildGuideBlock, summarizeTakeover, summarizeWithTail } from './prompts.js'
import { occupancyOf, pressureSnapshot } from './usage.js'
import { trace } from './trace.js'
import { runOverflowTakeover } from './overflow.js'
import { isSubagentSession } from './subagent-registry.js'

/**
 * 引擎包装防叠加标记（Bug D）。Symbol.for 跨模块实例共享：插件热重载后新模块的
 * WeakSet 是空的，同一引擎实例会被再包一层 → 一次溢出事件被判定 N 次。标记上存
 * 引擎的「真原始方法」，重包时从标记取原始而非旧包装，保证包装层永远只有一层。
 */
const ENGINE_PATCH_MARK = Symbol.for('dsh-refuse-compaction:engine-patch')

/* -------------------------------------------------------------------------- */
/* 决策（纯函数读运行时状态；绝不抛错——D3 异常一律放行）                          */
/* -------------------------------------------------------------------------- */

function decideManual(state, currentTurn, occupancy) {
  // allowOnceTurn 是"批准到第 X 回合"（<=，v0.2.7）：compact-now 成功写当前
  // 回合；忙碌/失败回落写下一回合（同时覆盖正在跑的回合的剩余尝试）。
  if (Number.isFinite(state.allowOnceTurn) && currentTurn <= state.allowOnceTurn) {
    return { action: 'allow', why: 'allow-once' }
  }
  const asked = state.refusedTurn === currentTurn
  if (!asked) state.refusedTurn = currentTurn
  // 拦截计数（提示条"本回合已拦 N 次"）：ask 计 1，manual-repeat 递增；
  // 回合锚点就是 refusedTurn，state.json 按其匹配供给，新回合自动归 1。
  if (asked) state.repeatCount = (Number.isFinite(state.repeatCount) ? state.repeatCount : 1) + 1
  else state.repeatCount = 1
  return { action: 'block', why: asked ? 'manual-repeat' : 'manual-ask', turn: currentTurn, occupancy }
}

/**
 * 一次自动压缩尝试的决策。返回 { action:'allow'|'block', why?, ... }，绝不抛错。
 * 顺序：溢出特判（D2）→ 联动分支（仅 pressure）→ 档位状态机。
 */
async function decide(ctx, config, agent, trigger, header) {
  let sid = ''
  try {
    const session = agent?.session
    sid = String(session?.id ?? '')
    syncGlobalTier(config)
    const state = stateOf(sid)
    // 门控回退（最前，先于任何拦截/接管判定）：
    // - 多配置冲突 → 本会话压缩控制全部停用，回退 DSH 原生；
    // - 子代理豁免开且该会话是子代理 → 引擎自动压缩治理（档位/溢出/接管）全部交给原生。
    // 直接放行且不产生拦截事件/提示条状态残留。
    if (state.profileConflict === true) return { action: 'allow' }
    if (subagentExemptOn(config) && isSubagentSession(sid)) return { action: 'allow' }
    const currentTurn = currentTurnOf(state)

    // 溢出恢复（provider 已确认真实超限）：只被「禁止」档拦截（spareOverflow 可
    // 放行兜底）；联动分支无论何档都不拦溢出（D2）。
    if (trigger === 'context-overflow') {
      const eff = sessionTier(state, config, sid)
      if (eff === 'forbid' && effBoolOf(state, config, 'spareOverflow') !== true) {
        return { action: 'block', why: 'forbid-overflow', tier: eff }
      }
      // 溢出恢复被放行（默认全部档位 / 禁止档开了 spareOverflow）：此前压力路径留下的
      // 「已拦截自动压缩」询问条已不再成立，必须退役，否则压缩落地后旧条和旧占用率还会赖在回合尾。
      retirePromptEvent(sid, 'overflow-allow')
      // 溢出接管（默认关闭）：开启时不直接放行原生，改走「拆最近轮 → 压旧史 → 拼回」
      // （方案 §3）；可行性全灭时的回落语义由包装器按档位处理（forbid → 拦截，其余 → 原生）。
      if (effBoolOf(state, config, 'overflowTakeover') === true) {
        return { action: 'takeover', tier: eff }
      }
      return { action: 'allow' }
    }

    // 联动分支（仅 'pressure'，含模型切换压力）：exa-distill 有待落盘摘要 →
    // 拦住压力压缩，等精简落盘（hasPending 变 false 后同一步的下次检查自然放行）。
    // 占用未知（新会话空探查）→ 引擎自己也会 no-op，静默放行不记事件（v0.2.11）。
    if (trigger === 'pressure') {
      const bridge = globalThis[EXA_BRIDGE]
      let hold = false
      let pending = false
      try {
        hold = bridge?.holdCompactionEnabled?.(session) === true
        pending = bridge?.hasPending?.(session) === true
      } catch {
        hold = false
      }
      if (hold && pending) {
        const linkOcc = await occupancyOf(ctx, session, header)
        if (linkOcc !== null && Number.isFinite(linkOcc)) {
          state.occ = linkOcc
          state.occAt = Date.now()
        }
        if (linkOcc === null) {
          // 空探查不是压缩尝试（引擎无 header/无测量时必然 no-op）——静默放行
        } else if (linkOcc >= LINK_RELEASE_OCCUPANCY) {
          trace({ ev: 'link-release', sessionId: sid || null, turn: currentTurn, occupancy: linkOcc })
          recordEvent(sid, { kind: 'link-release', phase: 'released', turn: currentTurn, occupancy: linkOcc, ts: Date.now() })
          // 安全阀放行：落入下方档位状态机继续决策
        } else {
          return { action: 'block', why: 'link-hold', occupancy: linkOcc }
        }
      }
    }

    const eff = sessionTier(state, config, sid)
    const takeoverOn = effBoolOf(state, config, 'overflowTakeover') === true
    // overflowTakeover 开启时 off 档也要在「即将超窗」的 pressure 检查里分到主动接管机会；
    // 若没超窗，下方 switch 的 default 仍 allow，与原先一致。
    if (eff === 'off' && !(trigger === 'pressure' && takeoverOn)) return { action: 'allow' }

    // DSH 0.4 的输出截断恢复：响应在"被裁低的输出上限"处 max-tokens 截断后，引擎会在
    // 重新发送前调用 compactIfNeeded('context-overflow')。它不是 provider 已确认的溢出，
    // 因此不走溢出放行/溢出接管/提前接管，也不受 spareOverflow 影响——只按当前档位
    // 状态机治理（manual 询问、forbid/temporary 拦、off 放行）；原生调用本身不看压力阈值，
    // 所以截断路径也不走下面的压力门。
    const truncation = trigger === 'truncation'

    // 压力路径统一门（v0.2.11）：占用率未知或低于压缩点 → 不是"压缩尝试"，
    // 放行让引擎自己决定（compactIfNeeded 无 header 直接返回 null；
    // compactPressure 内 measurement < threshold 短路——都与无插件时行为一致）。
    // 真机实锤（0.2.10 trace ×3）：新会话首个 pre-step 时 requestHeader() 还没
    // 建立 → snapshot null，旧逻辑把空探查当尝试拦下，手动档在每个新对话第一轮
    // 弹假询问条。引擎 pre-step 每步都会调包装，此门同时避免低压力回合被反复询问。
    const snap = await pressureSnapshot(ctx, session, header)
    if (snap === null && !truncation) return { action: 'allow', why: 'occupancy-unknown' }
    let occ = null
    if (snap !== null) {
      occ = snap.occupancy
      state.occ = occ
      state.occAt = snap.sampledAt ?? Date.now()
    }
    if (!truncation) {
      if (snap.totalTokens < snap.compactionPoint) {
        return { action: 'allow', why: 'below-compaction-point' }
      }

      // 溢出预防（0.4.8）：下一次请求已经装不下窗口时，等 provider 400 再接管就晚了——
      // Basalt 处理超长失败请求时会把前缀 KV 从 19 万掉到只剩系统头的 ~2.7 万，摘要
      // 再怎么对齐也只能命中一点点。故在 pressure 路径、摘要窗口装不下之前先做接管，
      // 此时上一请求的 KV 还在。仅 overflowTakeover 开启且溢出恢复本就放行的档位
      // 生效（forbid + !spareOverflow 仍走原拦截）。
      // 特殊压缩高占用失败后的一次性武装：下一个压力检查用更宽余量尝试接管。
      // 只在本次 pressure 判定消费一次；是否真正接管仍由下方档位约束与可行性判定决定。
      const armed = trigger === 'pressure' && state.takeoverArmed !== undefined && state.takeoverArmed !== null
      const margin = armed ? TAKEOVER_ARMED_PREEMPT_MARGIN : TAKEOVER_PREEMPT_MARGIN
      if (armed) {
        state.takeoverArmed = undefined
        trace({
          ev: 'takeover-arm-check',
          sessionId: sid || null,
          turn: currentTurn,
          totalTokens: snap.totalTokens,
          contextWindow: snap.contextWindow,
          preemptMargin: margin,
          sampledAt: snap.sampledAt,
        })
      }
      if (trigger === 'pressure' && takeoverOn && snap.totalTokens + margin >= snap.contextWindow) {
        if (!(eff === 'forbid' && effBoolOf(state, config, 'spareOverflow') !== true)) {
          retirePromptEvent(sid, 'pre-overflow-takeover', snap)
          return {
            action: 'takeover', tier: eff, why: 'pre-overflow', armed,
            preemptMargin: margin, totalTokens: snap.totalTokens, contextWindow: snap.contextWindow,
          }
        }
      }
    }

    switch (eff) {
      case 'forbid':
        return { action: 'block', why: 'forbid', tier: eff }
      case 'temporary': {
        if (occ >= SWITCH_OCCUPANCY) {
          state.ov = { tier: 'manual' }
          trace({ ev: 'tier-switch', sessionId: sid || null, from: 'temporary', to: 'manual', turn: currentTurn, occupancy: occ })
          recordEvent(sid, { kind: 'tier-switch', phase: 'blocked', to: 'manual', turn: currentTurn, occupancy: occ, ts: Date.now() })
          return decideManual(state, currentTurn, occ)
        }
        return { action: 'block', why: 'temporary', occupancy: occ, expiresAtTurn: state.ov?.expiresAtTurn, tier: eff }
      }
      case 'manual':
        return decideManual(state, currentTurn, occ)
      default:
        return { action: 'allow' }
    }
  } catch (error) {
    // D3：拦截器异常一律放行 + 追踪——压缩是最后的安全阀
    try {
      trace({ ev: 'decide-error', sessionId: sid || null, trigger, err: error?.message ?? String(error), fallback: 'allow' })
    } catch {
      // 追踪失败也放行
    }
    return { action: 'allow' }
  }
}

/* -------------------------------------------------------------------------- */
/* 引擎包装（唯一且最小的接缝动作）                                              */
/* -------------------------------------------------------------------------- */

/** 记录一次拦截：trace + 提示条事件（manual-repeat 静默，不重复亮条）。 */
function noteBlock(agent, decision, via) {
  const sid = String(agent?.session?.id ?? '')
  const state = stateOf(sid)
  const turn = currentTurnOf(state)
  trace({
    ev: 'compaction-blocked',
    sessionId: sid || null,
    turn,
    trigger: via === 'compactPressure' ? 'pressure(model-switch)' : decision.trigger,
    via,
    why: decision.why ?? null,
    occupancy: decision.occupancy ?? null,
    sampledAt: Number.isFinite(state.occAt) ? state.occAt : null,
    expiresAtTurn: decision.expiresAtTurn ?? null,
  })
  if (decision.why !== 'manual-repeat') {
    recordEvent(sid, {
      kind: 'blocked',
      phase: decision.why === 'manual-ask' ? 'ask' : 'blocked',
      turn,
      why: decision.why,
      occupancy: decision.occupancy,
      expiresAtTurn: decision.expiresAtTurn,
      ts: Date.now(),
    })
  }
}

/**
 * 实例属性赋值影子原型方法：`this.compactIfNeeded(...)` 与
 * `engine.compactIfNeeded(...)` 均命中包装。手动 compactNow 结构性不碰。
 * 每个 preset 作用域的引擎实例只包装一次（WeakSet 去重）。
 */
export function patchEngine(ctx, config, engine, resolveEngine) {
  const originalIfNeeded = engine.compactIfNeeded
  if (typeof originalIfNeeded !== 'function') return false
  // 防叠加（Bug D）：插件热重载后新模块实例会再包同一引擎（模块级 WeakSet 失效）。
  // ENGINE_PATCH_MARK（跨模块共享 Symbol）上存引擎的「真原始方法」，重包时从标记
  // 取原始而非旧包装——包装层永远只有一层，一次溢出事件只判定一次。
  const mark = engine[ENGINE_PATCH_MARK]
  const hasMark = mark !== undefined && mark !== null
  const baseIfNeeded = hasMark && typeof mark.compactIfNeeded === 'function' ? mark.compactIfNeeded : originalIfNeeded
  const rawPressure = typeof engine.compactPressure === 'function' ? engine.compactPressure : undefined
  const basePressure = hasMark && typeof mark.compactPressure === 'function' ? mark.compactPressure : rawPressure
  const rawSummarize = typeof engine.summarize === 'function' ? engine.summarize : undefined
  engine.compactIfNeeded = async function (agent, trigger, signal) {
    noteAgent(agent)
    // 特殊压缩正在执行（含等待审批）：不要在同一会话上并发再启动自动压力压缩。
    const runningSid = safeSessionId(agent)
    const runningState = runningSid === '' ? undefined : stateOf(runningSid)
    if (trigger === 'pressure' && runningState?.selfCompaction?.inFlight !== undefined) {
      trace({ ev: 'compaction-defer', sessionId: safeSessionId(agent) || null, trigger, why: 'self-compaction-in-flight' })
      return null
    }
    // 自动恢复刚压缩过这一轮：引擎不需要再压一次（否则会把刚保留的最新一轮也压掉）
    if (justRecovered(agent)) {
      trace({ ev: 'resume-hold', sessionId: safeSessionId(agent) || null, via: 'compactIfNeeded', trigger })
      return null
    }
    // DSH 0.4：max-tokens 截断后的恢复压缩也以 'context-overflow' 进来。最近一次响应
    // finish 若是"被裁低输出上限的 max-tokens"，归类为 truncation（截断），不与真实溢出混淆。
    const truncation = trigger === 'context-overflow' && takeTruncationFinish(agent)
    const effectiveTrigger = truncation ? 'truncation' : trigger
    if (truncation) trace({ ev: 'truncation-recovery', sessionId: safeSessionId(agent) || null })
    const decision = await decide(ctx, config, agent, effectiveTrigger, undefined)
    if (decision.action === 'block') {
      noteBlock(agent, { ...decision, trigger: effectiveTrigger }, 'compactIfNeeded')
      return null // 拦截 = null，调用方视作"无需压缩"，零状态残留
    }
    if (decision.action === 'takeover') {
      // 溢出接管：拆最近轮出压缩目标 → 压旧史 → 最近轮原样拼回（方案 §3）。
      // runOverflowTakeover 优先用包装闭包 engine（summarize 包装就在它身上），仅当它
      // 无 compactRegion 时才经 resolveEngine(agent) 兜底（0.4.6：serviceFor 对象身份
      // 不稳定，详见函数内注释）。
      const outcome = await runOverflowTakeover(ctx, resolveEngine, engine, agent, signal, decision)
      if (outcome.kind === 'done') return outcome.result
      if (outcome.kind === 'blocked') {
        noteBlock(agent, { ...decision, why: outcome.why, trigger: effectiveTrigger }, 'compactIfNeeded')
        return null // 拦截 = null，调用方视作"无需压缩"，零状态残留
      }
      return baseIfNeeded.call(this, agent, trigger, signal)
    }
    return baseIfNeeded.call(this, agent, trigger, signal)
  }
  // 模型切换直调 compactPressure（basic 实现私有方法，feature-detect）。
  // compactIfNeeded('pressure') 内部也走这里 → 决策幂等，无副作用。
  if (typeof engine.compactPressure === 'function') {
    const originalPressure = basePressure
    engine.compactPressure = async function (agent, header, signal, requireBelowThreshold) {
      noteAgent(agent)
      const runningSid = safeSessionId(agent)
      const runningState = runningSid === '' ? undefined : stateOf(runningSid)
      if (runningState?.selfCompaction?.inFlight !== undefined) {
        trace({ ev: 'compaction-defer', sessionId: safeSessionId(agent) || null, trigger: 'pressure', via: 'compactPressure', why: 'self-compaction-in-flight' })
        return null
      }
      if (justRecovered(agent)) {
        trace({ ev: 'resume-hold', sessionId: safeSessionId(agent) || null, via: 'compactPressure' })
        return null
      }
      const decision = await decide(ctx, config, agent, 'pressure', header)
      if (decision.action === 'block') {
        noteBlock(agent, { ...decision, trigger: 'pressure' }, 'compactPressure')
        return null
      }
      return originalPressure.call(this, agent, header, signal, requireBelowThreshold)
    }
  }
  // 摘要包装：只在「本插件发起的恢复压缩」期间接管（resumeSummaries 有值），
  // 其余路径（手动 /compact、引擎自己的压力/溢出压缩）原样委托。
  if (typeof engine.summarize === 'function') {
    const originalSummarize = hasMark && typeof mark.summarize === 'function' ? mark.summarize : rawSummarize
    engine.summarize = async function (input, agent, signal) {
      const sid = safeSessionId(agent)
      // 溢出接管摘要旁路（Bug C）：runOverflowTakeover 在 compactRegion 前 set 本标记——
      // 按摘要路由 + 与会话请求头一致的 reasoningEffort 直接走 ctx.llm.stream
      //（原生 summarizeWithLlm 的 options 没有 reasoningEffort，本地引擎缺省会
      // 注入不同的首行 system，前缀缓存整段失效）。不带尾部、不注入引导块。
      const takeover = sid !== '' ? takeoverSummaries.get(sid) : takeoverSummaries.get(engine)
      if (takeover !== undefined && typeof ctx?.llm?.stream === 'function') {
        const result = await summarizeTakeover(ctx, agent, input, takeover, signal)
        takeover.used = true // 诊断：本地摘要实际跑过（窗口结束后由 overflow-takeover trace/last 读取）
        trace({ ev: 'takeover-summary', sessionId: sid || null, provider: takeover.provider, model: takeover.model, maxTokens: takeover.maxTokens, reasoningEffort: takeover.reasoningEffort ?? null })
        return result
      }
      if (takeover !== undefined) trace({ ev: 'takeover-summary-fallback', reason: 'llm-stream-unavailable', sessionId: sid || null })
      // 可引导压缩：任何走引擎摘要的路径（自动压力/模型切换/溢出/manual compactNow）
      // 都经过这里。把「用户保留意图 + 自动保留最近 N 轮」作为额外一条 user 消息
      // 追加在原有默认压缩指令之前（host 把默认指令追加在最后），不改原 input 对象。
      const state = sid === '' ? undefined : sessionStates.get(sid)
      // 压缩控制族读会话有效配置；门控回退：
      // - profileConflict → 本会话压缩控制全部停用，不注入 guided；
      // - 子代理豁免开且本会话是子代理 → 摘要不做意图注入（自动压缩交还原生）。
      //   例外：guideIntent.from==='subagent-tool' 是父侧 compact_subagent/排队意图的显式功能，
      //   按 Q3 不受子代理豁免影响，仍按意图注入；冲突仍按全部停用处理。
      const parentIntent = state?.guideIntent?.from === 'subagent-tool'
      const exempt = subagentExemptOn(configRef) && isSubagentSession(sid)
      // 子代理豁免开时该会话不参与 profiles：即便残留旧冲突快照也不压住父侧显式意图。
      const conflict = !exempt && state?.profileConflict === true
      const guided = !conflict && (parentIntent || (!exempt && effBoolOf(state, configRef, 'guidedCompaction') === true))
      // 关闭时：清掉残留的引导态/意图，不做任何提示注入（回到 DSH 原生摘要委托）。
      if (!guided && state !== undefined) clearGuideStateOf(state)
      // 最近 N 轮参考只从「本次真正会被压进摘要的区间」= input.messages 里取（不再看 session.surface）。
      const guide = guided ? buildGuideBlock(state, input?.messages, configRef) : null
      const intentChars = guided && typeof state?.guideIntent?.text === 'string' ? state.guideIntent.text.length : 0
      const settleGuide = (path) => {
        if (guide === null) return
        if (guide.hasIntent === true && state !== undefined) state.guideIntent = undefined
        trace({ ev: 'guide-summary-inject', sessionId: sid || null, path, rounds: guide.rounds, intentChars })
      }
      const pending = sid !== '' ? resumeSummaries.get(sid) : resumeSummaries.get(engine)
      if (pending !== undefined && typeof ctx?.llm?.stream === 'function') {
        const result = await summarizeWithTail(ctx, agent, input, pending, signal, guide === null ? undefined : guide.text)
        settleGuide('resume')
        return result
      }
      // 没有旁路通道时退回引擎自带摘要：压缩必须能落地，尾巴看不看得到是次要的。
      if (pending !== undefined) {
        trace({ ev: 'resume-summary-fallback', reason: 'llm-stream-unavailable' })
      }
      const callInput = guide === null ? input : augmentSummaryInput(input, guide.text)
      const result = await originalSummarize.call(this, callInput, agent, signal)
      settleGuide('default')
      return result
    }
  }
  // 首次包装：把真原始方法写入全局标记（热重载重包时从此取，防叠加）。
  if (!hasMark) {
    try {
      engine[ENGINE_PATCH_MARK] = {
        compactIfNeeded: originalIfNeeded,
        ...(rawPressure === undefined ? {} : { compactPressure: rawPressure }),
        ...(rawSummarize === undefined ? {} : { summarize: rawSummarize }),
      }
    } catch { /* 标记写不上（冻结对象等）不阻断：同模块内 WeakSet 仍防重 */ }
  }
  return true
}
