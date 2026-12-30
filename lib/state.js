import { globalTierOf, matchProfiles, readValue, TEMP_TURNS } from './config.js'
import { trace } from './trace.js'

/**
 * 溢出接管摘要旁路：键 → {provider, model, maxTokens, reasoningEffort, used}；compactRegion 前 set、finally delete。
 * 键按会话 sid（0.4.6 实测：agentPresets.serviceFor 可能每次调用返回不同的 engine 对象，
 * 对象键在 set/get 两侧静默失配 → 旁路落空走了原生摘要）；sid 不可用时回退 engine 对象键。
 * `used` 由摘要包装置位——「本地摘要实际跑过」的诊断标记。
 */
const takeoverSummaries = new Map()

/* -------------------------------------------------------------------------- */
/* 会话运行时状态（全部内存 per-session，重启即还原，零会话日志写入）             */
/* -------------------------------------------------------------------------- */

/** sid → { currentTurn, ov:{tier,expiresAtTurn?}, tempDone, refusedTurn, allowOnceTurn, occ, occAt,
 *  resume:{attempts,turn,compress,at}, resumeJustCompactedTurn,
 *  selfCompaction:{ inFlight?:{phase,startedAt,turn,callId?}, last?:{outcome,cause,phase,elapsedMs,compactionId,...} },
 *  takeoverArmed:{at,turn,cause,sampledAt,...}|undefined（特殊压缩高占用失败后的一次性放宽余量）,
 *  overflowTakeoverInFlight:{startedAt,turn}|undefined,
 *  overflowTakeover:{at,tier,keepRounds,start,end,rangeTokens,keptTokens,summaryEstimate,elapsedMs}|{outcome,...}（只留最后一条）,
 *  profile:{name,models,settings}|null（多配置命中快照；未命中/冲突=null）, profileConflict:boolean, profileResolvedAt:number } */
const sessionStates = new Map()
/** sid → { agent, session, at }：compact-now 按钮按 sessionId 找 Agent。 */
const sessionAgents = new Map()
/** agent → 最近一次响应流的 finish reason（识别 DSH 0.4 的 max-tokens 截断恢复）。 */
const lastFinishReasons = new WeakMap()
/** sid → 最近一条拦截/动作事件（提示条与 state.json 的数据源）。 */
const lastEvents = new Map()
/** 全局档变化检测（改档 = 清全部会话覆盖；undefined = 尚未见过）。 */
let lastGlobalTier

function stateOf(sid) {
  let state = sessionStates.get(sid)
  if (state === undefined) {
    state = {}
    sessionStates.set(sid, state)
  }
  return state
}

function currentTurnOf(state) {
  return Number.isFinite(state?.currentTurn) && state.currentTurn > 0 ? state.currentTurn : 1
}

/** 设置页改档（volatile 单元格现读发现变化）= 写全局默认 + 清除全部会话覆盖。 */
function syncGlobalTier(config) {
  const tier = globalTierOf(config)
  if (lastGlobalTier === undefined) {
    lastGlobalTier = tier
    return
  }
  if (tier !== lastGlobalTier) {
    // 全局改档 = 清全部会话级运行时覆盖；但多配置快照必须保留——会话内不重解析，
    // 配置改动/全局改档只影响新对话或重载（否则旧会话会按新配置重新匹配）。
    const snapshots = new Map()
    for (const [sid, state] of sessionStates) {
      if (state === undefined || state === null) continue
      if (state.profile === undefined && state.profileConflict === undefined && state.profileResolvedAt === undefined) continue
      snapshots.set(sid, {
        ...(state.profile === undefined ? {} : { profile: state.profile }),
        ...(state.profileConflict === undefined ? {} : { profileConflict: state.profileConflict }),
        ...(state.profileResolvedAt === undefined ? {} : { profileResolvedAt: state.profileResolvedAt }),
      })
    }
    sessionStates.clear()
    for (const [sid, kept] of snapshots) sessionStates.set(sid, kept)
    trace({ ev: 'global-tier-change', from: lastGlobalTier, to: tier })
    lastGlobalTier = tier
  }
}

/**
 * 取 profile 快照里已填的某字段原值；未填（含 null）→ undefined。
 * profiles 可覆盖除 profiles 自身、subagentExempt 与三个已废弃 *Models 外的全部 volatile 键；
 * 未填字段一律回退全局配置。
 */
function profileSettingOf(state, key) {
  const settings = state?.profile?.settings
  if (settings === null || typeof settings !== 'object') return undefined
  if (!Object.prototype.hasOwnProperty.call(settings, key)) return undefined
  const value = readValue(settings[key])
  return value === null ? undefined : value
}

/**
 * 会话有效档位基（不含运行时覆盖）：state.profile.settings 已填 tier 则用之，否则全局档位。
 * 运行时覆盖 state.ov 的优先级仍在 sessionTier/peekTier 里更高。
 */
function effTierOf(state, config) {
  const own = profileSettingOf(state, 'tier')
  if (own !== undefined) return globalTierOf({ tier: own })
  return globalTierOf(config)
}

/** 会话有效布尔配置：profile 已填则优先，否则全局 readValue（调用方按该字段默认语义比较）。 */
function effBoolOf(state, config, key) {
  const own = profileSettingOf(state, key)
  if (own !== undefined) return own
  return readValue(config?.[key])
}

/** 会话有效数值配置：profile 已填则优先，否则全局 readValue；非法/缺省 → undefined。 */
function effNumberOf(state, config, key) {
  const own = profileSettingOf(state, key)
  const raw = own !== undefined ? own : readValue(config?.[key])
  const value = Number(raw)
  return Number.isFinite(value) ? value : undefined
}

/** 会话有效原始值（profile 已填优先，否则全局 readValue）：字符串等非布尔/数值键用。 */
function effValueOf(state, config, key) {
  const own = profileSettingOf(state, key)
  if (own !== undefined) return own
  return readValue(config?.[key])
}

/**
 * 解析并快照该会话命中的多配置：命中 1 个 → profile 快照 + conflict=false；
 * 命中多个 → profile=null + conflict=true；命中 0 个 → profile=null + conflict=false（回退全局）。
 * 本函数不判断「是否已解析」——调用方只在约定的解析时机调用，会话内不重解析。
 */
function resolveProfileForSession(state, profiles, provider, model) {
  if (state === null || state === undefined || typeof state !== 'object') {
    return { profile: null, conflict: false, hits: [] }
  }
  const { hits, conflict } = matchProfiles(profiles, provider, model)
  const hit = !conflict && hits.length === 1 ? hits[0] : null
  state.profile = hit === null ? null : {
    name: hit.name,
    models: [...hit.models],
    settings: { ...hit.settings },
  }
  state.profileConflict = conflict
  state.profileResolvedAt = Date.now()
  return { profile: state.profile, conflict, hits }
}

/**
 * 临时档武装：本会话尚无运行时覆盖 → 从当前回合起拦 TEMP_TURNS 个回合
 * （武装当回合算第一回合）。在 pre-step 与 decide 双入口调用，正常路径由
 * pre-step 武装（会话在对话就会命中正确的回合），decide 兜底覆盖选择发生在
 * 同一步内 basic 监听器之后的边缘时序。quiet 按钮也走同一形态的会话覆盖。
 */
function ensureTempWindow(state, sid) {
  if (state.ov !== undefined) return
  const turn = currentTurnOf(state)
  state.ov = { tier: 'temporary', expiresAtTurn: turn + TEMP_TURNS - 1 }
  trace({ ev: 'tier-armed', sessionId: sid, turn, expiresAtTurn: state.ov.expiresAtTurn, tempTurns: TEMP_TURNS })
}

/**
 * 会话生效档位（运行时覆盖优先；临时窗过期 → **自动切回手动拒绝**——用户
 * 语义：临时拒绝是"先不问"，到期恢复询问，而不是回落 off。全局 tier 配置
 * 不改动，dropdown 仍显示用户选的值）。
 */
function sessionTier(state, config, sid) {
  if (state.ov !== undefined) {
    if (state.ov.tier === 'temporary' && currentTurnOf(state) > state.ov.expiresAtTurn) {
      state.ov = { tier: 'manual' }
      trace({ ev: 'tier-expired', sessionId: sid, turn: currentTurnOf(state), to: 'manual' })
      return 'manual'
    }
    return state.ov.tier
  }
  const base = effTierOf(state, config)
  if (base === 'temporary') {
    ensureTempWindow(state, sid)
    return 'temporary'
  }
  return base
}

/** 只读生效档位（state.json 报告用）：不武装、不写状态——GET 不得改变状态；过期按已回落（manual）报告。 */
function peekTier(state, config) {
  if (state.ov !== undefined) {
    if (state.ov.tier === 'temporary' && currentTurnOf(state) > state.ov.expiresAtTurn) return 'manual'
    return state.ov.tier
  }
  return effTierOf(state, config)
}

function recordEvent(sid, event) {
  try {
    lastEvents.set(sid, { ...event, sessionId: sid })
  } catch {
    // 提示条数据源失败不影响拦截本身
  }
}

/** 仍待用户处理的拦截提示事件（询问/拦截态）：被后续放行或成功压缩取代后不再展示。 */
function isPendingPromptEvent(event) {
  if (event === undefined || event === null) return false
  return event.phase === 'ask' || event.phase === 'blocked'
    || event.kind === 'blocked' || event.kind === 'tier-switch'
}
/**
 * 退役旧的拦截提示事件：溢出恢复被放行、或一次压缩成功落地后，先前记录的
 * 「已拦截自动压缩——要放行本回合的自动压缩吗？」已失去前提（引擎已被允许
 * 压缩，上下文也不再越线）。不清掉的话 state.json 继续供给旧事件，turnTail
 * 就会一直显示旧询问条和上一轮的占用率。仅移除待处理的拦截事件（calm 态
 * 的 allowed/compacted/queued/resumed 等保留）。
 */
function retirePromptEvent(sid, reason, reading) {
  try {
    const event = lastEvents.get(sid)
    if (!isPendingPromptEvent(event)) return false
    lastEvents.delete(sid)
    // 同一回合的「已问过」记忆一并清掉：若之后引擎真的又越过压缩点并再次被拦，
    // 会重新记录一条带当前占用率的新询问条，而不是静默吞成 manual-repeat。
    const state = sessionStates.get(sid)
    if (state !== undefined && Number.isFinite(event.turn) && state.refusedTurn === event.turn) {
      state.refusedTurn = undefined
      state.repeatCount = undefined
    }
    // 拦截时的旧占用率缓存同样过期：快照缺失时宁报未知，也不回显上一轮的 100%。
    if (state !== undefined) {
      state.occ = undefined
      state.occAt = undefined
    }
    const fresh = reading !== undefined && reading !== null && Number.isFinite(reading.occupancy)
      ? reading
      : undefined
    trace({
      ev: 'prompt-event-retired',
      sessionId: sid || null,
      reason,
      turn: Number.isFinite(event.turn) ? event.turn : null,
      occupancy: fresh !== undefined
        ? fresh.occupancy
        : (Number.isFinite(event.occupancy) ? event.occupancy : null),
      ...(fresh === undefined ? {} : {
        usedTokens: fresh.totalTokens,
        contextWindow: fresh.contextWindow,
        sampledAt: fresh.sampledAt,
        occupancySource: 'fresh-snapshot',
      }),
    })
    return true
  } catch {
    return false
  }
}

/**
 * 最近一个已闭合回合：只认持久化日志里的 turn/end。
 * DSH 在 turn/end 之后才渲染该回合的 turnTail；冷加载/重载后内存态为空，
 * 但历史里的已完成回合仍在，客户端仍会为它渲染仪表/提示条。
 */
function lastClosedTurnOfSession(session) {
  try {
    if (typeof session?.eventAt !== 'function') return undefined
    const end = Number(session?.seq)
    if (!Number.isSafeInteger(end) || end <= 0) return undefined
    for (let seq = end - 1; seq >= 0; seq -= 1) {
      const event = session.eventAt(seq)
      if (event?.type !== 'turn/end') continue
      const turn = Number(event?.data?.turn)
      if (Number.isSafeInteger(turn) && turn > 0) return turn
    }
  } catch {
    // 会话日志不可读：按无法恢复处理，交给调用方的原守卫。
  }
  return undefined
}

/**
 * 冷恢复当前回合号：插件内存态在重启/热重载/全局改档后为空，但持久化历史里
 * 已有闭合回合。按 DSH 语义补成「最近完成回合 + 1」，客户端仪表才会把它当活尾
 * 持续轮询并接管引导输入框。已有 currentTurn 时任其为准，绝不回退。
 */
function recoverCurrentTurn(state, session, sid, via) {
  if (state === undefined || state === null) return undefined
  if (Number.isFinite(state.currentTurn) && state.currentTurn > 0) return state.currentTurn
  const closed = lastClosedTurnOfSession(session)
  if (closed === undefined) return state.currentTurn
  state.currentTurn = closed + 1
  trace({ ev: 'turn-recovered', sessionId: sid ?? null, currentTurn: state.currentTurn, lastClosedTurn: closed, via })
  return state.currentTurn
}

function noteAgent(agent) {
  try {
    const session = agent?.session
    if (session?.id === undefined) return
    const sid = String(session.id)
    sessionAgents.set(sid, { agent, session, at: Date.now() })
    recoverCurrentTurn(stateOf(sid), session, sid, 'agent')
  } catch {
    // compact-now 的 Agent 映射失败只影响按钮
  }
}

/** 从会话请求头读当前推理档位（reasoningEffort）；读不到或空串 → undefined。 */
function reasoningEffortOfSession(session) {
  try {
    const value = session?.requestHeader?.()?.config?.reasoningEffort
    return typeof value === 'string' && value !== '' ? value : undefined
  } catch {
    return undefined
  }
}

/**
 * 每个会话在「自动恢复压缩」期间的摘要载荷（sid → { tail, turn }；sid 不可用时回退 engine 对象键）。
 * 摘要包装只在这里有值时接管，其余路径原样委托——不能影响手动 /compact。
 * 与 takeoverSummaries 同款 0.4.6 理由：serviceFor 对象身份不稳定，sid 键控更稳。
 */
const resumeSummaries = new Map()

function safeSessionId(agent) {
  try {
    return String(agent?.session?.id ?? '')
  } catch {
    return ''
  }
}

/** 记录一次响应流的终止原因；新一轮 start 帧传 undefined 清空旧记录。 */
function noteAssistantFinish(agent, reason) {
  if (agent === null || (typeof agent !== 'object' && typeof agent !== 'function')) return
  try { lastFinishReasons.set(agent, reason) } catch { /* 忽略 */ }
}

/**
 * 消费本 agent 最近一次 finish：仅当响应因被裁低输出上限而 max-tokens 截断
 *（DSH 0.4：reason.kind === 'max-tokens' 且带 maxTokens）时返回 true。
 * 调用方随后用它区分 DSH 的截断恢复与 provider 确认真实溢出的恢复。
 */
function takeTruncationFinish(agent) {
  if (agent === null || (typeof agent !== 'object' && typeof agent !== 'function')) return false
  let reason
  try {
    reason = lastFinishReasons.get(agent)
    lastFinishReasons.delete(agent)
  } catch {
    return false
  }
  return reason?.kind === 'max-tokens' && Number.isFinite(reason?.maxTokens)
}

/** 本回合刚由自动恢复压缩过 → 引擎的自动压缩本回合不再动手。 */
function justRecovered(agent) {
  const sid = safeSessionId(agent)
  if (sid === '') return false
  const state = sessionStates.get(sid)
  if (state === undefined) return false
  return Number.isFinite(state.resumeJustCompactedTurn) && state.resumeJustCompactedTurn === currentTurnOf(state)
}

/** 当前挂载的活配置单元格；模块间共享同一引用。 */
export let configRef
export function setConfigRef(value) {
  configRef = value
}

/** 重新挂载时重新识别全局档位。 */
export function resetGlobalTierTracking() {
  lastGlobalTier = undefined
}

export {
  sessionStates, sessionAgents, lastEvents, takeoverSummaries, resumeSummaries,
  stateOf, currentTurnOf, syncGlobalTier, ensureTempWindow, sessionTier, peekTier,
  resolveProfileForSession, effTierOf, effBoolOf, effNumberOf, effValueOf,
  recordEvent, retirePromptEvent, recoverCurrentTurn, noteAgent, reasoningEffortOfSession,
  safeSessionId, justRecovered, noteAssistantFinish, takeTruncationFinish,
}
