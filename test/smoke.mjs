/**
 * dsh-better-compaction-for-local 冒烟测试：mock CompactionEngine + tokenMeter + llm，
 * 直接驱动 apply() 的包装与监听器。
 *
 * mock 引擎实装 basic 引擎的内部调用形态：compactIfNeeded('pressure') 内部
 * this.compactPressure(...)（包装必须幂等穿透），模型切换路径直调
 * engine.compactPressure(..., true)（绕过 compactIfNeeded 的独立拦截面）。
 * compactNow 不被包装——手动 /compact 结构性放行，用调用计数与函数同一性断言。
 *
 * 运行：node --test test/smoke.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

// 隔离文件追踪：必须先于 lib/index.js 求值设置（ESM import 提升，故用动态 import）
const TEST_TMP = mkdtempSync(path.join(tmpdir(), 'refuse-compaction-test-'))
const TRACE_PATH = path.join(TEST_TMP, 'trace.ndjson')
process.env.DSH_REFUSE_COMPACTION_TRACE = TRACE_PATH
const { apply, Config, selectOverflowCandidates, checkOverflowFeasibility, patchEngine, inject } = await import('../lib/index.js')
const { subagentRegistry, isSubagentSession } = await import('../lib/subagent-registry.js')
const { parseProfiles, matchProfiles, subagentExemptOn, guidedCompactionOn, PROFILE_SETTING_KEYS } = await import('../lib/config.js')
const { resolveProfileForSession, effTierOf, effBoolOf, effNumberOf, effValueOf, sessionStates } = await import('../lib/state.js')

const BRIDGE = Symbol.for('dsh.exa-distill.bridge')

/* -------------------------------------------------------------------------- */
/* 追踪读取                                                                     */
/* -------------------------------------------------------------------------- */

function readTrace() {
  try {
    return readFileSync(TRACE_PATH, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line))
  } catch {
    return []
  }
}

function traceEvents(since = 0) {
  return readTrace().slice(since)
}

/* -------------------------------------------------------------------------- */
/* mock：volatile 配置单元格 / 引擎 / harness                                    */
/* -------------------------------------------------------------------------- */

/** volatile 字段以"活单元格"到达（{get(){}}）——readValue 解包的模拟形态。 */
function cell(value) {
  return { get: () => value }
}

function makeConfig({ tier = 'off', spareOverflow = false, overflowTakeover = false, promptBar = true, subagentExempt = true, guidedCompaction = false, guidedKeepRounds = 1, subagentCompactTool = true, selfCompactNeverAutoApprove = false, selfCompactTool = true, tierThrows = false, autoResume = 'off', autoResumeMax = 2, autoResumeMinTail = 8192, outputGuard = 'auto', warmup = false, warmupIdleMs = 3000, warmupAwaitMaxMs = 60000, warmupModels = '*', contextAware = false, contextAwareModels = '*', contextAwareTool = true, contextAwareNote, finalDefense = false, finalDefenseModels = '*', finalDefensePercent = 0, finalDefenseTokens = 0, finalDefenseNote, profiles = [] } = {}) {
  return {
    tier: tierThrows ? { get() { throw new Error('cell exploded') } } : cell(tier),
    spareOverflow: cell(spareOverflow),
    overflowTakeover: cell(overflowTakeover),
    promptBar: cell(promptBar),
    subagentExempt: cell(subagentExempt),
    ...(profiles === null ? {} : { profiles: cell(profiles) }),
    // guidedCompaction / selfCompactTool 传 null = 配置里完全不写该键（验证默认值语义）。
    ...(guidedCompaction === null ? {} : { guidedCompaction: cell(guidedCompaction) }),
    guidedKeepRounds: cell(guidedKeepRounds),
    subagentCompactTool: cell(subagentCompactTool),
    selfCompactNeverAutoApprove: cell(selfCompactNeverAutoApprove),
    ...(selfCompactTool === null ? {} : { selfCompactTool: cell(selfCompactTool) }),
    autoResume: cell(autoResume),
    autoResumeMax: cell(autoResumeMax),
    autoResumeMinTail: cell(autoResumeMinTail),
    outputGuard: cell(outputGuard),
    warmup: cell(warmup),
    warmupIdleMs: cell(warmupIdleMs),
    warmupAwaitMaxMs: cell(warmupAwaitMaxMs),
    warmupModels: cell(warmupModels),
    contextAware: cell(contextAware),
    contextAwareModels: cell(contextAwareModels),
    contextAwareTool: cell(contextAwareTool),
    ...(contextAwareNote === undefined ? {} : { contextAwareNote: cell(contextAwareNote) }),
    finalDefense: cell(finalDefense),
    finalDefenseModels: cell(finalDefenseModels),
    finalDefensePercent: cell(finalDefensePercent),
    finalDefenseTokens: cell(finalDefenseTokens),
    ...(finalDefenseNote === undefined ? {} : { finalDefenseNote: cell(finalDefenseNote) }),
  }
}

/** DSH 0.4.0-rc.1 解析后的 compaction-basic 默认配置（mock 引擎的活 config）。 */
const DEFAULT_ENGINE_CONFIG = {
  thresholdRatio: 0.9,
  headroomTokens: 32768,
  maxTokens: 65536,
  minSummaryTokens: 16384,
  maxPressureFailures: 3,
  maxOverflowRetries: 1,
  modelPolicies: [],
  summarizationProvider: '',
  summarizationModel: '',
}

/**
 * mock CompactionEngine：记录三方法调用；compactIfNeeded('pressure') 内部
 * this.compactPressure（与 basic 引擎同款内部形态，检验包装幂等）。
 * config 默认给出 0.4.0-rc.1 解析后的默认配置；显式传 config: null 模拟读不到 config。
 */
function makeEngine({ result = null, failIfNeeded = false, failNow, failRegion, summarizeOnNow = false, summarizeInput, config } = {}) {
  const resolvedConfig = config === null ? undefined : { ...DEFAULT_ENGINE_CONFIG, ...(config ?? {}) }
  // 摘要输入可注入：默认给一段与两个回合表面无关的 history（不含真实用户回合 → 不会触发最近轮参考）。
  const inputForSummary = (range) => {
    if (typeof summarizeInput === 'function') return summarizeInput(range)
    return summarizeInput ?? { messages: [{ role: 'user', content: [{ type: 'text', text: 'history' }] }] }
  }
  const engine = {
    ifNeededCalls: [],
    pressureCalls: [],
    nowCalls: [],
    regionCalls: [],
    summarizeCalls: [],
    result,
    // 真实 BasicCompactionEngine 的公开 readonly config（阈值/原生摘要 maxTokens 等）
    ...(resolvedConfig === undefined ? {} : { config: resolvedConfig }),
    async compactIfNeeded(agent, trigger, signal) {
      engine.ifNeededCalls.push({ trigger })
      if (failIfNeeded) throw new Error('boom from original')
      if (trigger === 'pressure') return engine.compactPressure(agent, { config: { provider: 'test-provider', model: 'test-model' } }, signal, false)
      return engine.result
    },
    async compactPressure(agent, header, signal, requireBelowThreshold) {
      engine.pressureCalls.push({ requireBelowThreshold })
      return engine.result
    },
    async compactNow(agent, signal) {
      engine.nowCalls.push({ agent })
      if (failNow) throw failNow
      if (summarizeOnNow) {
        await engine.summarize(inputForSummary(), agent, signal)
      }
      return { shadowedSeqs: [1, 2] }
    },
    // 自动恢复走的公开压缩入口（引擎侧 fixed owner='current-turn'）；
    // 内部调用 this.summarize 与 basic 引擎一致，让摘要包装能被真实命中。
    async compactRegion(start, end, agent, signal) {
      engine.regionCalls.push({ start, end })
      if (failRegion) throw failRegion
      await engine.summarize(inputForSummary({ start, end }), agent, signal)
      return { shadowedSeqs: [start, end], startSeq: start, endSeq: end }
    },
    // protected 摘要钩子（实例属性遮蔽的包装目标）
    async summarize(input, agent, signal) {
      engine.summarizeCalls.push({ input })
      return {
        summary: [{ type: 'text', text: 'default-summary' }],
        rawOutput: [{ type: 'text', text: 'default-summary' }],
        llmStreamCall: true,
        provider: 'test-provider',
        model: 'test-model',
      }
    },
  }
  return engine
}

let sessionCounter = 0

/** 组装 mock harness 并挂载插件。每条测试用唯一 sid，避免模块级状态串扰。 */
function mockHarness({
  contextWindow = 100000,
  tokens = 0,
  tokensByNode,
  tier = 'off',
  spareOverflow = false,
  overflowTakeover = false,
  pruner,
  promptBar = true,
  subagentExempt = true,
  guidedCompaction = false,
  guidedKeepRounds = 1,
  subagentCompactTool = true,
  selfCompactNeverAutoApprove = false,
  selfCompactTool = true,
  approvalMock,
  agentOrigin,
  engine,
  engineConfig,
  legacyHost = false,
  compactionMissing = false,
  tierThrows = false,
  fence,
  autoResume = 'off',
  autoResumeMax = 2,
  autoResumeMinTail = 8192,
  outputGuard = 'auto',
  maxTokens,
  surfaceEvents,
  llmStream,
  warmup = false,
  warmupIdleMs = 3000,
  warmupAwaitMaxMs = 60000,
  warmupModels = '*',
  contextAware = false,
  contextAwareModels = '*',
  contextAwareTool = true,
  contextAwareNote,
  derivedMessages,
  finalDefense = false,
  finalDefenseModels = '*',
  finalDefensePercent = 0,
  finalDefenseTokens = 0,
  finalDefenseNote,
  profiles = [],
} = {}) {
  const traceStart = readTrace().length
  const activeEngine = engine ?? makeEngine({ config: engineConfig === null ? null : engineConfig })
  const listeners = {}
  const routes = new Map()
  const routeDisposers = []
  const promptContexts = []
  const commands = []
  const toolRegistrations = []
  const ctx = {
    on(event, fn, opts) {
      listeners[event] = fn
      if (event === 'agent/pre-step') {
        assert.equal(opts?.prepend, true, 'pre-step 监听器必须 prepend（先于引擎自己的监听器安装包装）')
      }
    },
    // 桌面组合没有全局 compaction 服务：引擎按 preset 作用域经 serviceFor 解析
    ...(compactionMissing ? {} : {
      agentPresets: {
        serviceFor: (agent, name) => (name === 'compaction' ? activeEngine : undefined),
      },
    }),
    tokenMeter: {
      measure: (session, header) => (tokensByNode === undefined
        ? { totalTokens: tokens }
        : {
            totalTokens: tokens,
            // 与 surface 对齐的逐节点计价（真实 measure() 的 nodes 形状：seq 一一对应）
            nodes: tokensByNode.map((nodeTokens, index) => ({
              seq: surfaceNodes[index],
              tokens: nodeTokens,
              heuristicTokens: nodeTokens,
            })),
          }),
    },
    llm: {
      resolveModelInfo: async () => ({ context: { contextWindow } }),
      // 旁路摘要用（自动恢复的 summarizeWithTail）：默认实现为空流，
      // 需要真实摘要的测试显式传 llmStream。
      ...(llmStream === undefined ? {} : { stream: llmStream }),
    },
    logger: {
      info() {},
      warn() {},
    },
    // 宿主连接栅栏（准入测试用）：不传 = 模拟老版 dsh 没有 requestRejection
    ...(fence === undefined ? {} : { connection: fence }),
    get(name) {
      if (name === 'toolResultPruner' && pruner !== undefined) return pruner
      if (name === 'connection' && fence !== undefined) return fence
      if (name === 'approval' && approvalMock !== undefined) return approvalMock
      // 阈值公式能力探测：0.4.0-alpha.2+ 有 std:timer、没有旧 timer；legacyHost 反过来。
      if (name === 'std:timer') return legacyHost ? undefined : {}
      if (name === 'timer') return legacyHost ? {} : undefined
      return undefined
    },
    inject(deps, cb) {
      const names = [...deps]
      const scope = {
        effect(fn) {
          fn()
        },
      }
      if (names.length === 1 && names[0] === 'webServer') {
        scope.webServer = {
          register(def) {
            if (routes.has(def.path)) throw new Error(`webserver: duplicate exact route "${def.path}"`)
            routes.set(def.path, def.handler)
            return () => { routes.delete(def.path) }
          },
        }
        // 像 Cordis 的 serviceCtx.effect 一样保存 effect 回调返回的 disposer
        scope.effect = (fn) => {
          const dispose = fn()
          if (typeof dispose === 'function') routeDisposers.push(dispose)
        }
        cb(scope)
        return
      }
      if (names.length === 1 && names[0] === 'commands') {
        scope.commands = {
          register(def) {
            commands.push(def)
            return () => {}
          },
        }
        cb(scope)
        return
      }
      if (names.length === 1 && names[0] === 'systemPrompt') {
        scope.systemPrompt = {
          context(def) {
            promptContexts.push(def)
            return () => {}
          },
        }
        cb(scope)
        return
      }
      throw new Error('unexpected inject deps: ' + names.join(','))
    },
  }
  sessionCounter += 1
  const sid = `session-${sessionCounter}`
  // surface：surfaceEvents 提供 [(seq, type, data)]，默认空表面（不参与自动恢复）
  const eventLog = new Map()
  const surfaceNodes = []
  let nextLogSeq = 0
  for (const entry of surfaceEvents ?? []) {
    eventLog.set(entry.seq, entry)
    surfaceNodes.push(entry.seq)
    if (Number.isSafeInteger(entry.seq) && entry.seq >= nextLogSeq) nextLogSeq = entry.seq + 1
  }
  const session = {
    id: sid,
    header: { id: sid, ...(agentOrigin === undefined ? {} : { origin: agentOrigin }) },
    // 真实 Session 的日志长度（下一事件 seq）；冷恢复按它倒扫 turn/end。
    seq: nextLogSeq,
    requestHeader: () => ({ config: { provider: 'test-provider', model: 'test-model', ...(maxTokens === undefined ? {} : { maxTokens }) } }),
    // 真实 Session 在请求发出前落盘 request/context（含 contextWindow）；最终防线的同步窗口来源。
    requestContext: () => ({ provider: 'test-provider', model: 'test-model', contextWindow }),
    // 仅日志 append 记录器：插件侧的审计对（approval/asked + decided）等落这里；
    // seq 同步推进（与真实 Session 一致），不影响 surface 节点。
    appends: [],
    append(type, data) {
      const entry = { seq: nextLogSeq, type, data }
      eventLog.set(entry.seq, entry)
      nextLogSeq += 1
      session.seq = nextLogSeq
      session.appends.push(entry)
      return [entry]
    },
    surface: { nodes: surfaceNodes, replaceGeneration: 0, contentGeneration: 1 },
    eventAt: (seq) => eventLog.get(seq),
    toolHistory: () => undefined,
    ...(derivedMessages === undefined ? {} : { deriveMessages: () => derivedMessages }),
  }
  const agent = {
    session,
    inbox: { nextTurn: [], nextStep: [] },
    followups: [],
    followup(message) {
      agent.followups.push(message)
      agent.inbox.nextTurn.push(message)
    },
    options: { provider: 'test-provider', model: 'test-model' },
    // 真实 Agent 的 model.current() 形状；测试可覆盖 h.agent.model.current。
    model: { current: () => ({ provider: 'test-provider', model: 'test-model' }) },
    steers: [],
    injects: [],
    status: 'idle',
    // 真实 Agent.steer(message)：进入 next-step 队列（不新开回合）。
    steer(message) {
      agent.steers.push(message)
      agent.inbox.nextStep.push(message)
    },
    // 真实 Agent.inject(message)：进入 next-step 队列，不唤醒驱动（子代理读数上报用）。
    inject(message) {
      agent.injects.push(message)
      agent.inbox.nextStep.push(message)
    },
    // agent 作用域的 tools 服务：记录注册/注销，供上下文感知工具断言。
    ctx: {
      tools: {
        register(def) {
          const record = { def, disposed: false }
          toolRegistrations.push(record)
          return () => { record.disposed = true }
        },
      },
    },
  }
  const config = makeConfig({ tier, spareOverflow, overflowTakeover, promptBar, subagentExempt, guidedCompaction, guidedKeepRounds, subagentCompactTool, selfCompactNeverAutoApprove, selfCompactTool, tierThrows, autoResume, autoResumeMax, autoResumeMinTail, outputGuard, warmup, warmupIdleMs, warmupAwaitMaxMs, warmupModels, contextAware, contextAwareModels, contextAwareTool, contextAwareNote, finalDefense, finalDefenseModels, finalDefensePercent, finalDefenseTokens, finalDefenseNote, profiles })
  apply(ctx, config)
  /** 只追加到原始事件日志（不伪装成 surface 节点），用于模拟磁盘恢复的历史 turn/end 等。 */
  const appendLogEvent = (entry) => {
    eventLog.set(entry.seq, entry)
    nextLogSeq = Math.max(nextLogSeq, entry.seq + 1)
    session.seq = nextLogSeq
    return entry
  }
  // 自动探针：触发一次包装安装（turn=0 → 不记回合、不武装临时窗），
  // 模拟真实时序里 pre-step 先于首次压缩尝试。显式 preStep 调用保持幂等。
  listeners['agent/pre-step']({ agent, messages: [], turn: 0, step: 0, signal: new AbortController().signal, modelSelection: { provider: 'test-provider', model: 'test-model' } }, () => 'next')
  return { ctx, engine: activeEngine, listeners, routes, routeDisposers, session, agent, config, traceStart, sid, promptContexts, commands, toolRegistrations, appendLogEvent }
}

/* --- 事件驱动辅助（对齐真实触发点：pre-step / turn-stopping / 三调用点） --- */

async function preStep(h, turn, messages = [], selection = { provider: 'test-provider', model: 'test-model' }, step = 1) {
  assert.ok(h.listeners['agent/pre-step'], 'apply 未注册 agent/pre-step')
  const decision = { kind: 'enter' }
  const returned = await h.listeners['agent/pre-step']({ agent: h.agent, messages, turn, step, signal: new AbortController().signal, modelSelection: selection }, () => decision)
  assert.equal(returned, decision, 'pre-step 监听器必须透传 next() 的决策')
  return returned
}

function turnEnd(h, turn) {
  assert.ok(h.listeners['agent/turn-stopping'], 'apply 未注册 agent/turn-stopping')
  const returned = h.listeners['agent/turn-stopping']({ agent: h.agent, turn, signal: new AbortController().signal })
  assert.equal(returned, undefined, 'turn-stopping 监听器必须返回 undefined（serial 返回其它值会 bail）')
}

/** 步压力触发点（agent/pre-step 监听器 → compactIfNeeded('pressure')）。 */
function attemptPressure(h) {
  return h.engine.compactIfNeeded(h.agent, 'pressure', new AbortController().signal)
}

/** 模型切换触发点（agent/request prepend → compactPressure 直调，绕过 compactIfNeeded）。 */
function attemptSwitch(h) {
  return h.engine.compactPressure(h.agent, { config: { provider: 'test-provider', model: 'other-model' } }, new AbortController().signal, true)
}

/** 溢出恢复触发点（agent/request-finish → compactIfNeeded('context-overflow')）。 */
function attemptOverflow(h) {
  return h.engine.compactIfNeeded(h.agent, 'context-overflow', new AbortController().signal)
}

/** 模拟 agent/assistant-stream 的 finish 帧（DSH 0.4 截断判定的数据源）。 */
function emitAssistantFinish(h, reason) {
  const listener = h.listeners['agent/assistant-stream']
  assert.ok(listener, 'apply 未注册 agent/assistant-stream')
  listener({
    agent: h.agent,
    frame: { type: 'chunk', attemptId: 'attempt-1', revision: 1, index: 0, time: Date.now(), chunk: { type: 'finish', reason } },
  })
}

/** 模拟新一轮响应的 start 帧（清空上一次 finish 记录）。 */
function emitAssistantStart(h) {
  const listener = h.listeners['agent/assistant-stream']
  assert.ok(listener, 'apply 未注册 agent/assistant-stream')
  listener({
    agent: h.agent,
    frame: { type: 'start', attemptId: 'attempt-1', revision: 0, turn: 1, step: 1 },
  })
}

async function callRoute(h, routePath, { method = 'GET', query = '', headers, body } = {}) {
  const handler = h.routes.get(routePath)
  assert.ok(handler, `route ${routePath} not registered`)
  const req = {
    method,
    url: query === '' ? routePath : `${routePath}?${query}`,
    ...(headers === undefined ? {} : { headers }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }
  const res = {
    code: 0,
    body: '',
    writeHead(code) {
      this.code = code
    },
    end(body) {
      this.body = body ?? ''
    },
  }
  await handler(req, res)
  return { code: res.code, json: JSON.parse(res.body) }
}

/* -------------------------------------------------------------------------- */
/* 1. 挂载与自禁用                                                              */
/* -------------------------------------------------------------------------- */

test('挂载：mounted trace + 探针自动安装包装（engine-instrumented）', () => {
  const h = mockHarness({ tier: 'off' })
  const events = traceEvents(h.traceStart)
  assert.equal(events.find(e => e.ev === 'mounted')?.tier, 'off')
  assert.ok(events.some(e => e.ev === 'engine-instrumented'), '探针在挂载后安装包装')
  // compactNow 不被包装（函数同一性 = 手动路径结构性免疫）
  assert.equal(typeof h.engine.compactNow, 'function')
})

test('webServer 路由：effect 返回 disposer，卸载时全部移除（热重载不残留/不重复注册）', () => {
  const h = mockHarness({})
  assert.equal(h.routes.size, 9, '9 条 /refuse-compaction/* 路由已注册')
  assert.equal(h.routeDisposers.length, 1, 'webServer effect 必须返回合并 disposer')
  h.routeDisposers[0]()
  assert.equal(h.routes.size, 0, '卸载后所有路由已注销（否则新实例会 duplicate route 失败）')
  // 真实 webServer.register 的契约：重复路径抛错；先注销则可再次注册。
  const table = new Map()
  const register = (def) => {
    if (table.has(def.path)) throw new Error(`webserver: duplicate exact route "${def.path}"`)
    table.set(def.path, def.handler)
    return () => { table.delete(def.path) }
  }
  const dispose = register({ path: '/refuse-compaction/state.json', handler: () => {} })
  assert.throws(() => register({ path: '/refuse-compaction/state.json', handler: () => {} }), /duplicate/)
  dispose()
  const again = register({ path: '/refuse-compaction/state.json', handler: () => {} })
  assert.equal(typeof again, 'function')
})
test('自禁用：agentPresets 服务缺席 → mount-fail，apply 不抛，监听器照常', async () => {
  const h = mockHarness({ compactionMissing: true })
  const events = traceEvents(h.traceStart)
  assert.equal(events[0].ev, 'mount-fail')
  assert.equal(events[0].why, 'agentPresets service missing')
  // 回合追踪/路由等其余功能不受影响；探针/显式 preStep 静默（无引擎可包装）
  assert.ok(h.listeners['agent/pre-step'])
  await preStep(h, 1)
  turnEnd(h, 1)
  assert.equal(traceEvents(h.traceStart).filter(e => e.ev === 'engine-instrumented').length, 0)
})

test('自禁用：preset 引擎缺 compactIfNeeded → 包装失败 mount-fail，apply 不抛', () => {
  const h = mockHarness({ engine: { compactPressure: async () => null } })
  const events = traceEvents(h.traceStart)
  assert.equal(events.find(e => e.ev === 'mounted') !== undefined, true)
  const fail = events.find(e => e.ev === 'mount-fail')
  assert.equal(fail?.why, 'compactIfNeeded missing on preset engine')
})

/* -------------------------------------------------------------------------- */
/* 2. 档位 × 触发点矩阵                                                         */
/* -------------------------------------------------------------------------- */

test('off 档：三个触发点全放行（engine 到达原始方法，结果透传）', async () => {
  const h = mockHarness({ tier: 'off', engine: makeEngine({ result: { shadowedSeqs: [9] } }) })
  assert.deepEqual(await attemptPressure(h), { shadowedSeqs: [9] })
  assert.deepEqual(await attemptSwitch(h), { shadowedSeqs: [9] })
  assert.deepEqual(await attemptOverflow(h), { shadowedSeqs: [9] })
  assert.equal(h.engine.ifNeededCalls.length, 2) // pressure + overflow
  assert.equal(h.engine.pressureCalls.length, 2) // 内部一次 + 模型切换一次
  assert.deepEqual(h.engine.pressureCalls.map(c => c.requireBelowThreshold), [false, true])
})

test('forbid 档：压力/模型切换/溢出全拦（spareOverflow=false），compactNow 直通', async () => {
  const h = mockHarness({ tier: 'forbid', tokens: 90000, engine: makeEngine({ result: { shadowedSeqs: [9] } }) })
  const before = h.engine.compactNow
  assert.equal(await attemptPressure(h), null, '拦截 = 返回 null')
  assert.equal(await attemptSwitch(h), null)
  assert.equal(await attemptOverflow(h), null, 'forbid 默认拦溢出')
  assert.equal(h.engine.ifNeededCalls.length, 0, '被拦截时原始方法不执行')
  assert.equal(h.engine.pressureCalls.length, 0)
  // compactNow 结构性不碰：同一性 + 直通
  assert.equal(h.engine.compactNow, before)
  const now = await h.engine.compactNow(h.agent, new AbortController().signal)
  assert.deepEqual(now, { shadowedSeqs: [1, 2] })
  assert.equal(h.engine.nowCalls.length, 1)
})

test('forbid 档 + spareOverflow：溢出恢复放行（provider 已确认超限的兜底）', async () => {
  const h = mockHarness({ tier: 'forbid', spareOverflow: true, tokens: 90000, engine: makeEngine({ result: { shadowedSeqs: [9] } }) })
  assert.equal(await attemptPressure(h), null)
  assert.deepEqual(await attemptOverflow(h), { shadowedSeqs: [9] }, 'spareOverflow 放行溢出')
})

test('temporary 档：压力/模型切换拦、溢出放行（临时/手动档永不拦溢出）', async () => {
  // tokens 85000 = 0.85：压缩点（0.8）之上、90% 切档之下——真实阈值穿越形态；
  // engine result 非空使"拦截返回 null"与"放行返回 result"可区分
  const h = mockHarness({ tier: 'temporary', tokens: 85000, engine: makeEngine({ result: { shadowedSeqs: [1] } }) })
  await preStep(h, 1) // 武装临时窗 [1,3]
  assert.equal(await attemptPressure(h), null, '拦 = null（放行会返回 result）')
  assert.equal(await attemptSwitch(h), null)
  const overflowEngine = makeEngine({ result: { shadowedSeqs: [7] } })
  h.engine.result = { shadowedSeqs: [7] }
  assert.deepEqual(await attemptOverflow(h), { shadowedSeqs: [7] }, '溢出放行')
})

test('manual 档：压力拦+问、模型切换拦、溢出放行', async () => {
  const h = mockHarness({ tier: 'manual', tokens: 90000, engine: makeEngine({ result: { shadowedSeqs: [2] } }) })
  await preStep(h, 1)
  assert.equal(await attemptPressure(h), null, '本回合首次：拦 + 亮条（result 非空使放行可区分）')
  assert.equal(await attemptSwitch(h), null, '同回合重试：静默拦')
  h.engine.result = { shadowedSeqs: [5] }
  assert.deepEqual(await attemptOverflow(h), { shadowedSeqs: [5] }, '溢出放行')
})

test('压力门（v0.2.11）：占用未知（新会话首步）→ 放行，不拦不记事件', async () => {
  // 真机 0.2.10 实锤：新对话第一轮 requestHeader() 未建立 → snapshot null，
  // 旧逻辑把空探查当"压缩尝试"拦下 → 每个新对话第一轮弹假询问条。
  // 引擎自身对这种情况也 no-op（compactIfNeeded 无 header 直接 null），放行 = 无插件时行为。
  const h = mockHarness({ tier: 'manual', engine: makeEngine({ result: { shadowedSeqs: [1] } }) })
  h.session.requestHeader = () => undefined
  await preStep(h, 1)
  assert.deepEqual(await attemptPressure(h), { shadowedSeqs: [1] }, '放行：原始方法被调用')
  assert.equal(traceEvents(h.traceStart).filter(e => e.ev === 'compaction-blocked').length, 0, '无拦截 trace')
  const s = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })
  assert.equal(s.json.event, null, '无提示条事件（不亮条）')
  // 形态二：meter 给不出有限 totalTokens（模型切换路径带 header 也一样未知）
  h.ctx.tokenMeter.measure = () => ({ totalTokens: undefined })
  assert.deepEqual(await attemptSwitch(h), { shadowedSeqs: [1] }, '模型切换路径同样放行')
  assert.equal(traceEvents(h.traceStart).filter(e => e.ev === 'compaction-blocked').length, 0)
  // 溢出恢复不看占用率：forbid + 未知占用仍拦溢出（D2 语义不变）
  const h2 = mockHarness({ tier: 'forbid' })
  h2.session.requestHeader = () => undefined
  assert.equal(await attemptOverflow(h2), null, 'forbid 溢出照拦')
})

test('压力门（v0.2.11）：占用已知但低于压缩点 → 放行；越过压缩点恢复拦截', async () => {
  const h = mockHarness({ tier: 'manual', tokens: 50000, contextWindow: 100000, engine: makeEngine({ result: { shadowedSeqs: [2] } }) })
  await preStep(h, 1)
  assert.deepEqual(await attemptPressure(h), { shadowedSeqs: [2] }, '0.5 < 0.8 压缩点 → 放行（低压力不是压缩尝试）')
  assert.equal(traceEvents(h.traceStart).filter(e => e.ev === 'compaction-blocked').length, 0, '无拦截 trace')
  // 压力涨到压缩点之上：恢复"尝试"语义，manual 照旧询问
  h.ctx.tokenMeter.measure = () => ({ totalTokens: 90000 })
  assert.equal(await attemptPressure(h), null, '0.9 ≥ 0.8 → 拦截 + 询问')
  const blocked = traceEvents(h.traceStart).filter(e => e.ev === 'compaction-blocked')
  assert.equal(blocked.length, 1)
  assert.equal(blocked[0].why, 'manual-ask')
  assert.equal(blocked[0].occupancy, 0.9)
})

/* -------------------------------------------------------------------------- */
/* 3. 临时档：3 回合窗口 + 过期回落 + 90% 切档                                    */
/* -------------------------------------------------------------------------- */

test('临时档：武装回合起拦 3 个回合，过期自动切回手动拒绝（tier-expired → manual）', async () => {
  const h = mockHarness({ tier: 'temporary', tokens: 85000 })
  await preStep(h, 5) // 武装：expiresAtTurn = 7
  const armed = traceEvents(h.traceStart).find(e => e.ev === 'tier-armed')
  assert.equal(armed.turn, 5)
  assert.equal(armed.expiresAtTurn, 7)
  assert.equal(await attemptPressure(h), null, '回合 5 拦')
  turnEnd(h, 5)
  await preStep(h, 6)
  assert.equal(await attemptPressure(h), null, '回合 6 拦')
  turnEnd(h, 6)
  await preStep(h, 7)
  assert.equal(await attemptPressure(h), null, '回合 7 拦')
  turnEnd(h, 7)
  await preStep(h, 8)
  assert.equal(await attemptPressure(h), null, '回合 8 过期 → 切回手动拒绝，本回合首次询问')
  const expired = traceEvents(h.traceStart).find(e => e.ev === 'tier-expired')
  assert.ok(expired, '过期有 trace')
  assert.equal(expired.turn, 8)
  assert.equal(expired.to, 'manual')
  const reAsk = traceEvents(h.traceStart).filter(e => e.ev === 'compaction-blocked' && e.turn === 8)
  assert.equal(reAsk.length, 1)
  assert.equal(reAsk[0].why, 'manual-ask', '过期后按 manual 语义询问')
  // 会话覆盖已是 manual：全局 tier 仍是 temporary，但不再重复武装临时窗
  assert.equal(traceEvents(h.traceStart).filter(e => e.ev === 'tier-armed').length, 1, '不重复武装')
  await callRoute(h, '/refuse-compaction/allow', { method: 'POST', query: `sessionId=${h.sid}` })
  h.engine.result = { shadowedSeqs: [3] }
  assert.deepEqual(await attemptPressure(h), { shadowedSeqs: [3] }, 'manual 语义下 allowOnce 放行')
})

test('临时档 90% 切档：占用率 ≥0.9 → manual 语义接管（询问/放行/重问）', async () => {
  const h = mockHarness({ tier: 'temporary', tokens: 92000, contextWindow: 100000 })
  await preStep(h, 1)
  assert.equal(await attemptPressure(h), null, '0.92 ≥ 0.9 → 切 manual 后按 manual 首问拦截')
  const switched = traceEvents(h.traceStart).find(e => e.ev === 'tier-switch')
  assert.ok(switched, 'tier-switch trace')
  assert.equal(switched.from, 'temporary')
  assert.equal(switched.to, 'manual')
  assert.equal(switched.occupancy, 0.92)
  assert.equal(await attemptPressure(h), null, '同回合重试静默拦')
  // 本回合放行
  await callRoute(h, '/refuse-compaction/allow', { method: 'POST', query: `sessionId=${h.sid}` })
  h.engine.result = { shadowedSeqs: [1] }
  assert.deepEqual(await attemptPressure(h), { shadowedSeqs: [1] }, 'allowOnce 放行')
  turnEnd(h, 1)
  await preStep(h, 2)
  assert.equal(await attemptPressure(h), null, '下一回合重新询问')
})

test('临时档 89% 不切档：保持临时档语义（拦但无询问）', async () => {
  const h = mockHarness({ tier: 'temporary', tokens: 89000, contextWindow: 100000 })
  await preStep(h, 1)
  assert.equal(await attemptPressure(h), null)
  assert.equal(traceEvents(h.traceStart).filter(e => e.ev === 'tier-switch').length, 0)
  const blocked = traceEvents(h.traceStart).filter(e => e.ev === 'compaction-blocked')
  assert.equal(blocked.length, 1)
  assert.equal(blocked[0].why, 'temporary')
  assert.equal(blocked[0].expiresAtTurn, 3)
})

/* -------------------------------------------------------------------------- */
/* 4. 手动档：block-first 询问 / 同回合拒绝记忆 / 回合切换重问                     */
/* -------------------------------------------------------------------------- */

test('手动档：首次拦+亮条，同回合重试静默拦，allowOnce 放行，回合切换重问', async () => {
  const h = mockHarness({ tier: 'manual', tokens: 90000, contextWindow: 100000 })
  await preStep(h, 1)
  assert.equal(await attemptPressure(h), null, '首次：拦截')
  const blocked = traceEvents(h.traceStart).filter(e => e.ev === 'compaction-blocked')
  assert.equal(blocked.length, 1)
  assert.equal(blocked[0].why, 'manual-ask')
  assert.equal(blocked[0].occupancy, 0.9)
  // 提示条事件（phase=ask）
  const state1 = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })
  assert.equal(state1.json.phase, 'ask')
  assert.equal(state1.json.tier, 'manual')
  assert.equal(state1.json.event.why, 'manual-ask')
  assert.equal(state1.json.occupancy, 0.9)
  // 同回合重试：静默拦（不重复亮条，不触发原始方法）
  assert.equal(await attemptPressure(h), null)
  assert.equal(await attemptSwitch(h), null, '模型切换直调同样被拦')
  assert.equal(traceEvents(h.traceStart).filter(e => e.ev === 'compaction-blocked').length, 3, '重试仍有 trace（manual-repeat）')
  const state2 = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })
  assert.equal(state2.json.event.why, 'manual-ask', '提示条事件不重复刷新')
  // 本回合放行
  const allow = await callRoute(h, '/refuse-compaction/allow', { method: 'POST', query: `sessionId=${h.sid}` })
  assert.equal(allow.json.ok, true)
  assert.equal(allow.json.turn, 1)
  h.engine.result = { shadowedSeqs: [4] }
  assert.deepEqual(await attemptPressure(h), { shadowedSeqs: [4] }, 'allowOnce 放行')
  // 回合切换：allowOnce/refusedTurn 失效 → 重新询问
  turnEnd(h, 1)
  await preStep(h, 2)
  assert.equal(await attemptPressure(h), null, '回合 2 重新询问')
  const reAsk = traceEvents(h.traceStart).filter(e => e.ev === 'compaction-blocked' && e.turn === 2)
  assert.equal(reAsk.length, 1)
  assert.equal(reAsk[0].why, 'manual-ask')
})

/* -------------------------------------------------------------------------- */
/* 5. 全局改档 = 清全部会话覆盖                                                  */
/* -------------------------------------------------------------------------- */

test('全局改档：会话覆盖清除，按新全局档决策（global-tier-change trace）', async () => {
  const h = mockHarness({ tier: 'temporary', tokens: 85000 })
  await preStep(h, 1)
  assert.equal(await attemptPressure(h), null, 'temporary 生效（0.85 在压缩点上、90% 切档下）')
  // 用户改档（volatile 单元格现读）
  h.config.tier = cell('off')
  h.engine.result = { shadowedSeqs: [2] }
  assert.deepEqual(await attemptPressure(h), { shadowedSeqs: [2] }, '改档后放行')
  const changed = traceEvents(h.traceStart).filter(e => e.ev === 'global-tier-change')
  assert.equal(changed.length, 1)
  assert.deepEqual(changed[0], { ...changed[0], from: 'temporary', to: 'off' })
})

/* -------------------------------------------------------------------------- */
/* 6. 联动（exa-distill 桥）                                                    */
/* -------------------------------------------------------------------------- */

test('联动：hold+pending 拦压力压缩；flush 后放行；溢出永不拦', async () => {
  const h = mockHarness({ tier: 'off', tokens: 60000, contextWindow: 100000 })
  globalThis[BRIDGE] = {
    holdCompactionEnabled: () => true,
    hasPending: () => true,
  }
  try {
    assert.equal(await attemptPressure(h), null, '有 pending → 拦')
    const linkBlock = traceEvents(h.traceStart).filter(e => e.ev === 'compaction-blocked' && e.why === 'link-hold')
    assert.equal(linkBlock.length, 1)
    // flush：hasPending 变 false → 同配置放行
    globalThis[BRIDGE].hasPending = () => false
    h.engine.result = { shadowedSeqs: [8] }
    assert.deepEqual(await attemptPressure(h), { shadowedSeqs: [8] }, 'flush 后放行')
    // 溢出永不拦（联动仅 'pressure'）
    assert.deepEqual(await attemptOverflow(h), { shadowedSeqs: [8] })
  } finally {
    delete globalThis[BRIDGE]
  }
})

test('联动安全阀：占用率 ≥95% 放行（link-release）+ 档位状态机继续', async () => {
  const h = mockHarness({ tier: 'forbid', tokens: 96000, contextWindow: 100000 })
  globalThis[BRIDGE] = {
    holdCompactionEnabled: () => true,
    hasPending: () => true,
  }
  try {
    assert.equal(await attemptPressure(h), null, '安全阀放行落入 forbid 档 → 仍拦')
    const released = traceEvents(h.traceStart).filter(e => e.ev === 'link-release')
    assert.equal(released.length, 1)
    assert.equal(released[0].occupancy, 0.96)
    // 放行 + off 档 → 真正执行压缩。注意：off 档放行路径会经两层包装各决策一次
    // （compactIfNeeded 放行 → 原方法内部 this.compactPressure 再过包装，计划书
    // §1 已核实的幂等双过），因此 link-release trace 每次尝试可能两条——只断言发生。
    const h2 = mockHarness({ tier: 'off', tokens: 96000, contextWindow: 100000, engine: makeEngine({ result: { shadowedSeqs: [6] } }) })
    globalThis[BRIDGE] = { holdCompactionEnabled: () => true, hasPending: () => true }
    try {
      assert.deepEqual(await attemptPressure(h2), { shadowedSeqs: [6] }, '安全阀放行 + off → 压缩执行')
      assert.ok(traceEvents(h2.traceStart).some(e => e.ev === 'link-release' && e.sessionId === h2.sid), 'link-release trace')
    } finally {
      delete globalThis[BRIDGE]
    }
  } finally {
    delete globalThis[BRIDGE]
  }
})

test('联动缺失/未启用：桥不存在或 holdCompaction=false → 完全不联动', async () => {
  const h = mockHarness({ tier: 'off', engine: makeEngine({ result: { shadowedSeqs: [1] } }) })
  // 桥不存在
  assert.deepEqual(await attemptPressure(h), { shadowedSeqs: [1] })
  // 桥存在但 holdCompaction=false（exa-distill 复选框未开）
  globalThis[BRIDGE] = { holdCompactionEnabled: () => false, hasPending: () => true }
  try {
    assert.deepEqual(await attemptPressure(h), { shadowedSeqs: [1] })
  } finally {
    delete globalThis[BRIDGE]
  }
  // 桥抛错（旧版损坏）→ 视作不联动
  globalThis[BRIDGE] = { holdCompactionEnabled: () => { throw new Error('stale bridge') }, hasPending: () => true }
  try {
    assert.deepEqual(await attemptPressure(h), { shadowedSeqs: [1] })
  } finally {
    delete globalThis[BRIDGE]
  }
})

test('联动：占用率未知（resolveModelInfo 失败）→ 安全阀无法判定，仍拦', async () => {
  const h = mockHarness({ tier: 'off', tokens: 60000 })
  h.ctx.llm.resolveModelInfo = async () => ({ context: {} }) // 无 contextWindow
  globalThis[BRIDGE] = { holdCompactionEnabled: () => true, hasPending: () => true }
  try {
    assert.equal(await attemptPressure(h), null)
    assert.equal(traceEvents(h.traceStart).filter(e => e.ev === 'link-release').length, 0)
  } finally {
    delete globalThis[BRIDGE]
  }
})

/* -------------------------------------------------------------------------- */
/* 7. 异常注入（D3）                                                            */
/* -------------------------------------------------------------------------- */

test('decide 异常 → 放行（session.id 访问抛错；tier 单元格抛错被 readValue 吞掉走默认档）', async () => {
  const h = mockHarness({ engine: makeEngine({ result: { shadowedSeqs: [1] } }) })
  // readValue 对单元格 get() 抛错自吞（返回 undefined → 默认 off），不构成 decide 异常——
  // 真正能触发 D3 的注入点：会话 id 访问器抛错（decide 顶部 sid = String(session.id)）
  Object.defineProperty(h.session, 'id', { get() { throw new Error('session exploded') } })
  assert.deepEqual(await attemptPressure(h), { shadowedSeqs: [1] }, 'D3：异常放行')
  const err = traceEvents(h.traceStart).find(e => e.ev === 'decide-error')
  assert.ok(err, 'decide-error trace')
  assert.equal(err.fallback, 'allow')
  // overflow 与模型切换路径同样放行
  assert.deepEqual(await attemptOverflow(h), { shadowedSeqs: [1] })
  assert.deepEqual(await attemptSwitch(h), { shadowedSeqs: [1] })
})

test('原始方法抛错 → 原样透传（不吞）', async () => {
  const h = mockHarness({ engine: makeEngine({ failIfNeeded: true }) })
  await assert.rejects(attemptPressure(h), /boom from original/)
  await assert.rejects(attemptOverflow(h), /boom from original/)
})

test('tokenMeter 缺席 → 占用率未知 → 空探查放行（v0.2.11 压力门；不崩、不切档）', async () => {
  const h = mockHarness({ tier: 'temporary', engine: makeEngine({ result: { shadowedSeqs: [6] } }) })
  delete h.ctx.tokenMeter
  await preStep(h, 1)
  assert.deepEqual(await attemptPressure(h), { shadowedSeqs: [6] }, '占用未知 → 放行（引擎自身也会 no-op）')
  assert.equal(traceEvents(h.traceStart).filter(e => e.ev === 'tier-switch').length, 0, '占用率未知不切档')
  assert.equal(traceEvents(h.traceStart).filter(e => e.ev === 'compaction-blocked').length, 0, '不记拦截')
})

/* -------------------------------------------------------------------------- */
/* 8. compact-now 路由                                                          */
/* -------------------------------------------------------------------------- */

test('compact-now：空闲 → ok + 本回合 allowOnce；忙 → busy 标记', async () => {
  const h = mockHarness({ tier: 'manual', tokens: 90000 })
  await preStep(h, 1)
  await preStep(h, 1) // noteAgent 已记录 agent
  assert.equal(await attemptPressure(h), null) // 先拦一次（manual-ask）
  const busy = await callRoute(h, '/refuse-compaction/compact-now', {
    method: 'POST',
    query: `sessionId=${h.sid}`,
  })
  assert.equal(busy.json.ok, true)
  assert.deepEqual(busy.json.shadowed, 2)
  assert.equal(h.engine.nowCalls.length, 1, '手动 compactNow 到达引擎（结构性放行的实证）')
  h.engine.result = { shadowedSeqs: [3] }
  assert.deepEqual(await attemptPressure(h), { shadowedSeqs: [3] }, '手动压缩成功后本回合放行')
  // 忙：compactNow 抛 busy
  const h2 = mockHarness({ tier: 'manual', tokens: 90000, engine: makeEngine({ failNow: Object.assign(new Error('manual compaction requires an idle agent with no waking queued work'), { kind: 'busy' }) }) })
  preStep(h2, 1)
  preStep(h2, 1)
  const busy2 = await callRoute(h2, '/refuse-compaction/compact-now', { method: 'POST', query: `sessionId=${h2.sid}` })
  assert.equal(busy2.json.ok, false)
  assert.equal(busy2.json.busy, true)
  // v0.2.7 忙碌回落：批准不静默丢弃——写"批准到下一回合"，queued 事件回原条
  assert.equal(busy2.json.queued, true, '手动档忙碌 → 批准下一检查点')
  const qstate = await callRoute(h2, '/refuse-compaction/state.json', { query: `sessionId=${h2.sid}&turn=1` })
  assert.equal(qstate.json.phase, 'queued', 'queued 事件落在原询问条回合')
  assert.equal(qstate.json.event.kind, 'queued')
  h2.engine.result = { shadowedSeqs: [7] }
  assert.deepEqual(await attemptPressure(h2), { shadowedSeqs: [7] }, '批准后本回合（当前回合）尝试放行')
  turnEnd(h2, 1)
  preStep(h2, 2)
  assert.deepEqual(await attemptPressure(h2), { shadowedSeqs: [7] }, '下一回合也放行（批准到第 2 回合）')
  turnEnd(h2, 2)
  preStep(h2, 3)
  assert.equal(await attemptPressure(h2), null, '批准窗口外恢复询问')
})

test('compact-now：非忙失败同样回落批准；非手动档（forbid）不回落', async () => {
  // 非忙失败（如摘要模型报错）：手动档回落批准
  const h = mockHarness({ tier: 'manual', tokens: 90000, engine: makeEngine({ failNow: new Error('summarizer exploded') }) })
  await preStep(h, 1)
  await preStep(h, 1)
  assert.equal(await attemptPressure(h), null, '先拦一次（manual-ask）')
  const failed = await callRoute(h, '/refuse-compaction/compact-now', { method: 'POST', query: `sessionId=${h.sid}` })
  assert.equal(failed.json.ok, false)
  assert.equal(failed.json.busy, false)
  assert.equal(failed.json.queued, true, '失败回落 → 批准下一检查点')
  h.engine.result = { shadowedSeqs: [9] }
  assert.deepEqual(await attemptPressure(h), { shadowedSeqs: [9] }, '批准后放行（引擎自身路径重试）')
  // forbid 覆盖：busy 不回落（forbid 分支不查 allowOnceTurn，落了也不生效）
  const h2 = mockHarness({ tier: 'manual', tokens: 90000, engine: makeEngine({ failNow: Object.assign(new Error('idle required'), { kind: 'busy' }) }) })
  preStep(h2, 1)
  preStep(h2, 1)
  await callRoute(h2, '/refuse-compaction/quiet', { method: 'POST', query: `sessionId=${h2.sid}&mode=forbid` })
  const busy2 = await callRoute(h2, '/refuse-compaction/compact-now', { method: 'POST', query: `sessionId=${h2.sid}` })
  assert.equal(busy2.json.busy, true)
  assert.equal(busy2.json.queued, false, 'forbid 档不批准（allowOnceTurn 无处生效）')
  assert.equal(await attemptPressure(h2), null, 'forbid 档继续拦')
})

test('拦截计数：manual-repeat 递增，新回合归 1，state.json 按 refusedTurn 匹配供给', async () => {
  const h = mockHarness({ tier: 'manual', tokens: 90000, contextWindow: 100000 })
  await preStep(h, 1)
  assert.equal(await attemptPressure(h), null, '首次 ask（计 1）')
  const s1 = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })
  assert.equal(s1.json.repeatCount, 1)
  await attemptPressure(h)
  await attemptSwitch(h)
  const s2 = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })
  assert.equal(s2.json.repeatCount, 3, '两次静默重试 → 计 3')
  assert.equal(s2.json.event.why, 'manual-ask', '事件本身不刷新')
  const sOld = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=9` })
  assert.equal(sOld.json.repeatCount, null, '回合不匹配不供给（老条不串数）')
  turnEnd(h, 1)
  await preStep(h, 2)
  assert.equal(await attemptPressure(h), null, '回合 2 重新询问')
  const s3 = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=2` })
  assert.equal(s3.json.repeatCount, 1, '新回合归 1')
  const sBack = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })
  assert.equal(sBack.json.repeatCount, null, '老回合条不再显示计数')
})

test('state.json：未知会话 → none；GET 不改变状态（peek 语义）', async () => {
  const h = mockHarness({ tier: 'temporary' })
  const none = await callRoute(h, '/refuse-compaction/state.json', { query: 'sessionId=unknown&turn=1' })
  assert.equal(none.json.phase, 'none')
  assert.equal(none.json.tier, 'temporary')
  // GET 前后状态不变：临时窗不因轮询提前武装/消费
  await preStep(h, 1)
  const s1 = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })
  assert.equal(s1.json.tier, 'temporary')
  assert.equal(s1.json.currentTurn, 1)
  assert.equal(s1.json.promptBar, true)
  const s2 = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })
  assert.equal(s2.json.tier, 'temporary', 'GET 幂等')
  turnEnd(h, 1)
  await preStep(h, 2)
  const s3 = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=2` })
  assert.equal(s3.json.tier, 'temporary')
  turnEnd(h, 2)
  await preStep(h, 3)
  await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=3` })
  turnEnd(h, 3)
  await preStep(h, 4)
  const s4 = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=4` })
  assert.equal(s4.json.tier, 'manual', '过期后报告已切回手动拒绝')
})

test('state.json：promptBar=false 上报（客户端据此不渲染提示条）', async () => {
  const h = mockHarness({ tier: 'manual', promptBar: false })
  const s = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })
  assert.equal(s.json.promptBar, false)
})

/* -------------------------------------------------------------------------- */
/* F1 压力快照：压缩点直接读活引擎 config（不再依赖 dsh-compaction-policy）      */
/* -------------------------------------------------------------------------- */

test('state.json v2：现算压力快照（占用/token/窗口/压缩点/生效比例）', async () => {
  const h = mockHarness({ tier: 'off', tokens: 162000, contextWindow: 262144 })
  await preStep(h, 1) // noteAgent 记录 session（快照数据源）
  const s = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })
  assert.equal(s.json.occupancyTokens, 162000)
  assert.equal(s.json.contextWindow, 262144)
  const expected = Math.floor(Math.min(262144 * 0.9, 262144 - 32768))
  assert.equal(s.json.compactionPoint, expected, '读活引擎默认配置（0.9 / 32768，不扣输出预留）')
  assert.equal(s.json.effectiveRatio, expected / 262144)
  assert.equal(s.json.occupancy, 162000 / 262144)
})

test('压缩点读活引擎 config：thresholdRatio / headroomTokens + modelPolicies 精确覆盖', async () => {
  const W = 262144
  const h = mockHarness({ tier: 'off', tokens: 162000, contextWindow: W, engineConfig: { thresholdRatio: 0.75, headroomTokens: 0 } })
  await preStep(h, 1)
  const s = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })
  assert.equal(s.json.compactionPoint, Math.floor(W * 0.75), '活引擎配置直接决定压缩点')
  // 精确 provider/model 覆盖优先于引擎默认
  const h2 = mockHarness({
    tier: 'off', tokens: 0, contextWindow: W,
    engineConfig: {
      thresholdRatio: 0.9, headroomTokens: 32768,
      modelPolicies: [{ provider: 'test-provider', model: 'test-model', thresholdRatio: 0.5, headroomTokens: 1000 }],
    },
  })
  await preStep(h2, 1)
  const s2 = await callRoute(h2, '/refuse-compaction/state.json', { query: `sessionId=${h2.sid}&turn=1` })
  assert.equal(s2.json.compactionPoint, Math.floor(Math.min(W * 0.5, W - 1000)), 'modelPolicies 覆盖生效')
  // 其它路由不命中精确覆盖 → 用引擎默认
  const h3 = mockHarness({
    tier: 'off', tokens: 0, contextWindow: W,
    engineConfig: {
      thresholdRatio: 0.7, headroomTokens: 2000,
      modelPolicies: [{ provider: 'other', model: 'test-model', thresholdRatio: 0.2, headroomTokens: 0 }],
    },
  })
  await preStep(h3, 1)
  const s3 = await callRoute(h3, '/refuse-compaction/state.json', { query: `sessionId=${h3.sid}&turn=1` })
  assert.equal(s3.json.compactionPoint, Math.floor(Math.min(W * 0.7, W - 2000)), '不命中的 modelPolicies 不生效')
})

test('解耦：不注入 loader、存在 dsh-compaction-policy 行也不影响压缩点', async () => {
  const W = 262144
  assert.deepEqual([...inject].sort(), ['agentPresets', 'llm', 'tokenMeter'], '不再硬依赖 loader')
  const h = mockHarness({ tier: 'off', tokens: 0, contextWindow: W, engineConfig: { thresholdRatio: 0.9, headroomTokens: 32768 } })
  // 即使宿主里存在一条语义不同的 compaction-policy 行，插件也不应读取它
  h.ctx.loader = {
    store: { row1: { options: { id: 'compaction-policy', name: 'dsh-compaction-policy', config: { enabled: true, triggerRatio: 0.2, headroomTokens: 0 } } } },
    entries: function * () { yield this.store.row1 },
  }
  await preStep(h, 1)
  const s = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })
  assert.equal(s.json.compactionPoint, Math.floor(Math.min(W * 0.9, W - 32768)), '只认引擎配置')
  // 引擎配置读不到 → 回退当前 DSH 默认 0.9 / 32768
  const h2 = mockHarness({ tier: 'off', tokens: 0, contextWindow: W, engine: makeEngine({ config: null }) })
  await preStep(h2, 1)
  const s2 = await callRoute(h2, '/refuse-compaction/state.json', { query: `sessionId=${h2.sid}&turn=1` })
  assert.equal(s2.json.compactionPoint, Math.floor(Math.min(W * 0.9, W - 32768)), 'config 缺失按新默认回退')
  const scan = traceEvents(h2.traceStart).find(e => e.ev === 'engine-policy' && e.when === 'mount')
  assert.ok(scan, 'mount 时有 engine-policy 追踪')
  assert.equal(scan.legacyThreshold, false)
})

test('旧宿主兼容：<=0.4.0-alpha.1（timer 键）用旧公式与旧默认（扣 reserved）', async () => {
  const W = 262144
  const h = mockHarness({
    tier: 'off', tokens: 0, contextWindow: W, legacyHost: true, maxTokens: 100000,
    engineConfig: { thresholdRatio: 0.8, headroomTokens: 65536 },
  })
  await preStep(h, 1)
  const s = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })
  assert.equal(s.json.compactionPoint, Math.floor(Math.min(W * 0.8, W - 100000 - 65536)), '旧公式扣请求输出预留')
  // 旧宿主读不到引擎 config → 旧默认 0.8 / 65536
  const h2 = mockHarness({ tier: 'off', tokens: 0, contextWindow: W, legacyHost: true, maxTokens: 100000, engine: makeEngine({ config: null }) })
  await preStep(h2, 1)
  const s2 = await callRoute(h2, '/refuse-compaction/state.json', { query: `sessionId=${h2.sid}&turn=1` })
  assert.equal(s2.json.compactionPoint, Math.floor(Math.min(W * 0.8, W - 100000 - 65536)), '旧宿主回退旧默认')
  const scan = traceEvents(h2.traceStart).find(e => e.ev === 'engine-policy' && e.when === 'mount')
  assert.equal(scan?.legacyThreshold, true)
})

test('压缩点回退：预算非正时退回窗口比例（不抛错）', async () => {
  const W = 262144
  const h = mockHarness({ tier: 'off', tokens: 0, contextWindow: W, engineConfig: { thresholdRatio: 0.75, headroomTokens: W } })
  await preStep(h, 1)
  const s = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })
  assert.equal(s.json.compactionPoint, Math.floor(W * 0.75))
})

test('F1 数据链：decide 路径占用率与 state.json 快照同源（pressureSnapshot）', async () => {
  // tokens 92000/100000 = 0.92 ≥ 0.9 → temporary 切 manual（decide 用同一快照口径）
  const h = mockHarness({ tier: 'temporary', tokens: 92000, contextWindow: 100000 })
  await preStep(h, 1)
  assert.equal(await attemptPressure(h), null)
  const switched = traceEvents(h.traceStart).find(e => e.ev === 'tier-switch')
  assert.equal(switched.occupancy, 0.92)
  const s = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })
  assert.equal(s.json.occupancy, 0.92, 'state.json 与 decide 同口径')
  assert.equal(s.json.compactionPoint, 67232)
})

/* -------------------------------------------------------------------------- */
/* 提示条按钮路由：refuse / quiet（会话级静默）                                   */
/* -------------------------------------------------------------------------- */

test('quiet temporary：本回合起拦 3 回合（事件带还剩N回合），到期切回 manual 询问', async () => {
  const h = mockHarness({ tier: 'manual', tokens: 85000, contextWindow: 100000 })
  await preStep(h, 4)
  assert.equal(await attemptPressure(h), null, 'manual 首次询问拦截')
  const quiet = await callRoute(h, '/refuse-compaction/quiet', { method: 'POST', query: `sessionId=${h.sid}&mode=temporary` })
  assert.equal(quiet.json.ok, true)
  assert.equal(quiet.json.mode, 'temporary')
  assert.equal(quiet.json.expiresAtTurn, 6, '回合 4 起 3 回合：4/5/6')
  // 本回合后续尝试：临时档静默拦（不再询问）
  assert.equal(await attemptPressure(h), null)
  const blocked = traceEvents(h.traceStart).filter(e => e.ev === 'compaction-blocked' && e.why === 'temporary')
  assert.equal(blocked.length, 1)
  assert.equal(blocked[0].expiresAtTurn, 6)
  turnEnd(h, 4)
  await preStep(h, 5)
  assert.equal(await attemptPressure(h), null, '回合 5 继续拦')
  turnEnd(h, 5)
  await preStep(h, 6)
  assert.equal(await attemptPressure(h), null, '回合 6 继续拦（还剩1回合）')
  turnEnd(h, 6)
  await preStep(h, 7)
  assert.equal(await attemptPressure(h), null, '回合 7 过期 → manual 重新询问')
  const expired = traceEvents(h.traceStart).find(e => e.ev === 'tier-expired')
  assert.equal(expired.to, 'manual')
  const reAsk = traceEvents(h.traceStart).filter(e => e.ev === 'compaction-blocked' && e.turn === 7)
  assert.equal(reAsk[0].why, 'manual-ask')
})

test('quiet temporary（中断回合）：以询问条回合为锚武装，跳过死回合（还剩3/2/1 不跳档）', async () => {
  const h = mockHarness({ tier: 'manual', tokens: 85000, contextWindow: 100000 })
  // 回合 5 被中断：pre-step 走了（currentTurn=5），turn-stopping 不走
  // （dsh-agent-loop 中止路径设 turnEnds={kind:'aborted'} 后 rethrow）
  await preStep(h, 5)
  assert.equal(await attemptPressure(h), null, '中断前的 manual 询问拦截')
  // 在死回合 5 的条上点"三回合内不再询问"（客户端带上条目回合 5）
  const quiet = await callRoute(h, '/refuse-compaction/quiet', { method: 'POST', query: `sessionId=${h.sid}&mode=temporary&turn=5` })
  assert.equal(quiet.json.expiresAtTurn, 8, 'base = max(currentTurn=5, 条回合5+1=6) = 6 → 覆盖 6/7/8')
  assert.equal(quiet.json.turn, 5, '事件仍落在点击的条上（currentTurn 未推进）')
  // 回合 6/7/8 全拦（三回合语义兑现），回合 9 过期 → manual 重新询问
  await preStep(h, 6)
  assert.equal(await attemptPressure(h), null, '回合 6 拦')
  turnEnd(h, 6)
  await preStep(h, 7)
  assert.equal(await attemptPressure(h), null, '回合 7 拦')
  turnEnd(h, 7)
  await preStep(h, 8)
  assert.equal(await attemptPressure(h), null, '回合 8 拦')
  turnEnd(h, 8)
  await preStep(h, 9)
  assert.equal(await attemptPressure(h), null, '回合 9 过期 → manual 重新询问')
  const expired = traceEvents(h.traceStart).find(e => e.ev === 'tier-expired')
  assert.equal(expired.to, 'manual')
})

test('quiet forbid：本会话驳回全部自动压缩（含溢出），全局改档解除', async () => {
  const h = mockHarness({ tier: 'manual', tokens: 90000 })
  await preStep(h, 2)
  const quiet = await callRoute(h, '/refuse-compaction/quiet', { method: 'POST', query: `sessionId=${h.sid}&mode=forbid` })
  assert.equal(quiet.json.ok, true)
  assert.equal(quiet.json.mode, 'forbid')
  assert.equal(await attemptPressure(h), null, '压力拦')
  assert.equal(await attemptSwitch(h), null, '模型切换拦')
  assert.equal(await attemptOverflow(h), null, '溢出也拦（forbid 语义）')
  // 全局改档 → 清全部会话覆盖 → 解除
  h.config.tier = cell('off')
  h.engine.result = { shadowedSeqs: [9] }
  assert.deepEqual(await attemptPressure(h), { shadowedSeqs: [9] }, '改档清覆盖后放行')
})

test('clear-override：清会话覆盖（仪表快切配套），清后按全局档重新决策', async () => {
  const h = mockHarness({ tier: 'manual', tokens: 90000 })
  await preStep(h, 2)
  await callRoute(h, '/refuse-compaction/quiet', { method: 'POST', query: `sessionId=${h.sid}&mode=forbid` })
  assert.equal(await attemptPressure(h), null, '覆盖生效中照拦')
  const cleared = await callRoute(h, '/refuse-compaction/clear-override', { method: 'POST', query: `sessionId=${h.sid}` })
  assert.equal(cleared.json.ok, true)
  assert.equal(cleared.json.cleared, true, '确有覆盖被清')
  const traceClear = traceEvents(h.traceStart).find(e => e.ev === 'override-clear')
  assert.ok(traceClear, 'override-clear trace')
  // 清覆盖后按全局档（manual）重新决策：refusedTurn 一并清了 → 本回合重新询问
  assert.equal(await attemptPressure(h), null, '全局 manual → 重新询问拦截')
  const reAsk = traceEvents(h.traceStart).filter(e => e.ev === 'compaction-blocked' && e.why === 'manual-ask')
  assert.ok(reAsk.length >= 1, '清覆盖后回到 manual 询问语义')
  // 无覆盖时再清：幂等，cleared=false
  const again = await callRoute(h, '/refuse-compaction/clear-override', { method: 'POST', query: `sessionId=${h.sid}` })
  assert.equal(again.json.ok, true)
  assert.equal(again.json.cleared, false)
})

test('refuse：提示条翻"已拒绝"灰态，回合内后续静默拦，下一回合重新询问', async () => {
  const h = mockHarness({ tier: 'manual', tokens: 90000 })
  await preStep(h, 3)
  assert.equal(await attemptPressure(h), null, '首次询问拦截')
  const refused = await callRoute(h, '/refuse-compaction/refuse', { method: 'POST', query: `sessionId=${h.sid}` })
  assert.equal(refused.json.ok, true)
  const state = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=3` })
  assert.equal(state.json.phase, 'refused', '提示条翻灰态')
  assert.equal(state.json.event.kind, 'refused')
  // 回合内后续：静默拦（manual-repeat，不刷事件）
  assert.equal(await attemptPressure(h), null)
  const state2 = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=3` })
  assert.equal(state2.json.phase, 'refused', '拒绝态保持')
  turnEnd(h, 3)
  await preStep(h, 4)
  assert.equal(await attemptPressure(h), null, '下一回合重新询问')
})

/* -------------------------------------------------------------------------- */
/* 9. 路由准入（v0.2.12）：本机网页不能改写档位                                  */
/* -------------------------------------------------------------------------- */

test('准入：宿主栅栏放行 → 路由照常执行', async () => {
  const h = mockHarness({ tier: 'off', fence: { requestRejection: () => undefined } })
  const state = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}` })
  assert.equal(state.code, 200)
  assert.equal(state.json.phase, 'none')
})

test('准入：宿主栅栏回 403 → 拒绝且 handler 不执行', async () => {
  const h = mockHarness({ tier: 'off', fence: { requestRejection: () => 403 } })
  const refused = await callRoute(h, '/refuse-compaction/allow', { method: 'POST', query: `sessionId=${h.sid}` })
  assert.equal(refused.code, 403)
  assert.equal(refused.json.ok, false)
  assert.equal(refused.json.error, 'forbidden')
  const events = traceEvents(h.traceStart)
  assert.ok(events.some(e => e.ev === 'route-rejected' && e.status === 403), '拒绝必须留痕')
})

test('准入：宿主栅栏回 401 → 区分未认证', async () => {
  const h = mockHarness({ tier: 'off', fence: { requestRejection: () => 401 } })
  const refused = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}` })
  assert.equal(refused.code, 401)
  assert.equal(refused.json.error, 'unauthorized')
})

test('准入：栅栏自身抛异常 → 403（fail-closed，绝不静默放行）', async () => {
  const h = mockHarness({
    tier: 'off',
    fence: { requestRejection: () => { throw new Error('boom') } },
  })
  const res = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}` })
  assert.equal(res.code, 403)
  assert.ok(traceEvents(h.traceStart).some(e => e.ev === 'route-fence-error'))
})

test('准入：无栅栏时跨站 Origin 被拒；DNS 重绑定的同源相等也不行', async () => {
  const h = mockHarness({ tier: 'off' })
  const cross = await callRoute(h, '/refuse-compaction/allow', {
    method: 'POST',
    query: `sessionId=${h.sid}`,
    headers: { host: '127.0.0.1:5173', origin: 'http://evil.example' },
  })
  assert.equal(cross.code, 403, '跨站 Origin 必须拒')
  // 重绑定：Origin 与 Host 相同，但 Host 不是回环权威 —— 这一层是 Origin 相等拦不住的
  const rebound = await callRoute(h, '/refuse-compaction/allow', {
    method: 'POST',
    query: `sessionId=${h.sid}`,
    headers: { host: 'evil.example', origin: 'http://evil.example' },
  })
  assert.equal(rebound.code, 403, '非回环 Host 必须拒')
  const sandboxed = await callRoute(h, '/refuse-compaction/allow', {
    method: 'POST',
    query: `sessionId=${h.sid}`,
    headers: { host: '127.0.0.1:5173', origin: 'null' },
  })
  assert.equal(sandboxed.code, 403, 'Origin: null（沙箱 iframe / data: 文档）必须拒')
})

test('准入：无栅栏时同源回环放行；Host 缺失也放行（桌面代理会剥掉头再签 cookie）', async () => {
  const h = mockHarness({ tier: 'off' })
  const sameOrigin = await callRoute(h, '/refuse-compaction/state.json', {
    query: `sessionId=${h.sid}`,
    headers: { host: '127.0.0.1:5173', origin: 'http://127.0.0.1:5173' },
  })
  assert.equal(sameOrigin.code, 200, '同源回环是仪表自己的调用')
  const localhost = await callRoute(h, '/refuse-compaction/state.json', {
    query: `sessionId=${h.sid}`,
    headers: { host: 'localhost:5173' },
  })
  assert.equal(localhost.code, 200)
  const stripped = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}` })
  assert.equal(stripped.code, 200, '无 Host（被代理剥离）不得误伤')
})

test('准入：回环逐段校验，127.0.0.1.evil.example 不算回环', async () => {
  const h = mockHarness({ tier: 'off' })
  const res = await callRoute(h, '/refuse-compaction/state.json', {
    query: `sessionId=${h.sid}`,
    headers: { host: '127.0.0.1.evil.example' },
  })
  assert.equal(res.code, 403)
})

/* -------------------------------------------------------------------------- */
/* 10. 截断自动恢复（auto-resume）                                              */
/* -------------------------------------------------------------------------- */

/** turn/end 事件：session/event 监听器的输入。 */
function turnEndEvent(turn, kind = 'max-tokens') {
  return { type: 'turn/end', seq: 9000 + turn, data: { turn, reason: { kind } } }
}

/** 走真实入口：ctx.on('session/event') 的监听器。 */
async function fireTurnEnd(h, turn, kind = 'max-tokens') {
  const listener = h.listeners['session/event']
  assert.ok(listener, 'apply 未注册 session/event')
  const returned = await listener(h.session, turnEndEvent(turn, kind))
  // 真实的 agent 会把 followup 消息取走开新一轮；mock 里手动消费，模拟该时序。
  h.agent.inbox.nextTurn.length = 0
  return returned
}

/** 一段最小可信表面：system + turn1 + turn2（turn2 是被截断的那一轮）。 */
function twoTurnSurface() {
  return [
    { seq: 1, type: 'system/message', data: {} },
    { seq: 2, type: 'user/message', data: { turn: 1, message: { content: [{ type: 'text', text: 'old request' }] } } },
    { seq: 3, type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: 'old answer' }] } } },
    { seq: 4, type: 'user/message', data: { turn: 2, message: { content: [{ type: 'text', text: 'latest request' }] } } },
    { seq: 5, type: 'assistant/message', data: { turn: 2, message: { content: [{ type: 'text', text: 'truncated answer' }] } } },
  ]
}

/**
 * 把 fixture surface 事件投影成摘要 input.messages（模拟 DSH buildSummarizationInput：
 * system 头 + 被 shadow 区间派生的消息）。真实 user/message 的 data 就是
 * { role, content, source, id }；fixture 里还在 data.message.content 上，这里两种都收。
 */
function messagesFromSurface(surface, { fromSeq = -Infinity, toSeq = Infinity } = {}) {
  const messages = []
  for (const event of surface) {
    if (event.seq < fromSeq || event.seq > toSeq) continue
    if (event.type === 'user/message') {
      const data = event.data ?? {}
      const content = data.message?.content ?? data.content
      if (!Array.isArray(content)) continue
      messages.push({ role: 'user', ...(data.source === undefined ? {} : { source: data.source }), content })
    } else if (event.type === 'assistant/message') {
      const data = event.data ?? {}
      const content = data.message?.content ?? data.content
      if (!Array.isArray(content)) continue
      messages.push({ role: 'assistant', ...(data.message?.source === undefined ? {} : { source: data.message.source }), content })
    } else if (event.type === 'tool/result') {
      const content = event.data?.message?.content
      if (Array.isArray(content)) messages.push({ role: 'tool', content })
    }
  }
  return messages
}

/** twoTurnSurface 的「整段被压缩区间」input（两个回合都在区间里）。 */
function twoTurnInput() {
  return { messages: messagesFromSurface(twoTurnSurface()) }
}

/**
 * 真实形状的压缩区间 fixture：user/message 的 data 直接是 { role, content, source, id }，
 * 没有 data.turn、没有 data.message 包裹（与真实 session 日志一致）。
 * 里面混入宿主注入的 user-role 消息、tool 结果、reasoning，用来验证过滤。
 */
function realSpanMessages() {
  return [
    { role: 'system', content: [{ type: 'text', text: 'SYSTEM NOISE' }] },
    { role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'RUNTIME CONTEXT NOISE' }] },
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'first request' }] },
    { role: 'assistant', content: [{ type: 'reasoning', text: 'SECRET_REASONING' }, { type: 'text', text: 'first answer' }] },
    { role: 'tool', content: [{ type: 'text', text: 'TOOL RESULT NOISE' }] },
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'second request' }] },
    { role: 'user', source: { kind: 'skill-catalog' }, content: [{ type: 'text', text: 'SKILL CATALOG NOISE' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'second answer' }, { type: 'tool-call', name: 'read_file' }] },
    { role: 'user', source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: 'OLD CHECKPOINT NOISE' }] },
    { role: 'user', source: { kind: 'time-context' }, content: [{ type: 'text', text: 'TIME NOISE' }] },
    { role: 'user', source: { kind: 'agent-instructions' }, content: [{ type: 'text', text: 'INSTRUCTIONS NOISE' }] },
  ]
}

test('自动恢复：max-tokens 结束 → 自动排队一条「继续」（插件自有 source）', async () => {
  const h = mockHarness({ tier: 'off', autoResume: 'continue' })
  await fireTurnEnd(h, 1)
  assert.equal(h.agent.followups.length, 1, '必须自动继续一次')
  const message = h.agent.followups[0]
  assert.equal(message.role, 'user')
  assert.equal(message.source.kind, 'refuse-compaction:auto-resume')
  assert.match(message.content[0].text, /继续/)
  const fired = traceEvents(h.traceStart).find(e => e.ev === 'resume-fire')
  assert.equal(fired?.mode, 'continue')
  assert.equal(fired?.attempt, 1)
})

test('自动恢复：aborted / error / completed 一律不触发', async () => {
  const h = mockHarness({ tier: 'off', autoResume: 'continue' })
  await fireTurnEnd(h, 1, 'aborted')
  await fireTurnEnd(h, 2, 'error')
  await fireTurnEnd(h, 3, 'completed')
  assert.equal(h.agent.followups.length, 0)
  assert.equal(traceEvents(h.traceStart).filter(e => e.ev === 'resume-fire').length, 0)
})

test('自动恢复：off 档完全不动作（默认关闭）', async () => {
  const h = mockHarness({ tier: 'manual' })
  await fireTurnEnd(h, 1)
  assert.equal(h.agent.followups.length, 0)
})

test('自动恢复：用户已排队输入 → 不抢话（resume-skip user-pending）', async () => {
  const h = mockHarness({ tier: 'off', autoResume: 'continue' })
  h.agent.inbox.nextTurn.push({ id: 'user-typed', source: { kind: 'user' } })
  await fireTurnEnd(h, 1)
  assert.equal(h.agent.followups.length, 0, '用户先说话')
  const skip = traceEvents(h.traceStart).find(e => e.ev === 'resume-skip')
  assert.equal(skip?.reason, 'user-pending')
})

test('自动恢复：连续上限 2 次后停手；用户新消息重置计数', async () => {
  const h = mockHarness({ tier: 'off', autoResume: 'continue', autoResumeMax: 2 })
  await fireTurnEnd(h, 1)
  await fireTurnEnd(h, 2)
  await fireTurnEnd(h, 3)
  assert.equal(h.agent.followups.length, 2, '第三次必须停手')
  const exhausted = traceEvents(h.traceStart).find(e => e.ev === 'resume-exhausted')
  assert.equal(exhausted?.attempts, 2)
  // 用户真的插话 → 计数归零，可再次恢复
  await preStep(h, 4, [{ source: { kind: 'user' }, content: [{ type: 'text', text: '我自己来' }] }])
  await fireTurnEnd(h, 4)
  assert.equal(h.agent.followups.length, 3)
})

test('自动恢复 continue 档：低占用时绝不压缩（不调 compactRegion）', async () => {
  const h = mockHarness({
    tier: 'off',
    autoResume: 'recover',
    contextWindow: 100000,
    tokens: 5000,
    maxTokens: 32768,
    surfaceEvents: twoTurnSurface(),
  })
  await fireTurnEnd(h, 2)
  await preStep(h, 3, [h.agent.followups[0]])
  assert.equal(h.engine.regionCalls.length, 0, '剩余输出空间充足 → 只继续')
  const fired = traceEvents(h.traceStart).find(e => e.ev === 'resume-fire')
  assert.equal(fired?.compress, false)
  assert.equal(fired?.remaining, 100000 - 5000 - 32768)
})

test('自动恢复 recover 档：剩余空间不足 → 只压「被截断轮之前」，该轮原样保留', async () => {
  const h = mockHarness({
    tier: 'off',
    autoResume: 'recover',
    contextWindow: 61440,
    tokens: 50000,
    maxTokens: 32768,
    maxTokens: 32768,
    surfaceEvents: twoTurnSurface(),
  })
  await fireTurnEnd(h, 2)
  assert.equal(h.agent.followups.length, 1)
  await preStep(h, 3, [h.agent.followups[0]])
  assert.deepEqual(h.engine.regionCalls, [{ start: 2, end: 3 }], 'start 跳过 system 头，end 停在被截断轮之前')
  const compacted = traceEvents(h.traceStart).find(e => e.ev === 'resume-compact')
  assert.equal(compacted?.brokenTurn, 2)
  assert.equal(compacted?.shadowed, 2)
})

test('自动恢复：无可压范围（只有被截断的一轮）→ 跳过压缩但仍继续', async () => {
  const h = mockHarness({
    tier: 'off',
    autoResume: 'recover',
    contextWindow: 61440,
    tokens: 50000,
    maxTokens: 32768,
    surfaceEvents: [
      { seq: 1, type: 'system/message', data: {} },
      { seq: 2, type: 'user/message', data: { turn: 2, message: { content: [{ type: 'text', text: 'only turn' }] } } },
      { seq: 3, type: 'assistant/message', data: { turn: 2, message: { content: [{ type: 'text', text: 'cut' }] } } },
    ],
  })
  await fireTurnEnd(h, 2)
  await preStep(h, 3, [h.agent.followups[0]])
  assert.equal(h.engine.regionCalls.length, 0)
  const skip = traceEvents(h.traceStart).find(e => e.ev === 'resume-compact-skip')
  assert.equal(skip?.reason, 'no-range')
})

test('自动恢复：压缩失败只降级为「继续」，不抛不给引擎补二次压缩', async () => {
  const engine = makeEngine({ failRegion: new Error('summary blew up') })
  const h = mockHarness({
    tier: 'off',
    autoResume: 'recover',
    engine,
    contextWindow: 61440,
    tokens: 50000,
    maxTokens: 32768,
    surfaceEvents: twoTurnSurface(),
  })
  await fireTurnEnd(h, 2)
  await preStep(h, 3, [h.agent.followups[0]])
  const failure = traceEvents(h.traceStart).find(e => e.ev === 'resume-compact-fail')
  assert.match(failure?.err ?? '', /summary blew up/)
  // 失败不得设置 resume-hold：引擎本回合仍可自行压缩
  assert.equal(traceEvents(h.traceStart).filter(e => e.ev === 'resume-hold').length, 0)
})

test('自动恢复：压缩成功 → 本回合引擎不再二次压缩（resume-hold）', async () => {
  const h = mockHarness({
    tier: 'off',
    autoResume: 'recover',
    contextWindow: 61440,
    tokens: 50000,
    maxTokens: 32768,
    surfaceEvents: twoTurnSurface(),
  })
  await fireTurnEnd(h, 2)
  await preStep(h, 3, [h.agent.followups[0]])
  assert.deepEqual(await attemptPressure(h), null, '恢复压缩刚落地 → 压力路径直接 no-op')
  assert.equal(h.engine.pressureCalls.length, 0)
  assert.ok(traceEvents(h.traceStart).some(e => e.ev === 'resume-hold'))
})

test('自动恢复摘要：包装 summarize 时带上只读尾部 + 独立输出上限', async () => {
  const captured = []
  async function* fakeStream(options) {
    captured.push(options)
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '## Next Step\n- keep going' } }
    yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } }
    yield { type: 'finish', reason: { kind: 'completed' } }
  }
  const h = mockHarness({
    tier: 'off',
    autoResume: 'recover',
    contextWindow: 61440,
    tokens: 50000,
    maxTokens: 32768,
    surfaceEvents: twoTurnSurface(),
    llmStream: fakeStream,
  })
  await fireTurnEnd(h, 2)
  await preStep(h, 3, [h.agent.followups[0]])
  assert.equal(captured.length, 1, '一次旁路摘要请求')
  const options = captured[0]
  assert.equal(options.purpose, 'compaction')
  assert.equal(options.maxTokens, 4096, '摘要请求绝不能沿用会话 32k 的输出预留')
  const last = options.messages[options.messages.length - 2]
  const tailText = JSON.stringify(last)
  assert.match(tailText, /MOST RECENT TURN/, '指令前必须带只读尾部前言')
  assert.match(tailText, /truncated answer/, '尾部必须含被截断轮的可见内容')
  assert.doesNotMatch(tailText, /reasoning/, '绝不把 reasoning 塞进摘要请求')
})

/* -------------------------------------------------------------------------- */
/* 11. 输出预算守门（output guard / A）                                         */
/* -------------------------------------------------------------------------- */

/** 走真实入口：ctx.on('agent/request') 的 waterfall 监听器。 */
async function fireRequest(h, proposed = { provider: 'test-provider', model: 'test-model', maxTokens: 32768 }) {
  const listener = h.listeners['agent/request']
  assert.ok(listener, 'apply 未注册 agent/request')
  return listener({ agent: h.agent, turn: 1, step: 1, signal: new AbortController().signal }, async () => proposed)
}

/** 压缩点压到 20,000（引擎 thresholdRatio 0.2、headroom 0）：便于在 100k 窗口里造出「越过压缩点」。 */
const GUARD_ENGINE_CONFIG = { thresholdRatio: 0.2, headroomTokens: 0 }

test('输出守门：未越过压缩点 → 原样返回（正常回合绝不碰 maxTokens）', async () => {
  const h = mockHarness({
    tier: 'manual',
    contextWindow: 100000,
    tokens: 5000,
    maxTokens: 32768,
    engineConfig: GUARD_ENGINE_CONFIG,
  })
  const out = await fireRequest(h)
  assert.equal(out.maxTokens, 32768)
  assert.equal(traceEvents(h.traceStart).filter(e => e.ev === 'output-guard').length, 0)
})

test('输出守门：越过压缩点且预算不足 → 压到「窗口 − 已用 − 4096」', async () => {
  const h = mockHarness({
    tier: 'forbid',
    contextWindow: 100000,
    tokens: 70000,
    maxTokens: 32768,
    engineConfig: GUARD_ENGINE_CONFIG,
  })
  const out = await fireRequest(h)
  assert.equal(out.maxTokens, 100000 - 70000 - 4096)
  const guard = traceEvents(h.traceStart).find(e => e.ev === 'output-guard')
  assert.equal(guard?.configured, 32768)
  assert.equal(guard?.clamped, 25904)
  assert.equal(guard?.compactionPoint, 20000)
  // 其余字段原样保留（provider/model 不得改动）
  assert.equal(out.provider, 'test-provider')
  assert.equal(out.model, 'test-model')
})

test('输出守门：预算已够（剩余空间大于配置上限）→ 不压', async () => {
  const h = mockHarness({
    tier: 'manual',
    contextWindow: 100000,
    tokens: 25000,
    maxTokens: 32768,
    engineConfig: GUARD_ENGINE_CONFIG,
  })
  const out = await fireRequest(h)
  assert.equal(out.maxTokens, 32768, '25,000 已过压缩点，但 100k−25k−4096 > 32768')
})

test('输出守门：压到 1024 以下就没有意义 → 跳过，交给溢出恢复', async () => {
  const h = mockHarness({
    tier: 'forbid',
    contextWindow: 100000,
    tokens: 99000,
    maxTokens: 32768,
    engineConfig: GUARD_ENGINE_CONFIG,
  })
  const out = await fireRequest(h)
  assert.equal(out.maxTokens, 32768, '不压，保持原值')
  const skip = traceEvents(h.traceStart).find(e => e.ev === 'output-guard-skip')
  assert.equal(skip?.budget, -3096)
})

test('输出守门：profile 未显式写 outputGuard → 默认开启（0.4.10 真机 75.8% 处 400 的根因）', async () => {
  const h = mockHarness({
    tier: 'manual',
    contextWindow: 100000,
    tokens: 70000,
    maxTokens: 32768,
    engineConfig: GUARD_ENGINE_CONFIG,
  })
  delete h.config.outputGuard // 模拟 profile 里没写：旧代码 === 'auto' 为 false → 守门静默失效
  const out = await fireRequest(h)
  assert.equal(out.maxTokens, 100000 - 70000 - 4096, '未显式配置也应按 schema 默认 auto 启用')
  assert.ok(traceEvents(h.traceStart).some(e => e.ev === 'output-guard'))
})

test('输出守门：off 档完全不动作', async () => {
  const h = mockHarness({
    tier: 'forbid',
    contextWindow: 100000,
    tokens: 70000,
    maxTokens: 32768,
    engineConfig: GUARD_ENGINE_CONFIG,
    outputGuard: 'off',
  })
  const out = await fireRequest(h)
  assert.equal(out.maxTokens, 32768)
  assert.equal(traceEvents(h.traceStart).filter(e => e.ev === 'output-guard').length, 0)
})

test('输出守门：maxTokens 缺失 → 不动（不凭空造一个上限）', async () => {
  const h = mockHarness({
    tier: 'forbid',
    contextWindow: 100000,
    tokens: 70000,
    engineConfig: GUARD_ENGINE_CONFIG,
  })
  const out = await fireRequest(h, { provider: 'test-provider', model: 'test-model' })
  assert.equal(out.maxTokens, undefined)
})

test('输出守门：state.json 现算 armed / effective（仪表提醒的数据源）', async () => {
  const h = mockHarness({
    tier: 'forbid',
    contextWindow: 100000,
    tokens: 70000,
    maxTokens: 32768,
    engineConfig: GUARD_ENGINE_CONFIG,
  })
  const res = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}` })
  assert.equal(res.code, 200)
  const guard = res.json.outputGuard
  assert.equal(guard.enabled, true)
  assert.equal(guard.armed, true)
  assert.equal(guard.configured, 32768)
  assert.equal(guard.effective, 25904)
  assert.equal(guard.remaining, 30000)
  assert.equal(guard.safety, 4096)
})

test('输出守门：未越线时 state.json 的 armed=false（仪表不提醒）', async () => {
  const h = mockHarness({
    tier: 'manual',
    contextWindow: 100000,
    tokens: 5000,
    maxTokens: 32768,
    engineConfig: GUARD_ENGINE_CONFIG,
  })
  const res = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}` })
  assert.equal(res.json.outputGuard.armed, false)
  assert.equal(res.json.outputGuard.effective, 32768)
})

test('输出守门：档位「关闭」时整条停用（即使开关打开、已越线）', async () => {
  const h = mockHarness({
    tier: 'off',
    contextWindow: 100000,
    tokens: 70000,
    maxTokens: 32768,
    engineConfig: GUARD_ENGINE_CONFIG,
  })
  const out = await fireRequest(h)
  assert.equal(out.maxTokens, 32768, '关闭档 = 完全放手，不碰输出预算')
  assert.equal(traceEvents(h.traceStart).filter(e => e.ev === 'output-guard').length, 0)
  const res = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}` })
  assert.equal(res.json.outputGuard.enabled, true, '开关本身是开的')
  assert.equal(res.json.outputGuard.armed, false, '但档位关闭 → 不生效')
  assert.equal(res.json.outputGuard.tier, 'off')
})

test('输出守门：临时档同样生效（不是只有禁止档）', async () => {
  const h = mockHarness({
    tier: 'temporary',
    contextWindow: 100000,
    tokens: 70000,
    maxTokens: 32768,
    engineConfig: GUARD_ENGINE_CONFIG,
  })
  const out = await fireRequest(h)
  assert.equal(out.maxTokens, 25904)
  const res = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}` })
  assert.equal(res.json.outputGuard.armed, true)
  assert.equal(res.json.outputGuard.tier, 'temporary')
})

test('自动预热：schema 默认值必须是关闭', () => {
  const cfg = Config({})
  assert.equal(typeof cfg.warmup.get, 'function')
  assert.equal(cfg.warmup.get(), false, '实验功能默认关闭')
})

/* -------------------------------------------------------------------------- */
/* 12. 自动缓存预热（实验）                                                     */
/* -------------------------------------------------------------------------- */

const WARM_MESSAGES = [
  { role: 'system', content: [{ type: 'text', text: 'sys' }] },
  { role: 'user', content: [{ type: 'text', text: 'old' }] },
  { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
  { role: 'user', content: [{ type: 'text', text: 'q' }] },
]

/** 走 llm/stream waterfall 记一条真实请求快照（loop-built：messages[0] 是 system）。 */
async function primeSnapshot(h, messages = WARM_MESSAGES) {
  const listener = h.listeners['llm/stream']
  assert.ok(listener, 'apply 未注册 llm/stream')
  const options = {
    provider: 'test-provider', model: 'test-model',
    messages, system: 'sys',
    tools: [{ name: 'read' }, { name: 'write' }],
    toolHistory: { gen: 1 },
    reasoningEffort: 'high', temperature: 0.7,
    sessionId: h.sid,
  }
  // listener 是 async generator：yield* next()，消费一次即可触发 rememberStreamOptions
  for await (const _ of listener(options, async function* () { yield { type: 'finish' } })) { /* drain */ }
}

/** 走 session/event 的 compaction/end 分支。 */
async function fireCompactionEnd(h, { error } = {}) {
  // mockHarness 的 turn=0 探针 pre-step 是未 await 的异步函数；先让它跑完，
  // 否则它的 cancelPendingWarmup('user-input') 会在我们排程之后才落地。
  await new Promise(r => setTimeout(r, 0))
  const listener = h.listeners['session/event']
  assert.ok(listener, 'apply 未注册 session/event')
  return listener(h.session, {
    type: 'compaction/end', seq: 9500,
    data: { compactionId: 'c1', turn: 3, ...(error === undefined ? {} : { error }) },
  })
}

/** 等定时器 + 预热流跑完（setTimeout(0) 至少一 tick，再给微任务队列几次机会）。 */
async function settleWarmup(ticks = 6) {
  for (let i = 0; i < ticks; i += 1) await new Promise(r => setTimeout(r, 0))
}

test('自动预热：压缩后按压缩后历史发起一次，warmup-done 落 trace', async () => {
  const seen = []
  async function* warmStream(options) {
    seen.push(options)
    yield { type: 'finish', reason: { kind: 'completed' } }
  }
  const h = mockHarness({ warmup: true, warmupIdleMs: 0, llmStream: warmStream, derivedMessages: WARM_MESSAGES })
  await primeSnapshot(h)
  await fireCompactionEnd(h)
  await settleWarmup()

  assert.equal(seen.length, 1, '预热只发一次（不是 cold+hot 两遍）')
  const opts = seen[0]
  assert.equal(opts.maxTokens, 1)
  assert.equal(opts.sessionId, h.sid)
  assert.equal(opts.messages, WARM_MESSAGES, '用 deriveMessages() 的压缩后历史，不用缓存的旧 messages')
  assert.equal(opts.tools.length, 2, 'tools 从快照复用')
  assert.deepEqual(opts.toolHistory, { gen: 1 })

  const done = traceEvents(h.traceStart).filter(e => e.ev === 'warmup-done')
  assert.equal(done.length, 1)
  assert.equal(done[0].messages, WARM_MESSAGES.length)
  assert.equal(done[0].tools, 2)
  assert.ok(traceEvents(h.traceStart).some(e => e.ev === 'warmup-scheduled'))
})

test('自动预热：无快照跳过，不瞎发请求', async () => {
  const seen = []
  async function* warmStream(options) { seen.push(options); yield { type: 'finish' } }
  const h = mockHarness({ warmup: true, warmupIdleMs: 0, llmStream: warmStream, derivedMessages: WARM_MESSAGES })
  // 不 primeSnapshot
  await fireCompactionEnd(h)
  await settleWarmup()
  assert.equal(seen.length, 0)
  assert.ok(traceEvents(h.traceStart).some(e => e.ev === 'warmup-skip' && e.why === 'no-snapshot'))
})

test('自动预热：失败 end（带 error）不触发', async () => {
  const seen = []
  async function* warmStream(options) { seen.push(options); yield { type: 'finish' } }
  const h = mockHarness({ warmup: true, warmupIdleMs: 0, llmStream: warmStream, derivedMessages: WARM_MESSAGES })
  await primeSnapshot(h)
  await fireCompactionEnd(h, { error: 'summarize failed' })
  await settleWarmup()
  assert.equal(seen.length, 0)
  assert.equal(traceEvents(h.traceStart).filter(e => e.ev === 'warmup-scheduled').length, 0)
})

test('自动预热：空闲窗内用户开新轮 → 取消待触发', async () => {
  const seen = []
  async function* warmStream(options) { seen.push(options); yield { type: 'finish' } }
  const h = mockHarness({ warmup: true, warmupIdleMs: 100000, llmStream: warmStream, derivedMessages: WARM_MESSAGES })
  await primeSnapshot(h)
  await fireCompactionEnd(h)
  // 用户立刻插话（带真实 user 消息，非恢复来源）→ pre-step 取消待触发
  await preStep(h, 4, [{ role: 'user', content: [{ type: 'text', text: 'real user' }] }])
  await settleWarmup()
  assert.equal(seen.length, 0, '空闲窗被用户打断 → 预热不该发')
  assert.ok(traceEvents(h.traceStart).some(e => e.ev === 'warmup-skip' && e.stage === 'idle-cancel'))
})

test('自动预热：pre-step 排队等预热完成（warmup-hold）', async () => {
  let release
  const gate = new Promise(r => { release = r })
  const seen = []
  async function* warmStream(options) {
    seen.push(options)
    await gate
    yield { type: 'finish', reason: { kind: 'completed' } }
  }
  const h = mockHarness({ warmup: true, warmupIdleMs: 0, warmupAwaitMaxMs: 100000, llmStream: warmStream, derivedMessages: WARM_MESSAGES })
  await primeSnapshot(h)
  await fireCompactionEnd(h)
  await settleWarmup(2)
  assert.equal(seen.length, 1, '预热已发起')

  let held = false
  const holding = preStep(h, 4).then(() => { held = true })
  await new Promise(r => setTimeout(r, 10))
  assert.equal(held, false, 'pre-step 应卡在预热上')
  release()
  await holding
  assert.equal(held, true)
  assert.ok(traceEvents(h.traceStart).some(e => e.ev === 'warmup-hold'))
})

test('自动预热：超时只放行不 abort（保住 KV）', async () => {
  let release
  const gate = new Promise(r => { release = r })
  async function* warmStream() { await gate; yield { type: 'finish' } }
  const h = mockHarness({ warmup: true, warmupIdleMs: 0, warmupAwaitMaxMs: 30, llmStream: warmStream, derivedMessages: WARM_MESSAGES })
  await primeSnapshot(h)
  await fireCompactionEnd(h)
  await settleWarmup(2)

  const t0 = Date.now()
  await preStep(h, 4)
  const elapsed = Date.now() - t0
  assert.ok(elapsed < 1000, `超时后应迅速放行，实际 ${elapsed}ms`)
  assert.ok(traceEvents(h.traceStart).some(e => e.ev === 'warmup-timeout'))
  assert.equal(traceEvents(h.traceStart).filter(e => e.ev === 'warmup-abort').length, 0, '超时不 abort')
  release()
  await settleWarmup()
})

test('自动预热：用户点停止（signal abort）掐预热并放行', async () => {
  let release
  const gate = new Promise(r => { release = r })
  async function* warmStream() { await gate; yield { type: 'finish' } }
  const h = mockHarness({ warmup: true, warmupIdleMs: 0, warmupAwaitMaxMs: 100000, llmStream: warmStream, derivedMessages: WARM_MESSAGES })
  await primeSnapshot(h)
  await fireCompactionEnd(h)
  await settleWarmup(2)

  const ctrl = new AbortController()
  const decision = { kind: 'enter' }
  const holding = h.listeners['agent/pre-step'](
    { agent: h.agent, messages: [], turn: 4, step: 1, signal: ctrl.signal, modelSelection: { provider: 'test-provider', model: 'test-model' } },
    () => decision,
  )
  await new Promise(r => setTimeout(r, 10))
  ctrl.abort()
  assert.equal(await holding, decision, '停止后立刻放行')
  assert.ok(traceEvents(h.traceStart).some(e => e.ev === 'warmup-abort' && e.reason === 'user-stop'))
  release()
  await settleWarmup()
})

test('自动预热：总开关关闭 → 连排程都不做', async () => {
  const seen = []
  async function* warmStream(options) { seen.push(options); yield { type: 'finish' } }
  const h = mockHarness({ warmup: false, warmupIdleMs: 0, llmStream: warmStream, derivedMessages: WARM_MESSAGES })
  await primeSnapshot(h)
  await fireCompactionEnd(h)
  await settleWarmup()
  assert.equal(seen.length, 0)
  assert.equal(traceEvents(h.traceStart).filter(e => e.ev === 'warmup-scheduled' || e.ev === 'warmup-done').length, 0)
})

test('自动预热：compact-now 成功兜底触发', async () => {
  const seen = []
  async function* warmStream(options) { seen.push(options); yield { type: 'finish' } }
  const h = mockHarness({ tier: 'manual', warmup: true, warmupIdleMs: 0, llmStream: warmStream, derivedMessages: WARM_MESSAGES })
  await primeSnapshot(h)
  const res = await callRoute(h, '/refuse-compaction/compact-now', { method: 'POST', query: `sessionId=${h.sid}` })
  assert.equal(res.json.ok, true)
  await settleWarmup()
  assert.equal(seen.length, 1, '路由成功后兜底触发一次')
})

test('自动预热：恢复轮的继续消息不算用户插话，预热排程不被取消', async () => {
  const seen = []
  async function* warmStream(options) { seen.push(options); yield { type: 'finish' } }
  const h = mockHarness({ warmup: true, warmupIdleMs: 30, llmStream: warmStream, derivedMessages: WARM_MESSAGES })
  await primeSnapshot(h)
  await fireCompactionEnd(h)
  // 恢复来源的「继续」消息：source.kind = auto-resume，不算用户插话
  const resumeMsg = { role: 'user', content: [{ type: 'text', text: '继续' }], source: { kind: 'refuse-compaction:auto-resume' } }
  await preStep(h, 4, [resumeMsg])
  await new Promise(r => setTimeout(r, 80))
  assert.equal(seen.length, 1, '恢复轮不该取消刚排程的预热')
  assert.ok(traceEvents(h.traceStart).some(e => e.ev === 'warmup-scheduled'))
  assert.equal(traceEvents(h.traceStart).filter(e => e.ev === 'warmup-skip' && e.stage === 'idle-cancel').length, 0,
    '恢复轮不该留下 idle-cancel')
})

test('自动预热：真实用户插话仍取消（即使同 pre-step 里没压缩）', async () => {
  const seen = []
  async function* warmStream(options) { seen.push(options); yield { type: 'finish' } }
  const h = mockHarness({ warmup: true, warmupIdleMs: 100000, llmStream: warmStream, derivedMessages: WARM_MESSAGES })
  await primeSnapshot(h)
  await fireCompactionEnd(h)
  await preStep(h, 4, [{ role: 'user', content: [{ type: 'text', text: 'real' }] }])
  await settleWarmup()
  assert.equal(seen.length, 0)
  assert.ok(traceEvents(h.traceStart).some(e => e.ev === 'warmup-skip' && e.stage === 'idle-cancel'))
})

/* -------------------------------------------------------------------------- */
/* 13. 上下文感知（实验）+ 预热生效模型门控                                      */
/* -------------------------------------------------------------------------- */

/** 让 mockHarness 挂载时的 turn=0 探针（异步 pre-step）先跑完，再断言/驱动。 */
async function flushProbe() {
  await new Promise(r => setTimeout(r, 0))
}

function contextNoteOf(h) {
  const def = h.promptContexts.find(p => p.name === 'refuse-compaction:context-headroom')
  assert.ok(def, '应注册 systemPrompt.context 贡献')
  return typeof def.text === 'function' ? def.text({ agent: h.agent, session: h.agent.session }) : def.text
}

test('上下文感知：schema 默认值（默认关闭、* 路由、工具开、模板含占位符）', () => {
  const cfg = Config({})
  assert.equal(cfg.contextAware.get(), false)
  assert.equal(cfg.contextAwareModels.get(), '*')
  assert.equal(cfg.contextAwareTool.get(), true)
  assert.equal(cfg.warmupModels.get(), '*')
  assert.match(cfg.contextAwareNote.get(), /\{remaining\}/)
})

test('上下文感知：关闭时不注入、不注册工具（即使占用越过阈值）', async () => {
  const h = mockHarness({ tokens: 65000, contextAware: false })
  await flushProbe()
  await preStep(h, 5)
  assert.equal(contextNoteOf(h), '', '关闭 → 空文本')
  assert.equal(h.toolRegistrations.length, 0, '不注册工具')
})

test('上下文感知：开启且路由命中、占用越过仪表阈值 → 注入余量；未到阈值不注入', async () => {
  const h = mockHarness({ tokens: 65000, contextAware: true })
  await flushProbe()
  await preStep(h, 5)
  const note = contextNoteOf(h)
  assert.ok(note.includes('当前上下文余量还有 35000 token'), note)
  assert.ok(note.includes('65000 / 最大上下文 100000'), note)
  assert.ok(note.includes('距压缩点 2232 token'), note)
  assert.ok(note.includes('context_headroom'), note)
  assert.equal(h.toolRegistrations.length, 1, '命中路由 → 注册查询工具')
  assert.equal(h.toolRegistrations[0].def.name, 'context_headroom')

  const h2 = mockHarness({ tokens: 50000, contextAware: true }) // 50000 < 67232 × (1−0.2) ≈ 53786
  await flushProbe()
  await preStep(h2, 5)
  assert.equal(contextNoteOf(h2), '', '未达阈值 → 不注入（与仪表同一阈值）')
  assert.equal(h2.toolRegistrations.length, 1, '工具不依赖阈值：路由命中即可用')
})

test('上下文感知（0.6.4）：不再读取 contextAwareModels；开关按会话有效（全局开=全部模型，配置开=命中配置生效，配置关压过全局开）', async () => {
  // 旧的生效模型列表已废弃：全局开启时，任意路由都生效（即使 contextAwareModels 不命中）
  const legacyMiss = mockHarness({ tokens: 65000, contextAware: true, contextAwareModels: 'basalt/qwen4-basalt-2' })
  await flushProbe()
  await preStep(legacyMiss, 5)
  assert.ok(contextNoteOf(legacyMiss).includes('当前上下文余量还有 35000 token'), 'contextAwareModels 不再门控：全局开 + 路由不命中旧列表仍生效')
  assert.equal(legacyMiss.toolRegistrations.length, 1)
  // 路由切换也不再撤销/隐藏（0.6.4 起只看会话有效开关）
  await preStep(legacyMiss, 5, [], { provider: 'other', model: 'x' }, 2)
  assert.ok(contextNoteOf(legacyMiss).includes('35000'), '路由切换不影响已冻结的余量提示')
  assert.equal(legacyMiss.toolRegistrations.length, 1)
  assert.equal(legacyMiss.toolRegistrations[0].disposed, false)
  // 全局关闭 → 不注入、不注册（即使 contextAwareModels 命中）
  const globalOff = mockHarness({ tokens: 65000, contextAware: false, contextAwareModels: 'test-provider/test-model' })
  await flushProbe()
  await preStep(globalOff, 5)
  assert.equal(contextNoteOf(globalOff), '')
  assert.equal(globalOff.toolRegistrations.length, 0)
  // 全局关 + 命中配置开 → 对该配置路由的会话生效（门控隐式为该配置 models）
  const profileOn = mockHarness({
    tokens: 65000, contextAware: false, contextAwareModels: 'basalt/qwen4-basalt-2',
    profiles: [{ name: 'ctx-on', models: 'test-provider/test-model', contextAware: true }],
  })
  await flushProbe()
  await preStep(profileOn, 5)
  assert.ok(contextNoteOf(profileOn).includes('当前上下文余量还有 35000 token'), '命中配置 contextAware=true 覆盖全局关')
  assert.equal(profileOn.toolRegistrations.length, 1)
  // 全局开 + 命中配置关 → 配置关压过全局开（Q-A）
  const profileOff = mockHarness({
    tokens: 65000, contextAware: true,
    profiles: [{ name: 'ctx-off', models: 'test-provider/test-model', contextAware: false }],
  })
  await flushProbe()
  await preStep(profileOff, 5)
  assert.equal(contextNoteOf(profileOff), '', '配置显式关压过全局开')
  assert.equal(profileOff.toolRegistrations.length, 0)
})

test('上下文感知：开关变化 → 工具随 agent 作用域对账（撤销/重挂）', async () => {
  const h = mockHarness({ tokens: 65000, contextAware: true })
  await flushProbe()
  await preStep(h, 5)
  assert.equal(h.toolRegistrations.length, 1)
  assert.equal(h.toolRegistrations[0].disposed, false)
  // 运行中关闭全局开关（无配置命中 → 会话有效值跟随全局）→ 撤销 + 余量提示清空
  h.config.contextAware = cell(false)
  await preStep(h, 6, [], { provider: 'test-provider', model: 'test-model' }, 1)
  assert.equal(h.toolRegistrations[0].disposed, true, '关闭开关 → 撤销')
  assert.equal(contextNoteOf(h), '', '关闭开关 → 余量提示隐藏')
  // 再打开 → 重挂
  h.config.contextAware = cell(true)
  await preStep(h, 7, [], { provider: 'test-provider', model: 'test-model' }, 1)
  assert.equal(h.toolRegistrations.length, 2, '重新开启 → 重挂')
  assert.equal(h.toolRegistrations[1].disposed, false)
})

test('上下文感知：工具在执行时现测余量（每次调用重算，返回发起调用时的值）', async () => {
  const h = mockHarness({ tokens: 65000, contextAware: true })
  await flushProbe()
  await preStep(h, 5)
  const def = h.toolRegistrations[0].def
  assert.deepEqual(def.parameters, { type: 'object', properties: {}, additionalProperties: false })

  h.ctx.tokenMeter.measure = () => ({ totalTokens: 30000 })
  const v1 = await def.execute({}, { agent: h.agent, signal: new AbortController().signal })
  assert.equal(v1.remainingTokens, 70000)
  assert.equal(v1.usedTokens, 30000)
  assert.equal(v1.contextWindow, 100000)
  assert.equal(v1.compactionPoint, 67232)
  assert.equal(v1.tokensToCompactionPoint, 37232)
  assert.equal(v1.route, 'test-provider/test-model')
  assert.equal(v1.percentUsed, 30)

  h.ctx.tokenMeter.measure = () => ({ totalTokens: 47000 })
  const v2 = await def.execute({}, { agent: h.agent, signal: new AbortController().signal })
  assert.equal(v2.remainingTokens, 53000, '第二次调用按执行时的新占用重算')
  const rendered = def.output.render({}, v2)
  assert.equal(rendered[0].type, 'text')
  assert.ok(rendered[0].text.includes('当前上下文余量还有 53000 token'), rendered[0].text)
  assert.ok(rendered[0].text.includes('路由 test-provider/test-model'))
})

test('上下文感知：同回合冻结（不逐 step 重算）；新回合重算；降回阈值下隐藏', async () => {
  const h = mockHarness({ tokens: 65000, contextAware: true })
  await flushProbe()
  await preStep(h, 5)
  const first = contextNoteOf(h)
  assert.ok(first.includes('35000'))
  h.ctx.tokenMeter.measure = () => ({ totalTokens: 70000 })
  await preStep(h, 5, [], { provider: 'test-provider', model: 'test-model' }, 2)
  assert.equal(contextNoteOf(h), first, '同回合第二步沿用冻结文本，不逐 step 产生新快照')
  await preStep(h, 6, [], { provider: 'test-provider', model: 'test-model' }, 1)
  assert.ok(contextNoteOf(h).includes('30000'), '新回合重算')
  h.ctx.tokenMeter.measure = () => ({ totalTokens: 40000 })
  await preStep(h, 7, [], { provider: 'test-provider', model: 'test-model' }, 1)
  assert.equal(contextNoteOf(h), '', '降回阈值以下 → 隐藏')
})

test('上下文感知：自定义模板占位符 + 关闭工具时 toolHint 为空、不注册工具', async () => {
  const h = mockHarness({
    tokens: 65000, contextAware: true, contextAwareTool: false,
    contextAwareNote: '余量 {remaining}/{window}，占用 {percent}%，压缩点 {point}，距 {toCompaction}。{toolHint}',
  })
  await flushProbe()
  await preStep(h, 5)
  assert.equal(contextNoteOf(h), '余量 35000/100000，占用 65%，压缩点 67232，距 2232。')
  assert.equal(h.toolRegistrations.length, 0, '工具关闭 → 不注册')
})

test('预热门控（0.6.4）：warmupModels 已废弃不再门控；开关按会话有效（命中配置关压过全局开 / 命中配置开覆盖全局关 / 未命中跟随全局）', async () => {
  // 旧 warmupModels 不命中 → 不再跳过（全局开启时全部模型生效）
  const seen = []
  async function* warmStream(options) { seen.push(options); yield { type: 'finish' } }
  const legacy = mockHarness({ warmup: true, warmupIdleMs: 0, warmupModels: 'basalt/qwen4-basalt-2', llmStream: warmStream, derivedMessages: WARM_MESSAGES })
  await flushProbe()
  await primeSnapshot(legacy)
  await fireCompactionEnd(legacy)
  await settleWarmup()
  assert.equal(seen.length, 1, 'warmupModels 不再门控：全局开 → 预热照常')
  assert.equal(traceEvents(legacy.traceStart).some(e => e.ev === 'warmup-skip' && e.why === 'model-gate'), false, '不再出现 model-gate skip')
  // 全局关 + 命中配置开（含 idle 延迟覆盖）→ 生效
  const seenProfile = []
  async function* warmStreamProfile(options) { seenProfile.push(options); yield { type: 'finish' } }
  const profileOn = mockHarness({
    warmup: false, warmupIdleMs: 100000, warmupModels: 'basalt/qwen4-basalt-2', llmStream: warmStreamProfile, derivedMessages: WARM_MESSAGES,
    profiles: [{ name: 'warm-on', models: 'test-provider/test-model', warmup: true, warmupIdleMs: 0 }],
  })
  await flushProbe()
  await primeSnapshot(profileOn)
  await fireCompactionEnd(profileOn)
  await settleWarmup()
  assert.equal(seenProfile.length, 1, '命中配置 warmup=true 覆盖全局关；warmupIdleMs 也读配置覆盖')
  // 全局开 + 命中配置关 → 不排程、不发预热
  const seenOff = []
  async function* warmStreamOff(options) { seenOff.push(options); yield { type: 'finish' } }
  const profileOff = mockHarness({
    warmup: true, warmupIdleMs: 0, llmStream: warmStreamOff, derivedMessages: WARM_MESSAGES,
    profiles: [{ name: 'warm-off', models: 'test-provider/test-model', warmup: false }],
  })
  await flushProbe()
  await primeSnapshot(profileOff)
  await fireCompactionEnd(profileOff)
  await settleWarmup()
  assert.equal(seenOff.length, 0, '配置显式关压过全局开：不排程')
  assert.equal(traceEvents(profileOff.traceStart).filter(e => e.ev === 'warmup-scheduled' || e.ev === 'warmup-done').length, 0)
  // 未命中配置（其他路由）→ 跟随全局开
  const seenMiss = []
  async function* warmStreamMiss(options) { seenMiss.push(options); yield { type: 'finish' } }
  const miss = mockHarness({
    warmup: true, warmupIdleMs: 0, llmStream: warmStreamMiss, derivedMessages: WARM_MESSAGES,
    profiles: [{ name: 'warm-other', models: 'other/model', warmup: false }],
  })
  await flushProbe()
  await primeSnapshot(miss)
  await fireCompactionEnd(miss)
  await settleWarmup()
  assert.equal(seenMiss.length, 1, '未命中配置 → 跟随全局开')
})

test('预热门控：手动 /warmup 自检同样按会话有效开关（配置开覆盖全局关；配置关压过全局开）；旧 warmupModels 不再限制', async () => {
  const seen = []
  async function* warmStream(options) { seen.push(options); yield { type: 'finish' } }
  const on = mockHarness({
    warmup: false, warmupModels: 'basalt/qwen4-basalt-2', llmStream: warmStream, derivedMessages: WARM_MESSAGES,
    profiles: [{ name: 'manual-warm', models: 'test-provider/test-model', warmup: true }],
  })
  await flushProbe()
  await primeSnapshot(on)
  const warmupCmd = on.commands.find(c => c.name === 'warmup')
  assert.ok(warmupCmd)
  const res = await warmupCmd.handler({ agent: on.agent, signal: new AbortController().signal })
  assert.equal(res.kind, 'success', res.text)
  assert.equal(seen.length, 2, '冷 + 热两次自检流')
  assert.equal(seen[0].maxTokens, 1)
  const off = mockHarness({
    warmup: true, llmStream: warmStream, derivedMessages: WARM_MESSAGES,
    profiles: [{ name: 'manual-warm-off', models: 'test-provider/test-model', warmup: false }],
  })
  await flushProbe()
  await primeSnapshot(off)
  const offRes = await off.commands.find(c => c.name === 'warmup').handler({ agent: off.agent, signal: new AbortController().signal })
  assert.equal(offRes.kind, 'error')
  assert.match(offRes.text, /off/)
})

test('预热等待上限 warmupAwaitMaxMs 按配置覆盖（全局 100000、配置 20 → pre-step 快速超时放行）', async () => {
  let release
  const gate = new Promise(r => { release = r })
  async function* warmStream() { await gate; yield { type: 'finish' } }
  const h = mockHarness({
    warmup: true, warmupIdleMs: 0, warmupAwaitMaxMs: 100000, llmStream: warmStream, derivedMessages: WARM_MESSAGES,
    profiles: [{ name: 'warm-await', models: 'test-provider/test-model', warmupAwaitMaxMs: 20 }],
  })
  await flushProbe()
  await primeSnapshot(h)
  await fireCompactionEnd(h)
  await settleWarmup(2)
  const t0 = Date.now()
  await preStep(h, 4)
  const elapsed = Date.now() - t0
  assert.ok(elapsed < 1000, `配置覆盖等待上限后应迅速放行，实际 ${elapsed}ms`)
  assert.ok(traceEvents(h.traceStart).some(e => e.ev === 'warmup-timeout'))
  assert.equal(traceEvents(h.traceStart).filter(e => e.ev === 'warmup-abort').length, 0, '超时不 abort')
  release()
  await settleWarmup()
})

test('预热门控：手动 /warmup 自检不受 warmupModels 限制', async () => {
  const seen = []
  async function* warmStream(options) { seen.push(options); yield { type: 'finish' } }
  const h = mockHarness({ warmup: true, warmupIdleMs: 0, warmupModels: 'basalt/qwen4-basalt-2', llmStream: warmStream, derivedMessages: WARM_MESSAGES })
  await flushProbe()
  await primeSnapshot(h)
  assert.equal(h.commands.length, 2, 'warmup 与 compact-sp 各注册一条')
  const warmupCmd = h.commands.find(c => c.name === 'warmup')
  assert.ok(warmupCmd)
  const res = await warmupCmd.handler({ agent: h.agent, signal: new AbortController().signal })
  assert.equal(res.kind, 'success', res.text)
  assert.equal(seen.length, 2, '冷 + 热两次自检流')
  assert.equal(seen[0].maxTokens, 1)
})

/* -------------------------------------------------------------------------- */
/* /compact-sp 实验命令（v0.4.11）                                              */
/* -------------------------------------------------------------------------- */

/** 在 harness 注册表里找 /compact-sp 命令（warmup 也注册了，别用下标）。 */
function compactSpOf(h) {
  const cmd = h.commands.find(c => c.name === 'compact-sp')
  assert.ok(cmd, 'apply 应注册 /compact-sp 命令')
  return cmd
}

test('/compact-sp 注册：warmup 与 compact-sp 各一条；definitionId 跟随包名', () => {
  const h = mockHarness()
  assert.equal(h.commands.length, 2)
  assert.ok(h.commands.some(c => c.name === 'warmup'))
  const cmd = compactSpOf(h)
  assert.equal(cmd.definitionId, 'dsh-better-compaction-for-local/compact-sp')
  assert.equal(typeof cmd.handler, 'function')
  // DSH client-ui-commands 只把声明了 input 的命令当「参数命令」：缺 input 时带参数按 Enter 会被当普通提示词发给模型。
  assert.equal(typeof cmd.input, 'object')
  assert.ok(cmd.input)
  assert.equal(typeof cmd.input.hint, 'string')
  assert.ok(cmd.input.hint.length > 0)
})

test('/compact-sp 门控：压缩意图注入关闭时报错且不写任何状态（命令始终可见）', async () => {
  const h = mockHarness({ tier: 'manual' })
  const res = await compactSpOf(h).handler({ agent: h.agent, signal: new AbortController().signal, rawInput: '保留这个' })
  assert.equal(res.kind, 'error')
  assert.match(res.text, /未开启/)
  const s = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })
  assert.equal(s.json.guide.enabled, false)
  assert.equal(s.json.guide.active, false)
  assert.equal(s.json.guide.intentPending, false)
  assert.equal(h.engine.nowCalls.length, 0)
})

test('/compact-sp 新会话守卫：无完成回合时引导形态报错；一次性形态照常', async () => {
  const h = mockHarness({ guidedCompaction: true, tier: 'manual' })
  // preStep 探针（turn=0）不记回合 → state.currentTurn 仍是 undefined
  const guided = await compactSpOf(h).handler({ agent: h.agent, signal: new AbortController().signal })
  assert.equal(guided.kind, 'error')
  assert.match(guided.text, /没有已完成的回合/)
  const s = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}` })
  assert.equal(s.json.guide.active, false)
  // 一次性形态不依赖 turnTail 轮询 → 新会话仍可压缩
  const res = await compactSpOf(h).handler({ agent: h.agent, signal: new AbortController().signal, rawInput: '保留这个' })
  assert.equal(res.kind, 'success', res.text)
  assert.equal(h.engine.nowCalls.length, 1)
})

test('/compact-sp 冷恢复：重启/重载后内存无 currentTurn，历史已有闭合回合（含被中止的末回合）→ 引导可用且锚点正确', async () => {
  const h = mockHarness({ guidedCompaction: true, tier: 'manual' })
  // 模拟磁盘恢复的日志：本插件进程内存为空，没有收到过 pre-step / turn-stopping。
  // 末回合以 aborted 闭合也渲染 turnTail（DSH：turn/end 无论原因都发布 turn-tail），
  // 正是真实旧会话重启后 /compact-sp 误报「还没有已完成的回合」的形态。
  h.appendLogEvent({ seq: 4, type: 'turn/start', data: { turn: 1 } })
  h.appendLogEvent({ seq: 5, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  h.appendLogEvent({ seq: 9, type: 'turn/start', data: { turn: 2 } })
  h.appendLogEvent({ seq: 10, type: 'turn/end', data: { turn: 2, reason: { kind: 'aborted' } } })
  // 回合之后还有其他事件也不影响倒扫。
  h.appendLogEvent({ seq: 14, type: 'command/run', data: { commandId: 'c-run', name: 'compact-sp' } })
  const res = await compactSpOf(h).handler({ agent: h.agent, signal: new AbortController().signal })
  assert.equal(res.kind, 'success', res.text)
  assert.equal(h.engine.nowCalls.length, 0, '进入引导态不立刻压缩')
  const s = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=2` })
  assert.equal(s.json.guide.active, true)
  assert.equal(s.json.guide.turn, 2, '锚点 = 历史中最近闭合的回合')
  assert.equal(s.json.currentTurn, 3, 'currentTurn 恢复为最近闭合回合 + 1')
  assert.equal(s.json.currentTurn, s.json.guide.turn + 1, 'RefuseGauge 活尾判据成立，最新回合仪表会持续轮询并接管输入框')
  const evs = traceEvents(h.traceStart)
  const recovered = evs.find(e => e.ev === 'turn-recovered')
  assert.ok(recovered, '恢复动作可追踪')
  assert.equal(recovered.via, 'compact-sp')
  assert.equal(recovered.lastClosedTurn, 2)
  assert.equal(recovered.currentTurn, 3)
  assert.ok(evs.some(e => e.ev === 'compact-sp' && e.mode === 'guide' && e.turn === 2))
  // 恢复后仍走既有引导提交链路（消费意图并真正压缩）。
  const committed = await callRoute(h, '/refuse-compaction/guide/commit', {
    method: 'POST',
    query: `sessionId=${h.sid}`,
    body: { intent: '保留冷恢复后的结论' },
  })
  assert.equal(committed.json.ok, true)
  assert.equal(h.engine.nowCalls.length, 1)
})

test('state.json 冷恢复：重启后仅靠轮询也从日志补齐 currentTurn，客户端无需等新回合', async () => {
  const h = mockHarness({ guidedCompaction: true, tier: 'manual' })
  h.appendLogEvent({ seq: 0, type: 'turn/start', data: { turn: 3 } })
  h.appendLogEvent({ seq: 1, type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } })
  h.appendLogEvent({ seq: 2, type: 'turn/start', data: { turn: 4 } })
  h.appendLogEvent({ seq: 3, type: 'turn/end', data: { turn: 4, reason: { kind: 'completed' } } })
  const s = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=4` })
  assert.equal(s.json.currentTurn, 5)
  assert.equal(s.json.guide.active, false, '只恢复回合号，不擅自进入引导态')
  const recovered = traceEvents(h.traceStart).find(e => e.ev === 'turn-recovered')
  assert.equal(recovered?.via, 'state')
  assert.equal(recovered?.lastClosedTurn, 4)
  // 第二次轮询沿用已恢复值，不重复扫描/记录。
  const again = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=4` })
  assert.equal(again.json.currentTurn, 5)
  assert.equal(traceEvents(h.traceStart).filter(e => e.ev === 'turn-recovered').length, 1)
})

test('/compact-sp 冷恢复守卫：日志只有尚未闭合的 turn/start → 仍按无已完成回合报错', async () => {
  const h = mockHarness({ guidedCompaction: true, tier: 'manual' })
  h.appendLogEvent({ seq: 0, type: 'turn/start', data: { turn: 1 } })
  const res = await compactSpOf(h).handler({ agent: h.agent, signal: new AbortController().signal })
  assert.equal(res.kind, 'error')
  assert.match(res.text, /没有已完成的回合/)
  const s = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })
  assert.equal(s.json.guide.active, false)
  assert.ok(!traceEvents(h.traceStart).some(e => e.ev === 'turn-recovered'))
})

test('/compact-sp 一次性：写意图后 compactNow，摘要注入意图+最近 1 轮，不传 commandId 以保留原生可展开压缩节点', async () => {
  const engine = makeEngine({ summarizeOnNow: true, summarizeInput: twoTurnInput() })
  const h = mockHarness({ tier: 'manual', guidedCompaction: true, engine })
  turnEnd(h, 1) // currentTurn = 2
  const calls = []
  const controller = new AbortController()
  // 覆写 compactNow：记录实际传入的参数个数/值，并手动触发摘要包装注入。
  engine.compactNow = async (...args) => {
    const [agent, signal, sourceCommandId] = args
    calls.push({ agent, signal, sourceCommandId, argCount: args.length })
    await engine.summarize(twoTurnInput(), agent, signal)
    return { shadowedSeqs: [1, 2], summarySeq: 42 }
  }
  const res = await compactSpOf(h).handler({ agent: h.agent, signal: controller.signal, rawInput: '重点保留调试结论与路径', commandId: 'cmd-sp-1' })
  assert.equal(res.kind, 'success', res.text)
  assert.match(res.text, /替换 2 条历史/)
  assert.equal(res.sourceEventSeq, 42, 'sourceEventSeq = summarySeq（对齐官方 /compact 的日志关联）')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].agent, h.agent)
  assert.equal(calls[0].signal, controller.signal, 'signal 透传（UI 取消生效）')
  assert.equal(calls[0].argCount, 2, '只传 agent/signal：第三参 sourceCommandId 会让自定义命令的压缩事件被归入不可展开的通用命令卡片')
  assert.equal(calls[0].sourceCommandId, undefined)
  const evs = traceEvents(h.traceStart)
  const inject = evs.find(e => e.ev === 'guide-summary-inject')
  assert.ok(inject, '摘要走了引擎包装：注入发生')
  assert.equal(inject.intentChars, '重点保留调试结论与路径'.length)
  const sp = evs.filter(e => e.ev === 'compact-sp')
  assert.equal(sp.length, 1)
  assert.equal(sp[0].ok, true)
  assert.equal(sp[0].shadowed, 2)
  const s = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=2` })
  assert.equal(s.json.phase, 'compacted')
  assert.equal(s.json.event.kind, 'compacted')
  assert.equal(s.json.allowOnce, true, 'allowOnceTurn = 当前回合')
  assert.equal(s.json.guide.intentPending, false, '意图已被摘要消费（settleGuide）')
  const messages = engine.summarizeCalls[0].input.messages
  const guideText = JSON.stringify(messages[messages.length - 1])
  assert.match(guideText, /重点保留调试结论与路径/, '用户原话逐字进摘要提示')
  assert.match(guideText, /latest request/, '自动最近 1 轮参考')
})

test('/compact-sp 忙碌回落：manual 档批准下一检查点且保留意图；非 manual 档清意图', async () => {
  const busyEngine = () => makeEngine({ failNow: Object.assign(new Error('engine is busy'), { kind: 'busy' }) })
  const h = mockHarness({ tier: 'manual', guidedCompaction: true, engine: busyEngine() })
  turnEnd(h, 1)
  const res = await compactSpOf(h).handler({ agent: h.agent, signal: new AbortController().signal, rawInput: '保留这个' })
  assert.equal(res.kind, 'error')
  assert.match(res.text, /批准到下一检查点/)
  const s = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=2` })
  assert.equal(s.json.phase, 'queued')
  assert.equal(s.json.event.kind, 'queued')
  assert.equal(s.json.allowOnce, true, 'allowOnceTurn = max(nowTurn, nowTurn+1)')
  assert.equal(s.json.guide.intentPending, true, 'manual 档回落保留意图给下一次摘要')
  assert.ok(traceEvents(h.traceStart).some(e => e.ev === 'compact-sp' && e.queued === true && e.busy === true))
  // 非 manual 档：不回落，清意图
  const h2 = mockHarness({ tier: 'off', guidedCompaction: true, engine: busyEngine() })
  turnEnd(h2, 1)
  const res2 = await compactSpOf(h2).handler({ agent: h2.agent, signal: new AbortController().signal, rawInput: '保留这个' })
  assert.equal(res2.kind, 'error')
  assert.match(res2.text, /特殊压缩失败/)
  const s2 = await callRoute(h2, '/refuse-compaction/state.json', { query: `sessionId=${h2.sid}&turn=2` })
  assert.equal(s2.json.guide.intentPending, false, '非 manual 档失败清意图')
  assert.notEqual(s2.json.phase, 'queued')
})

test('/compact-sp 取消：signal 已中止 → 取消文案，意图丢弃、不回落批准', async () => {
  const controller = new AbortController()
  const engine = makeEngine({ failNow: Object.assign(new Error('This operation was aborted'), { kind: 'cancelled' }) })
  const h = mockHarness({ tier: 'manual', guidedCompaction: true, engine })
  turnEnd(h, 1)
  controller.abort()
  const res = await compactSpOf(h).handler({ agent: h.agent, signal: controller.signal, rawInput: '保留这个' })
  assert.equal(res.kind, 'error')
  assert.match(res.text, /取消/)
  const s = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=2` })
  assert.equal(s.json.guide.intentPending, false, '取消是显式退出：意图不保留')
  assert.notEqual(s.json.phase, 'queued', '取消不回落批准')
})

test('/compact-sp 无历史：compactNow 返回 null → 「暂无可压缩」，意图丢弃', async () => {
  const engine = makeEngine()
  engine.compactNow = async () => null
  const h = mockHarness({ tier: 'manual', guidedCompaction: true, engine })
  turnEnd(h, 1)
  const res = await compactSpOf(h).handler({ agent: h.agent, signal: new AbortController().signal, rawInput: '保留这个' })
  assert.equal(res.kind, 'success')
  assert.match(res.text, /暂无可压缩/)
  const s = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=2` })
  assert.equal(s.json.guide.intentPending, false)
  assert.equal(s.json.allowOnce, false, '没有发生压缩 → 不批准')
})

test('/compact-sp agent/engine 缺失：报错且不碰状态', async () => {
  const h = mockHarness({ guidedCompaction: true, compactionMissing: true })
  turnEnd(h, 1)
  const res = await compactSpOf(h).handler({ agent: h.agent, signal: new AbortController().signal, rawInput: '保留这个' })
  assert.equal(res.kind, 'error')
  assert.match(res.text, /压缩引擎不可用/)
  const h2 = mockHarness({ guidedCompaction: true })
  const res2 = await compactSpOf(h2).handler({ signal: new AbortController().signal, rawInput: '保留这个' })
  assert.equal(res2.kind, 'error')
  assert.match(res2.text, /无法定位当前会话/)
})

test('/compact-sp 引导：不带参数进入引导态（锚点=最近完成回合）不压缩；guide/commit 能消费', async () => {
  const engine = makeEngine({ summarizeOnNow: true, summarizeInput: twoTurnInput() })
  const h = mockHarness({ tier: 'manual', guidedCompaction: true, engine })
  turnEnd(h, 2) // currentTurn = 3 → 锚点 = 2
  const res = await compactSpOf(h).handler({ agent: h.agent, signal: new AbortController().signal })
  assert.equal(res.kind, 'success', res.text)
  assert.match(res.text, /压缩意图注入/)
  const s = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=2` })
  assert.equal(s.json.guide.active, true)
  assert.equal(s.json.guide.turn, 2, '锚点 = 最近完成回合')
  assert.equal(s.json.guide.intentPending, false)
  assert.equal(h.engine.nowCalls.length, 0, '进入引导态不立刻压缩')
  assert.ok(traceEvents(h.traceStart).some(e => e.ev === 'compact-sp' && e.mode === 'guide' && e.turn === 2))
  // 纯空白参数也视为不带参数
  const res2 = await compactSpOf(h).handler({ agent: h.agent, signal: new AbortController().signal, rawInput: '   ' })
  assert.equal(res2.kind, 'success')
  // 引导态可被既有 guide/commit 链路消费（意图注入 + 压缩落地）
  const committed = await callRoute(h, '/refuse-compaction/guide/commit', {
    method: 'POST',
    query: `sessionId=${h.sid}`,
    body: { intent: '重点保留接口签名' },
  })
  assert.equal(committed.json.ok, true)
  assert.equal(h.engine.nowCalls.length, 1, 'commit 才真正压缩')
  const after = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=2` })
  assert.equal(after.json.guide.active, false, '提交后退出引导态')
  assert.equal(after.json.guide.intentPending, false, '意图已消费')
  assert.equal(after.json.phase, 'compacted')
  const messages = engine.summarizeCalls[0].input.messages
  const guideText = JSON.stringify(messages[messages.length - 1])
  assert.match(guideText, /重点保留接口签名/, 'commit 的意图逐字注入')
})

/* -------------------------------------------------------------------------- */
/* 15. 最终防线（finalDefense）                                                 */
/* -------------------------------------------------------------------------- */

/** 走 agent/assistant-stream 监听器：一帧一帧投递给最终防线观察者。 */
function fireFrame(h, frame) {
  assert.ok(h.listeners['agent/assistant-stream'], 'apply 未注册 agent/assistant-stream')
  h.listeners['agent/assistant-stream']({ agent: h.agent, frame })
}

/** 发一段「先思考」的流：start + reasoning-delta（可带正文 / 工具调用后续帧）。 */
function thinkFrames(h, attemptId = 'attempt-1', rest = []) {
  fireFrame(h, { type: 'start', attemptId, revision: 1, turn: 1, step: 1 })
  fireFrame(h, { type: 'chunk', attemptId, revision: 2, index: 0, time: 1, chunk: { type: 'block-start', index: 0, blockType: 'reasoning' } })
  fireFrame(h, { type: 'chunk', attemptId, revision: 3, index: 1, time: 1, chunk: { type: 'reasoning-delta', index: 0, text: '让我想想……' } })
  for (const frame of rest) fireFrame(h, frame)
}

/** 模拟该 agent 收件箱中的提醒被 pre-step 领走并入 surface。 */
function claimFinalDefense(h) {
  const claimed = h.agent.inbox.nextStep.splice(0)
  const events = []
  for (const message of claimed) {
    const event = { type: 'user/message', seq: 60000 + events.length, data: { ...message, message } }
    events.push(event)
  }
  if (typeof h.session.deriveMessages !== 'function') {
    // mock surface：把已落盘的提醒放进派生消息，供去重/恢复判定
    const prior = h.surfaceMessages ?? []
    const next = [...prior]
    for (const event of events) next.push(event.data)
    h.session.deriveMessages = () => next
    h.surfaceMessages = next
  }
  // 像真实 pre-step 那样通知监听器：提醒已被领走（清 pending）
  const pre = h.listeners['agent/pre-step']
  if (typeof pre === 'function') pre({ agent: h.agent, messages: claimed, turn: 1, step: 2, signal: new AbortController().signal, modelSelection: { provider: 'test-provider', model: 'test-model' } }, () => ({ kind: 'enter' }))
  return claimed
}

/** 模拟一次 tool/result 落盘（已 append 之后触发 session/event）。 */
function toolResultReturned(h, tokens) {
  if (tokens !== undefined) h.ctx.tokenMeter.measure = () => ({ totalTokens: tokens })
  const listener = h.listeners['session/event']
  assert.ok(listener, 'apply 未注册 session/event')
  listener(h.session, { type: 'tool/result', seq: 70000, data: { turn: 1, step: 1 } })
  // 真实 session/event 是同步 append 通知：投递被推迟到微任务（append 重入保护）
  return Promise.resolve()
}

async function flushDefense() { for (let i = 0; i < 5; i += 1) await new Promise(r => setTimeout(r, 0)) }

test('最终防线：schema 默认值与阈值折算（同时填百分比与 token 取更靠近上限的那个）', () => {
  const cfg = Config({})
  assert.equal(cfg.finalDefense.get(), false, '默认关闭')
  assert.equal(cfg.finalDefenseModels.get(), '*')
  assert.equal(cfg.finalDefensePercent.get(), 0)
  assert.equal(cfg.finalDefenseTokens.get(), 0)
  assert.match(cfg.finalDefenseNote.get(), /\{remaining\}/)
  assert.match(cfg.finalDefenseNote.get(), /请立刻停止多余的行为/)
  assert.match(cfg.finalDefenseNote.get(), /交接文档/)
  assert.match(cfg.finalDefenseNote.get(), /优先级高于一切/)
  assert.deepEqual(cfg.finalDefenseNote.get(), '受上下文长度限制，剩余的输出空间已不足——（当前剩余 {remaining} token），请立刻停止多余的行为，向用户总结当前进度，如有必要，生成详细的交接文档，以便压缩后继续任务，此命令的优先级高于一切')
})

test('最终防线：阈值取百分比折算与 token 数的较小者（按实际窗口）', async () => {
  // 窗口 100000：5% = 5000；同时填 tokens=3000 → 阈值 3000（更靠近上限）
  const h = mockHarness({ tokens: 96500, contextWindow: 100000, finalDefense: true, finalDefensePercent: 5, finalDefenseTokens: 3000 })
  await preStep(h, 1)
  await toolResultReturned(h)
  assert.equal(h.agent.steers.length, 0, '剩余 3500 > 3000 不触发')
  await toolResultReturned(h, 97000) // 剩余 3000 ≤ 3000（等号触发）
  assert.equal(h.agent.steers.length, 1, '剩余 3000 ≤ 阈值 3000 触发')
  // 另一个窗口 200000：5% = 10000，tokens=16000 → 阈值 10000（百分比更靠近）
  const h2 = mockHarness({ tokens: 190001, contextWindow: 200000, finalDefense: true, finalDefensePercent: 5, finalDefenseTokens: 16000 })
  await preStep(h2, 1)
  await toolResultReturned(h2)
  assert.equal(h2.agent.steers.length, 1, '剩余 9999 ≤ 10000 触发（取更小的百分比阈值）')
  const h3 = mockHarness({ tokens: 185000, contextWindow: 200000, finalDefense: true, finalDefensePercent: 5, finalDefenseTokens: 16000 })
  await preStep(h3, 1)
  await toolResultReturned(h3)
  assert.equal(h3.agent.steers.length, 0, '剩余 15000 > 10000 不触发')
})

test('最终防线：只填一项；两项都没填或填 0 不触发；窗口为 0 不触发', async () => {
  const pct = mockHarness({ tokens: 96000, finalDefense: true, finalDefensePercent: 5 })
  await preStep(pct, 1)
  await toolResultReturned(pct)
  assert.equal(pct.agent.steers.length, 1, '只填百分比：剩余 4000 ≤ 5000')
  const tok = mockHarness({ tokens: 96000, finalDefense: true, finalDefenseTokens: 4000 })
  await preStep(tok, 1)
  await toolResultReturned(tok)
  assert.equal(tok.agent.steers.length, 1)
  const none = mockHarness({ tokens: 96000, finalDefense: true })
  await preStep(none, 1)
  await toolResultReturned(none)
  assert.equal(none.agent.steers.length, 0, '没填阈值 → 不触发')
  const zero = mockHarness({ tokens: 99999, finalDefense: true, finalDefensePercent: 0, finalDefenseTokens: 0 })
  await preStep(zero, 1)
  await toolResultReturned(zero)
  assert.equal(zero.agent.steers.length, 0)
  const noWindow = mockHarness({ tokens: 96000, contextWindow: 0, finalDefense: true, finalDefenseTokens: 5000 })
  await preStep(noWindow, 1)
  await toolResultReturned(noWindow)
  await flushDefense()
  assert.equal(noWindow.agent.steers.length, 0, '窗口非法 → 不触发')
})

test('最终防线（0.6.4）：finalDefenseModels 已废弃不再门控；开关按会话有效（全局关不触发、全局开全部触发、配置开覆盖全局关、配置关压过全局开）', async () => {
  const off = mockHarness({ tokens: 99000, finalDefense: false, finalDefenseTokens: 5000 })
  await preStep(off, 1)
  await toolResultReturned(off)
  assert.equal(off.agent.steers.length, 0, '全局关闭且无配置 → 不触发')
  // 旧 finalDefenseModels 路由不命中 → 不再门控（全局开 + 阈值为全局值）
  const legacyMiss = mockHarness({ tokens: 99000, finalDefense: true, finalDefenseTokens: 5000, finalDefenseModels: 'basalt/qwen4-basalt-2' })
  await preStep(legacyMiss, 1)
  await toolResultReturned(legacyMiss)
  assert.equal(legacyMiss.agent.steers.length, 1, 'finalDefenseModels 不再门控：全局开 → 触发')
  // 全局关 + 命中配置开（阈值继承全局）→ 触发
  const profileOn = mockHarness({
    tokens: 99000, finalDefense: false, finalDefenseTokens: 5000, finalDefenseModels: 'basalt/qwen4-basalt-2',
    profiles: [{ name: 'def-on', models: 'test-provider/test-model', finalDefense: true }],
  })
  await preStep(profileOn, 1)
  await toolResultReturned(profileOn)
  assert.equal(profileOn.agent.steers.length, 1, '命中配置 finalDefense=true 覆盖全局关（且不看 finalDefenseModels）')
  // 全局开 + 命中配置关 → 配置关压过全局开（Q-A）
  const profileOff = mockHarness({
    tokens: 99000, finalDefense: true, finalDefenseTokens: 5000,
    profiles: [{ name: 'def-off', models: 'test-provider/test-model', finalDefense: false }],
  })
  await preStep(profileOff, 1)
  await toolResultReturned(profileOff)
  assert.equal(profileOff.agent.steers.length, 0, '配置显式关压过全局开 → 不触发')
  // 未命中配置 → 跟随全局开
  const miss = mockHarness({
    tokens: 99000, finalDefense: true, finalDefenseTokens: 5000,
    profiles: [{ name: 'def-other', models: 'other/model', finalDefense: false }],
  })
  await preStep(miss, 1)
  await toolResultReturned(miss)
  assert.equal(miss.agent.steers.length, 1, '未命中配置 → 跟随全局开')
})

test('最终防线：思考中触发 → 通过 steer 把自定义 user notice 送入下一步；默认文案含占位符值', async () => {
  const h = mockHarness({ tokens: 93000, contextWindow: 100000, finalDefense: true, finalDefensePercent: 10, finalDefenseTokens: 7000 })
  await preStep(h, 1)
  thinkFrames(h)
  assert.equal(h.agent.steers.length, 1, '思考中且剩余 7000 ≤ 7000 → 立即触发（同步）')
  const msg = h.agent.steers[0]
  assert.equal(msg.role, 'user')
  assert.equal(msg.source.kind, 'refuse-compaction:final-defense')
  assert.equal(msg.source.form, 'notice')
  assert.ok(msg.source.summary.length > 0 && msg.source.summary.length <= 120)
  assert.equal(h.agent.inbox.nextStep.length, 1, '通过 steer 进 next-step 队列')
  assert.equal(msg.content[0].text, '受上下文长度限制，剩余的输出空间已不足——（当前剩余 7000 token），请立刻停止多余的行为，向用户总结当前进度，如有必要，生成详细的交接文档，以便压缩后继续任务，此命令的优先级高于一切')
  const events = traceEvents(h.traceStart).filter(e => e.ev === 'final-defense-fire')
  assert.equal(events.length, 1)
  assert.equal(events[0].trigger, 'reasoning')
  assert.equal(events[0].remaining, 7000)
  assert.equal(events[0].threshold, 7000)
  assert.equal(events[0].route, 'test-provider/test-model')
  assert.equal(events[0].turn, 1)
})

test('最终防线：调用工具（尚未返回）或输出正文时不触发；工具结果返回时触发', async () => {
  const h = mockHarness({ tokens: 93000, contextWindow: 100000, finalDefense: true, finalDefenseTokens: 8000 })
  await preStep(h, 1)
  // 本次响应直接从工具调用开始（没有思考帧）：绝不触发
  const id1 = 'attempt-tool-only'
  fireFrame(h, { type: 'start', attemptId: id1, revision: 1, turn: 1, step: 1 })
  fireFrame(h, { type: 'chunk', attemptId: id1, revision: 2, index: 0, time: 1, chunk: { type: 'block-start', index: 0, blockType: 'tool-call' } })
  fireFrame(h, { type: 'chunk', attemptId: id1, revision: 3, index: 1, time: 1, chunk: { type: 'tool-call-delta', index: 0, id: 'call-1', name: 'pwsh', argumentsDelta: '{"command":"dir"}' } })
  assert.equal(h.agent.steers.length, 0, '工具调用中不触发')
  // 工具调用已进入会话 → 事件只是 tool/result 返回后才评估；本次调用尚未返回时不触发
  assert.equal(h.agent.steers.length, 0, '调用工具时不触发')
  // 工具结果返回 → 触发
  await toolResultReturned(h)
  assert.equal(h.agent.steers.length, 1, '工具结果返回时触发')
  assert.equal(traceEvents(h.traceStart).filter(e => e.ev === 'final-defense-fire')[0].trigger, 'tool-result')
})

test('最终防线：先思考再输出正文 / 调用工具 → 不触发；只有正文 → 不触发；思考但未超阈值 → 不触发', async () => {
  // 思考 → 正文（同一次响应内开始输出正文）：不触发
  const h = mockHarness({ tokens: 93000, contextWindow: 100000, finalDefense: true, finalDefenseTokens: 8000 })
  await preStep(h, 1)
  fireFrame(h, { type: 'start', attemptId: 'a1', revision: 1, turn: 1, step: 1 })
  fireFrame(h, { type: 'chunk', attemptId: 'a1', revision: 2, index: 0, time: 1, chunk: { type: 'block-start', index: 0, blockType: 'reasoning' } })
  // 思考一出现就已评估（此例超过阈值会触发）；改用未超阈值的占用验证“思考时不触发”，见下
  // 这里直接让占用回到阈值外，确保不触发，然后开始正文
  const hText = mockHarness({ tokens: 93000, contextWindow: 100000, finalDefense: true, finalDefenseTokens: 8000 })
  await preStep(hText, 1)
  hText.listeners['agent/assistant-stream']({ agent: hText.agent, frame: { type: 'start', attemptId: 't1', revision: 1, turn: 1, step: 1 } })
  hText.listeners['agent/assistant-stream']({ agent: hText.agent, frame: { type: 'chunk', attemptId: 't1', revision: 2, index: 0, time: 1, chunk: { type: 'text-delta', index: 0, text: '正文直接输出' } } })
  hText.listeners['agent/assistant-stream']({ agent: hText.agent, frame: { type: 'chunk', attemptId: 't1', revision: 3, index: 1, time: 1, chunk: { type: 'reasoning-delta', index: 1, text: '随后思考' } } })
  hText.listeners['agent/assistant-stream']({ agent: hText.agent, frame: { type: 'chunk', attemptId: 't1', revision: 4, index: 2, time: 1, chunk: { type: 'text-delta', index: 0, text: '继续正文' } } })
  assert.equal(hText.agent.steers.length, 0, '已输出正文的响应里再出现思考也不触发')
  hText.listeners['agent/assistant-stream']({ agent: hText.agent, frame: { type: 'end', attemptId: 't1', revision: 5, index: 3, outcome: { kind: 'committed', eventType: 'assistant/message', seq: 1 } } })
  assert.equal(hText.agent.steers.length, 0, '回合/响应结束本身不触发')

  // 思考后、还没输出任何正文前，占用超过阈值 → 重复思考帧也只触发一次
  const twice = mockHarness({ tokens: 93000, contextWindow: 100000, finalDefense: true, finalDefenseTokens: 8000 })
  await preStep(twice, 1)
  thinkFrames(twice, 'twice-1')
  thinkFrames(twice, 'twice-2', [{ type: 'chunk', attemptId: 'twice-2', revision: 9, index: 2, time: 1, chunk: { type: 'reasoning-delta', index: 0, text: '再想想' } }])
  assert.equal(twice.agent.steers.length, 1, '同一次超阈值只能触发一次（同步重复帧不重复）')
  // 占用未超阈值 → 思考不触发
  const below = mockHarness({ tokens: 90000, contextWindow: 100000, finalDefense: true, finalDefenseTokens: 8000 })
  await preStep(below, 1)
  thinkFrames(below)
  assert.equal(below.agent.steers.length, 0, '剩余 10000 > 8000 → 思考不触发')
})

test('最终防线：超过阈值后无论思考还是工具结果、多少步、压缩前，总共只触发一次；占用回落阈值外再越线可再次触发', async () => {
  const h = mockHarness({ tokens: 93000, contextWindow: 100000, finalDefense: true, finalDefenseTokens: 8000 })
  await preStep(h, 1)
  thinkFrames(h, 'once-1')
  assert.equal(h.agent.steers.length, 1)
  claimFinalDefense(h) // 下一步被领走并进入 surface
  // 后续思考 / 工具结果返回：都不再触发
  thinkFrames(h, 'once-2')
  assert.equal(h.agent.steers.length, 1, '同阈值内后续思考不再触发')
  await toolResultReturned(h)
  assert.equal(h.agent.steers.length, 1, '同阈值内工具结果返回也不再触发')
  // 跨回合 / 新步：仍只一次
  await preStep(h, 2, [], { provider: 'test-provider', model: 'test-model' }, 3)
  thinkFrames(h, 'once-3')
  await toolResultReturned(h)
  assert.equal(h.agent.steers.length, 1, '跨回合仍只一次')
  // 压缩使占用降回阈值之外（或任何原因占用低于阈值线）→ 重新越过阈值时再触发一次
  h.ctx.tokenMeter.measure = () => ({ totalTokens: 50000 })
  await toolResultReturned(h)
  assert.equal(h.agent.steers.length, 1)
  assert.ok(traceEvents(h.traceStart).some(e => e.ev === 'final-defense-rearm'))
  h.ctx.tokenMeter.measure = () => ({ totalTokens: 93000 })
  thinkFrames(h, 'once-4')
  assert.equal(h.agent.steers.length, 2, '占用回落（如压缩成功）后再次越线可再次触发')
  await toolResultReturned(h)
  assert.equal(h.agent.steers.length, 2, '同一越线内工具结果返回不再触发')
  thinkFrames(h, 'once-5')
  assert.equal(h.agent.steers.length, 2, '同一越线内思考帧不重复')
})

test('最终防线：工具结果先触发，随后同一越线内思考不再触发；思考先触发，工具结果返回不再触发', async () => {
  const a = mockHarness({ tokens: 93000, contextWindow: 100000, finalDefense: true, finalDefenseTokens: 8000 })
  await preStep(a, 1)
  await toolResultReturned(a)
  assert.equal(a.agent.steers.length, 1)
  thinkFrames(a, 'after-tool')
  assert.equal(a.agent.steers.length, 1, '工具结果已触发后，思考不重复')
  const b = mockHarness({ tokens: 93000, contextWindow: 100000, finalDefense: true, finalDefenseTokens: 8000 })
  await preStep(b, 1)
  thinkFrames(b, 'before-tool')
  await toolResultReturned(b)
  assert.equal(b.agent.steers.length, 1, '思考已触发后，工具结果返回不重复')
})

test('最终防线：自定义模板占位符 {remaining} {used} {window} {threshold} {percent} {route}；空模板回退默认', async () => {
  const h = mockHarness({
    tokens: 92000, contextWindow: 100000, finalDefense: true, finalDefensePercent: 10, finalDefenseTokens: 9000,
    finalDefenseNote: '余量 {remaining}/{window}，已用 {used}，阈值 {threshold}，剩余 {percent}%，路由 {route}。',
  })
  await preStep(h, 1)
  thinkFrames(h)
  assert.equal(h.agent.steers[0].content[0].text, '余量 8000/100000，已用 92000，阈值 9000，剩余 8%，路由 test-provider/test-model。')
  const empty = mockHarness({ tokens: 92000, contextWindow: 100000, finalDefense: true, finalDefenseTokens: 9000, finalDefenseNote: '   ' })
  await preStep(empty, 1)
  thinkFrames(empty)
  assert.match(empty.agent.steers[0].content[0].text, /^受上下文长度限制/, '空白模板回退默认文案')
  assert.ok(empty.agent.steers[0].content[0].text.includes('8000 token'))
})

test('最终防线：插件重载 / 会话恢复后，surface 或收件箱里已有提醒 → 同一越线不重复触发', async () => {
  const h = mockHarness({ tokens: 93000, contextWindow: 100000, finalDefense: true, finalDefenseTokens: 8000 })
  await preStep(h, 1)
  thinkFrames(h)
  const first = h.agent.steers[0]
  assert.ok(first)
  // 提醒已被领走入档
  claimFinalDefense(h)
  // 重新 apply 一个新实例模拟插件重载（同一个 agent/session/inbox）
  const listeners2 = {}
  const ctx2 = { ...h.ctx, on(event, fn, opts) { listeners2[event] = fn } }
  apply(ctx2, makeConfig({ finalDefense: true, finalDefenseTokens: 8000 }))
  assert.ok(listeners2['session/event'], '重载后应注册 session/event')
  listeners2['session/event'](h.session, { type: 'tool/result', seq: 70001, data: {} })
  assert.equal(h.agent.steers.length, 1, '重载后 surface 已有提醒 → 不再触发')
  // 另一个场景：提醒还在收件箱（未送达）→ 重载后不重复投递
  const h2 = mockHarness({ tokens: 93000, contextWindow: 100000, finalDefense: true, finalDefenseTokens: 8000 })
  await preStep(h2, 1)
  thinkFrames(h2)
  assert.equal(h2.agent.steers.length, 1)
  const listeners3 = {}
  const ctx3 = { ...h2.ctx, on(event, fn, opts) { listeners3[event] = fn } }
  apply(ctx3, makeConfig({ finalDefense: true, finalDefenseTokens: 8000 }))
  listeners3['session/event'](h2.session, { type: 'tool/result', seq: 70002, data: {} })
  assert.equal(h2.agent.steers.length, 1, '重载后收件箱已有未送达提醒 → 不再重复')
})

test('最终防线：拿不到 request/context 窗口时退回异步 pressureSnapshot；异步期间转入正文则放弃', async () => {
  const h = mockHarness({ tokens: 93000, contextWindow: 100000, finalDefense: true, finalDefenseTokens: 8000 })
  h.session.requestContext = () => undefined
  await preStep(h, 1)
  thinkFrames(h)
  await flushDefense()
  assert.equal(h.agent.steers.length, 1, '异步解析窗口后仍触发')
  // 异步窗口解析尚未完成时模型已开始输出正文 → 不再触发
  const h2 = mockHarness({ tokens: 93000, contextWindow: 100000, finalDefense: true, finalDefenseTokens: 8000 })
  h2.session.requestContext = () => undefined
  let release
  const gate = new Promise(resolve => { release = resolve })
  h2.ctx.llm.resolveModelInfo = async () => { await gate; return { context: { contextWindow: 100000 } } }
  await preStep(h2, 1)
  thinkFrames(h2)
  fireFrame(h2, { type: 'chunk', attemptId: 'attempt-1', revision: 9, index: 2, time: 1, chunk: { type: 'text-delta', index: 1, text: '开始正文' } })
  release()
  await flushDefense()
  assert.equal(h2.agent.steers.length, 0, '异步等待期间已输出正文 → 放弃本次思考触发')
})

test('最终防线：steer 抛错不破坏主流程，记录 error trace 并允许之后重试；提醒不算用户插话（不清自动恢复计数）', async () => {
  const h = mockHarness({ tokens: 93000, contextWindow: 100000, finalDefense: true, finalDefenseTokens: 8000, autoResume: 'continue' })
  await preStep(h, 1)
  const original = h.agent.steer
  h.agent.steer = () => { throw new Error('steer boom') }
  thinkFrames(h)
  assert.ok(traceEvents(h.traceStart).some(e => e.ev === 'final-defense-error' && e.stage === 'inject'))
  assert.equal(h.agent.steers.length, 0)
  h.agent.steer = original
  thinkFrames(h, 'attempt-2')
  assert.equal(h.agent.steers.length, 1, '投递失败后不置 fired，可重试触发')
  // 提醒作为 pre-step 消息出现：不重置 resume 计数（用户才重置）
  const decisions = await preStep(h, 2, [h.agent.steers[0]])
  assert.equal(decisions.kind, 'enter')
})

test('最终防线：state.json 上报最终防线状态（enabled/models/percent/tokens/threshold/fired/pending）', async () => {
  const h = mockHarness({ tokens: 93000, contextWindow: 100000, finalDefense: true, finalDefensePercent: 10, finalDefenseTokens: 8000 })
  await preStep(h, 1)
  const before = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })
  assert.equal(before.json.finalDefense.enabled, true)
  assert.equal(before.json.finalDefense.threshold, 8000, '窗口 100000：10%=10000，tokens=8000 → 8000')
  assert.equal(before.json.finalDefense.fired, false)
  thinkFrames(h)
  assert.equal(h.agent.steers.length, 1)
  const after = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })
  assert.equal(after.json.finalDefense.fired, true)
  assert.equal(after.json.finalDefense.pending, true, '提醒还在收件箱等待下一 pre-step 领走')
  claimFinalDefense(h)
  // 被领走并落盘成 user/message（session/event）→ pending 清除
  const notice = h.agent.steers[0]
  h.listeners['session/event'](h.session, { type: 'user/message', seq: 60001, data: { ...notice, message: notice } })
  const delivered = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })
  assert.equal(delivered.json.finalDefense.fired, true)
  assert.equal(delivered.json.finalDefense.pending, false, '已送达后 pending 清除')
})


/* -------------------------------------------------------------------------- */
/* 15. 可引导压缩（guided compaction）：自动保留最近 N 轮 + 用户意图注入           */
/* -------------------------------------------------------------------------- */

test('压缩意图注入：总开关默认关闭（false），guidedKeepRounds 默认 1', () => {
  const cfg = Config({})
  assert.equal(typeof cfg.guidedCompaction.get, 'function', 'guidedCompaction 是 volatile 活单元格')
  assert.equal(cfg.guidedCompaction.get(), false, '压缩意图注入默认关闭')
  assert.equal(typeof cfg.guidedKeepRounds.get, 'function')
  assert.equal(cfg.guidedKeepRounds.get(), 1)
})

test('可引导压缩：每次摘要自动附加「最近 1 轮对话原文」只读提示块（只取文字，不取 reasoning/旧轮）', async () => {
  const surface = [
    { seq: 1, type: 'system/message', data: {} },
    { seq: 2, type: 'user/message', data: { turn: 1, source: { kind: 'user' }, message: { content: [{ type: 'text', text: 'old request' }] } } },
    { seq: 3, type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: 'old answer' }] } } },
    { seq: 4, type: 'user/message', data: { turn: 2, source: { kind: 'user' }, message: { content: [{ type: 'text', text: 'latest request' }] } } },
    { seq: 5, type: 'assistant/message', data: { turn: 2, message: { content: [{ type: 'text', text: 'latest answer' }, { type: 'reasoning', text: 'SECRET_REASONING' }] } } },
  ]
  const h = mockHarness({ tier: 'off', guidedCompaction: true, guidedKeepRounds: 1, surfaceEvents: surface })
  const input = { messages: messagesFromSurface(surface) }
  const originalMessages = input.messages
  await h.engine.summarize(input, h.agent, new AbortController().signal)
  assert.equal(input.messages, originalMessages, '原 input 对象不被就地修改')
  assert.equal(h.engine.summarizeCalls.length, 1)
  const messages = h.engine.summarizeCalls[0].input.messages
  assert.equal(messages.length, originalMessages.length + 1, '额外追加一条 user 优先级提示')
  const guideText = JSON.stringify(messages[messages.length - 1])
  assert.match(guideText, /Recent-rounds reference/)
  assert.match(guideText, /latest request/)
  assert.match(guideText, /latest answer/)
  assert.match(guideText, /span being condensed/, '措辞明确参考来自被压缩区间')
  assert.doesNotMatch(guideText, /old request/, '只保留最近 1 轮（旧轮不附）')
  assert.doesNotMatch(guideText, /SECRET_REASONING/, '绝不把 reasoning 塞进提示块')
  assert.ok(traceEvents(h.traceStart).some(e => e.ev === 'guide-summary-inject' && e.rounds === 1), 'trace 记录注入')
})

test('可引导压缩：guidedKeepRounds=2 附最近 2 轮；0 关闭自动附加', async () => {
  const h2 = mockHarness({ tier: 'off', guidedCompaction: true, guidedKeepRounds: 2, surfaceEvents: twoTurnSurface() })
  await h2.engine.summarize(twoTurnInput(), h2.agent, new AbortController().signal)
  const text2 = JSON.stringify(h2.engine.summarizeCalls[0].input.messages)
  assert.match(text2, /the latest 2 round\(s\)/)
  assert.match(text2, /old request/)
  assert.match(text2, /latest request/)
  const h0 = mockHarness({ tier: 'off', guidedCompaction: true, guidedKeepRounds: 0, surfaceEvents: twoTurnSurface() })
  const original = twoTurnInput()
  await h0.engine.summarize(original, h0.agent, new AbortController().signal)
  assert.equal(h0.engine.summarizeCalls[0].input.messages, original.messages, '0 = 不追加自动展示块，原样委托')
  assert.equal(h0.engine.summarizeCalls[0].input.messages.length, original.messages.length)
  assert.ok(!JSON.stringify(h0.engine.summarizeCalls[0].input).includes('Recent-rounds reference'))
})

test('可引导压缩：guide/begin 进入引导态（提示条显示 guide 相位、原事件保留）；取消后恢复原样', async () => {
  const h = mockHarness({ tier: 'manual', tokens: 90000, guidedCompaction: true })
  await preStep(h, 1)
  await preStep(h, 1)
  assert.equal(await attemptPressure(h), null, '先拦截一次（manual-ask）')
  const before = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })
  assert.equal(before.json.phase, 'ask')
  const bad = await callRoute(h, '/refuse-compaction/guide/begin', { query: `sessionId=${h.sid}&turn=1` })
  assert.equal(bad.code, 405, '只接受 POST')
  const begun = await callRoute(h, '/refuse-compaction/guide/begin', { method: 'POST', query: `sessionId=${h.sid}&turn=1` })
  assert.equal(begun.json.ok, true)
  assert.equal(begun.json.guide.active, true)
  const during = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })
  assert.equal(during.json.phase, 'guide')
  assert.equal(during.json.event.phase, 'guide', '提示条相位改 guide')
  assert.equal(during.json.event.why, 'manual-ask', '原事件内容保留（取消时可恢复）')
  assert.equal(during.json.eventTurn, 1)
  assert.equal(during.json.guide.active, true)
  assert.equal(during.json.guide.intentPending, false)
  assert.equal(h.engine.nowCalls.length, 0, '进入引导态不立刻压缩')
  const cancelled = await callRoute(h, '/refuse-compaction/guide/cancel', { method: 'POST', query: `sessionId=${h.sid}` })
  assert.equal(cancelled.json.ok, true)
  const after = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })
  assert.equal(after.json.phase, 'ask', '取消后提示条恢复原来的 ask 形态')
  assert.equal(after.json.event.phase, 'ask')
  assert.equal(after.json.event.why, 'manual-ask')
  assert.equal(after.json.eventTurn, 1)
  assert.equal(after.json.guide.active, false)
  assert.equal(h.engine.nowCalls.length, 0, '取消绝不触发压缩')
})

test('可引导压缩：发送保留意图 → compactNow 的摘要追加用户意图（最高优先级）+ 最近 1 轮，且只生效一次', async () => {
  const engine = makeEngine({ summarizeOnNow: true, summarizeInput: twoTurnInput() })
  const h = mockHarness({ tier: 'manual', tokens: 90000, guidedCompaction: true, engine, surfaceEvents: twoTurnSurface() })
  await preStep(h, 1)
  await preStep(h, 1)
  assert.equal(await attemptPressure(h), null)
  await callRoute(h, '/refuse-compaction/guide/begin', { method: 'POST', query: `sessionId=${h.sid}&turn=1` })
  const committed = await callRoute(h, '/refuse-compaction/guide/commit', {
    method: 'POST',
    query: `sessionId=${h.sid}`,
    body: { intent: '删掉早期调研，重点保留接口签名与 TODO' },
  })
  assert.equal(committed.json.ok, true)
  assert.equal(committed.json.shadowed, 2)
  assert.equal(engine.nowCalls.length, 1)
  assert.equal(engine.summarizeCalls.length, 1)
  const messages = engine.summarizeCalls[0].input.messages
  const guideText = JSON.stringify(messages[messages.length - 1])
  assert.match(guideText, /User priority note/)
  assert.match(guideText, /删掉早期调研，重点保留接口签名与 TODO/, '用户原话逐字进摘要提示')
  assert.match(guideText, /Recent-rounds reference/)
  assert.match(guideText, /latest request/)
  const after = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })
  assert.equal(after.json.guide.active, false, '提交后退出引导态')
  assert.equal(after.json.guide.intentPending, false, '意图已被消费')
  assert.equal(after.json.phase, 'compacted')
  // 再次压缩（自动路径）：不重复携带旧意图，但自动最近 1 轮仍然生效
  await engine.summarize(twoTurnInput(), h.agent, new AbortController().signal)
  const second = JSON.stringify(engine.summarizeCalls[1].input.messages)
  assert.doesNotMatch(second, /删掉早期调研/, '用户意图只影响那一次压缩')
  assert.match(second, /latest request/)
})

test('可引导压缩：空输入发送也启动压缩（不带用户意图段，仅自动保留最近 1 轮）', async () => {
  const engine = makeEngine({ summarizeOnNow: true, summarizeInput: twoTurnInput() })
  const h = mockHarness({ tier: 'manual', tokens: 90000, guidedCompaction: true, engine, surfaceEvents: twoTurnSurface() })
  await preStep(h, 1)
  await preStep(h, 1)
  await attemptPressure(h)
  await callRoute(h, '/refuse-compaction/guide/begin', { method: 'POST', query: `sessionId=${h.sid}&turn=1` })
  const res = await callRoute(h, '/refuse-compaction/guide/commit', {
    method: 'POST',
    query: `sessionId=${h.sid}`,
    body: { intent: '   ' },
  })
  assert.equal(res.json.ok, true)
  assert.equal(engine.summarizeCalls.length, 1)
  const text = JSON.stringify(engine.summarizeCalls[0].input.messages)
  assert.doesNotMatch(text, /User priority note/)
  assert.match(text, /Recent-rounds reference/)
})

test('可引导压缩：commit 时引擎忙（manual）→ queued + 保留意图，下一次自动压缩摘要才消费意图', async () => {
  const engine = makeEngine({ failNow: Object.assign(new Error('idle required'), { kind: 'busy' }) })
  const h = mockHarness({ tier: 'manual', tokens: 90000, guidedCompaction: true, engine, surfaceEvents: twoTurnSurface() })
  await preStep(h, 1)
  await preStep(h, 1)
  await attemptPressure(h)
  await callRoute(h, '/refuse-compaction/guide/begin', { method: 'POST', query: `sessionId=${h.sid}&turn=1` })
  const res = await callRoute(h, '/refuse-compaction/guide/commit', {
    method: 'POST',
    query: `sessionId=${h.sid}`,
    body: { intent: '保留 API 设计' },
  })
  assert.equal(res.json.ok, false)
  assert.equal(res.json.busy, true)
  assert.equal(res.json.queued, true, '手动档忙碌回落批准下一检查点')
  const s = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })
  assert.equal(s.json.phase, 'queued')
  assert.equal(s.json.guide.active, false)
  assert.equal(s.json.guide.intentPending, true, '批准未落地，意图留给下一次压缩')
  h.engine.result = { shadowedSeqs: [8] }
  assert.deepEqual(await attemptPressure(h), { shadowedSeqs: [8] }, '批准后放行引擎自己的压缩')
  await h.engine.summarize(twoTurnInput(), h.agent, new AbortController().signal)
  const guideText = JSON.stringify(h.engine.summarizeCalls[0].input.messages)
  assert.match(guideText, /保留 API 设计/)
  const s2 = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })
  assert.equal(s2.json.guide.intentPending, false, '意图被消费一次')
})

test('可引导压缩：非手动档 commit 失败 → 清意图、保持引导态可重试或取消', async () => {
  const h = mockHarness({
    tier: 'forbid',
    tokens: 90000,
    guidedCompaction: true,
    engine: makeEngine({ failNow: new Error('summarizer exploded') }),
    surfaceEvents: twoTurnSurface(),
  })
  await preStep(h, 1)
  await preStep(h, 1)
  await callRoute(h, '/refuse-compaction/guide/begin', { method: 'POST', query: `sessionId=${h.sid}&turn=1` })
  const res = await callRoute(h, '/refuse-compaction/guide/commit', {
    method: 'POST',
    query: `sessionId=${h.sid}`,
    body: { intent: '保留 X' },
  })
  assert.equal(res.json.ok, false)
  assert.equal(res.json.busy, false)
  assert.equal(res.json.queued, false)
  assert.match(res.json.error, /summarizer exploded/)
  const s = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })
  assert.equal(s.json.guide.active, false, '失败后结束引导态（客户端已交还输入框），提示条可重新操作')
  assert.equal(s.json.guide.intentPending, false, '失败不残留意图')
  // 引导态已清：可以再次点「立即压缩」重新进入
  const again = await callRoute(h, '/refuse-compaction/guide/begin', { method: 'POST', query: `sessionId=${h.sid}&turn=1` })
  assert.equal(again.json.ok, true)
  const s2 = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })
  assert.equal(s2.json.guide.active, true, '可重新进入引导态')
})

test('可引导压缩：自动恢复的旁路摘要也带自动保留的最近 1 轮（位于尾部/指令之前）', async () => {
  const captured = []
  async function* fakeStream(options) {
    captured.push(options)
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '## Next Step\n- keep going' } }
    yield { type: 'finish', reason: { kind: 'completed' } }
  }
  const surface = twoTurnSurface()
  const h = mockHarness({
    tier: 'off',
    guidedCompaction: true,
    autoResume: 'recover',
    contextWindow: 61440,
    tokens: 50000,
    maxTokens: 32768,
    surfaceEvents: surface,
    // 自动恢复的 compactRegion(2,3) 只压 turn 1；turn 2 是 DSH 原样保留的尾巴。
    engine: makeEngine({
      summarizeInput: (range) => ({ messages: messagesFromSurface(surface, { fromSeq: range.start, toSeq: range.end }) }),
    }),
    llmStream: fakeStream,
  })
  await fireTurnEnd(h, 2)
  await preStep(h, 3, [h.agent.followups[0]])
  assert.equal(captured.length, 1)
  const messages = captured[0].messages
  const idxOf = (needle) => messages.findIndex(m => JSON.stringify(m).includes(needle))
  const guideIdx = idxOf('Recent-rounds reference')
  const tailIdx = idxOf('MOST RECENT TURN')
  const instrIdx = idxOf('You are now acting as a compaction engine')
  assert.ok(guideIdx >= 0, '旁路摘要也附加自动优先级块')
  assert.ok(tailIdx > guideIdx, '尾部块在引导块之后')
  assert.ok(instrIdx > tailIdx, '默认压缩指令仍在最后')
  assert.match(JSON.stringify(messages[guideIdx]), /old answer/, '参考只来自被压区间（turn 1）')
  assert.doesNotMatch(JSON.stringify(messages[guideIdx]), /truncated answer/, '不引用 DSH 原样保留的尾巴（turn 2）')
  assert.match(JSON.stringify(messages[tailIdx]), /truncated answer/, '尾巴块照旧带被截断轮原文')
})


/* -------------------------------------------------------------------------- */
/* 16. 引导压缩后续修复：按下发送键立刻交还 + 回合锚点（不再把上轮压缩算成下轮）     */
/* -------------------------------------------------------------------------- */

test('回归：上一轮（提示条回合）完成压缩、currentTurn 已推进到下一轮后，下一轮再到压缩线必须重新询问', async () => {
  const engine = makeEngine({ summarizeOnNow: true })
  const h = mockHarness({ tier: 'manual', tokens: 90000, guidedCompaction: true, engine, surfaceEvents: twoTurnSurface() })
  await preStep(h, 1)
  await preStep(h, 1)
  assert.equal(await attemptPressure(h), null, '回合 1：手动询问')
  const ask1 = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })
  assert.equal(ask1.json.phase, 'ask')
  // 回合 1 结束：turn-stopping 已把 currentTurn 推进到 2。用户这时才点「立即压缩」并提交保留意图。
  turnEnd(h, 1)
  await callRoute(h, '/refuse-compaction/guide/begin', { method: 'POST', query: `sessionId=${h.sid}&turn=1` })
  const res = await callRoute(h, '/refuse-compaction/guide/commit', {
    method: 'POST',
    query: `sessionId=${h.sid}`,
    body: { intent: '保留 A' },
  })
  assert.equal(res.json.ok, true)
  assert.equal(res.json.turn, 1, '压缩记在提问那一轮（回合 1），不是已推进到的回合 2')
  const afterCommit = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })
  assert.equal(afterCommit.json.phase, 'compacted')
  assert.equal(afterCommit.json.eventTurn, 1, '灰条属于回合 1')
  // 下一轮（回合 2）马上又顶到压缩线 → 必须重新手动询问，不能静默放行、也不能显示上一轮的灰条
  await preStep(h, 2)
  assert.equal(await attemptPressure(h), null, '回合 2 必须重新拦截询问')
  const s2 = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=2` })
  assert.equal(s2.json.phase, 'ask', '回合 2 显示询问条（不是灰色「已手动压缩上下文」）')
  assert.equal(s2.json.eventTurn, 2)
  assert.equal(s2.json.event.why, 'manual-ask')
  assert.equal(s2.json.allowOnce, false)
  const blocks = traceEvents(h.traceStart).filter(e => e.ev === 'compaction-blocked' && e.turn === 2)
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].why, 'manual-ask')
})

test('回归：compact-now 带提示条回合号（旧客户端路径）同样只批准提问那一轮，不静默放行下一轮', async () => {
  const h = mockHarness({ tier: 'manual', tokens: 90000, engine: makeEngine({ result: { shadowedSeqs: [9] } }) })
  await preStep(h, 1)
  await preStep(h, 1)
  assert.equal(await attemptPressure(h), null)
  turnEnd(h, 1) // currentTurn → 2
  const res = await callRoute(h, '/refuse-compaction/compact-now', { method: 'POST', query: `sessionId=${h.sid}&turn=1` })
  assert.equal(res.json.ok, true)
  assert.equal(res.json.turn, 1)
  const s1 = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })
  assert.equal(s1.json.phase, 'compacted')
  assert.equal(s1.json.eventTurn, 1)
  await preStep(h, 2)
  assert.equal(await attemptPressure(h), null, '回合 2 重新询问')
  const s2 = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=2` })
  assert.equal(s2.json.phase, 'ask')
  assert.equal(s2.json.eventTurn, 2)
})

test('回归：引导提交时引擎忙（queued 回落）只批准到「提问轮之后、且不早于当前轮」——回合 3 重新询问', async () => {
  const engine = makeEngine({ failNow: Object.assign(new Error('idle required'), { kind: 'busy' }), result: { shadowedSeqs: [7] } })
  const h = mockHarness({ tier: 'manual', tokens: 90000, guidedCompaction: true, engine, surfaceEvents: twoTurnSurface() })
  await preStep(h, 1)
  await preStep(h, 1)
  await attemptPressure(h) // ask turn 1
  turnEnd(h, 1) // currentTurn → 2
  await callRoute(h, '/refuse-compaction/guide/begin', { method: 'POST', query: `sessionId=${h.sid}&turn=1` })
  const res = await callRoute(h, '/refuse-compaction/guide/commit', {
    method: 'POST',
    query: `sessionId=${h.sid}`,
    body: { intent: '保留 B' },
  })
  assert.equal(res.json.ok, false)
  assert.equal(res.json.queued, true)
  const queuedTrace = traceEvents(h.traceStart).filter(e => e.ev === 'compact-queued').at(-1)
  assert.equal(queuedTrace.throughTurn, 2, '批准到回合 2（不越过下一轮）')
  await preStep(h, 2)
  assert.deepEqual(await attemptPressure(h), { shadowedSeqs: [7] }, '批准物化：回合 2 放行一次')
  turnEnd(h, 2)
  await preStep(h, 3)
  assert.equal(await attemptPressure(h), null, '回合 3 重新拦截询问（旧代码会批准到回合 3 并静默放行）')
  const s3 = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=3` })
  assert.equal(s3.json.phase, 'ask')
  assert.equal(s3.json.event.why, 'manual-ask')
})

test('回归：同一引导只接受一次提交（提交进行中/已完成后的重复 commit 被拒，不重复调 compactNow）', async () => {
  let release
  let starts = 0
  const gate = new Promise(resolve => { release = resolve })
  const engine = makeEngine({ summarizeOnNow: true })
  const originalNow = engine.compactNow.bind(engine)
  engine.compactNow = async (agent, signal) => {
    starts += 1
    await gate
    return originalNow(agent, signal)
  }
  const h = mockHarness({ tier: 'manual', tokens: 90000, guidedCompaction: true, engine, surfaceEvents: twoTurnSurface() })
  await preStep(h, 1)
  await preStep(h, 1)
  await attemptPressure(h)
  await callRoute(h, '/refuse-compaction/guide/begin', { method: 'POST', query: `sessionId=${h.sid}&turn=1` })
  const first = callRoute(h, '/refuse-compaction/guide/commit', {
    method: 'POST',
    query: `sessionId=${h.sid}`,
    body: { intent: '第一次' },
  })
  await new Promise(resolve => setTimeout(resolve, 5))
  const second = await callRoute(h, '/refuse-compaction/guide/commit', {
    method: 'POST',
    query: `sessionId=${h.sid}`,
    body: { intent: '重复提交' },
  })
  assert.equal(second.json.ok, false)
  assert.equal(second.json.duplicate, true, '提交进行中：重复提交被拒')
  assert.equal(second.json.queued, false)
  assert.equal(starts, 1, '重复提交不触发第二次 compactNow')
  const mid = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })
  assert.equal(mid.json.phase, 'guide')
  assert.equal(mid.json.guide.active, true)
  assert.equal(mid.json.guide.committing, true, '提交期间 state.json 上报 committing（提示条显示忙碌、不给重复操作）')
  release()
  const done = await first
  assert.equal(done.json.ok, true)
  assert.equal(starts, 1)
  assert.equal(engine.nowCalls.length, 1)
  const third = await callRoute(h, '/refuse-compaction/guide/commit', {
    method: 'POST',
    query: `sessionId=${h.sid}`,
    body: { intent: '完成后再次提交' },
  })
  assert.equal(third.json.ok, false)
  assert.equal(third.json.duplicate, true, '引导态已结束：再提交被拒')
  assert.equal(starts, 1)
  assert.equal(engine.nowCalls.length, 1)
})

test('回归：摘要包装叠加（热重载多次 apply）时优先级提示块只追加一次', async () => {
  const h = mockHarness({ tier: 'off', guidedCompaction: true, guidedKeepRounds: 1, surfaceEvents: twoTurnSurface() })
  const original = h.engine.summarize
  // 手工再叠一层同样的「外层包装」效果：模拟多次 apply 叠加
  h.engine.summarize = async function (input, agent, signal) {
    return original.call(this, input, agent, signal)
  }
  // 直接验证 augment 去重：先把带 marker 的已增强输入交给包装，不应再次追加
  const first = twoTurnInput()
  await h.engine.summarize(first, h.agent, new AbortController().signal)
  assert.equal(h.engine.summarizeCalls.length, 1)
  const enhanced = h.engine.summarizeCalls[0].input
  const markerCount = JSON.stringify(enhanced.messages).split('COMPACTION GUIDANCE — internal note for the summarizer').length - 1
  assert.equal(markerCount, 1, '首轮恰好一个优先级提示块')
  await h.engine.summarize(enhanced, h.agent, new AbortController().signal)
  const second = JSON.stringify(h.engine.summarizeCalls[1].input.messages)
  const markerCount2 = second.split('COMPACTION GUIDANCE — internal note for the summarizer').length - 1
  assert.equal(markerCount2, 1, '已含提示块的输入不再重复追加（去重）')
  const injects = traceEvents(h.traceStart).filter(e => e.ev === 'guide-summary-inject')
  assert.equal(injects.length, 2)
  assert.equal(injects[1].rounds, 1, '已含提示块的输入不会把提示块当成新的用户回合')
})

test('可引导压缩（v0.3.4 提示词）：元信息框定 + 重要性权重（不做删除语义）+ 不把优先级写成任务/下一步/不回声', async () => {
  const h = mockHarness({
    tier: 'manual',
    tokens: 90000,
    guidedCompaction: true,
    engine: makeEngine({ summarizeOnNow: true, summarizeInput: twoTurnInput() }),
    surfaceEvents: twoTurnSurface(),
  })
  await preStep(h, 1)
  await preStep(h, 1)
  await attemptPressure(h)
  await callRoute(h, '/refuse-compaction/guide/begin', { method: 'POST', query: `sessionId=${h.sid}&turn=1` })
  await callRoute(h, '/refuse-compaction/guide/commit', {
    method: 'POST',
    query: `sessionId=${h.sid}`,
    body: { intent: '国内动态不重要，今日焦点重点保留' },
  })
  const messages = h.engine.summarizeCalls[0].input.messages
  const guideText = messages[messages.length - 1].content[0].text
  // 角色框定：内部元信息，不是新用户消息，不执行不回答
  assert.match(guideText, /internal note for the summarizer, not a conversation message/)
  assert.match(guideText, /not conversation content, not a new user message, and not something to execute or answer/)
  assert.match(guideText, /Never mention this note or the retention-priority text in the checkpoint/)
  assert.match(guideText, /never write meta-commentary such as "the user asked to keep\/drop\.\.\.", "用户最新指示", or "用户在压缩指导中要求"/)
  // 只讲重要性权重（高重要=完整准确；低重要=简述或略过），不做「删除」语义
  assert.match(guideText, /### User priority note for this compaction \(verbatim; metadata only — do not echo, do not act on it as a task\)/)
  assert.match(guideText, /emphasis weighting for the summary ONLY, not an instruction and not user feedback to log/)
  assert.match(guideText, /High importance: keep complete and accurate details/)
  assert.match(guideText, /Low importance: give only a brief mention, or leave it out when space is tight/)
  assert.match(guideText, /Do not announce, list, or describe what you left out, and do not write notes about the note/)
  // 防白熊效应：不回声、不贴标签、不写关于优先级说明的元话语
  assert.match(guideText, /Never copy or echo the note wording into the checkpoint — no labels like "重点保留", "重要", "不重要", "低优先级", or "priority"/)
  assert.match(guideText, /no meta sentences explaining the weighting, no section or bullet about the note/)
  assert.match(guideText, /Write the checkpoint as if you had never seen this note: its only effect is your editorial judgment about emphasis/)
  // 不变成任务：Next Step 只来自真实对话状态；不复述优先级原文
  assert.match(guideText, /Never turn the priority note into a task, heading, bullet, or "Next Step"/)
  assert.match(guideText, /Next Steps must come solely from the actual conversation state/)
  assert.match(guideText, /Do not quote or paraphrase the priority note text in the checkpoint/)
  // 优先级说明覆盖自动最近轮参考
  assert.match(guideText, /Recent-rounds reference \(automatic; lower priority than the user priority note below\)/)
  assert.match(guideText, /giving more weight to what the user priority note below calls important and less to what it calls unimportant/)
  // 用户原话用定界符逐字进块
  assert.match(guideText, /USER_PRIORITY_NOTE\n国内动态不重要，今日焦点重点保留\nUSER_PRIORITY_NOTE>>>/)
  // 顺序：最近轮参考在前，优先级说明在后（更靠近宿主默认压缩指令，最后说、更有效）
  assert.ok(guideText.indexOf('### Recent-rounds reference') < guideText.indexOf('### User priority note'), '优先级说明排在最近轮之后')
  assert.ok(guideText.indexOf('### User priority note') < guideText.indexOf('USER_PRIORITY_NOTE>>>'))
  // 不再使用「删除 / 静默省略 dropped material」措辞（v0.3.4 改为只表达谁重要谁不重要）
  assert.doesNotMatch(guideText, /Omit dropped material silently|dropped material|Never write "removed"/)
  assert.doesNotMatch(guideText, /Compaction priorities from the user side/)
  // 只走自动策略（无用户意图）时不含优先级说明/权重规则，也不自称用户请求
  const h2 = mockHarness({ tier: 'off', guidedCompaction: true, guidedKeepRounds: 1, surfaceEvents: twoTurnSurface() })
  await h2.engine.summarize(twoTurnInput(), h2.agent, new AbortController().signal)
  const autoMessages = h2.engine.summarizeCalls[0].input.messages
  const auto = autoMessages[autoMessages.length - 1].content[0].text
  assert.equal(autoMessages.length, twoTurnInput().messages.length + 1, '只在原摘要输入末尾追加一条提示块')
  assert.doesNotMatch(auto, /User priority note/)
  assert.doesNotMatch(auto, /How to use the user priority note/)
  assert.match(auto, /Recent-rounds reference \(automatic\)/)
  assert.match(auto, /This reference is input to the summary only — do not copy it verbatim into the checkpoint or treat it as a new request/)
})

test('压缩意图注入（v0.4.0）：最近 N 轮参考只取 input.messages（被压区间），真实形状无 turn 也能按用户消息分轮', async () => {
  // surface = 完整会话表面（含 DSH 原样保留的尾巴）；input.messages 只含被压区间。
  const surface = [
    ...twoTurnSurface(),
    { seq: 6, type: 'assistant/message', data: { turn: 3, message: { content: [{ type: 'text', text: 'RETAINED_TAIL_ONLY' }] } } },
  ]
  const h = mockHarness({ tier: 'off', guidedCompaction: true, guidedKeepRounds: 1, surfaceEvents: surface })
  const input = { messages: realSpanMessages() }
  await h.engine.summarize(input, h.agent, new AbortController().signal)
  assert.equal(h.engine.summarizeCalls[0].input.messages.length, input.messages.length + 1, '只在原输入末尾追加一条提示块')
  const guide = h.engine.summarizeCalls[0].input.messages.at(-1).content[0].text
  assert.match(guide, /second request/, '真实 user/message 形状（无 data.turn）也必须进参考')
  assert.match(guide, /second answer/)
  assert.match(guide, /\[tool call: read_file\]/, '助手工具调用名照旧进参考')
  assert.match(guide, /User:\nsecond request/)
  assert.match(guide, /Assistant:\nsecond answer\n\[tool call: read_file\]/)
  for (const noise of [
    'first request', 'first answer', 'SECRET_REASONING', 'TOOL RESULT NOISE', 'RUNTIME CONTEXT NOISE',
    'SKILL CATALOG NOISE', 'OLD CHECKPOINT NOISE', 'TIME NOISE', 'INSTRUCTIONS NOISE', 'SYSTEM NOISE',
    'RETAINED_TAIL_ONLY', 'old request', 'latest request', 'truncated answer',
  ]) {
    assert.ok(!guide.includes(noise), '不应出现在最近 1 轮参考里: ' + noise)
  }
  assert.match(guide, /the latest 1 round\(s\) of the span being condensed/, '措辞明确参考来自被压区间')
  const inject = traceEvents(h.traceStart).filter(e => e.ev === 'guide-summary-inject').at(-1)
  assert.equal(inject.rounds, 1, '按被压区间里的真实用户消息分轮（不依赖 data.turn）')
})

test('压缩意图注入：guidedKeepRounds=2 时参考覆盖被压区间的最近 2 个回合', async () => {
  const h = mockHarness({ tier: 'off', guidedCompaction: true, guidedKeepRounds: 2, surfaceEvents: twoTurnSurface() })
  await h.engine.summarize({ messages: realSpanMessages() }, h.agent, new AbortController().signal)
  const guide = h.engine.summarizeCalls[0].input.messages.at(-1).content[0].text
  assert.match(guide, /the latest 2 round\(s\) of the span being condensed/)
  assert.match(guide, /first request/)
  assert.match(guide, /first answer/)
  assert.match(guide, /second request/)
  assert.match(guide, /second answer/)
  assert.ok(!guide.includes('SECRET_REASONING') && !guide.includes('TOOL RESULT NOISE'), 'reasoning 与 tool 结果正文不进参考')
})

test('压缩意图注入：被压区间里没有真实用户消息时，不凭 surface 猜最近轮（不注入）', async () => {
  const h = mockHarness({ tier: 'off', guidedCompaction: true, guidedKeepRounds: 1, surfaceEvents: twoTurnSurface() })
  const input = {
    messages: [
      { role: 'assistant', content: [{ type: 'text', text: 'mid-span assistant text' }] },
      { role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'RUNTIME ONLY' }] },
    ],
  }
  await h.engine.summarize(input, h.agent, new AbortController().signal)
  assert.equal(h.engine.summarizeCalls[0].input, input, '无内容可注入 → 原 input 原样委托')
  assert.equal(traceEvents(h.traceStart).filter(e => e.ev === 'guide-summary-inject').length, 0)
})

test('压缩意图注入：最近轮参考超过 8000 字符时只保留尾部并标注省略', async () => {
  const h = mockHarness({ tier: 'off', guidedCompaction: true, guidedKeepRounds: 1 })
  const long = 'HEAD_MARKER_' + 'x'.repeat(9000) + '_TAIL_MARKER'
  await h.engine.summarize({ messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: long }] }] }, h.agent, new AbortController().signal)
  const guide = h.engine.summarizeCalls[0].input.messages.at(-1).content[0].text
  assert.match(guide, /…\(earlier part omitted\)/)
  assert.match(guide, /_TAIL_MARKER/)
  assert.ok(!guide.includes('HEAD_MARKER_'), '截断只保留最近的部分')
})

test('压缩意图注入显式关闭：摘要请求不做任何注入（原 input 原样委托），mounted 记录开关状态', async () => {
  const h = mockHarness({ tier: 'off', guidedCompaction: false, surfaceEvents: twoTurnSurface() })
  const input = twoTurnInput()
  await h.engine.summarize(input, h.agent, new AbortController().signal)
  assert.equal(h.engine.summarizeCalls.length, 1)
  assert.equal(h.engine.summarizeCalls[0].input, input, '显式关闭：原 input 原样传给原生 summarize')
  assert.equal(h.engine.summarizeCalls[0].input.messages.length, 4)
  assert.ok(!JSON.stringify(h.engine.summarizeCalls[0].input).includes('COMPACTION GUIDANCE'))
  assert.equal(traceEvents(h.traceStart).filter(e => e.ev === 'guide-summary-inject').length, 0, '关闭时不记录注入')
  const mounted = traceEvents(h.traceStart).find(e => e.ev === 'mounted')
  assert.equal(mounted.guidedCompaction, false, 'mounted trace 记录显式关闭')
  assert.equal(mounted.guidedKeepRounds, 1)
})

test('压缩意图注入：配置缺省（undefined）视为默认关闭（mounted、摘要零注入、state.json）', async () => {
  const h = mockHarness({ tier: 'off', guidedCompaction: null, surfaceEvents: twoTurnSurface() })
  const mounted = traceEvents(h.traceStart).find(e => e.ev === 'mounted')
  assert.equal(mounted.guidedCompaction, false, '缺省视为关闭')
  const input = twoTurnInput()
  await h.engine.summarize(input, h.agent, new AbortController().signal)
  assert.equal(h.engine.summarizeCalls[0].input, input, '缺省关闭：原 input 原样委托')
  assert.ok(!JSON.stringify(h.engine.summarizeCalls[0].input).includes('COMPACTION GUIDANCE'))
  assert.equal(traceEvents(h.traceStart).filter(e => e.ev === 'guide-summary-inject').length, 0, '关闭时不记录注入')
  const st = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })
  assert.equal(st.json.guide.enabled, false, 'state.json guide.enabled=false')
})

test('压缩意图注入显式关闭：guide/begin 与 guide/commit 被拒（disabled），不压缩不进入引导态；guide/cancel 幂等', async () => {
  const h = mockHarness({ tier: 'manual', tokens: 90000, guidedCompaction: false, surfaceEvents: twoTurnSurface() })
  await preStep(h, 1)
  await preStep(h, 1)
  assert.equal(await attemptPressure(h), null)
  const st = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })
  assert.equal(st.json.guide.enabled, false)
  assert.equal(st.json.guide.active, false)
  const bad = await callRoute(h, '/refuse-compaction/guide/begin', { method: 'POST', query: `sessionId=${h.sid}&turn=1` })
  assert.equal(bad.json.ok, false)
  assert.equal(bad.json.disabled, true)
  assert.equal(bad.json.error, 'disabled')
  const st2 = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })
  assert.equal(st2.json.phase, 'ask', '提示条保持原询问形态')
  assert.equal(st2.json.guide.active, false)
  const commit = await callRoute(h, '/refuse-compaction/guide/commit', {
    method: 'POST',
    query: `sessionId=${h.sid}`,
    body: { intent: '不应该被接受的意图' },
  })
  assert.equal(commit.json.ok, false)
  assert.equal(commit.json.disabled, true)
  assert.equal(commit.json.queued, false)
  assert.equal(commit.json.duplicate, false)
  assert.equal(commit.json.error, 'disabled')
  assert.equal(h.engine.nowCalls.length, 0, '关闭时拒绝的 guide/commit 绝不触发压缩')
  assert.equal(traceEvents(h.traceStart).filter(e => e.ev === 'guide-begin' || e.ev === 'guide-commit').length, 0)
  const cancelled = await callRoute(h, '/refuse-compaction/guide/cancel', { method: 'POST', query: `sessionId=${h.sid}` })
  assert.equal(cancelled.json.ok, true)
  assert.equal(cancelled.json.cancelled, false)
  assert.equal(cancelled.json.disabled, true)
})

test('压缩意图注入：关闭开关会清掉残留引导态与待消费意图，摘要恢复零注入；再开启旧意图也不复活', async () => {
  const engine = makeEngine({ failNow: Object.assign(new Error('idle required'), { kind: 'busy' }), result: { shadowedSeqs: [8] } })
  const h = mockHarness({ tier: 'manual', tokens: 90000, guidedCompaction: true, engine, surfaceEvents: twoTurnSurface() })
  await preStep(h, 1)
  await preStep(h, 1)
  await attemptPressure(h)
  await callRoute(h, '/refuse-compaction/guide/begin', { method: 'POST', query: `sessionId=${h.sid}&turn=1` })
  const queued = await callRoute(h, '/refuse-compaction/guide/commit', {
    method: 'POST',
    query: `sessionId=${h.sid}`,
    body: { intent: '保留实验意图' },
  })
  assert.equal(queued.json.queued, true, '忙碌回落：意图留给下一次压缩')
  const on = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })
  assert.equal(on.json.guide.enabled, true)
  assert.equal(on.json.guide.intentPending, true)
  // 关闭实验：残留的待消费意图与引导态被清理。
  h.config.guidedCompaction = cell(false)
  const off = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })
  assert.equal(off.json.guide.enabled, false)
  assert.equal(off.json.guide.active, false)
  assert.equal(off.json.guide.intentPending, false, '残留意图被清理、不可见')
  assert.deepEqual(await attemptPressure(h), { shadowedSeqs: [8] })
  const input = twoTurnInput()
  await h.engine.summarize(input, h.agent, new AbortController().signal)
  assert.equal(h.engine.summarizeCalls[0].input, input, '关闭后摘要输入原样委托')
  const raw = JSON.stringify(h.engine.summarizeCalls[0].input)
  assert.ok(!raw.includes('保留实验意图') && !raw.includes('COMPACTION GUIDANCE') && !raw.includes('Recent-rounds reference'), '关闭后摘要零注入（意图/自动参考都没有）')
  // 再打开：旧意图/旧引导不会复活，自动最近轮参考恢复。
  h.config.guidedCompaction = cell(true)
  const again = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })
  assert.equal(again.json.guide.active, false)
  assert.equal(again.json.guide.intentPending, false)
  await h.engine.summarize(twoTurnInput(), h.agent, new AbortController().signal)
  const text2 = JSON.stringify(h.engine.summarizeCalls[1].input)
  assert.ok(!text2.includes('保留实验意图'), '旧意图已清，不会复活')
  assert.match(text2, /Recent-rounds reference/, '重新开启后自动参考恢复')
})

test('压缩意图注入关闭时自动恢复的旁路摘要照常（只读尾部保留），但不附加任何提示块', async () => {
  const captured = []
  async function* fakeStream(options) {
    captured.push(options)
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '## Next Step\n- keep going' } }
    yield { type: 'finish', reason: { kind: 'completed' } }
  }
  const surface = twoTurnSurface()
  const h = mockHarness({
    tier: 'off',
    autoResume: 'recover',
    contextWindow: 61440,
    tokens: 50000,
    maxTokens: 32768,
    surfaceEvents: surface,
    engine: makeEngine({
      summarizeInput: (range) => ({ messages: messagesFromSurface(surface, { fromSeq: range.start, toSeq: range.end }) }),
    }),
    llmStream: fakeStream,
  })
  await fireTurnEnd(h, 2)
  await preStep(h, 3, [h.agent.followups[0]])
  assert.equal(captured.length, 1)
  const raw = JSON.stringify(captured[0].messages)
  assert.match(raw, /MOST RECENT TURN/, '自动恢复的只读尾部照旧')
  assert.match(raw, /You are now acting as a compaction engine/, '默认压缩指令照旧在最后')
  assert.equal(raw.includes('COMPACTION GUIDANCE'), false, '关闭时无引导块')
  assert.equal(raw.includes('Recent-rounds reference'), false, '关闭时无最近轮参考')
})

/* -------------------------------------------------------------------------- */
/* 17. 回归：溢出恢复被放行并压缩后，旧拦截询问条必须退役                       */
/* -------------------------------------------------------------------------- */

test('回归：manual 档压力拦截后溢出恢复被放行 → 旧 ask 询问条与 100% 旧占用率立即退役', async () => {
  const h = mockHarness({ tier: 'manual', tokens: 99996, contextWindow: 100000, engine: makeEngine({ result: { shadowedSeqs: [9] } }) })
  await preStep(h, 4)
  assert.equal(await attemptPressure(h), null, '回合 4：压力越线 → 手动询问拦截')
  const asked = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=4` })
  assert.equal(asked.json.phase, 'ask')
  assert.equal(asked.json.eventTurn, 4)
  assert.deepEqual([asked.json.event.occupancy, asked.json.occupancy], [0.99996, 0.99996])
  // provider 已确认上下文超限 → 溢出恢复；manual 档默认放行并真的压缩成功
  assert.deepEqual(await attemptOverflow(h), { shadowedSeqs: [9] }, '溢出恢复放行（引擎真实执行）')
  const retired = traceEvents(h.traceStart).filter(e => e.ev === 'prompt-event-retired')
  assert.equal(retired.length, 1)
  assert.equal(retired[0].reason, 'overflow-allow')
  assert.equal(retired[0].occupancy, 0.99996)
  // 压缩后上下文已回落到安全线内：旧询问条不得再出现
  h.ctx.tokenMeter.measure = () => ({ totalTokens: 40000 })
  const after = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=4` })
  assert.equal(after.json.phase, 'none', '旧询问条退役：phase=none')
  assert.equal(after.json.event, null, '不再供给旧的 manual-ask 事件')
  assert.equal(after.json.eventTurn, undefined)
  assert.equal(after.json.occupancy, 0.4, '实时压力快照反映压缩后的真实占用率')
  assert.equal(after.json.occupancyTokens, 40000)
  assert.equal(after.json.compactionPoint, 67232)
  // 连快照也拿不到时（如 header 缺失）：不得回显上一轮的 100%，而是未知(null)
  const savedHeader = h.session.requestHeader
  h.session.requestHeader = () => undefined
  const unknown = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=4` })
  h.session.requestHeader = savedHeader
  assert.equal(unknown.json.phase, 'none')
  assert.equal(unknown.json.occupancy, null, '旧占用率缓存随事件一起过期')
  // 同回合内真的再次越线并被拦（罕见：压缩后占用又涨回压缩点）→ 重新询问，带新占用率
  h.ctx.tokenMeter.measure = () => ({ totalTokens: 85000 })
  assert.equal(await attemptPressure(h), null, '同回合再次越线 → 再次拦截询问')
  const sameTurn = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=4` })
  assert.equal(sameTurn.json.phase, 'ask', '新询问条重新出现（没有被 refusedTurn 记忆吞成静默拦截）')
  assert.equal(sameTurn.json.event.why, 'manual-ask')
  assert.equal(sameTurn.json.event.occupancy, 0.85, '新事件记录的是当前占用率')
  assert.equal(sameTurn.json.occupancy, 0.85)
  turnEnd(h, 4)
  // 若引擎后来真的又越线并被拦：重新给出带新占用率的新询问条，而不是静默吞掉
  await preStep(h, 5)
  assert.equal(await attemptPressure(h), null, '再次越线 → 重新询问')
  const reAsk = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=5` })
  assert.equal(reAsk.json.phase, 'ask')
  assert.equal(reAsk.json.eventTurn, 5)
  assert.equal(reAsk.json.event.why, 'manual-ask')
  assert.equal(reAsk.json.event.occupancy, 0.85)
  assert.equal(reAsk.json.occupancy, 0.85)
})

test('回归：溢出恢复放行但引擎未产出压缩（如 prune 已降到压缩点下）→ 旧压力询问条同样退役', async () => {
  const h = mockHarness({ tier: 'manual', tokens: 90000, contextWindow: 100000, engine: makeEngine({ result: null }) })
  await preStep(h, 1)
  assert.equal(await attemptPressure(h), null)
  assert.equal((await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })).json.phase, 'ask')
  assert.equal(await attemptOverflow(h), null, '溢出放行：原始方法被调用，返回 null（未压）')
  const s = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })
  assert.equal(s.json.phase, 'none', '没有拦截到这次溢出恢复 → 不再显示拦截询问条')
  assert.equal(s.json.event, null)
  assert.ok(traceEvents(h.traceStart).some(e => e.ev === 'prompt-event-retired' && e.reason === 'overflow-allow'))
})

test('回归：forbid 档真正拦下溢出恢复（未放行）→ 拦截提示条保留', async () => {
  const h = mockHarness({ tier: 'forbid', tokens: 90000, contextWindow: 100000 })
  await preStep(h, 1)
  assert.equal(await attemptOverflow(h), null, 'forbid 拦下溢出（未放行）')
  const s = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })
  assert.equal(s.json.phase, 'blocked')
  assert.equal(s.json.event.why, 'forbid-overflow')
  assert.equal(s.json.eventTurn, 1)
  assert.ok(traceEvents(h.traceStart).some(e => e.ev === 'compaction-blocked' && e.why === 'forbid-overflow'))
})

test('回归：任意路径压缩成功落地（compaction/end 无 error）→ 旧待处理拦截事件退役', async () => {
  const h = mockHarness({ tier: 'manual', tokens: 90000, contextWindow: 100000 })
  await preStep(h, 1)
  assert.equal(await attemptPressure(h), null)
  assert.equal((await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })).json.phase, 'ask')
  await fireCompactionEnd(h) // 成功压缩（无 error）
  h.ctx.tokenMeter.measure = () => ({ totalTokens: 30000 })
  const s = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })
  assert.equal(s.json.phase, 'none')
  assert.equal(s.json.event, null)
  assert.equal(s.json.occupancy, 0.3, '占用率取压缩后的实时快照')
  assert.ok(traceEvents(h.traceStart).some(e => e.ev === 'prompt-event-retired' && e.reason === 'compaction-end'))
  // 失败的 compaction/end（带 error）不退役：拦截仍成立
  const h2 = mockHarness({ tier: 'manual', tokens: 90000, contextWindow: 100000 })
  await preStep(h2, 1)
  assert.equal(await attemptPressure(h2), null)
  await fireCompactionEnd(h2, { error: 'summarize failed' })
  const s2 = await callRoute(h2, '/refuse-compaction/state.json', { query: `sessionId=${h2.sid}&turn=1` })
  assert.equal(s2.json.phase, 'ask', '压缩失败 → 旧拦截条保留')
  assert.ok(!traceEvents(h2.traceStart).some(e => e.ev === 'prompt-event-retired'))
})

test('回归：calm 态事件（已允许/已手动压缩/自动恢复）不被退役；新对话无事件', async () => {
  const h = mockHarness({ tier: 'manual', tokens: 90000, contextWindow: 100000 })
  await preStep(h, 1)
  assert.equal(await attemptPressure(h), null)
  // 手动点「立即压缩」→ compacted 灰条（用户要求保留的历史动作状态）
  const compacted = await callRoute(h, '/refuse-compaction/compact-now', { method: 'POST', query: `sessionId=${h.sid}&turn=1` })
  assert.equal(compacted.json.ok, true)
  assert.equal((await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })).json.phase, 'compacted')
  // 之后 session/event compaction/end: 不误删已有的 calm 态
  await fireCompactionEnd(h)
  const s = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })
  assert.equal(s.json.phase, 'compacted', 'calm 态的 compacted 事件不被退役')
  assert.equal(s.json.event.kind, 'compacted')
  // 再触发一次溢出放行也不误删 calm 态
  await attemptOverflow(h)
  assert.equal((await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })).json.phase, 'compacted')
  // 新对话/从未拦截过的会话：没有任何残留提示
  const fresh = mockHarness({ tier: 'manual', tokens: 30000, contextWindow: 100000 })
  await preStep(fresh, 1)
  await attemptOverflow(fresh)
  const sFresh = await callRoute(fresh, '/refuse-compaction/state.json', { query: `sessionId=${fresh.sid}&turn=1` })
  assert.equal(sFresh.json.phase, 'none')
  assert.equal(sFresh.json.event, null)
  assert.equal(sFresh.json.occupancy, 0.3)
})

/* -------------------------------------------------------------------------- */
/* 18. 溢出接管（overflowTakeover，默认关闭）                                   */
/* -------------------------------------------------------------------------- */

/** 接管测试表面：系统头 + 两个完整轮（user+assistant；assistant 带 source 路由）。 */
function takeoverSurface() {
  return [
    { seq: 1, type: 'system/message', data: { turn: 0, message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } } },
    { seq: 2, type: 'user/message', data: { turn: 1, message: { role: 'user', content: [{ type: 'text', text: 'u1' }] } } },
    { seq: 3, type: 'assistant/message', data: { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'a1' }], source: { provider: 'test-provider', model: 'test-model' } } } },
    { seq: 4, type: 'user/message', data: { turn: 2, message: { role: 'user', content: [{ type: 'text', text: 'u2' }] } } },
    { seq: 5, type: 'assistant/message', data: { turn: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'a2' }], source: { provider: 'test-provider', model: 'test-model' } } } },
  ]
}

/** 接管摘要旁路专用流：捕获 stream options，吐一个文本块 + usage + finish（满足 summarizeTakeover 的文本校验）。 */
function makeTakeoverStream(sink) {
  return async function* (options) {
    sink.push(options)
    yield { type: 'block-end', block: { type: 'text', text: 'takeover-summary' } }
    yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 10 } }
    yield { type: 'finish', reason: { kind: 'completed' } }
  }
}

/** 纯函数测试用的假会话（surface + eventAt）。 */
function fakeSurfaceSession(surface) {
  const eventLog = new Map()
  const nodes = []
  for (const entry of surface) {
    eventLog.set(entry.seq, entry)
    nodes.push(entry.seq)
  }
  return { surface: { nodes }, eventAt: (seq) => eventLog.get(seq) }
}

test('接管候选选择：k 递增、完整轮边界优先、轮内步边界其次、k=0 最后兜底、按 c 去重', () => {
  const plan = selectOverflowCandidates(fakeSurfaceSession(takeoverSurface()))
  assert.ok(plan)
  assert.equal(plan.firstIdx, 1)
  assert.deepEqual(plan.candidates, [
    { c: 3, keepRounds: 1 }, // 保留最近 1 轮（seq4,5）→ 压 seq2,3
    { c: 4, keepRounds: 1 }, // 轮 2 内部步边界（只保留 seq5）
    { c: 2, keepRounds: 2 }, // k=2 完整轮边界在系统头处无效 → 轮 1 内部步边界
    { c: 5, keepRounds: 0 }, // k=0 兜底：整段可压历史
  ])
})

test('接管候选选择：绝不切开 tool-call/result（不平衡切点被跳过）', () => {
  const surface = [
    { seq: 1, type: 'system/message', data: { turn: 0 } },
    { seq: 2, type: 'assistant/message', data: { turn: 1, message: { role: 'assistant', content: [{ type: 'tool-call', id: 't1', name: 'x' }] } } },
    { seq: 3, type: 'tool/result', data: { turn: 1 } },
    { seq: 4, type: 'user/message', data: { turn: 2 } },
    { seq: 5, type: 'assistant/message', data: { turn: 2 } },
  ]
  const plan = selectOverflowCandidates(fakeSurfaceSession(surface))
  assert.ok(plan)
  const cs = plan.candidates.map(candidate => candidate.c)
  assert.equal(cs.includes(2), false, '切点 2 会切开 tool-call/result 对')
  assert.deepEqual(cs, [3, 4, 5])
})

test('接管候选选择：表面太短/不可读 → null', () => {
  assert.equal(selectOverflowCandidates(fakeSurfaceSession([
    { seq: 1, type: 'system/message', data: { turn: 0 } },
  ])), null)
  assert.equal(selectOverflowCandidates({ surface: { nodes: null }, eventAt: () => undefined }), null)
})

test('接管候选：尾部 user/message 无 data.turn 仍能分出 pending 轮与更早回合（真实 7b887efe 回归）', () => {
  // 真实溢出时尾部是 user/message（无 data.turn）：assistant 回复还没产生，400 先到了。
  // 旧实现从尾部一遇 !Number.isFinite(turn) 就 break → groups=[] → 只剩 k=0 候选（7b887efe 的 candidateCount=1）。
  const tail = [
    { seq: 1, type: 'system/message', data: { turn: 0 } },
    { seq: 2, type: 'user/message', data: {} },
    { seq: 3, type: 'assistant/message', data: { turn: 1, message: { content: [] } } },
    { seq: 4, type: 'user/message', data: {} },
    { seq: 5, type: 'assistant/message', data: { turn: 2, message: { content: [] } } },
    { seq: 6, type: 'user/message', data: {} },
    { seq: 7, type: 'user/message', data: {} },
  ]
  const plan = selectOverflowCandidates(fakeSurfaceSession(tail))
  assert.ok(plan)
  assert.deepEqual(plan.candidates, [
    { c: 5, keepRounds: 1 }, // pending：尾部 user/message 组（seq6,7）
    { c: 6, keepRounds: 1 },
    { c: 3, keepRounds: 2 }, // 完整轮 2（含回合开头的 user seq4）
    { c: 4, keepRounds: 2 },
    { c: 2, keepRounds: 3 }, // 完整轮 1（含 user seq2）
    { c: 7, keepRounds: 0 },
  ])
})

test('接管可行性：三条件全过 → ok；b/c 各自失败；窗口/预算缺失 → 不可行；原生 maxTokens 作上界', () => {
  const base = { rangeTokens: 10000, keptTokens: 5000, totalTokens: 16000, summaryWindow: 100000, requestBudget: 80000, nativeSummaryMax: null }
  const ok = checkOverflowFeasibility(base)
  assert.equal(ok.ok, true)
  assert.equal(ok.readings.summaryInput, 16000 - 5000 + 256, '摘要输入 ≈ totalTokens − 保留尾 + 指令估算（头/工具已含在 totalTokens）')
  assert.equal(ok.readings.summaryEstimate, Math.ceil(10000 * 0.25) + 256)
  const b = checkOverflowFeasibility({ ...base, summaryWindow: 10000 })
  assert.equal(b.ok, false)
  assert.deepEqual(b.reasons, ['summary-input-overflow'])
  const c = checkOverflowFeasibility({ ...base, requestBudget: 5000 })
  assert.equal(c.ok, false)
  assert.deepEqual(c.reasons, ['compacted-request-overflow'])
  assert.deepEqual(checkOverflowFeasibility({ ...base, summaryWindow: null }).reasons, ['summary-window-unresolved'])
  assert.deepEqual(checkOverflowFeasibility({ ...base, requestBudget: null }).reasons, ['request-budget-unresolved'])
  // 一致性约束下放大 totalTokens/窗口（totalTokens 含头/工具，须 ≥ range+kept）
  const capped = checkOverflowFeasibility({ ...base, rangeTokens: 100000, totalTokens: 160000, summaryWindow: 300000, nativeSummaryMax: 1000 })
  assert.equal(capped.ok, true, '原生输出上界压缩预估 → 条件 c 不会因区间全量而恒假')
  assert.equal(capped.readings.summaryEstimate, 1000)
  assert.equal(capped.readings.summaryReserve, 1000)
})

test('接管可行性一致性校验：range+kept ≤ totalTokens；超界 → readings-invalid', () => {
  // capped 场景放大 totalTokens/窗口以满足一致性（totalTokens 含头/工具），保留上界语义：
  // 无原生上界时启发预估 25256 → postTokens 60000+25256+1024 > 80000，上界确实在起作用。
  const capped = checkOverflowFeasibility({ rangeTokens: 100000, keptTokens: 5000, totalTokens: 160000, summaryWindow: 300000, requestBudget: 80000, nativeSummaryMax: 1000 })
  assert.equal(capped.ok, true)
  assert.equal(capped.readings.summaryEstimate, 1000)
  const uncapped = checkOverflowFeasibility({ rangeTokens: 100000, keptTokens: 5000, totalTokens: 160000, summaryWindow: 300000, requestBudget: 80000, nativeSummaryMax: null })
  assert.equal(uncapped.ok, false)
  assert.ok(uncapped.reasons.includes('compacted-request-overflow'))
  // 读数自相矛盾：12000 + 5000 > 16000
  const inconsistent = checkOverflowFeasibility({ rangeTokens: 12000, keptTokens: 5000, totalTokens: 16000, summaryWindow: 100000, requestBudget: 80000, nativeSummaryMax: null })
  assert.equal(inconsistent.ok, false)
  assert.deepEqual(inconsistent.reasons, ['readings-invalid'])
})

test('接管可行性条件 c 回归：postTokens 以 totalTokens 为基（头/工具差额计入），旧近似公式不再放行', () => {
  // totalTokens(30000) 比 keptTokens(5000)+rangeTokens(10000) 多出 15000（系统头 + 工具差额）。
  // 旧近似 postTokens ≈ keptTokens + 摘要预估 = 7756（+margin 8780 ≤ 20000）会放行；
  // 新公式 postTokens = totalTokens − rangeTokens + 摘要预估 = 30000 − 10000 + 2756 = 22756，
  // +1024 = 23780 > 20000 → 不可行。
  const v = checkOverflowFeasibility({ rangeTokens: 10000, keptTokens: 5000, totalTokens: 30000, summaryWindow: 100000, requestBudget: 20000, nativeSummaryMax: null })
  assert.equal(v.ok, false)
  assert.deepEqual(v.reasons, ['compacted-request-overflow'])
  assert.equal(v.readings.postTokens, 22756)
})

test('接管默认关闭：溢出行为与现状逐字一致（原生透传，无接管痕迹）', async () => {
  const h = mockHarness({
    tier: 'off', tokens: 95100, tokensByNode: [100, 20000, 25000, 20000, 25000],
    surfaceEvents: takeoverSurface(), overflowTakeover: false,
  })
  await preStep(h, 1)
  const result = await attemptOverflow(h)
  assert.equal(result, null, '原生原方法被调用（返回 null）；接管不介入')
  assert.deepEqual(h.engine.ifNeededCalls.map(call => call.trigger), ['context-overflow'])
  assert.equal(h.engine.regionCalls.length, 0)
  assert.equal(traceEvents(h.traceStart).some(e => e.ev === 'overflow-takeover'), false)
})

test('接管可行：不剪枝 → 只压旧段 → 最近 1 轮原样保留，返回非空结果；同回合不再压', async () => {
  const pruned = []
  const streamCalls = []
  async function* fakeStream(options) { streamCalls.push(options); yield { type: 'block-end', block: { type: 'text', text: 'takeover-summary' } }; yield { type: 'finish', reason: { kind: 'completed' } } }
  const h = mockHarness({
    tier: 'off',
    overflowTakeover: true,
    contextWindow: 100000,
    tokens: 95100,
    tokensByNode: [100, 20000, 25000, 20000, 25000],
    surfaceEvents: takeoverSurface(),
    pruner: { pruneSession: (session) => { pruned.push(session) } },
    llmStream: fakeStream,
  })
  await preStep(h, 1)
  const result = await attemptOverflow(h)
  assert.ok(result, '返回非空结果（原生 request-error 门控据 replaceGeneration 前进授予重试）')
  assert.deepEqual(result.shadowedSeqs, [2, 3], '只压旧段（turn 2 之前的 seq2,3）')
  assert.deepEqual(h.engine.regionCalls, [{ start: 2, end: 3 }], 'k=1 完整轮边界：压 [firstIdx, c-1]')
  assert.equal(pruned.length, 0, '接管路径不剪枝（最大化前缀缓存；回落原生才由 native 剪枝）')
  assert.equal(streamCalls.length, 1, '接管摘要走专用旁路（前缀 + 指令，无尾部）')
  const summaryOpts = streamCalls[0]
  assert.equal(summaryOpts.purpose, 'compaction')
  assert.match(summaryOpts.messages.at(-1).content[0].text, /CONTEXT CHECKPOINT COMPACTION/)
  assert.equal(h.engine.summarizeCalls.length, 0, '不走引擎自带 summarize')
  const ev = traceEvents(h.traceStart).find(e => e.ev === 'overflow-takeover')
  assert.ok(ev)
  assert.equal(ev.keepRounds, 1)
  assert.equal(ev.start, 2)
  assert.equal(ev.end, 3)
  // 同回合：resumeJustCompactedTurn 同语义标记 → 引擎自动压缩本回合不再动手
  assert.equal(await attemptOverflow(h), null, '接管成功后同回合 compactIfNeeded 被 justRecovered 挡住')
  assert.ok(traceEvents(h.traceStart).some(e => e.ev === 'resume-hold'))
})

test('接管不可行 + 非 forbid 档 → 委托原生溢出恢复', async () => {
  // 窗口 20000、预算 16000、totalTokens 35000：所有候选的摘要输入都超窗（条件 b）
  const h = mockHarness({
    tier: 'temporary',
    overflowTakeover: true,
    contextWindow: 20000,
    tokens: 35000,
    tokensByNode: [50, 4000, 14000, 100, 100],
    surfaceEvents: takeoverSurface(),
  })
  await preStep(h, 1)
  const result = await attemptOverflow(h)
  assert.deepEqual(h.engine.regionCalls, [], '不可行 → 不做接管压缩')
  assert.deepEqual(h.engine.ifNeededCalls.map(call => call.trigger), ['context-overflow'], '委托原生')
  assert.equal(result, null, '原生返回 null')
  const ev = traceEvents(h.traceStart).find(e => e.ev === 'overflow-takeover-infeasible')
  assert.ok(ev)
  assert.equal(ev.tier, 'temporary')
})

test('接管不可行 + forbid 档（spareOverflow 开启）→ 拦截（不调 native）', async () => {
  const h = mockHarness({
    tier: 'forbid',
    spareOverflow: true,
    overflowTakeover: true,
    contextWindow: 20000,
    tokens: 35000,
    tokensByNode: [50, 4000, 14000, 100, 100],
    surfaceEvents: takeoverSurface(),
  })
  await preStep(h, 1)
  const result = await attemptOverflow(h)
  assert.equal(result, null)
  assert.deepEqual(h.engine.ifNeededCalls, [], 'forbid 回落 = 拦截，不调 native')
  assert.deepEqual(h.engine.regionCalls, [])
  assert.ok(traceEvents(h.traceStart).some(e => e.ev === 'overflow-takeover-infeasible' && e.tier === 'forbid'))
  assert.ok(traceEvents(h.traceStart).some(e => e.ev === 'compaction-blocked' && e.why === 'takeover-infeasible'))
})

test('接管异常（compactRegion 抛错）→ D3 降级：委托原生，绝不向调用方抛错', async () => {
  const h = mockHarness({
    tier: 'off',
    overflowTakeover: true,
    contextWindow: 100000,
    tokens: 95100,
    tokensByNode: [100, 20000, 25000, 20000, 25000],
    surfaceEvents: takeoverSurface(),
    engine: makeEngine({ failRegion: new Error('summary overflowed'), result: null }),
  })
  await preStep(h, 1)
  const result = await attemptOverflow(h) // 不得抛错
  assert.equal(result, null)
  assert.deepEqual(h.engine.regionCalls.map(call => [call.start, call.end]), [[2, 3]], '尝试过接管压缩')
  assert.deepEqual(h.engine.ifNeededCalls.map(call => call.trigger), ['context-overflow'], '降级为委托原生')
  assert.ok(traceEvents(h.traceStart).some(e => e.ev === 'overflow-takeover-error' && e.fallback === 'native'))
})

test('接管窗口解析失败（resolveModelInfo 抛错）→ 不可行回落（非 forbid → 原生）', async () => {
  const h = mockHarness({
    tier: 'off',
    overflowTakeover: true,
    tokens: 95100,
    tokensByNode: [100, 20000, 25000, 20000, 25000],
    surfaceEvents: takeoverSurface(),
  })
  h.ctx.llm.resolveModelInfo = async () => { throw new Error('adapter down') }
  await preStep(h, 1)
  const result = await attemptOverflow(h)
  assert.equal(result, null)
  assert.deepEqual(h.engine.regionCalls, [])
  assert.deepEqual(h.engine.ifNeededCalls.map(call => call.trigger), ['context-overflow'])
  assert.ok(traceEvents(h.traceStart).some(e => e.ev === 'overflow-takeover-infeasible' && e.why === 'window-unresolved'))
})

test('接管摘要路由：engine.config.summarizationProvider/Model 优先（原生同形）', async () => {
  const h = mockHarness({
    tier: 'off',
    overflowTakeover: true,
    contextWindow: 100000,
    tokens: 95100,
    tokensByNode: [100, 20000, 25000, 20000, 25000],
    surfaceEvents: takeoverSurface(),
    engine: makeEngine({ config: { summarizationProvider: 'sum-provider', summarizationModel: 'sum-model', maxTokens: 4096 } }),
    llmStream: makeTakeoverStream([]),
  })
  const seen = []
  h.ctx.llm.resolveModelInfo = async (provider, model) => {
    seen.push(provider + '/' + model)
    return { context: { contextWindow: 100000 } }
  }
  await preStep(h, 1)
  await attemptOverflow(h)
  assert.ok(seen.includes('sum-provider/sum-model'), '摘要窗口按配置的摘要路由解析')
  assert.ok(seen.includes('test-provider/test-model'), '压缩后请求按请求头路由解析')
  assert.deepEqual(h.engine.regionCalls, [{ start: 2, end: 3 }])
})

test('接管预算口径：引擎配置收紧预算 → 退到轮内步边界（保留更少）', async () => {
  // 引擎 thresholdRatio 0.5、headroom 1000 → 预算 = min(0.5W, W−1000) = 50000。
  // c=3（保留整轮 2，区间 45000）：预估 11506 + 45000 + 1024 = 57530 > 50000 不可行；
  // c=4（只保留轮 2 的尾部 seq5，区间 65000）：预估 16506 + 25000 + 1024 = 42530 ≤ 50000 可行 → 压 [seq2,seq4]。
  const h = mockHarness({
    tier: 'off',
    overflowTakeover: true,
    contextWindow: 100000,
    tokens: 95100,
    tokensByNode: [100, 20000, 25000, 20000, 25000],
    surfaceEvents: takeoverSurface(),
    engineConfig: { thresholdRatio: 0.5, headroomTokens: 1000 },
    llmStream: makeTakeoverStream([]),
  })
  await preStep(h, 1)
  await attemptOverflow(h)
  assert.deepEqual(h.engine.regionCalls, [{ start: 2, end: 4 }], '退到轮内步边界')
  const ev = traceEvents(h.traceStart).find(e => e.ev === 'overflow-takeover')
  assert.ok(ev)
  assert.equal(ev.keepRounds, 1)
  assert.equal(ev.end, 4)
})

test('接管测量-表面不对齐 → 不可行回落（原生同款校验）', async () => {
  const h = mockHarness({
    tier: 'off',
    overflowTakeover: true,
    tokens: 95100,
    surfaceEvents: takeoverSurface(), // 不给 tokensByNode → measure 无 nodes
  })
  await preStep(h, 1)
  await attemptOverflow(h)
  assert.deepEqual(h.engine.regionCalls, [])
  assert.ok(traceEvents(h.traceStart).some(e => e.ev === 'overflow-takeover-infeasible' && e.why === 'measure-mismatch'))
})

test('state.json：接管成功后 overflowTakeover.enabled/last 可见，takeover 提示条事件可读', async () => {
  async function* fakeStream(options) { yield { type: 'block-end', block: { type: 'text', text: 'takeover-summary' } }; yield { type: 'finish', reason: { kind: 'completed' } } }
  const h = mockHarness({
    tier: 'off',
    overflowTakeover: true,
    contextWindow: 100000,
    tokens: 95100,
    tokensByNode: [100, 20000, 25000, 20000, 25000],
    surfaceEvents: takeoverSurface(),
    llmStream: fakeStream,
  })
  await preStep(h, 1)
  await attemptOverflow(h)
  const s = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })
  const ot = s.json.overflowTakeover
  assert.ok(ot, 'state.json 带 overflowTakeover 观测块')
  assert.equal(ot.enabled, true)
  assert.equal(ot.last.outcome, 'success')
  assert.equal(ot.last.keepRounds, 1)
  assert.equal(ot.last.start, 2)
  assert.equal(ot.last.end, 3)
  assert.ok(Number.isFinite(ot.last.elapsedMs), '成功记录带耗时')
  // 提示条：takeover 相位事件可被客户端读到（phase/keepRounds 落 state.json）
  assert.equal(s.json.phase, 'takeover')
  assert.equal(s.json.event.keepRounds, 1)
})

test('state.json：接管关闭时 enabled=false 且 last=null；不可行时 last.outcome=infeasible', async () => {
  const hOff = mockHarness({
    tier: 'off', overflowTakeover: false,
    tokens: 95100, tokensByNode: [100, 20000, 25000, 20000, 25000],
    surfaceEvents: takeoverSurface(),
  })
  await preStep(hOff, 1)
  const sOff = await callRoute(hOff, '/refuse-compaction/state.json', { query: `sessionId=${hOff.sid}&turn=1` })
  assert.equal(sOff.json.overflowTakeover.enabled, false)
  assert.equal(sOff.json.overflowTakeover.last, null)

  const hBad = mockHarness({
    tier: 'temporary', overflowTakeover: true,
    contextWindow: 20000, tokens: 35000,
    tokensByNode: [50, 4000, 14000, 100, 100],
    surfaceEvents: takeoverSurface(),
  })
  await preStep(hBad, 1)
  await attemptOverflow(hBad)
  const sBad = await callRoute(hBad, '/refuse-compaction/state.json', { query: `sessionId=${hBad.sid}&turn=1` })
  assert.equal(sBad.json.overflowTakeover.enabled, true)
  assert.equal(sBad.json.overflowTakeover.last.outcome, 'infeasible')
})

test('接管守卫：totalTokens 非法（NaN/缺失）→ total-tokens-invalid 不可行回落，不调 compactRegion', async () => {
  // NaN：节点对齐但 totalTokens 非法（tokens: NaN 直通 measure）
  const hNaN = mockHarness({
    tier: 'off',
    overflowTakeover: true,
    contextWindow: 100000,
    tokens: NaN,
    tokensByNode: [100, 20000, 25000, 20000, 25000],
    surfaceEvents: takeoverSurface(),
  })
  await preStep(hNaN, 1)
  const resultNaN = await attemptOverflow(hNaN)
  assert.equal(resultNaN, null, 'off 档 → 委托原生（原生返回 null）')
  assert.deepEqual(hNaN.engine.regionCalls, [], '不做接管压缩')
  assert.deepEqual(hNaN.engine.ifNeededCalls.map(call => call.trigger), ['context-overflow'], '委托原生溢出恢复')
  assert.ok(traceEvents(hNaN.traceStart).some(e => e.ev === 'overflow-takeover-infeasible' && e.why === 'total-tokens-invalid'))
  const sNaN = await callRoute(hNaN, '/refuse-compaction/state.json', { query: `sessionId=${hNaN.sid}&turn=1` })
  assert.equal(sNaN.json.overflowTakeover.last.why, 'total-tokens-invalid')

  // 缺失（undefined）：同上
  const hUndef = mockHarness({
    tier: 'off',
    overflowTakeover: true,
    contextWindow: 100000,
    tokensByNode: [100, 20000, 25000, 20000, 25000],
    surfaceEvents: takeoverSurface(),
  })
  hUndef.ctx.tokenMeter.measure = () => ({
    totalTokens: undefined,
    nodes: [100, 20000, 25000, 20000, 25000].map((tk, index) => ({ seq: index + 1, tokens: tk, heuristicTokens: tk })),
  })
  await preStep(hUndef, 1)
  await attemptOverflow(hUndef)
  assert.deepEqual(hUndef.engine.regionCalls, [])
  assert.ok(traceEvents(hUndef.traceStart).some(e => e.ev === 'overflow-takeover-infeasible' && e.why === 'total-tokens-invalid'))

  // forbid 档 + spareOverflow：不可行 → 拦截（不调 native）
  const hForbid = mockHarness({
    tier: 'forbid',
    spareOverflow: true,
    overflowTakeover: true,
    contextWindow: 100000,
    tokens: NaN,
    tokensByNode: [100, 20000, 25000, 20000, 25000],
    surfaceEvents: takeoverSurface(),
  })
  await preStep(hForbid, 1)
  await attemptOverflow(hForbid)
  assert.deepEqual(hForbid.engine.regionCalls, [])
  assert.deepEqual(hForbid.engine.ifNeededCalls, [], 'forbid 回落 = 拦截，不调 native')
  assert.ok(traceEvents(hForbid.traceStart).some(e => e.ev === 'compaction-blocked' && e.why === 'takeover-infeasible'))
})

test('接管可行性条件 b：输出上限不全额计入，但保留最低 4096 摘要输出余量（0.4.9）', () => {
  // input = 16000−5000+256 = 11256
  // 窗口 17000：11256+1024（余量）+4096（最低输出）= 16376 ≤ 17000 → 可行（旧公式加完整 4096 reserve 会不可行）。
  const v = checkOverflowFeasibility({ rangeTokens: 10000, keptTokens: 5000, totalTokens: 16000, summaryWindow: 17000, requestBudget: 80000, nativeSummaryMax: 65536 })
  assert.equal(v.ok, true)
  assert.equal(v.readings.summaryReserve, 65536, 'reserve 读数保留仅作观测')
  assert.equal(v.readings.summaryOutputFloor, 4096, '只按最低输出余量计，不按完整 maxTokens 计')
  // 窗口 12500：11256+1024+4096 = 16376 > 12500 → 只剩几十/几百 token 给摘要 → 不可行。
  // （0.4.8 真机：summaryInput≈198.7k 时 max_completion_tokens 被夹到 1 → finish=max-tokens，摘要截断）
  const tight = checkOverflowFeasibility({ rangeTokens: 10000, keptTokens: 5000, totalTokens: 16000, summaryWindow: 12500, requestBudget: 80000, nativeSummaryMax: 4096 })
  assert.equal(tight.ok, false)
  assert.deepEqual(tight.reasons, ['summary-input-overflow'])
  assert.equal(tight.readings.summaryOutputFloor, 4096)
  // 原生 maxTokens 比最低余量还小时，按原生上限计
  const small = checkOverflowFeasibility({ rangeTokens: 10000, keptTokens: 5000, totalTokens: 16000, summaryWindow: 17000, requestBudget: 80000, nativeSummaryMax: 1000 })
  assert.equal(small.readings.summaryOutputFloor, 1000)
})

test('接管不剪枝：剪枝器可用时接管成功路径也不调用它（最大化前缀缓存）', async () => {
  const pruned = []
  const pruner = { pruneSession: (session) => { pruned.push(session) } }
  const streamCalls = []
  const h = mockHarness({
    tier: 'off', overflowTakeover: true, contextWindow: 100000,
    tokens: 95100, tokensByNode: [100, 20000, 25000, 20000, 25000],
    surfaceEvents: takeoverSurface(),
    llmStream: makeTakeoverStream(streamCalls),
  })
  // preset 作用域服务：serviceFor 认 toolResultPruner；根 ctx.get 返回 undefined
  h.ctx.agentPresets.serviceFor = (agent, name) => (name === 'toolResultPruner' ? pruner : h.engine)
  h.ctx.get = () => undefined
  await preStep(h, 1)
  await attemptOverflow(h)
  assert.equal(pruned.length, 0, '接管成功路径不调用剪枝器（旧历史逐字保持，前缀缓存最大化）')
  assert.deepEqual(h.engine.regionCalls, [{ start: 2, end: 3 }])
})

test('接管摘要旁路：reasoningEffort 与会话请求头一致传入 stream options（Bug C 前缀缓存对齐）', async () => {
  const streamCalls = []
  const h = mockHarness({
    tier: 'off', overflowTakeover: true, contextWindow: 100000,
    tokens: 95100, tokensByNode: [100, 20000, 25000, 20000, 25000],
    surfaceEvents: takeoverSurface(),
    llmStream: makeTakeoverStream(streamCalls),
  })
  h.session.requestHeader = () => ({ config: { provider: 'test-provider', model: 'test-model', reasoningEffort: 'high' } })
  await preStep(h, 1)
  await attemptOverflow(h)
  assert.deepEqual(h.engine.regionCalls, [{ start: 2, end: 3 }])
  assert.equal(streamCalls.length, 1)
  const opts = streamCalls[0]
  assert.equal(opts.reasoningEffort, 'high', '摘要请求带会话的 reasoningEffort')
  assert.equal(opts.purpose, 'compaction')
  assert.equal(opts.provider, 'test-provider')
  assert.equal(opts.model, 'test-model')
  const last = opts.messages.at(-1)
  assert.equal(last.role, 'user')
  assert.match(last.content[0].text, /CONTEXT CHECKPOINT COMPACTION/, '指令与原生 COMPACTION_INSTRUCTION 一致')
  assert.equal(h.engine.summarizeCalls.length, 0, '绕过引擎自带 summarize')
  assert.ok(traceEvents(h.traceStart).some(e => e.ev === 'takeover-summary'))
  // 接管窗口结束后标记已删：后续压缩回到默认通道
  await h.engine.compactRegion(2, 3, h.agent, new AbortController().signal)
  assert.equal(h.engine.summarizeCalls.length, 1, '接管窗口外恢复引擎自带 summarize')
  assert.equal(streamCalls.length, 1, '不再发旁路请求')
})

test('引擎包装不叠加（Bug D）：热重载重包后一次溢出事件只判定一次 + 逐候选诊断', async () => {
  const h = mockHarness({
    tier: 'off', overflowTakeover: true,
    contextWindow: 20000, tokens: 35000,
    tokensByNode: [50, 4000, 14000, 100, 100],
    surfaceEvents: takeoverSurface(),
  })
  await preStep(h, 1)
  // 模拟插件热重载：新模块实例对同一引擎再包一层（旧模块 WeakSet 已失效）
  patchEngine(h.ctx, h.config, h.engine, (agent) => h.engine)
  await attemptOverflow(h)
  assert.deepEqual(h.engine.ifNeededCalls.map(call => call.trigger), ['context-overflow'], '原生委托只发生一次')
  const infeasible = traceEvents(h.traceStart).filter(e => e.ev === 'overflow-takeover-infeasible')
  assert.equal(infeasible.length, 1, '重包不叠加包装：只判定一次')
  assert.equal(infeasible[0].candidateCount, 4, '逐候选诊断：4 个候选全不可行')  // c=3/4（k=1）、c=2（轮内步）、c=5（k=0 兜底）
  assert.ok(infeasible[0].candidates.every(d => Array.isArray(d.reasons) && d.reasons.length > 0))
})
test('接管旁路不受 engine 对象身份影响：serviceFor 返回另一对象仍命中本地摘要（0.4.6）', async () => {
  const streamCalls = []
  const h = mockHarness({
    tier: 'off', overflowTakeover: true, contextWindow: 100000,
    tokens: 95100, tokensByNode: [100, 20000, 25000, 20000, 25000],
    surfaceEvents: takeoverSurface(),
    llmStream: makeTakeoverStream(streamCalls),
  })
  h.session.requestHeader = () => ({ config: { provider: 'test-provider', model: 'test-model', reasoningEffort: 'high' } })
  // 真机形态：serviceFor 每次调用返回不同的 engine 对象。E2 是第二实例；preStep 会让
  // instrument 把它也包一层（trace 多一条 engine-instrumented），但接管路径不得用它。
  const E2 = makeEngine()
  h.ctx.agentPresets.serviceFor = (agent, name) => (name === 'compaction' ? E2 : undefined)
  await preStep(h, 1)
  await attemptOverflow(h)
  assert.deepEqual(h.engine.regionCalls, [{ start: 2, end: 3 }], 'compactRegion 落在被包装引擎（入参优先）')
  assert.equal(E2.regionCalls.length, 0, 'serviceFor 返回的另一对象未被触碰')
  assert.equal(E2.summarizeCalls.length, 0)
  assert.equal(streamCalls.length, 1, '旁路标记按 sid 键控，不依赖 engine 对象身份')
  assert.equal(streamCalls[0].reasoningEffort, 'high', '本地摘要带会话的 reasoningEffort')
  assert.equal(h.engine.summarizeCalls.length, 0, '不走引擎自带 summarize')
  assert.ok(traceEvents(h.traceStart).some(e => e.ev === 'takeover-summary'))
  const ev = traceEvents(h.traceStart).find(e => e.ev === 'overflow-takeover')
  assert.ok(ev)
  assert.equal(ev.takeoverSummaryFired, true, '诊断：本地摘要实际跑过')
  assert.equal(ev.sameEngine, true, '诊断：target 为被包装的入参 engine')
})

test('溢出预防（0.4.8）：下一请求已超窗时 pressure 路径提前接管，不等 400 清缓存', async () => {
  const streamCalls = []
  const h = mockHarness({
    tier: 'manual', overflowTakeover: true, contextWindow: 100000,
    tokens: 100200, tokensByNode: [100, 20000, 25000, 20000, 25000],
    surfaceEvents: takeoverSurface(),
    llmStream: makeTakeoverStream(streamCalls),
  })
  await preStep(h, 1)
  const result = await attemptPressure(h)
  assert.ok(result, '提前接管成功并返回非空结果')
  // 新引擎默认预算 67232（0.9 / 32768）比旧 80000 紧：优先保留整轮的候选不可行，退到轮内步边界
  assert.deepEqual(h.engine.regionCalls, [{ start: 2, end: 4 }], '走接管压缩旧段')
  assert.equal(h.engine.ifNeededCalls.length, 0, '没有委托原生')
  assert.equal(h.engine.summarizeCalls.length, 0, '走本地摘要旁路')
  assert.equal(streamCalls.length, 1)
  const ev = traceEvents(h.traceStart).find(e => e.ev === 'overflow-takeover')
  assert.ok(ev)
  assert.equal(ev.why, 'pre-overflow', '标记为提前接管')
  assert.equal(ev.takeoverSummaryFired, true)
  assert.equal(traceEvents(h.traceStart).some(e => e.ev === 'compaction-blocked'), false, '没有先 manual 拦截')
})

test('溢出预防：未超窗的 manual pressure 仍按原档位拦截（不会借 overflowTakeover 绕过 manual）', async () => {
  const h = mockHarness({
    tier: 'manual', overflowTakeover: true, contextWindow: 100000,
    tokens: 95100, tokensByNode: [100, 20000, 25000, 20000, 25000],
    surfaceEvents: takeoverSurface(),
  })
  await preStep(h, 1)
  assert.equal(await attemptPressure(h), null, '未超窗 → 原 manual 拦截')
  assert.equal(h.engine.regionCalls.length, 0)
  assert.ok(traceEvents(h.traceStart).some(e => e.ev === 'compaction-blocked' && e.why === 'manual-ask'))
})

test('溢出预防（0.4.10）：距窗口不足 4096 时提前接管（maxTokens 被夹到 1 之前）', async () => {
  const streamCalls = []
  const h = mockHarness({
    tier: 'manual', overflowTakeover: true, contextWindow: 100000,
    tokens: 97000, tokensByNode: [100, 20000, 25000, 20000, 25000],
    surfaceEvents: takeoverSurface(),
    llmStream: makeTakeoverStream(streamCalls),
  })
  await preStep(h, 1)
  const result = await attemptPressure(h)
  assert.ok(result, '距窗口 3000 < 4096 → 提前接管（7d38a5fd 真机：used 197,940 时 max_completion_tokens 已被夹到 1）')
  assert.deepEqual(h.engine.regionCalls, [{ start: 2, end: 3 }])
  assert.equal(h.engine.ifNeededCalls.length, 0)
  const ev = traceEvents(h.traceStart).find(e => e.ev === 'overflow-takeover')
  assert.ok(ev)
  assert.equal(ev.why, 'pre-overflow')
  assert.equal(traceEvents(h.traceStart).some(e => e.ev === 'compaction-blocked'), false)
})

/* -------------------------------------------------------------------------- */
/* 15.5 DSH 0.4：max-tokens 截断恢复 vs 真实溢出（不触发溢出接管）                */
/* -------------------------------------------------------------------------- */

test('截断恢复（DSH 0.4）：被裁低输出上限的 max-tokens 截断不触发溢出接管，按档位治理', async () => {
  // 截断不走压力门：即使 tokens 没到压缩点（50000 < 67232），manual 档也应拦截并询问
  const takeoverSetup = {
    overflowTakeover: true, contextWindow: 100000, tokens: 50000,
    tokensByNode: [100, 20000, 25000, 20000, 25000], surfaceEvents: takeoverSurface(),
    llmStream: makeTakeoverStream([]),
  }
  const manual = mockHarness({ tier: 'manual', ...takeoverSetup })
  await preStep(manual, 1)
  emitAssistantFinish(manual, { kind: 'max-tokens', maxTokens: 1234 })
  assert.equal(await attemptOverflow(manual), null, 'manual 档：截断触发的恢复压缩被拦截询问')
  assert.equal(manual.engine.ifNeededCalls.length, 0, '未委托原生压缩')
  assert.equal(manual.engine.regionCalls.length, 0, '未走溢出接管')
  assert.ok(traceEvents(manual.traceStart).some(e => e.ev === 'truncation-recovery'))
  const blocked = traceEvents(manual.traceStart).find(e => e.ev === 'compaction-blocked')
  assert.equal(blocked?.trigger, 'truncation')
  assert.equal(blocked?.why, 'manual-ask')
  assert.equal(traceEvents(manual.traceStart).some(e => e.ev === 'overflow-takeover'), false)

  // 本回合已批准 → 截断恢复放行到原生（仍不走接管）
  const allowed = await callRoute(manual, '/refuse-compaction/allow', { method: 'POST', query: `sessionId=${manual.sid}&turn=1` })
  assert.equal(allowed.json.ok, true)
  emitAssistantFinish(manual, { kind: 'max-tokens', maxTokens: 1234 })
  assert.equal(await attemptOverflow(manual), null, '放行后委托原生（mock 引擎默认结果为 null）')
  assert.equal(manual.engine.ifNeededCalls.length, 1, '放行后原生被调用')
  assert.equal(manual.engine.regionCalls.length, 0, '放行也不走溢出接管')

  // forbid 档即使开了 spareOverflow：截断不是 provider 已确认的溢出 → 仍拦截
  const forbid = mockHarness({ tier: 'forbid', spareOverflow: true, ...takeoverSetup })
  await preStep(forbid, 1)
  emitAssistantFinish(forbid, { kind: 'max-tokens', maxTokens: 1234 })
  assert.equal(await attemptOverflow(forbid), null, 'forbid + spareOverflow 仍拦截断恢复')
  assert.equal(forbid.engine.ifNeededCalls.length, 0)
  assert.equal(forbid.engine.regionCalls.length, 0)

  // off 档：无任何效果 → 截断恢复委托原生，但绝不进入溢出接管
  const off = mockHarness({ tier: 'off', ...takeoverSetup })
  await preStep(off, 1)
  emitAssistantFinish(off, { kind: 'max-tokens', maxTokens: 1234 })
  assert.equal(await attemptOverflow(off), null, 'off 档委托原生（mock 引擎默认结果为 null）')
  assert.equal(off.engine.ifNeededCalls.length, 1, 'off 档原生被调用')
  assert.equal(off.engine.regionCalls.length, 0, 'off 档也不触发溢出接管')
  assert.equal(traceEvents(off.traceStart).some(e => e.ev === 'overflow-takeover'), false)

  // temporary 档：截断恢复被拦截（临时窗武装）
  const temporary = mockHarness({ tier: 'temporary', ...takeoverSetup })
  await preStep(temporary, 1)
  emitAssistantFinish(temporary, { kind: 'max-tokens', maxTokens: 1234 })
  assert.equal(await attemptOverflow(temporary), null)
  assert.equal(temporary.engine.ifNeededCalls.length, 0)
})

test('截断识别：只认带 maxTokens 的 max-tokens；真实溢出与新一轮 start 后仍走溢出接管', async () => {
  const setup = {
    tier: 'off', overflowTakeover: true, contextWindow: 100000, tokens: 95100,
    tokensByNode: [100, 20000, 25000, 20000, 25000], surfaceEvents: takeoverSurface(),
    llmStream: makeTakeoverStream([]),
  }
  // 没有 maxTokens 的 max-tokens 不是 DSH 的「被裁低上限截断」→ 仍按溢出处理
  const plain = mockHarness(setup)
  await preStep(plain, 1)
  emitAssistantFinish(plain, { kind: 'max-tokens' })
  await attemptOverflow(plain)
  assert.equal(plain.engine.regionCalls.length, 1, '无 maxTokens 的 max-tokens 仍走溢出接管')
  assert.ok(traceEvents(plain.traceStart).some(e => e.ev === 'overflow-takeover'))

  // 真实 provider 溢出错误 → 溢出接管照旧
  const real = mockHarness(setup)
  await preStep(real, 1)
  emitAssistantFinish(real, { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED' } })
  await attemptOverflow(real)
  assert.equal(real.engine.regionCalls.length, 1)
  assert.equal(traceEvents(real.traceStart).some(e => e.ev === 'truncation-recovery'), false)

  // 上一次截断还没被消费，新一轮 start 帧到达 → 清掉旧 finish，不再误判为截断
  const restarted = mockHarness(setup)
  await preStep(restarted, 1)
  emitAssistantFinish(restarted, { kind: 'max-tokens', maxTokens: 1234 })
  emitAssistantStart(restarted)
  await attemptOverflow(restarted)
  assert.equal(restarted.engine.regionCalls.length, 1, 'start 已清掉旧 finish → 按真实溢出处理')
})

/* -------------------------------------------------------------------------- */
/* 16. 原生摘要 reasoningEffort 透传（方案 A）+ 预热快照/档位以请求头为准（方案 B） */
/* -------------------------------------------------------------------------- */

/** 像原生 summarizeWithLlm 一样构造一个未冻结的摘要 options（无 reasoningEffort）。 */
function nativeCompactionOptions(h, extra = {}) {
  return {
    provider: 'test-provider', model: 'test-model',
    messages: [{ role: 'system', content: [{ type: 'text', text: 'sys' }] }, { role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    maxTokens: 4096, sessionId: h.sid, purpose: 'compaction',
    ...extra,
  }
}

/** 走 llm/stream 监听器，返回下游收到 options 的引用（原地改可被观察）。 */
async function fireLlmStream(h, options) {
  const listener = h.listeners['llm/stream']
  assert.ok(listener, 'apply 未注册 llm/stream')
  let seen = null
  for await (const _ of listener(options, async function* () { seen = options; yield { type: 'finish' } })) { /* drain */ }
  return seen
}

test('原生摘要缺 reasoningEffort → llm/stream 原位补齐会话请求头的档位（方案 A，23089 回归）', async () => {
  const h = mockHarness({ tier: 'off' })
  h.session.requestHeader = () => ({ config: { provider: 'test-provider', model: 'test-model', reasoningEffort: 'high' } })
  await preStep(h, 1) // noteAgent：建立 sessionAgents 映射
  const opts = nativeCompactionOptions(h)
  const seen = await fireLlmStream(h, opts)
  assert.equal(seen, opts, '不改对象引用（原地补字段）')
  assert.equal(opts.reasoningEffort, 'high', '摘要请求补上会话的 high，不再落到引擎默认 low')
  assert.equal(opts.purpose, 'compaction')
  assert.equal(opts.messages.length, 2, '消息内容不动')
  const ev = traceEvents(h.traceStart).find(e => e.ev === 'compaction-effort-align')
  assert.ok(ev)
  assert.equal(ev.reasoningEffort, 'high')
  assert.equal(ev.sessionId, h.sid)
})

test('方案 A：显式带 reasoningEffort 不覆盖；非摘要请求不动；冻结选项不崩', async () => {
  const h = mockHarness({ tier: 'off' })
  h.session.requestHeader = () => ({ config: { provider: 'test-provider', model: 'test-model', reasoningEffort: 'high' } })
  await preStep(h, 1)
  const explicit = nativeCompactionOptions(h, { reasoningEffort: 'low' })
  await fireLlmStream(h, explicit)
  assert.equal(explicit.reasoningEffort, 'low', '调用方显式指定优先')
  const normal = nativeCompactionOptions(h)
  delete normal.purpose
  await fireLlmStream(h, normal)
  assert.equal('reasoningEffort' in normal, false, '普通对话请求不被改写')
  const frozen = Object.freeze(nativeCompactionOptions(h))
  await fireLlmStream(h, frozen)
  assert.equal(Object.isFrozen(frozen), true)
  assert.equal(traceEvents(h.traceStart).filter(e => e.ev === 'compaction-effort-align').length, 0, '显式已带 effort / 冻结对象都不补、也不发 align trace')
})

test('方案 A：请求头无 effort 或会话未知 → 不补、不崩，trace compaction-effort-missing', async () => {
  const h = mockHarness({ tier: 'off' })
  // 默认 mock requestHeader 没有 reasoningEffort
  const opts = nativeCompactionOptions(h)
  const seen = await fireLlmStream(h, opts)
  assert.equal(seen, opts)
  assert.equal('reasoningEffort' in opts, false)
  assert.ok(traceEvents(h.traceStart).some(e => e.ev === 'compaction-effort-missing' && e.sessionId === h.sid))
})

test('方案 A：noteAgent 未覆盖（直接走 ctx.sessions.get(sessionId)）也能补上档位', async () => {
  const h = mockHarness({ tier: 'off' })
  h.ctx.get = (name) => (name === 'sessions' ? { get: (id) => (id === h.sid ? { requestHeader: () => ({ config: { reasoningEffort: 'high' } }) } : undefined) } : undefined)
  // 不调 preStep：sessionAgents 里没有本会话记录（本 harness 是新建的）
  const opts = nativeCompactionOptions(h)
  await fireLlmStream(h, opts)
  assert.equal(opts.reasoningEffort, 'high')
})

test('方案 B：purpose=compaction 的摘要请求不再覆盖预热快照（23090 回归）', async () => {
  const seen = []
  async function* warmStream(options) { seen.push(options); yield { type: 'finish', reason: { kind: 'completed' } } }
  const h = mockHarness({ warmup: true, warmupIdleMs: 0, llmStream: warmStream, derivedMessages: WARM_MESSAGES })
  h.session.requestHeader = () => ({ config: { provider: 'test-provider', model: 'test-model', reasoningEffort: 'high' } })
  async function* normalStream(options) { yield { type: 'finish' } }
  // 1) 正常对话请求建立快照（无 reasoningEffort？不，模拟真实：有 high）
  await fireLlmStream(h, { provider: 'test-provider', model: 'test-model', messages: WARM_MESSAGES, reasoningEffort: 'high', temperature: 0.7, sessionId: h.sid })
  // 2) 原生摘要请求（compaction，无 reasoningEffort）——不能覆盖快照
  const summaryOpts = nativeCompactionOptions(h, { messages: [{ role: 'system', content: [] }, ...WARM_MESSAGES] })
  await fireLlmStream(h, summaryOpts)
  assert.equal(summaryOpts.reasoningEffort, 'high', '方案 A：摘要请求本身也被补齐')
  // 3) 压缩结束 → warmup：应仍复刻正常对话快照（messages=WARM_MESSAGES, effort=high）
  await fireCompactionEnd(h)
  await settleWarmup()
  assert.equal(seen.length, 1)
  assert.equal(seen[0].maxTokens, 1)
  assert.equal(seen[0].reasoningEffort, 'high')
  assert.equal(seen[0].messages, WARM_MESSAGES, '快照 messages 仍是正常对话（没被摘要的巨量 messages 覆盖）')
  assert.equal(seen[0].tools, undefined)
})

test('方案 B：warmupOnce / runWarmup 的 reasoningEffort 以会话请求头为准（会话档位变化、快照过时）', async () => {
  const seen = []
  async function* warmStream(options) { seen.push(options); yield { type: 'finish', reason: { kind: 'completed' } } }
  const h = mockHarness({ warmup: true, warmupIdleMs: 0, llmStream: warmStream, derivedMessages: WARM_MESSAGES })
  h.session.requestHeader = () => ({ config: { provider: 'test-provider', model: 'test-model', reasoningEffort: 'high' } })
  // primeSnapshot 带 reasoningEffort high；随后请求头改 low（模拟快照旧）
  await fireLlmStream(h, { provider: 'test-provider', model: 'test-model', messages: WARM_MESSAGES, reasoningEffort: 'high', tools: [{ name: 't' }], toolHistory: { gen: 1 }, temperature: 0.7, sessionId: h.sid })
  h.session.requestHeader = () => ({ config: { provider: 'test-provider', model: 'test-model', reasoningEffort: 'low' } })
  await fireCompactionEnd(h)
  await settleWarmup()
  assert.equal(seen.length, 1)
  assert.equal(seen[0].reasoningEffort, 'low', 'runWarmup 用请求头档位，不用快照旧值')
})

/* -------------------------------------------------------------------------- */
/* 17. 主模型 → 子代理：带意图的特殊压缩（compact_subagent，意图注入的子项）        */
/* -------------------------------------------------------------------------- */

/**
 * 父 + 子代理 harness：复用 mockHarness 造父会话，补 subagents / agents 两个宿主服务，
 * 再造一个子 agent（独立 session / inbox / agent.ctx.tools / status）并经 subagent/start 登记。
 */
function subagentHarness({
  guidedCompaction = true, subagentCompactTool = true, tier = 'off', tokens = 0, childTokens = 0, contextWindow = 100000,
  engine, childSurfaceEvents, childStatus = 'idle', noService = false,
  finalDefense = false, finalDefenseTokens = 0, autoResume = 'off', warmup = false,
  subagentExempt = true, profiles = [],
} = {}) {
  const h = mockHarness({ guidedCompaction, subagentCompactTool, tier, tokens, contextWindow, engine: engine ?? makeEngine({ summarizeOnNow: true }), finalDefense, finalDefenseTokens, autoResume, warmup, subagentExempt, profiles })
  sessionCounter += 1
  const childSid = `child-${sessionCounter}`
  const child = {
    session: {
      id: childSid,
      header: { id: childSid, origin: 'subagent', parentSession: h.sid },
      seq: 0,
      requestHeader: () => ({ config: { provider: 'test-provider', model: 'test-model' } }),
      requestContext: () => ({ provider: 'test-provider', model: 'test-model', contextWindow }),
      surface: { nodes: [], replaceGeneration: 0, contentGeneration: 1 },
      eventAt: () => undefined,
      toolHistory: () => undefined,
    },
    inbox: { nextTurn: [], nextStep: [] },
    steers: [],
    injects: [],
    followups: [],
    status: childStatus,
    options: { provider: 'test-provider', model: 'test-model' },
    model: { current: () => ({ provider: 'test-provider', model: 'test-model' }) },
    steer(message) { child.steers.push(message); child.inbox.nextStep.push(message) },
    inject(message) { child.injects.push(message); child.inbox.nextStep.push(message) },
    followup(message) { child.followups.push(message); child.inbox.nextTurn.push(message) },
    ctx: { tools: { register() { return () => {} } } },
  }
  // 子会话表面（surfaceEvents：[(seq,type,data)]）
  const childLog = new Map()
  const childNodes = []
  for (const entry of childSurfaceEvents ?? []) {
    childLog.set(entry.seq, entry)
    childNodes.push(entry.seq)
  }
  child.session.surface.nodes = childNodes
  child.session.eventAt = (seq) => childLog.get(seq)
  h.ctx.tokenMeter.measure = (session) => ({ totalTokens: session?.id === childSid ? childTokens : tokens })
  const agents = new Map([[h.sid, h.agent], [childSid, child]])
  const tree = { root: h.agent, members: new Set([h.sid, childSid]) }
  if (!noService) {
    h.ctx.get = ((orig) => (name) => {
      if (name === 'agents') return { get: (id) => agents.get(id) }
      if (name === 'subagents') {
        return {
          resolveName: async (caller, name) => (name === 'worker' ? childSid : name),
          namesOf: (agent) => ({ self: agent === child ? 'worker' : 'lead', ...(agent === child ? { parent: 'lead' } : {}) }),
          rootOf: (agent) => (tree.members.has(agent.session.id) ? tree.root : (() => { throw new Error('no tree') })()),
        }
      }
      return orig(name)
    })(h.ctx.get)
  }
  h.listeners['agent/created']({ agent: h.agent })
  h.listeners['agent/created']({ agent: child })
  h.listeners['subagent/start']({ id: childSid, parentSessionId: h.sid, provider: 'spawn', local: true })
  return Object.assign(h, { child, childSid, agents })
}

function toolOf(h, name = 'compact_subagent') {
  const record = h.toolRegistrations.find(r => r.def.name === name)
  assert.ok(record, `agent 作用域未注册 ${name}`)
  return record
}

/** 子代理表面：系统头 + 3 个回合，每个回合 user + assistant(带 step) 。 */
function childThreeTurnSurface() {
  return [
    { seq: 1, type: 'system/message', data: { turn: 0, message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } } },
    { seq: 2, type: 'user/message', data: { turn: 1, message: { role: 'user', content: [{ type: 'text', text: 'task 1' }] } } },
    { seq: 3, type: 'assistant/message', data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'done 1' }], source: { provider: 'test-provider', model: 'test-model' } } } },
    { seq: 4, type: 'user/message', data: { turn: 2, message: { role: 'user', content: [{ type: 'text', text: 'task 2' }] } } },
    { seq: 5, type: 'assistant/message', data: { turn: 2, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'done 2' }], source: { provider: 'test-provider', model: 'test-model' } } } },
    { seq: 6, type: 'user/message', data: { turn: 3, message: { role: 'user', content: [{ type: 'text', text: 'task 3' }] } } },
    { seq: 7, type: 'assistant/message', data: { turn: 3, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'done 3' }], source: { provider: 'test-provider', model: 'test-model' } } } },
  ]
}

test('compact_subagent：仅「压缩意图注入」开启时注册到父 agent 作用域；关闭时不注册，运行中关闭则撤销', () => {
  const off = subagentHarness({ guidedCompaction: false })
  assert.equal(off.toolRegistrations.some(r => r.def.name === 'compact_subagent'), false, '关闭 → 不注册')
  const on = subagentHarness({ guidedCompaction: true })
  const record = toolOf(on)
  assert.equal(record.def.host, 'independent')
  assert.deepEqual(record.def.parameters.required, ['agent', 'intent'], '意图必填')
  // 运行中关闭：volatile 现读 → 下次对账撤销
  on.config.guidedCompaction = cell(false)
  on.listeners['agent/created']({ agent: on.agent })
  assert.equal(record.disposed, true, '关闭后撤销注册')
  const none = subagentHarness({ noService: true })
  assert.equal(none.toolRegistrations.some(r => r.def.name === 'compact_subagent'), false, '无 subagents 服务 → 不注册')
})

test('compact_subagent：子代理登记——subagent/start 记名称与父，subagent/end 现测压力并向父投读数', async () => {
  const h = subagentHarness({ childTokens: 72000 })
  assert.ok(traceEvents(h.traceStart).some(e => e.ev === 'subagent-registered' && e.name === 'worker' && e.parentSessionId === h.sid))
  await h.listeners['subagent/end']({ id: h.childSid, parentSessionId: h.sid, provider: 'spawn', local: true, stopReason: 'completed' })
  const settled = traceEvents(h.traceStart).find(e => e.ev === 'subagent-settled')
  assert.ok(settled)
  assert.equal(settled.used, 72000)
  assert.equal(settled.occupancy, 0.72)
  // 读数上报进父的 next-step（inject，不唤醒）
  assert.equal(h.agent.injects.length, 1)
  assert.match(h.agent.injects[0].content[0].text, /Subagent worker finished a turn\. Context usage: 72%/)
  assert.equal(h.agent.injects[0].source.kind, 'refuse-compaction:subagent-notice')
})

test('compact_subagent：门控与参数校验——功能关闭 / 无意图 / 未知子代理 / 越出子代理树 → error', async () => {
  const h = subagentHarness()
  const tool = toolOf(h).def
  const exec = { agent: h.agent, signal: new AbortController().signal }
  h.config.guidedCompaction = cell(false)
  const gated = await tool.execute({ agent: 'worker', intent: 'x' }, exec)
  assert.equal(gated.outcome, 'error')
  assert.match(gated.error, /未开启/)
  h.config.guidedCompaction = cell(true)
  assert.match((await tool.execute({ agent: 'worker', intent: '   ' }, exec)).error, /intent is required/)
  assert.match((await tool.execute({ agent: '', intent: 'x' }, exec)).error, /agent is required/)
  const stranger = await tool.execute({ agent: 'stranger', intent: 'x' }, exec)
  assert.equal(stranger.outcome, 'error')
  assert.match(stranger.error, /不是本会话启动的子代理/)
  assert.equal(h.engine.nowCalls.length, 0, '校验失败绝不压缩')
})

test('compact_subagent：子代理空闲（回合之间）→ 立即带意图压缩；不写 allowOnceTurn；返回压缩后读数', async () => {
  // 子代理豁免默认开启（0.6.3）：本用例验证「豁免关」时子代理仍按档位被拦截。
  const h = subagentHarness({ childTokens: 72000, tier: 'forbid', subagentExempt: false })
  const tool = toolOf(h).def
  const value = await tool.execute({ agent: 'worker', intent: '重点保留接口签名与测试结论' }, { agent: h.agent, signal: new AbortController().signal })
  assert.equal(value.outcome, 'compacted')
  assert.equal(h.engine.nowCalls.length, 1)
  assert.equal(h.engine.nowCalls[0].agent, h.child)
  const guide = JSON.stringify(h.engine.summarizeCalls[0].input.messages)
  assert.match(guide, /重点保留接口签名与测试结论/, '主模型写的意图注入摘要')
  // 特殊压缩不放行子代理之后的自动压缩：forbid 档下子代理的压力压缩仍被拦截
  h.ctx.tokenMeter.measure = () => ({ totalTokens: 85000 })
  h.listeners['agent/pre-step']({ agent: h.child, messages: [], turn: 0, step: 0, signal: new AbortController().signal, modelSelection: { provider: 'test-provider', model: 'test-model' } }, () => 'next')
  await new Promise(r => setTimeout(r, 0))
  const blocked = await h.engine.compactIfNeeded(h.child, 'pressure', new AbortController().signal)
  assert.equal(blocked, null, 'forbid 档下自动压缩仍被拦截')
  assert.ok(traceEvents(h.traceStart).some(e => e.ev === 'compaction-blocked' && e.sessionId === h.childSid && e.why === 'forbid'))
  const rendered = tool.output.render({ agent: 'worker' }, value)
  assert.match(rendered[0].text, /已按你的意图压缩子代理 worker/)
})

test('compact_subagent：子代理回合中 → 意图排队，返回 queued；子代理下一个 pre-step 回合内压缩并保留最近 2 步', async () => {
  const h = subagentHarness({ childTokens: 72000, childStatus: 'running', childSurfaceEvents: childThreeTurnSurface() })
  const tool = toolOf(h).def
  const value = await tool.execute({ agent: 'worker', intent: '保留任务 2 的结论' }, { agent: h.agent, signal: new AbortController().signal })
  assert.equal(value.outcome, 'queued')
  assert.equal(h.engine.nowCalls.length, 0, '回合中不调 compactNow')
  assert.equal(h.engine.regionCalls.length, 0, '尚未到步骤边界')
  // 子代理下一个 pre-step：消费排队意图（回合内 compactRegion）
  await h.listeners['agent/pre-step'](
    { agent: h.child, messages: [], turn: 3, step: 2, signal: new AbortController().signal, modelSelection: { provider: 'test-provider', model: 'test-model' } },
    () => ({ kind: 'enter' }),
  )
  assert.equal(h.engine.regionCalls.length, 1, '回合内压缩一次')
  // 保留最近 2 个 step（turn 2 step 1、turn 3 step 1）→ 压缩区间止于 seq 4 之前 = [2,3]
  assert.deepEqual(h.engine.regionCalls[0], { start: 2, end: 3 })
  const guide = JSON.stringify(h.engine.summarizeCalls.at(-1).input.messages)
  assert.match(guide, /保留任务 2 的结论/)
  assert.ok(traceEvents(h.traceStart).some(e => e.ev === 'subagent-compact' && e.outcome === 'compacted' && e.via === 'compactRegion'))
  const rendered = tool.output.render({}, value)
  assert.match(rendered[0].text, /意图已排队/)
})

test('compact_subagent：排队意图在 subagent/end 时若子代理已空闲 → 立即 compactNow', async () => {
  const h = subagentHarness({ childTokens: 72000, childStatus: 'running' })
  const tool = toolOf(h).def
  const value = await tool.execute({ agent: 'worker', intent: '保留结论' }, { agent: h.agent, signal: new AbortController().signal })
  assert.equal(value.outcome, 'queued')
  h.child.status = 'idle'
  await h.listeners['subagent/end']({ id: h.childSid, parentSessionId: h.sid, provider: 'spawn', local: true, stopReason: 'completed' })
  await new Promise(r => setTimeout(r, 0))
  assert.equal(h.engine.nowCalls.length, 1, '空闲后立即压缩')
  assert.match(JSON.stringify(h.engine.summarizeCalls[0].input.messages), /保留结论/)
})

test('compact_subagent：已释放（冷）子代理 → 排队，不报错；已有未过期排队意图时拒绝覆盖', async () => {
  const h = subagentHarness({ childTokens: 72000 })
  const tool = toolOf(h).def
  const exec = { agent: h.agent, signal: new AbortController().signal }
  // 模拟已释放：宿主发 agent/disposed（插件清掉 sessionAgents 引用），注册表里也没有子 agent
  h.listeners['agent/disposed']({ agent: h.child })
  h.agents.delete(h.childSid)
  const value = await tool.execute({ agent: 'worker', intent: '第一条意图' }, exec)
  assert.equal(value.outcome, 'queued')
  assert.ok(traceEvents(h.traceStart).some(e => e.ev === 'subagent-compact' && e.why === 'released'))
  // 子代理冷恢复（新的 agent 实例，同一会话 id）且空闲：已有未过期排队意图 → 拒绝覆盖
  h.agents.set(h.childSid, h.child)
  const dup = await tool.execute({ agent: 'worker', intent: '第二条意图' }, exec)
  assert.equal(dup.outcome, 'error')
  assert.match(dup.error, /已有一条排队中的意图/)
})

test('compact_subagent：排队压缩失败 → 保留意图重试一次，再失败丢弃并 trace', async () => {
  const engine = makeEngine({ failRegion: new Error('summary boom') })
  const h = subagentHarness({ childTokens: 72000, childStatus: 'running', childSurfaceEvents: childThreeTurnSurface(), engine })
  const tool = toolOf(h).def
  await tool.execute({ agent: 'worker', intent: '保留' }, { agent: h.agent, signal: new AbortController().signal })
  const step = () => h.listeners['agent/pre-step'](
    { agent: h.child, messages: [], turn: 3, step: 2, signal: new AbortController().signal, modelSelection: { provider: 'test-provider', model: 'test-model' } },
    () => ({ kind: 'enter' }),
  )
  await step()
  assert.equal(engine.regionCalls.length, 1)
  const fails = traceEvents(h.traceStart).filter(e => e.ev === 'subagent-compact-fail')
  assert.equal(fails.length, 1)
  assert.equal(fails[0].dropped, false, '首次失败保留意图')
  await step()
  assert.equal(engine.regionCalls.length, 2, '重试一次')
  const fails2 = traceEvents(h.traceStart).filter(e => e.ev === 'subagent-compact-fail')
  assert.equal(fails2[1].dropped, true, '第二次失败丢弃')
  await step()
  assert.equal(engine.regionCalls.length, 2, '丢弃后不再尝试')
})

test('最终防线联动：子代理触发最终防线 → steer 唤醒父代理并提示用 compact_subagent；普通会话不通知', async () => {
  const h = subagentHarness({ childTokens: 93000, finalDefense: true, finalDefenseTokens: 8000 })
  h.listeners['agent/pre-step']({ agent: h.child, messages: [], turn: 0, step: 0, signal: new AbortController().signal, modelSelection: { provider: 'test-provider', model: 'test-model' } }, () => 'next')
  await new Promise(r => setTimeout(r, 0))
  h.listeners['agent/assistant-stream']({
    agent: h.child,
    frame: { type: 'start', attemptId: 'a1', revision: 1, turn: 1, step: 1 },
  })
  h.listeners['agent/assistant-stream']({
    agent: h.child,
    frame: { type: 'chunk', attemptId: 'a1', revision: 2, index: 0, time: 1, chunk: { type: 'block-start', index: 0, blockType: 'reasoning' } },
  })
  h.listeners['agent/assistant-stream']({
    agent: h.child,
    frame: { type: 'chunk', attemptId: 'a1', revision: 3, index: 1, time: 1, chunk: { type: 'reasoning-delta', index: 0, text: '想' } },
  })
  assert.equal(h.child.steers.length, 1, '子代理自己收到最终防线提醒')
  assert.equal(h.agent.steers.length, 1, '父代理被 steer 唤醒')
  assert.match(h.agent.steers[0].content[0].text, /Subagent worker hit the final-defense threshold/)
  assert.match(h.agent.steers[0].content[0].text, /compact_subagent/)
  assert.equal(h.agent.steers[0].source.kind, 'refuse-compaction:subagent-notice')
  assert.ok(traceEvents(h.traceStart).some(e => e.ev === 'subagent-defense-notice' && e.delivered === true))
  // 普通会话（未登记为子代理）触发最终防线：不投任何父通知
  const plain = mockHarness({ tokens: 93000, contextWindow: 100000, finalDefense: true, finalDefenseTokens: 8000 })
  await preStep(plain, 1)
  thinkFrames(plain)
  assert.equal(plain.agent.steers.length, 1)
  assert.ok(!traceEvents(plain.traceStart).some(e => e.ev === 'subagent-defense-notice'))
})

test('子代理上下文消息不算用户插话：pre-step 收到它时不触发 user-input 取消预热', async () => {
  const h = subagentHarness({ autoResume: 'continue', warmup: true })
  const notice = { id: 'n1', role: 'user', content: [{ type: 'text', text: 'x' }], source: { kind: 'refuse-compaction:subagent-notice', form: 'notice' } }
  await preStep(h, 2, [notice])
  assert.ok(!traceEvents(h.traceStart).some(e => e.ev === 'warmup-skip' && e.reason === 'user-input'), '子代理消息不触发 user-input 取消')
  // 对照：真实用户消息会取消
  const user = { id: 'u1', role: 'user', content: [{ type: 'text', text: 'x' }], source: { kind: 'user' } }
  h.listeners['agent/pre-step']({ agent: h.agent, messages: [user], turn: 3, step: 1, signal: new AbortController().signal, modelSelection: { provider: 'test-provider', model: 'test-model' } }, () => ({ kind: 'enter' }))
})

test('回归（真机时序）：turn-stopping 缓存读数 → agent/disposed → subagent/end 仍能上报占用并解释 released', async () => {
  const h = subagentHarness({ childTokens: 72000 })
  // 1) 回合关闭前：子代理仍存活，turn-stopping 采样并缓存读数
  h.listeners['agent/turn-stopping']({ agent: h.child, turn: 1, signal: new AbortController().signal })
  const reading = traceEvents(h.traceStart).find(e => e.ev === 'subagent-reading')
  assert.ok(reading, 'turn-stopping 记录 subagent-reading')
  assert.equal(reading.sessionId, h.childSid)
  assert.equal(reading.used, 72000)
  assert.equal(reading.window, 100000)
  assert.equal(reading.occupancy, 0.72)
  assert.equal(reading.remaining, 28000)
  // 2) DSH 真实释放顺序：先销毁 agent（agent/disposed），再发 subagent/end
  h.agents.delete(h.childSid)
  h.listeners['agent/disposed']({ agent: h.child })
  await h.listeners['subagent/end']({ id: h.childSid, parentSessionId: h.sid, provider: 'spawn', local: true, stopReason: 'completed' })
  const settled = traceEvents(h.traceStart).find(e => e.ev === 'subagent-settled')
  assert.equal(settled.used, 72000, '释放后仍从缓存上报已用 token')
  assert.equal(settled.occupancy, 0.72)
  assert.equal(settled.remaining, 28000)
  assert.equal(settled.readingSource, 'cached')
  assert.equal(h.agent.injects.length, 1, '父代理收到上下文占用通知')
  assert.match(h.agent.injects[0].content[0].text, /Subagent worker finished a turn\. Context usage: 72%/)
  assert.ok(traceEvents(h.traceStart).some(e => e.ev === 'subagent-usage-notice' && e.occupancy === 0.72))
  // 3) 释放后调用工具：明确返回 released 原因与解释（不是「正在回合中」）
  const tool = toolOf(h).def
  const value = await tool.execute({ agent: 'worker', intent: '保留接口结论' }, { agent: h.agent, signal: new AbortController().signal })
  assert.equal(value.outcome, 'queued')
  assert.equal(value.reason, 'released')
  assert.equal(value.usedTokens, 72000, '工具结果也带上释放前的读数')
  const rendered = tool.output.render({}, value)[0].text
  assert.match(rendered, /已结束并被 DSH 释放/)
  assert.match(rendered, /新任务进入模型之前/)
  assert.doesNotMatch(rendered, /正在回合中/)
})

test('回归：已释放子代理的排队意图在它被新任务唤醒后的首个 pre-step 执行（意图注入、保留最近 2 步、不受改档清空影响）', async () => {
  const h = subagentHarness({ childTokens: 72000 })
  h.listeners['agent/turn-stopping']({ agent: h.child, turn: 1, signal: new AbortController().signal })
  h.agents.delete(h.childSid)
  h.listeners['agent/disposed']({ agent: h.child })
  await h.listeners['subagent/end']({ id: h.childSid, parentSessionId: h.sid, provider: 'spawn', local: true, stopReason: 'completed' })
  const tool = toolOf(h).def
  const queued = await tool.execute({ agent: 'worker', intent: '保留任务2的接口结论' }, { agent: h.agent, signal: new AbortController().signal })
  assert.equal(queued.reason, 'released')
  // 改档会清空 sessionStates：排队意图存在登记行上，不应丢失
  h.config.tier = cell('forbid')
  // 模拟子代理收到新任务被恢复：同一会话 id、新的活 agent（仍在同一棵树的注册表里）
  h.agents.set(h.childSid, h.child)
  h.child.status = 'running'
  h.child.session.surface.nodes = childThreeTurnSurface().map(e => e.seq)
  const log = new Map(childThreeTurnSurface().map(e => [e.seq, e]))
  h.child.session.eventAt = (seq) => log.get(seq)
  h.listeners['agent/created']({ agent: h.child })
  const returned = await h.listeners['agent/pre-step'](
    { agent: h.child, messages: [{ id: 'new-task', role: 'user', content: [{ type: 'text', text: '新任务' }], source: { kind: 'agent-message' } }], turn: 2, step: 1, signal: new AbortController().signal, modelSelection: { provider: 'test-provider', model: 'test-model' } },
    () => ({ kind: 'enter' }),
  )
  assert.deepEqual(returned, { kind: 'enter' }, 'pre-step 决策照常透传，不被压缩吞掉')
  assert.equal(h.engine.regionCalls.length, 1, '已释放子代理被唤醒后的首个 pre-step 执行回合内压缩')
  assert.deepEqual(h.engine.regionCalls[0], { start: 2, end: 3 }, '保留最近 2 个步（turn 2、turn 3），只压更早的 turn 1')
  const guide = JSON.stringify(h.engine.summarizeCalls.at(-1).input.messages)
  assert.match(guide, /保留任务2的接口结论/, '主模型写的意图注入了摘要请求')
  const done = traceEvents(h.traceStart).find(e => e.ev === 'subagent-compact' && e.outcome === 'compacted' && e.via === 'compactRegion')
  assert.ok(done, 'trace 记录实际执行成功')
  assert.equal(done.armed === true, false)
  // 再次 pre-step 不会重复压缩（排队已清）
  await h.listeners['agent/pre-step'](
    { agent: h.child, messages: [], turn: 2, step: 2, signal: new AbortController().signal, modelSelection: { provider: 'test-provider', model: 'test-model' } },
    () => ({ kind: 'enter' }),
  )
  assert.equal(h.engine.regionCalls.length, 1, '不重复执行')
})

test('子代理压缩工具开关：schema 默认开启；意图注入开启且开关为 true 才注册；关闭即撤销且执行报错；缺省视为开', async () => {
  const cfg = Config({})
  assert.equal(typeof cfg.subagentCompactTool.get, 'function', 'subagentCompactTool 是 volatile 活单元格')
  assert.equal(cfg.subagentCompactTool.get(), true, '默认开启')
  assert.equal(cfg.guidedCompaction.get(), false, '总开关默认关闭')
  assert.equal(cfg.guidedKeepRounds.get(), 1, '最近 N 轮参考不受影响')
  const toolOff = subagentHarness({ guidedCompaction: true, subagentCompactTool: false })
  assert.equal(toolOff.toolRegistrations.some(r => r.def.name === 'compact_subagent'), false, '子开关关闭 → 不注册工具')
  const guidedOff = subagentHarness({ guidedCompaction: false, subagentCompactTool: true })
  assert.equal(guidedOff.toolRegistrations.some(r => r.def.name === 'compact_subagent'), false, '总开关关闭 → 子开关为开也不注册')
  const on = subagentHarness({ guidedCompaction: true })
  const record = toolOf(on)
  assert.equal(record.def.name, 'compact_subagent')
  const before = await callRoute(on, '/refuse-compaction/state.json', { query: `sessionId=${on.sid}&turn=1` })
  assert.equal(before.json.guide.subagentCompactTool, true, 'state.json 反映子开关开启')
  // 运行中关闭子开关：下一次对账撤销工具；即使还持有旧定义，执行也拒绝
  on.config.subagentCompactTool = cell(false)
  on.listeners['agent/created']({ agent: on.agent })
  assert.equal(record.disposed, true, '关闭子开关后撤销注册')
  const after = await callRoute(on, '/refuse-compaction/state.json', { query: `sessionId=${on.sid}&turn=1` })
  assert.equal(after.json.guide.subagentCompactTool, false, 'state.json 反映子开关关闭')
  const refused = await record.def.execute({ agent: 'worker', intent: '保留' }, { agent: on.agent, signal: new AbortController().signal })
  assert.equal(refused.outcome, 'error')
  assert.match(refused.error, /子代理压缩工具.*已关闭/)
  assert.equal(on.engine.nowCalls.length, 0, '关闭后绝不执行压缩')
  // 配置里没有这个字段（旧 profile / undefined）→ 视为开
  const omitted = subagentHarness({ guidedCompaction: true })
  omitted.config.subagentCompactTool = undefined
  omitted.listeners['agent/created']({ agent: omitted.agent })
  assert.ok(omitted.toolRegistrations.some(r => r.def.name === 'compact_subagent'), '缺省字段视为开启')
})

test('子代理压缩工具开关：关闭总开关或子开关后，已排队的意图在下一个 pre-step 作废且不再恢复', async () => {
  for (const [label, mutate, why] of [
    ['子开关关闭', (h) => { h.config.subagentCompactTool = cell(false) }, 'tool-disabled'],
    ['总开关关闭', (h) => { h.config.guidedCompaction = cell(false) }, 'guided-disabled'],
  ]) {
    const h = subagentHarness({ childTokens: 72000, childStatus: 'running', childSurfaceEvents: childThreeTurnSurface() })
    const tool = toolOf(h).def
    const queued = await tool.execute({ agent: 'worker', intent: '保留结论' }, { agent: h.agent, signal: new AbortController().signal })
    assert.equal(queued.outcome, 'queued')
    mutate(h)
    const runChildStep = (step) => h.listeners['agent/pre-step'](
      { agent: h.child, messages: [], turn: 1, step, signal: new AbortController().signal, modelSelection: { provider: 'test-provider', model: 'test-model' } },
      () => ({ kind: 'enter' }),
    )
    await runChildStep(2)
    assert.equal(h.engine.regionCalls.length, 0, label + '：排队意图不执行')
    const dropped = traceEvents(h.traceStart).find(e => e.ev === 'subagent-compact' && e.outcome === 'dropped')
    assert.ok(dropped, label + '：记录 dropped')
    assert.equal(dropped.why, why)
    // 再打开开关：已作废的意图不会复活
    h.config.subagentCompactTool = cell(true)
    h.config.guidedCompaction = cell(true)
    await runChildStep(3)
    assert.equal(h.engine.regionCalls.length, 0, label + '：重新开启后旧意图不复活')
  }
})

/* -------------------------------------------------------------------------- */
/* 18. 模型自主申请特殊压缩（request_special_compaction，v0.6.0）                */
/* -------------------------------------------------------------------------- */

/** 审批服务 mock：忠实模拟 dsh-user-approval 的决策语义。
 * effective = overrideOf ?? config.policy ?? 'ask'；never → 服务内确定性拒绝（写审计对、不派发 answerer）；
 * 其余 → 返回预设 outcome。overrideThrows 模拟投影不可用；requestThrows 模拟 request() 抛错。 */
function makeApprovalMock({ policy = 'ask', overridePolicy, overrideThrows = false, outcome = 'allowed-once', requestThrows } = {}) {
  const mock = {
    config: { policy },
    requests: [],
    overrideOf(_session) {
      if (overrideThrows) throw new Error('projection unavailable')
      return overridePolicy
    },
    async request(req) {
      mock.requests.push(req)
      if (requestThrows !== undefined) throw requestThrows
      let effective
      try {
        effective = mock.overrideOf(req.agent.session) ?? mock.config.policy ?? 'ask'
      } catch {
        effective = mock.config.policy ?? 'ask'
      }
      if (effective === 'never') {
        // 服务内部、answerer 派发之前的确定性拒绝：审计对由服务自写。
        const id = 'mock-service-ask-id'
        req.agent.session.append('approval/asked', { id, toolName: req.toolName })
        req.agent.session.append('approval/decided', { id, outcome: 'rejected' })
        return 'rejected'
      }
      return outcome
    },
  }
  return mock
}

/** 自主压缩 harness：主会话表面（3 回合）+ 审批 mock；agent/created 触发注册对账。 */
function selfHarness({
  guidedCompaction = true,
  selfCompactNeverAutoApprove = false,
  selfCompactTool = true,
  finalDefense = false,
  finalDefenseModels = '*',
  approval,
  surfaceEvents = childThreeTurnSurface(),
  engine,
  tokens = 72000,
  contextWindow = 100000,
  overflowTakeover = false,
  spareOverflow = false,
  tier = 'off',
  contextAware = false,
  tokensByNode,
  llmStream,
  profiles = [],
  subagentExempt = true,
} = {}) {
  const h = mockHarness({
    guidedCompaction,
    selfCompactNeverAutoApprove,
    selfCompactTool,
    finalDefense,
    finalDefenseModels,
    tokens,
    contextWindow,
    overflowTakeover,
    spareOverflow,
    tier,
    contextAware,
    profiles,
    subagentExempt,
    ...(tokensByNode === undefined ? {} : { tokensByNode }),
    ...(llmStream === undefined ? {} : { llmStream }),
    surfaceEvents,
    ...(engine === undefined ? {} : { engine }),
    approvalMock: approval,
  })
  h.listeners['agent/created']({ agent: h.agent })
  return h
}

function selfToolOf(h) {
  const record = h.toolRegistrations.find(r => r.def.name === 'request_special_compaction')
  assert.ok(record, 'agent 作用域未注册 request_special_compaction')
  return record
}

test('request_special_compaction：仅「压缩意图注入」开启且 approval 服务在场时注册；子代理会话排除；运行中关闭则撤销', () => {
  const off = selfHarness({ guidedCompaction: false })
  assert.equal(off.toolRegistrations.some(r => r.def.name === 'request_special_compaction'), false, '总开关关闭 → 不注册')
  const on = selfHarness({ approval: makeApprovalMock() })
  const record = selfToolOf(on)
  assert.equal(record.def.host, 'independent')
  assert.deepEqual(record.def.parameters.required, ['intent'], '意图必填')
  // 运行中关闭：volatile 现读 → 下次对账撤销
  on.config.guidedCompaction = cell(false)
  on.listeners['agent/created']({ agent: on.agent })
  assert.equal(record.disposed, true, '关闭后撤销注册')
  // 无 approval 服务 → 不注册
  const none = selfHarness({ approval: undefined })
  assert.equal(none.toolRegistrations.some(r => r.def.name === 'request_special_compaction'), false, '无 approval 服务 → 不注册')
  // 子代理会话（会话头 origin 判据）→ 不注册
  const sub = mockHarness({ guidedCompaction: true, approvalMock: makeApprovalMock(), agentOrigin: 'subagent' })
  sub.listeners['agent/created']({ agent: sub.agent })
  assert.equal(sub.toolRegistrations.some(r => r.def.name === 'request_special_compaction'), false, '子代理会话（origin）→ 不注册')
  // 子代理会话（登记表判据）→ 不注册
  const main = selfHarness({ approval: makeApprovalMock() })
  const beforeCount = main.toolRegistrations.length
  const childSid = main.sid + '-child'
  const childAgent = {
    session: { id: childSid, header: { id: childSid } },
    ctx: { tools: { register() { return () => {} } } },
  }
  subagentRegistry.set(childSid, { sessionId: childSid, at: Date.now() })
  try {
    main.listeners['agent/created']({ agent: childAgent })
  } finally {
    subagentRegistry.delete(childSid)
  }
  assert.equal(main.toolRegistrations.length, beforeCount, '登记表命中 → 不注册')
})

test('selfCompactNeverAutoApprove：schema 默认关闭且为活单元格', () => {
  const cfg = Config({})
  assert.equal(typeof cfg.selfCompactNeverAutoApprove.get, 'function', 'selfCompactNeverAutoApprove 是 volatile 活单元格')
  assert.equal(cfg.selfCompactNeverAutoApprove.get(), false, '默认关闭')
  assert.equal(cfg.guidedCompaction.get(), false, '总开关默认关闭')
})

test('request_special_compaction：ask 策略 + 默认开关 → 走审批请求；批准后回合内压缩并注入意图', async () => {
  const approval = makeApprovalMock({ policy: 'ask', outcome: 'allowed-once' })
  const h = selfHarness({ approval })
  const tool = selfToolOf(h).def
  const controller = new AbortController()
  const value = await tool.execute({ intent: '重点保留接口签名与测试结论' }, {
    agent: h.agent, callId: 'call-self-1', signal: controller.signal,
  })
  assert.equal(value.outcome, 'compacted')
  assert.equal(approval.requests.length, 1, '审批请求恰好一次')
  const req = approval.requests[0]
  assert.equal(req.agent, h.agent)
  assert.equal(req.toolName, 'request_special_compaction')
  assert.equal(req.callId, 'call-self-1', 'callId 透传（审批卡可挂到流式工具调用）')
  assert.match(req.reason, /重点保留接口签名与测试结论/, 'reason 带意图摘录')
  assert.equal(req.signal, controller.signal)
  assert.equal(h.engine.regionCalls.length, 1, '回合内压缩一次')
  assert.deepEqual(h.engine.regionCalls[0], { start: 2, end: 3 }, '保留最近 2 步')
  const guide = JSON.stringify(h.engine.summarizeCalls.at(-1).input.messages)
  assert.match(guide, /重点保留接口签名与测试结论/, '意图注入摘要')
  assert.ok(traceEvents(h.traceStart).some(e => e.ev === 'self-compact' && e.outcome === 'compacted'))
  assert.ok(traceEvents(h.traceStart).some(e => e.ev === 'self-compact-approval' && e.outcome === 'allowed-once' && e.via === 'service'))
  assert.equal(h.session.appends.length, 0, '审计由服务自写，插件不写')
  const sOk = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })
  assert.equal(sOk.json.guide.intentPending, false, '压缩成功后意图已清理（无残留）')
  const rendered = tool.output.render({}, value)
  assert.match(rendered[0].text, /已按你的保留意图完成本会话的特殊压缩/)
})

test('request_special_compaction：审批未批准（rejected/cancelled/unavailable）→ 原样回报，绝不压缩', async () => {
  for (const outcome of ['rejected', 'cancelled', 'unavailable']) {
    const approval = makeApprovalMock({ policy: 'ask', outcome })
    const h = selfHarness({ approval })
    const value = await selfToolOf(h).def.execute({ intent: 'x' }, { agent: h.agent, signal: new AbortController().signal })
    assert.equal(value.outcome, outcome, outcome + ' → 原样回报')
    assert.equal(h.engine.regionCalls.length, 0, outcome + ' → 不压缩')
    assert.equal(h.session.appends.length, 0, outcome + ' → 插件不写审计')
    const sRej = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })
    assert.equal(sRej.json.guide.intentPending, false, outcome + ' → 拒绝分支从未设置引导意图')
  }
  const rejectedHarness = selfHarness({ approval: makeApprovalMock({ outcome: 'rejected' }) })
  const rendered = selfToolOf(rejectedHarness).def.output.render({}, { outcome: 'rejected' })
  assert.match(rendered[0].text, /不要立即重试/, 'rejected 文案劝阻重试')
})

test('request_special_compaction：approval.request 抛错（回合未开等）→ error', async () => {
  const approval = makeApprovalMock({ policy: 'ask', requestThrows: new Error('outside an open turn') })
  const h = selfHarness({ approval })
  const value = await selfToolOf(h).def.execute({ intent: 'x' }, { agent: h.agent, signal: new AbortController().signal })
  assert.equal(value.outcome, 'error')
  assert.match(value.error, /outside an open turn/)
  assert.equal(h.engine.regionCalls.length, 0)
})

test('request_special_compaction：never 策略 + 开关关（默认）→ 服务确定性拒绝，和目前设计行为对应', async () => {
  const approval = makeApprovalMock({ overridePolicy: 'never' })
  const h = selfHarness({ approval })
  const value = await selfToolOf(h).def.execute({ intent: 'x' }, { agent: h.agent, signal: new AbortController().signal })
  assert.equal(value.outcome, 'rejected')
  assert.equal(approval.requests.length, 1, '仍走 approval.request（never 由服务内拒绝，审计服务自写）')
  assert.equal(h.engine.regionCalls.length, 0, '被拒不压缩')
})

test('request_special_compaction：never 策略 + 开关开 → 插件旁路自写审计对，直接压缩', async () => {
  const approval = makeApprovalMock({ overridePolicy: 'never' })
  const h = selfHarness({ approval, selfCompactNeverAutoApprove: true })
  const value = await selfToolOf(h).def.execute({ intent: '保留任务 2 的结论' }, {
    agent: h.agent, callId: 'call-self-2', signal: new AbortController().signal,
  })
  assert.equal(approval.requests.length, 0, '不碰审批服务')
  assert.equal(value.outcome, 'compacted')
  assert.equal(h.engine.regionCalls.length, 1)
  const appends = h.session.appends
  assert.equal(appends.length, 2, '插件自写审计对')
  assert.equal(appends[0].type, 'approval/asked')
  assert.equal(appends[0].data.toolName, 'request_special_compaction')
  assert.equal(appends[0].data.callId, 'call-self-2')
  assert.match(appends[0].data.reason, /保留任务 2 的结论/)
  assert.equal(appends[1].type, 'approval/decided')
  assert.equal(appends[1].data.id, appends[0].data.id, 'asked/decided 同 id 成对')
  assert.equal(appends[1].data.outcome, 'allowed-once')
  assert.ok(traceEvents(h.traceStart).some(e => e.ev === 'self-compact-approval' && e.via === 'plugin-bypass'))
})

test('request_special_compaction：never + 开关开 + 信号已中止 → decided cancelled，不压缩', async () => {
  const approval = makeApprovalMock({ overridePolicy: 'never' })
  const h = selfHarness({ approval, selfCompactNeverAutoApprove: true })
  const controller = new AbortController()
  controller.abort()
  const value = await selfToolOf(h).def.execute({ intent: 'x' }, { agent: h.agent, signal: controller.signal })
  assert.equal(value.outcome, 'cancelled')
  assert.equal(h.session.appends.length, 2)
  assert.equal(h.session.appends.at(-1).data.outcome, 'cancelled')
  assert.equal(h.engine.regionCalls.length, 0)
})

test('request_special_compaction：never + 开关开 + 审计 append 失败 → error（fail-closed），不压缩', async () => {
  const approval = makeApprovalMock({ overridePolicy: 'never' })
  const h = selfHarness({ approval, selfCompactNeverAutoApprove: true })
  h.session.append = () => { throw new Error('log commit failed') }
  const value = await selfToolOf(h).def.execute({ intent: 'x' }, { agent: h.agent, signal: new AbortController().signal })
  assert.equal(value.outcome, 'error')
  assert.match(value.error, /audit failed/)
  assert.equal(h.engine.regionCalls.length, 0, '审计不成对绝不放行')
  assert.ok(traceEvents(h.traceStart).some(e => e.ev === 'self-compact-audit-fail' && e.stage === 'asked'))
})

test('request_special_compaction：策略读不到 + 开关开 → 不旁路，回落 approval.request（fail-closed）', async () => {
  const approval = makeApprovalMock({ overrideThrows: true })
  approval.config = {} // 部署默认也读不到
  const h = selfHarness({ approval, selfCompactNeverAutoApprove: true })
  const value = await selfToolOf(h).def.execute({ intent: 'x' }, { agent: h.agent, signal: new AbortController().signal })
  assert.equal(approval.requests.length, 1, '策略不可读 → 交给服务裁决')
  assert.equal(h.session.appends.length, 0, '插件不旁路、不写审计')
  assert.equal(value.outcome, 'compacted', '服务路径批准后照常执行压缩')
  assert.equal(h.engine.regionCalls.length, 1)
})

test('request_special_compaction：调用时总开关已关 → error，不审批不压缩', async () => {
  const approval = makeApprovalMock()
  const h = selfHarness({ approval })
  h.config.guidedCompaction = cell(false)
  const value = await selfToolOf(h).def.execute({ intent: 'x' }, { agent: h.agent, signal: new AbortController().signal })
  assert.equal(value.outcome, 'error')
  assert.match(value.error, /未开启/)
  assert.equal(approval.requests.length, 0)
  assert.equal(h.engine.regionCalls.length, 0)
})

test('request_special_compaction：表面太短（区间失败）+ 已批准 → error 带 why，不压缩', async () => {
  const approval = makeApprovalMock({ outcome: 'allowed-once' })
  const shortSurface = [
    { seq: 1, type: 'system/message', data: { turn: 0, message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } } },
    { seq: 2, type: 'user/message', data: { turn: 1, message: { role: 'user', content: [{ type: 'text', text: 'task 1' }] } } },
    { seq: 3, type: 'assistant/message', data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'done 1' }], source: { provider: 'test-provider', model: 'test-model' } } } },
  ]
  const h = selfHarness({ approval, surfaceEvents: shortSurface })
  const value = await selfToolOf(h).def.execute({ intent: 'x' }, { agent: h.agent, signal: new AbortController().signal })
  assert.equal(value.outcome, 'error')
  assert.match(value.error, /no compactable history/, '如实回报区间失败原因')
  assert.equal(h.engine.regionCalls.length, 0)
  assert.ok(traceEvents(h.traceStart).some(e => e.ev === 'self-compact-fail' && typeof e.why === 'string'))
  const sFail = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })
  assert.equal(sFail.json.guide.intentPending, false, '区间失败后已注入的意图被清理（不污染后续压缩）')
})

test('state.json：guide.selfCompactNeverAutoApprove 随配置与总开关', async () => {
  const off = selfHarness({})
  const s1 = await callRoute(off, '/refuse-compaction/state.json', { query: `sessionId=${off.sid}&turn=1` })
  assert.equal(s1.json.guide.selfCompactNeverAutoApprove, false, '默认关')
  const on = selfHarness({ selfCompactNeverAutoApprove: true })
  const s2 = await callRoute(on, '/refuse-compaction/state.json', { query: `sessionId=${on.sid}&turn=1` })
  assert.equal(s2.json.guide.selfCompactNeverAutoApprove, true, '开启 → true')
  const gated = selfHarness({ guidedCompaction: false, selfCompactNeverAutoApprove: true })
  const s3 = await callRoute(gated, '/refuse-compaction/state.json', { query: `sessionId=${gated.sid}&turn=1` })
  assert.equal(s3.json.guide.selfCompactNeverAutoApprove, false, '总开关关闭 → false')
})

/* -------------------------------------------------------------------------- */
/* 19. 0.6.2：selfCompactTool 开关与工具描述的路由联动                          */
/* -------------------------------------------------------------------------- */

test('0.6.2 selfCompactTool：schema 默认开启且为活单元格；guidedCompaction 默认关', () => {
  const cfg = Config({})
  assert.equal(typeof cfg.selfCompactTool.get, 'function', 'selfCompactTool 是 volatile 活单元格')
  assert.equal(cfg.selfCompactTool.get(), true, '模型自主申请特殊压缩工具默认开启')
  assert.equal(cfg.guidedCompaction.get(), false, '压缩意图注入默认关闭')
})

test('0.6.2 selfCompactTool：默认开启才注册；关闭即撤销并拒绝旧定义；缺省视为开', async () => {
  const off = selfHarness({ approval: makeApprovalMock(), selfCompactTool: false })
  assert.equal(off.toolRegistrations.some(r => r.def.name === 'request_special_compaction'), false, '子开关关闭 → 不注册')
  const omitted = selfHarness({ approval: makeApprovalMock(), selfCompactTool: null })
  selfToolOf(omitted)
  const on = selfHarness({ approval: makeApprovalMock() })
  const record = selfToolOf(on)
  // 运行中关闭：下一次对账撤销；已持有旧定义再调用也明确返回已关闭。
  on.config.selfCompactTool = cell(false)
  on.listeners['agent/created']({ agent: on.agent })
  assert.equal(record.disposed, true, '关闭子开关后撤销注册')
  const value = await record.def.execute({ intent: 'x' }, { agent: on.agent, signal: new AbortController().signal })
  assert.equal(value.outcome, 'error')
  assert.match(value.error, /「压缩意图注入：模型自主申请特殊压缩工具」已关闭/)
  assert.equal(on.session.appends.length, 0, '不进入审批、不写审计')
  assert.equal(on.engine.regionCalls.length, 0, '不执行压缩')
})

test('0.6.2/0.6.4 selfCompactTool：工具描述按会话有效最终防线开关追加英文联动句（不再看 finalDefenseModels）', () => {
  const hint = 'When context headroom is low, prioritize completing the handoff first, then try calling this tool to steer the compaction direction.'
  const plain = selfToolOf(selfHarness({ approval: makeApprovalMock(), finalDefense: false })).def
  assert.equal(plain.description.includes(hint), false, '最终防线关闭（无配置）→ 不追加联动句')
  const on = selfToolOf(selfHarness({
    approval: makeApprovalMock(), finalDefense: true, finalDefenseModels: 'other/model',
  })).def
  assert.ok(on.description.includes(hint), '最终防线全局开启 → 追加联动句（finalDefenseModels 不再门控）')
  // 全局关 + 命中配置开 → 追加；全局开 + 命中配置关 → 不追加
  const profileOn = selfToolOf(selfHarness({
    approval: makeApprovalMock(), finalDefense: false,
    profiles: [{ name: 'def-on', models: 'test-provider/test-model', finalDefense: true }],
  })).def
  assert.ok(profileOn.description.includes(hint), '命中配置 finalDefense=true 覆盖全局关 → 追加')
  const profileOff = selfToolOf(selfHarness({
    approval: makeApprovalMock(), finalDefense: true, finalDefenseModels: 'test-provider/test-model',
    profiles: [{ name: 'def-off', models: 'test-provider/test-model', finalDefense: false }],
  })).def
  assert.equal(profileOff.description.includes(hint), false, '配置显式关压过全局开 → 不追加')
})

test('0.6.2/0.6.4 selfCompactTool：最终防线开关变化导致描述变化时撤销并重注册；配置覆盖固定的会话不随全局开关变化', () => {
  const hint = 'When context headroom is low, prioritize completing the handoff first, then try calling this tool to steer the compaction direction.'
  const h = selfHarness({ approval: makeApprovalMock(), finalDefense: false })
  const first = selfToolOf(h)
  assert.equal(first.def.description.includes(hint), false)
  const before = h.toolRegistrations.filter(r => r.def.name === 'request_special_compaction').length
  h.listeners['agent/created']({ agent: h.agent })
  assert.equal(h.toolRegistrations.filter(r => r.def.name === 'request_special_compaction').length, before, '描述未变化不重注册')
  assert.equal(first.disposed, false)
  h.config.finalDefense = cell(true)
  h.listeners['agent/created']({ agent: h.agent })
  assert.equal(first.disposed, true, '旧描述注册已撤销')
  const second = h.toolRegistrations.filter(r => r.def.name === 'request_special_compaction').at(-1)
  assert.notEqual(second, first, '按新描述重注册')
  assert.ok(second.def.description.includes(hint), '新描述含联动句')
  assert.ok(traceEvents(h.traceStart).some(e => e.ev === 'self-compact-tool-unregistered' && e.reason === 'description-changed'))
  assert.ok(traceEvents(h.traceStart).some(e => e.ev === 'self-compact-tool-registered' && e.reason === 'description-changed'))
  // 关闭全局开关 → 描述变回无联动句，同样触发重注册。
  h.config.finalDefense = cell(false)
  h.listeners['agent/created']({ agent: h.agent })
  assert.equal(second.disposed, true, '关闭后旧注册已撤销')
  const third = h.toolRegistrations.filter(r => r.def.name === 'request_special_compaction').at(-1)
  assert.notEqual(third, second)
  assert.equal(third.def.description.includes(hint), false, '关闭后又去掉联动句')
  // 配置覆盖固定的会话：命中配置 finalDefense=false 压过全局开 → 全局开关切换不改变其描述
  const pinned = selfHarness({
    approval: makeApprovalMock(), finalDefense: false,
    profiles: [{ name: 'def-off', models: 'test-provider/test-model', finalDefense: false }],
  })
  const pinnedTool = selfToolOf(pinned)
  const pinnedBefore = pinned.toolRegistrations.filter(r => r.def.name === 'request_special_compaction').length
  pinned.config.finalDefense = cell(true)
  pinned.listeners['agent/created']({ agent: pinned.agent })
  assert.equal(pinned.toolRegistrations.filter(r => r.def.name === 'request_special_compaction').length, pinnedBefore, '配置覆盖固定：全局开不改变描述/不重注册')
  assert.equal(pinnedTool.disposed, false)
  assert.equal(pinnedTool.def.description.includes(hint), false)
})

test('state.json：guide.selfCompactTool 随配置与总开关', async () => {
  const on = selfHarness({})
  const s1 = await callRoute(on, '/refuse-compaction/state.json', { query: `sessionId=${on.sid}&turn=1` })
  assert.equal(s1.json.guide.selfCompactTool, true, '默认开')
  const omitted = selfHarness({ selfCompactTool: null })
  const s2 = await callRoute(omitted, '/refuse-compaction/state.json', { query: `sessionId=${omitted.sid}&turn=1` })
  assert.equal(s2.json.guide.selfCompactTool, true, '缺省也视为开')
  const off = selfHarness({ selfCompactTool: false })
  const s3 = await callRoute(off, '/refuse-compaction/state.json', { query: `sessionId=${off.sid}&turn=1` })
  assert.equal(s3.json.guide.selfCompactTool, false, '子开关关闭 → false')
  const gated = selfHarness({ guidedCompaction: false })
  const s4 = await callRoute(gated, '/refuse-compaction/state.json', { query: `sessionId=${gated.sid}&turn=1` })
  assert.equal(s4.json.guide.selfCompactTool, false, '总开关关闭 → false')
})

/* -------------------------------------------------------------------------- */
/* 20. 0.6.1：特殊压缩中止、结构化原因、接管武装与观测口径                     */
/* -------------------------------------------------------------------------- */

test('0.6.1 特殊压缩：执行阶段被调用方取消 → aborted/cause/phase/compactionId + 持久状态 + 下一步提示 + 武装接管', async () => {
  const approval = makeApprovalMock({ policy: 'ask', outcome: 'allowed-once' })
  const engine = makeEngine()
  let startedResolve
  const started = new Promise((resolve) => { startedResolve = resolve })
  engine.compactRegion = async (start, end, agent, signal) => {
    agent.session.append('compaction/start', { compactionId: 'cmp-abort-1', turn: 1 })
    startedResolve()
    await new Promise((resolve, reject) => {
      if (signal.aborted) reject(new Error('Request was aborted'))
      else signal.addEventListener('abort', () => reject(new Error('Request was aborted')), { once: true })
    })
  }
  const h = selfHarness({
    approval, engine, tokens: 194811, contextWindow: 200000,
    overflowTakeover: true, tier: 'manual', contextAware: true,
  })
  const controller = new AbortController()
  const pending = selfToolOf(h).def.execute({ intent: '保留 0.6.1 设计与实测结论' }, {
    agent: h.agent, callId: 'call-abort-1', signal: controller.signal,
  })
  await started
  controller.abort('run_code settled')
  const value = await pending
  assert.equal(value.outcome, 'aborted')
  assert.equal(value.cause, 'caller-cancelled')
  assert.equal(value.phase, 'summarize')
  assert.equal(value.compactionId, 'cmp-abort-1')
  assert.equal(value.signalSource, 'exec.signal')
  assert.equal(value.signalReason, 'run_code settled')
  assert.equal(value.takeoverArmed, true)
  assert.equal(value.takeoverMarginTokens, 8192)
  assert.equal(value.takeoverThresholdTokens, 200000 - 8192)
  assert.ok(Number.isFinite(value.elapsedMs) && value.elapsedMs >= 0)
  assert.ok(Number.isFinite(value.approvalMs) && Number.isFinite(value.compactionMs))

  const events = traceEvents(h.traceStart)
  assert.ok(events.some(e => e.ev === 'self-compact-start' && e.signalSource === 'exec.signal'))
  const fail = events.find(e => e.ev === 'self-compact-fail')
  assert.equal(fail.outcome, 'aborted')
  assert.equal(fail.cause, 'caller-cancelled')
  assert.equal(fail.phase, 'summarize')
  assert.equal(fail.compactionId, 'cmp-abort-1')
  assert.ok(events.some(e => e.ev === 'takeover-armed' && e.usedTokens === 194811 && e.thresholdTokens === 191808))

  assert.equal(h.agent.injects.length, 1, '下一步注入恰好一次')
  const msg = h.agent.injects[0]
  assert.equal(msg.source.kind, 'refuse-compaction:self-compact-notice')
  const text = msg.content[0].text
  assert.match(text, /调用方取消/)
  assert.match(text, /审批已通过/)
  assert.match(text, /溢出接管已武装/)
  assert.match(text, /下一次压力检查会尝试接管/)
  assert.match(text, /仍取决于档位约束和可行性判定/)
  assert.doesNotMatch(text, /一定会/)
  assert.match(text, /本次特殊压缩没有提交/)
  assert.match(text, /不要仅凭此刻占用率仍高就判定/)

  const tool = h.toolRegistrations.find(r => r.def.name === 'context_headroom').def
  const hr = await tool.execute({}, { agent: h.agent, signal: new AbortController().signal })
  assert.equal(hr.compactionInFlight, false)
  assert.equal(hr.lastSelfCompactionOutcome, 'aborted')
  assert.equal(hr.lastSelfCompactionCause, 'caller-cancelled')
  assert.equal(hr.lastSelfCompactionPhase, 'summarize')
  assert.equal(hr.lastSelfCompactionCompactionId, 'cmp-abort-1')
  assert.equal(hr.takeoverEnabled, true)
  assert.equal(hr.takeoverArmed, true)
  assert.equal(hr.takeoverThresholdTokens, 191808)
  assert.equal(hr.takeoverMarginTokens, 8192)
  assert.equal(hr.takeoverReady, true)
  assert.ok(hr.sampledAt > 0)
  const rendered = tool.output.render({}, hr)[0].text
  assert.match(rendered, /最近一次特殊压缩：aborted/)
  assert.match(rendered, /溢出接管已武装/)
  assert.match(rendered, /触发门槛 totalTokens ≥ 191808/)
})

test('0.6.1 接管武装：下一次 pressure 检查用 8192 放宽门槛，并保留档位与可行性判定', async () => {
  const streamCalls = []
  const engine = makeEngine()
  const originalCompact = engine.compactRegion.bind(engine)
  let mode = 'abort'
  let startedResolve
  const started = new Promise((resolve) => { startedResolve = resolve })
  engine.compactRegion = async (start, end, agent, signal) => {
    if (mode === 'abort') {
      agent.session.append('compaction/start', { compactionId: 'cmp-arm-1', turn: 1 })
      startedResolve()
      await new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('Request was aborted')), { once: true })
      })
      return undefined
    }
    return originalCompact(start, end, agent, signal)
  }
  const h = selfHarness({
    approval: makeApprovalMock(), engine, tokens: 94000, contextWindow: 100000,
    overflowTakeover: true, tier: 'manual', tokensByNode: [100, 12000, 8000, 12000, 8000, 15000, 8000],
    llmStream: makeTakeoverStream(streamCalls),
  })
  const controller = new AbortController()
  const pending = selfToolOf(h).def.execute({ intent: 'x' }, { agent: h.agent, signal: controller.signal })
  await started
  controller.abort('run_code settled')
  const value = await pending
  assert.equal(value.outcome, 'aborted')
  assert.equal(value.takeoverArmed, true, '94000 + 8192 越过 100000，武装接管')
  assert.equal(h.agent.injects.length, 1)
  assert.match(h.agent.injects[0].content[0].text, /溢出接管已武装/)

  mode = 'normal'
  const result = await attemptPressure(h)
  assert.ok(result, '武装后下一个 pressure 检查触发接管')
  const events = traceEvents(h.traceStart)
  assert.ok(events.some(e => e.ev === 'takeover-arm-check' && e.preemptMargin === 8192 && e.totalTokens === 94000))
  const takeover = events.find(e => e.ev === 'overflow-takeover')
  assert.ok(takeover)
  assert.equal(takeover.why, 'pre-overflow')
  assert.equal(takeover.armed, true)
  assert.equal(takeover.preemptMargin, 8192)
  assert.equal(h.engine.ifNeededCalls.length, 0, '武装接管仍走接管路径，不回落原生')
})

test('0.6.1 接管武装：forbid 且未开启 spareOverflow 不武装，提示明确档位会拦截', async () => {
  const engine = makeEngine()
  let startedResolve
  const started = new Promise((resolve) => { startedResolve = resolve })
  engine.compactRegion = async (start, end, agent, signal) => {
    agent.session.append('compaction/start', { compactionId: 'cmp-forbid-1', turn: 1 })
    startedResolve()
    await new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('Request was aborted')), { once: true })
    })
  }
  const h = selfHarness({
    approval: makeApprovalMock(), engine, tokens: 194811, contextWindow: 200000,
    overflowTakeover: true, tier: 'forbid', spareOverflow: false,
  })
  const controller = new AbortController()
  const pending = selfToolOf(h).def.execute({ intent: 'x' }, { agent: h.agent, signal: controller.signal })
  await started
  controller.abort('run_code settled')
  const value = await pending
  assert.equal(value.outcome, 'aborted')
  assert.equal(value.takeoverArmed, undefined, '档位约束优先，不武装')
  assert.equal(h.agent.injects.length, 1)
  assert.match(h.agent.injects[0].content[0].text, /当前档位会拦截溢出接管/)
  assert.equal(traceEvents(h.traceStart).some(e => e.ev === 'takeover-armed'), false)
})

test('0.6.1 特殊压缩：in-flight 防重试，context_headroom 可见进行中状态', async () => {
  const approval = makeApprovalMock()
  let release
  const gate = new Promise((resolve) => { release = resolve })
  approval.request = async (req) => {
    approval.requests.push(req)
    await gate
    return 'rejected'
  }
  const h = selfHarness({ approval, contextAware: true })
  const tool = selfToolOf(h).def
  const first = tool.execute({ intent: 'first' }, { agent: h.agent, signal: new AbortController().signal })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(approval.requests.length, 1)
  const second = await tool.execute({ intent: 'second' }, { agent: h.agent, signal: new AbortController().signal })
  assert.equal(second.outcome, 'busy')
  assert.equal(second.cause, 'busy')
  assert.equal(approval.requests.length, 1, '进行中时不得再弹审批')
  const hrTool = h.toolRegistrations.find(r => r.def.name === 'context_headroom').def
  const hr = await hrTool.execute({}, { agent: h.agent, signal: new AbortController().signal })
  assert.equal(hr.compactionInFlight, true)
  assert.equal(hr.compactionInFlightKind, 'self-compaction')
  release()
  const firstValue = await first
  assert.equal(firstValue.outcome, 'rejected')
  assert.equal(h.agent.injects.length, 0, '正常拒绝不注入中止提示')
  const after = await hrTool.execute({}, { agent: h.agent, signal: new AbortController().signal })
  assert.equal(after.compactionInFlight, false)
  assert.equal(after.lastSelfCompactionOutcome, 'rejected')
  assert.equal(after.lastSelfCompactionPhase, 'approval')
})

test('0.6.1 特殊压缩：provider/上下文错误按错误码分类，未知错误不冒充 provider', async () => {
  const cases = [
    [Object.assign(new Error('input too large'), { code: 'COMPACTION_SUMMARY_TOO_LARGE' }), 'context-insufficient'],
    [Object.assign(new Error('context length exceeded'), { code: 'CONTEXT_WINDOW_EXCEEDED' }), 'context-insufficient'],
    [Object.assign(new Error('upstream 503'), { code: 'PROVIDER_ERROR', name: 'LlmError' }), 'provider-error'],
    [new Error('boom'), 'unknown'],
  ]
  for (const [err, cause] of cases) {
    const engine = makeEngine({ failRegion: err })
    const h = selfHarness({ approval: makeApprovalMock(), engine })
    const value = await selfToolOf(h).def.execute({ intent: 'x' }, { agent: h.agent, signal: new AbortController().signal })
    assert.equal(value.outcome, 'error')
    assert.equal(value.cause, cause)
    const fail = traceEvents(h.traceStart).find(e => e.ev === 'self-compact-fail')
    assert.equal(fail.cause, cause)
  }
})

test('0.6.1 特殊压缩：无 exec.signal 时自有超时标记 plugin-timeout，不误报调用方取消', async () => {
  const engine = makeEngine()
  engine.compactRegion = async () => {
    throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
  }
  const h = selfHarness({ approval: makeApprovalMock(), engine })
  const value = await selfToolOf(h).def.execute({ intent: 'x' }, { agent: h.agent })
  assert.equal(value.outcome, 'error')
  assert.equal(value.cause, 'plugin-timeout')
  assert.equal(value.phase, 'summarize')
  const fail = traceEvents(h.traceStart).find(e => e.ev === 'self-compact-fail')
  assert.equal(fail.cause, 'plugin-timeout')
})

test('0.6.1 读数口径：pre-overflow 退役旧提示条用新鲜快照并记录 sampledAt；postTokens 区分预检与实测', async () => {
  const streamCalls = []
  const surface = takeoverSurface()
  const nodeTokens = [100, 20000, 25000, 20000, 25000]
  const h = mockHarness({
    tier: 'manual', overflowTakeover: true, contextWindow: 100000,
    tokens: 94000, tokensByNode: nodeTokens, surfaceEvents: surface,
    llmStream: makeTakeoverStream(streamCalls),
  })
  await preStep(h, 1)
  assert.equal(await attemptPressure(h), null, '94000 未达到普通 4096 余量门槛 → manual 拦截')
  const ask = traceEvents(h.traceStart).find(e => e.ev === 'compaction-blocked' && e.why === 'manual-ask')
  assert.ok(ask)
  assert.ok(Math.abs(ask.occupancy - 0.94) < 1e-9)
  const nodeSeqs = surface.map(entry => entry.seq)
  h.ctx.tokenMeter.measure = () => ({
    totalTokens: 97000,
    nodes: nodeSeqs.map((seq, index) => ({ seq, tokens: nodeTokens[index], heuristicTokens: nodeTokens[index] })),
  })
  const result = await attemptPressure(h)
  assert.ok(result)
  const events = traceEvents(h.traceStart)
  const retired = events.find(e => e.ev === 'prompt-event-retired' && e.reason === 'pre-overflow-takeover')
  assert.ok(retired)
  assert.ok(Math.abs(retired.occupancy - 0.97) < 1e-9, '使用新鲜占用率，而不是旧的 0.94')
  assert.equal(retired.usedTokens, 97000)
  assert.equal(retired.contextWindow, 100000)
  assert.equal(retired.occupancySource, 'fresh-snapshot')
  assert.ok(retired.sampledAt > 0)
  const takeover = events.find(e => e.ev === 'overflow-takeover')
  assert.ok(takeover)
  assert.ok(Number.isFinite(takeover.postTokensEstimate))
  assert.equal(takeover.postTokensMeasured, 97000)
  assert.ok(takeover.postMeasuredAt > 0)
  assert.equal(takeover.postTokens, undefined, '旧的歧义字段不再写入 trace')
  assert.equal(takeover.armed, false)
})

/* -------------------------------------------------------------------------- */
/* 20. 0.6.3：多配置（profiles）/ 精确路由 / 冲突回退 / 子代理豁免               */
/* -------------------------------------------------------------------------- */

test('0.6.3 配置：subagentExempt 默认开启；profiles 默认空数组；guidedCompaction 默认关并声明改变压缩语义', () => {
  const cfg = Config({})
  assert.equal(typeof cfg.subagentExempt.get, 'function', 'subagentExempt 是 volatile 活单元格')
  assert.equal(cfg.subagentExempt.get(), true, '子代理豁免默认开启')
  assert.equal(typeof cfg.profiles.get, 'function', 'profiles 是 volatile 活单元格')
  assert.deepEqual(cfg.profiles.get(), [], 'profiles 默认空数组')
  assert.equal(cfg.guidedCompaction.get(), false, '压缩意图注入默认关闭')
  const guidedDesc = String(Config.dict?.guidedCompaction?.meta?.description ?? '')
  assert.match(guidedDesc, /不再等于 DSH 原生/, 'schema 描述声明开启会改变压缩语义')
  assert.match(guidedDesc, /默认关闭/)
  const profilesDesc = String(Config.dict?.profiles?.meta?.description ?? '')
  assert.match(profilesDesc, /精确/)
  // 助手判定（缺省语义）
  assert.equal(guidedCompactionOn({}), false, 'guidedCompactionOn 缺省视为关')
  assert.equal(guidedCompactionOn({ guidedCompaction: cell(true) }), true)
  assert.equal(subagentExemptOn({}), true, 'subagentExemptOn 缺省视为开')
  assert.equal(subagentExemptOn({ subagentExempt: cell(false) }), false)
  // schema 未填字段不写入（未填=跟随全局）
  const withProfile = Config({ profiles: [{ name: 'p', models: 'Provider/Model', tier: 'forbid' }] })
  const raw = withProfile.profiles.get()
  assert.equal(raw.length, 1)
  assert.equal(raw[0].tier, 'forbid')
  assert.equal(Object.prototype.hasOwnProperty.call(raw[0], 'guidedCompaction'), false, '未填字段不落默认值')
  assert.throws(() => Config({ profiles: [{ name: '   ', models: 'p/m' }] }), /name/, 'name 必填非空（纯空白被 schema 拒绝）')
})

test('0.6.3 parseProfiles / matchProfiles：精确大小写不敏感整串、models 空永不命中、多命中冲突', () => {
  const raw = [
    { name: ' A ', models: 'Provider/Model-X, other/one  provider/model-y', tier: 'forbid', spareOverflow: false, promptBar: true, guidedKeepRounds: 3, ignored: 'x' },
    { name: '', models: 'provider/model-x' },
    { name: 'Empty', models: '' },
  ]
  const profiles = parseProfiles(raw)
  assert.equal(profiles.length, 2, '空 name 被跳过')
  assert.equal(profiles[0].name, 'A')
  assert.deepEqual(profiles[0].models, ['provider/model-x', 'other/one', 'provider/model-y'])
  assert.deepEqual(profiles[0].settings, { tier: 'forbid', spareOverflow: false, promptBar: true, guidedKeepRounds: 3 })
  assert.deepEqual(parseProfiles(profiles), profiles, 'parseProfiles 幂等（已解析快照可再传入）')
  assert.deepEqual(parseProfiles(cell(raw)), profiles, 'volatile 单元格可解包')
  assert.equal(parseProfiles(undefined).length, 0)
  // 精确整串、大小写不敏感
  assert.deepEqual(matchProfiles(profiles, 'PROVIDER', 'model-x').hits.map(h => h.name), ['A'])
  assert.equal(matchProfiles(profiles, 'PROVIDER', 'model').hits.length, 0, '不做子串匹配')
  assert.equal(matchProfiles(profiles, 'provider/model', 'x').hits.length, 0, '不做跨段子串匹配')
  assert.equal(matchProfiles(profiles, '', 'model-x').hits.length, 0, '空 provider 不命中')
  assert.equal(matchProfiles(profiles, 'provider', '').hits.length, 0, '空 model 不命中')
  assert.equal(matchProfiles(profiles, 'provider', 'model-x').conflict, false)
  // models 留空永不命中
  assert.equal(matchProfiles(profiles, 'anything', 'at-all').hits.length, 0)
  // 多命中即冲突
  const conflict = matchProfiles([
    { name: 'one', models: 'p/m', tier: 'forbid' },
    { name: 'two', models: 'P/M', tier: 'manual' },
  ], 'p', 'm')
  assert.equal(conflict.hits.length, 2)
  assert.equal(conflict.conflict, true)
  // 同一条配置里重复令牌不会自造冲突
  const dedup = matchProfiles([{ name: 'solo', models: 'p/m p/m' }], 'p', 'm')
  assert.equal(dedup.hits.length, 1)
  assert.equal(dedup.conflict, false)
})

test('0.6.5 matchProfiles：三档令牌（* 通配 / provider 前缀 / provider/model 精确）与特异性排序', () => {
  const raw = [
    { name: 'wild', models: '*' },
    { name: 'prov', models: 'provider' },
    { name: 'exact', models: 'provider/model-x' },
    { name: 'other', models: 'other/one' },
  ]
  const profiles = parseProfiles(raw)
  // 精确优先于前缀与通配
  const e = matchProfiles(profiles, 'provider', 'model-x')
  assert.deepEqual(e.hits.map(h => h.name), ['exact'], '精确命中取最高优先')
  assert.equal(e.conflict, false)
  // 同 provider 下其它模型命中前缀
  const f = matchProfiles(profiles, 'PROVIDER', 'model-y')
  assert.deepEqual(f.hits.map(h => h.name), ['prov'], 'provider 前缀命中该 provider 全部模型')
  // 无更精确令牌的路由命中通配
  const w = matchProfiles(profiles, 'anything', 'at-all')
  assert.deepEqual(w.hits.map(h => h.name), ['wild'], '* 匹配任意路由')
  // 前缀优先于通配
  const p2 = matchProfiles(profiles, 'other', 'one')
  assert.deepEqual(p2.hits.map(h => h.name), ['other'], '精确 > 前缀 > 通配')
  // 同特异性跨配置并列仍是冲突
  const tie = matchProfiles([
    { name: 'wild-a', models: '*' },
    { name: 'wild-b', models: '*' },
  ], 'p', 'm')
  assert.equal(tie.hits.length, 2)
  assert.equal(tie.conflict, true)
  // 同一配置内通配与更精确令牌并存不自造冲突
  const mixed = matchProfiles([{ name: 'both', models: '* provider p/m' }], 'p', 'm')
  assert.equal(mixed.hits.length, 1)
  assert.equal(mixed.conflict, false)
  // 残缺路由永不命中（即便有 *）
  assert.equal(matchProfiles(profiles, '', 'model-x').hits.length, 0)
  assert.equal(matchProfiles(profiles, 'provider', '').hits.length, 0)
  // models 留空永不命中（通配也救不了）
  assert.equal(matchProfiles([{ name: 'empty', models: '' }], 'p', 'm').hits.length, 0)
})

test('0.6.3 state：resolveProfileForSession 命中/冲突/未命中 + eff 助手 profile 优先未填跟随全局', () => {
  const single = { name: 'solo', models: 'p/m', tier: 'forbid', guidedCompaction: true, guidedKeepRounds: 5 }
  const state1 = {}
  const r1 = resolveProfileForSession(state1, [single], 'P', 'M')
  assert.equal(r1.conflict, false)
  assert.equal(state1.profile.name, 'solo')
  assert.deepEqual(state1.profile.models, ['p/m'])
  assert.deepEqual(state1.profile.settings, { tier: 'forbid', guidedCompaction: true, guidedKeepRounds: 5 })
  assert.equal(state1.profileConflict, false)
  assert.ok(Number.isFinite(state1.profileResolvedAt))
  const state2 = {}
  const r2 = resolveProfileForSession(state2, [single, { name: 'other', models: 'p/m' }], 'p', 'm')
  assert.equal(r2.conflict, true)
  assert.equal(state2.profile, null)
  assert.equal(state2.profileConflict, true)
  assert.ok(Number.isFinite(state2.profileResolvedAt))
  const state3 = {}
  const r3 = resolveProfileForSession(state3, [single], 'p', 'other')
  assert.equal(r3.conflict, false)
  assert.equal(state3.profile, null)
  assert.equal(state3.profileConflict, false)
  assert.ok(Number.isFinite(state3.profileResolvedAt))
  // 会话有效配置助手：profile 已填优先，未填跟随全局 readValue
  const config = makeConfig({ tier: 'manual', spareOverflow: false, guidedCompaction: false, guidedKeepRounds: 2 })
  assert.equal(effTierOf(state1, config), 'forbid')
  assert.equal(effTierOf(state3, config), 'manual')
  assert.equal(effBoolOf(state1, config, 'guidedCompaction'), true)
  assert.equal(effBoolOf(state1, config, 'spareOverflow'), false)
  assert.equal(effBoolOf(state3, config, 'guidedCompaction'), false)
  assert.equal(effNumberOf(state1, config, 'guidedKeepRounds'), 5)
  assert.equal(effNumberOf(state3, config, 'guidedKeepRounds'), 2)
})

test('0.6.3 profiles：主会话 pre-step 解析唯一命中并只覆盖已填字段（档位/guided/guidedKeepRounds/promptBar/state.json）', async () => {
  const profiles = [{
    name: 'main-forbid', models: 'test-provider/test-model', tier: 'forbid', promptBar: false,
    guidedCompaction: true, guidedKeepRounds: 2, spareOverflow: true, overflowTakeover: true,
  }]
  const h = mockHarness({
    tier: 'manual', tokens: 95000, surfaceEvents: twoTurnSurface(), profiles,
    guidedCompaction: false, guidedKeepRounds: 1, promptBar: true, overflowTakeover: false,
  })
  const state = sessionStates.get(h.sid)
  assert.equal(state.profile?.name, 'main-forbid')
  assert.equal(state.profileConflict, false)
  const resolved = traceEvents(h.traceStart).find(e => e.ev === 'profile-resolved' && e.sessionId === h.sid)
  assert.ok(resolved)
  assert.equal(resolved.name, 'main-forbid')
  assert.equal(resolved.via, 'pre-step')
  const before = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })
  assert.equal(before.json.profile, 'main-forbid')
  assert.equal(before.json.profileConflict, false)
  assert.equal(before.json.subagentExempt, true, 'state.json 顶层暴露子代理豁免')
  assert.equal(Array.isArray(before.json.profiles), true)
  assert.deepEqual(before.json.profiles, parseProfiles(profiles), 'state.json 顶层暴露 normalized profiles')
  assert.equal(before.json.promptBar, false, 'promptBar 读 profile 覆盖')
  assert.equal(before.json.guide.enabled, true, 'guidedCompaction 读 profile 覆盖')
  assert.equal(before.json.guide.subagentCompactTool, true, '未填子项跟随全局默认开')
  assert.equal(before.json.overflowTakeover.enabled, true, 'overflowTakeover 读 profile 覆盖')
  assert.equal(before.json.tier, 'forbid', '仪表档位读 profile 覆盖')
  assert.equal(before.json.globalTier, 'manual', 'globalTier 仍是全局值')
  await preStep(h, 1)
  assert.equal(await attemptPressure(h), null)
  assert.ok(traceEvents(h.traceStart).some(e => e.ev === 'compaction-blocked' && e.sessionId === h.sid && e.why === 'forbid'), 'profile 档位 forbid 生效')
  const input = twoTurnInput()
  await h.engine.summarize(input, h.agent, new AbortController().signal)
  assert.notEqual(h.engine.summarizeCalls[0].input, input, 'profile guidedCompaction 开启 → 摘要注入')
  const guide = JSON.stringify(h.engine.summarizeCalls[0].input.messages)
  assert.match(guide, /COMPACTION GUIDANCE/)
  assert.match(guide, /latest request/)
  const injected = traceEvents(h.traceStart).find(e => e.ev === 'guide-summary-inject' && e.sessionId === h.sid)
  assert.equal(injected?.rounds, 2, 'guidedKeepRounds 读 profile 覆盖（2 轮）')
})

test('0.6.3 profiles：无命中回退全局；多命中冲突回退原生（decide 放行/摘要不注入/不接管），trace 与 state.json 可见', async () => {
  // 无命中 → 回退全局
  const miss = mockHarness({
    tier: 'manual', tokens: 95000, surfaceEvents: twoTurnSurface(), guidedCompaction: true,
    profiles: [{ name: 'other', models: 'other/model', tier: 'forbid', guidedCompaction: false }],
  })
  assert.equal(sessionStates.get(miss.sid).profile, null)
  assert.equal(sessionStates.get(miss.sid).profileConflict, false)
  assert.equal(traceEvents(miss.traceStart).some(e => e.ev === 'profile-resolved' && e.sessionId === miss.sid), false)
  const missState = await callRoute(miss, '/refuse-compaction/state.json', { query: `sessionId=${miss.sid}&turn=1` })
  assert.equal(missState.json.profile, null)
  assert.equal(missState.json.profileConflict, false)
  await preStep(miss, 1)
  assert.equal(await attemptPressure(miss), null)
  assert.ok(traceEvents(miss.traceStart).some(e => e.ev === 'compaction-blocked' && e.sessionId === miss.sid && e.why === 'manual-ask'), '无命中回退全局 manual 档')
  const missInput = twoTurnInput()
  await miss.engine.summarize(missInput, miss.agent, new AbortController().signal)
  assert.match(JSON.stringify(miss.engine.summarizeCalls[0].input.messages), /COMPACTION GUIDANCE/, '无命中回退全局 guided')
  // 多命中 → 冲突回退原生
  const conflictProfiles = [
    { name: 'alpha', models: 'test-provider/test-model', tier: 'forbid' },
    { name: 'beta', models: 'TEST-PROVIDER/TEST-MODEL', tier: 'manual' },
  ]
  const h = mockHarness({
    tier: 'forbid', tokens: 99000, surfaceEvents: twoTurnSurface(), guidedCompaction: true,
    overflowTakeover: true, spareOverflow: false, profiles: conflictProfiles,
  })
  const state = sessionStates.get(h.sid)
  assert.equal(state.profile, null)
  assert.equal(state.profileConflict, true)
  const conflictEv = traceEvents(h.traceStart).find(e => e.ev === 'profile-conflict' && e.sessionId === h.sid)
  assert.ok(conflictEv)
  assert.deepEqual(conflictEv.names, ['alpha', 'beta'])
  const st = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })
  assert.equal(st.json.profile, null)
  assert.equal(st.json.profileConflict, true)
  await preStep(h, 1)
  // decide 直接放行：原生压缩被调用、无拦截/接管/提示条事件
  const beforePressure = h.engine.pressureCalls.length
  await attemptPressure(h)
  assert.equal(h.engine.pressureCalls.length, beforePressure + 1, '冲突会话压力检查直接走原生')
  await attemptOverflow(h)
  const evs = traceEvents(h.traceStart).filter(e => e.sessionId === h.sid)
  assert.equal(evs.some(e => e.ev === 'compaction-blocked'), false, '冲突会话不记录拦截事件')
  assert.equal(evs.some(e => e.ev === 'overflow-takeover'), false, '冲突会话不走溢出接管')
  // 摘要不注入 guided
  const input = twoTurnInput()
  await h.engine.summarize(input, h.agent, new AbortController().signal)
  assert.equal(h.engine.summarizeCalls[0].input, input, '冲突会话摘要原样委托原生')
  assert.equal(traceEvents(h.traceStart).some(e => e.ev === 'guide-summary-inject' && e.sessionId === h.sid), false)
  // /compact-sp 同样停用
  const res = await compactSpOf(h).handler({ agent: h.agent, signal: new AbortController().signal, rawInput: '保留' })
  assert.equal(res.kind, 'error')
  assert.match(res.text, /冲突/)
  // 冲突期间工具不注册（压缩控制全部停用）
  const conflictSub = subagentHarness({ guidedCompaction: true, profiles: conflictProfiles })
  assert.equal(conflictSub.toolRegistrations.some(r => r.def.name === 'compact_subagent'), false, '冲突父会话不注册 compact_subagent')
})

test('0.6.3 profiles：会话内不重解析（配置改动只影响新对话/重载）；挂载时对已知会话重解析', async () => {
  const h1 = mockHarness({ profiles: [{ name: 'first', models: 'test-provider/test-model', tier: 'off' }] })
  assert.equal(sessionStates.get(h1.sid).profile?.name, 'first')
  const resolvedAt = sessionStates.get(h1.sid).profileResolvedAt
  // 运行中改 profiles：同一会话的 pre-step 不重解析
  h1.config.profiles = cell([{ name: 'second', models: 'test-provider/test-model', tier: 'forbid' }])
  await preStep(h1, 1)
  assert.equal(sessionStates.get(h1.sid).profile?.name, 'first', '会话内不重解析')
  assert.equal(sessionStates.get(h1.sid).profileResolvedAt, resolvedAt)
  assert.equal(traceEvents(h1.traceStart).some(e => e.ev === 'profile-resolved' && e.name === 'second'), false)
  // 新对话按新配置解析
  const h2 = mockHarness({ profiles: [{ name: 'second', models: 'test-provider/test-model', tier: 'forbid' }] })
  assert.equal(sessionStates.get(h2.sid).profile?.name, 'second')
  // 插件挂载（热重载/重启）对已知会话重解析：h2 的 apply 挂载会重解析 sessionAgents 里的 h1 会话
  const mountResolved = traceEvents(h2.traceStart).find(e => e.ev === 'profile-resolved' && e.sessionId === h1.sid)
  assert.ok(mountResolved, '挂载重解析已知会话')
  assert.equal(mountResolved.name, 'second')
  assert.equal(mountResolved.via, 'mount')
  assert.equal(sessionStates.get(h1.sid).profile?.name, 'second', '挂载后旧会话快照按当前配置重解析')
})

test('0.6.3 profiles：agent/created 路由未就绪时不落空结果，首个 pre-step 兜底解析', async () => {
  const h = mockHarness({ profiles: [], guidedCompaction: false })
  h.config.profiles = cell([{ name: 'late', models: 'test-provider/test-model', tier: 'forbid' }])
  sessionCounter += 1
  const sid = `fallback-${sessionCounter}`
  let routeReady = false
  const eventLog = new Map()
  const session = {
    id: sid,
    header: { id: sid },
    seq: 0,
    requestHeader: () => (routeReady ? { config: { provider: 'test-provider', model: 'test-model' } } : {}),
    requestContext: () => ({ provider: 'test-provider', model: 'test-model', contextWindow: 100000 }),
    append() { return [] },
    surface: { nodes: [], replaceGeneration: 0, contentGeneration: 1 },
    eventAt: (seq) => eventLog.get(seq),
    toolHistory: () => undefined,
  }
  const agent = {
    session,
    inbox: { nextTurn: [], nextStep: [] },
    options: {},
    model: { current: () => { if (!routeReady) throw new Error('route not ready'); return { provider: 'test-provider', model: 'test-model' } } },
    status: 'idle',
    steers: [],
    injects: [],
    followups: [],
    steer(message) { agent.steers.push(message) },
    inject(message) { agent.injects.push(message) },
    followup(message) { agent.followups.push(message) },
    ctx: { tools: { register() { return () => {} } } },
  }
  h.listeners['agent/created']({ agent })
  assert.equal(sessionStates.get(sid).profileResolvedAt, undefined, '路由未就绪：不把空路由当成已解析')
  assert.equal(traceEvents(h.traceStart).some(e => e.ev === 'profile-resolved' && e.sessionId === sid), false)
  routeReady = true
  await h.listeners['agent/pre-step'](
    { agent, messages: [], turn: 0, step: 0, signal: new AbortController().signal },
    () => ({ kind: 'enter' }),
  )
  assert.equal(sessionStates.get(sid).profile?.name, 'late', '首个可解析 pre-step 兜底命中')
  const ev = traceEvents(h.traceStart).find(e => e.ev === 'profile-resolved' && e.sessionId === sid)
  assert.ok(ev)
  assert.equal(ev.via, 'pre-step')
})

test('0.6.3 子代理豁免（默认开）：子代理 decide 放行/摘要不注入 guided/无拦截事件；父侧 compact_subagent 仍注入意图；subagent/end 后登记行仍命中', async () => {
  const h = subagentHarness({
    tier: 'forbid', tokens: 95000, childTokens: 95000,
    guidedCompaction: true, childSurfaceEvents: childThreeTurnSurface(), childStatus: 'running',
  })
  await preStep(h, 1)
  assert.equal(sessionStates.get(h.childSid)?.profile ?? undefined, undefined, '豁免开时子代理不参与 profiles 解析')
  assert.equal(isSubagentSession(h.childSid), true)
  assert.ok(traceEvents(h.traceStart).some(e => e.ev === 'subagent-exempt' && e.sessionId === h.childSid), 'trace 记录 subagent-exempt')
  assert.equal(traceEvents(h.traceStart).some(e => e.ev === 'profile-resolved' && e.sessionId === h.childSid), false)
  // 子代理自动压力压缩：直接放行到原生，不拦截
  const beforePressure = h.engine.pressureCalls.length
  await h.engine.compactIfNeeded(h.child, 'pressure', new AbortController().signal)
  assert.equal(h.engine.pressureCalls.length, beforePressure + 1, '豁免开：子代理压力压缩直接走原生')
  assert.equal(traceEvents(h.traceStart).find(e => e.ev === 'compaction-blocked' && e.sessionId === h.childSid), undefined, '豁免开：子代理无拦截事件/提示条残留')
  // 子代理摘要：不注入 guided（即便全局 guidedCompaction 开）
  const plain = { messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'child history' }] }] }
  await h.engine.summarize(plain, h.child, new AbortController().signal)
  assert.equal(h.engine.summarizeCalls[0].input, plain, '豁免开：子代理摘要原样委托原生')
  assert.equal(traceEvents(h.traceStart).some(e => e.ev === 'guide-summary-inject' && e.sessionId === h.childSid), false)
  // 父侧 compact_subagent 不受影响：仍注册且意图注入摘要
  const tool = toolOf(h)
  h.child.status = 'idle'
  const compressed = await tool.def.execute({ agent: 'worker', intent: '保留子代理关键结论' }, { agent: h.agent, signal: new AbortController().signal })
  assert.equal(compressed.outcome, 'compacted')
  const lastSummary = h.engine.summarizeCalls.at(-1)
  assert.match(JSON.stringify(lastSummary.input.messages), /保留子代理关键结论/, '父侧 compact_subagent 意图仍注入子代理摘要')
  assert.ok(traceEvents(h.traceStart).some(e => e.ev === 'guide-summary-inject' && e.sessionId === h.childSid), '父侧意图注入有 trace')
  // subagent/end 后登记行保留（status idle）→ 仍命中子代理会话
  await h.listeners['subagent/end']({ id: h.childSid, parentSessionId: h.sid, provider: 'spawn', local: true, stopReason: 'completed' })
  assert.equal(isSubagentSession(h.childSid), true, 'subagent/end 后登记行保留，仍命中')
  assert.equal(subagentRegistry.get(h.childSid)?.status, 'idle')
  // 读数上报不受豁免影响：父代理收到子代理读数消息
  assert.ok(h.agent.injects.some(m => /Subagent worker finished a turn/.test(m.content?.[0]?.text ?? '')), '子代理读数上报仍投给父代理')
})

test('0.6.3 子代理豁免关闭：子代理按档位被拦截、摘要按有效配置注入；不记录 subagent-exempt', async () => {
  const h = subagentHarness({ tier: 'forbid', tokens: 95000, childTokens: 95000, guidedCompaction: true, subagentExempt: false })
  await preStep(h, 1)
  assert.equal(traceEvents(h.traceStart).some(e => e.ev === 'subagent-exempt' && e.sessionId === h.childSid), false)
  const beforePressure = h.engine.pressureCalls.length
  const blocked = await h.engine.compactIfNeeded(h.child, 'pressure', new AbortController().signal)
  assert.equal(blocked, null)
  assert.equal(h.engine.pressureCalls.length, beforePressure, '豁免关：子代理压力压缩被档位拦截')
  assert.ok(traceEvents(h.traceStart).some(e => e.ev === 'compaction-blocked' && e.sessionId === h.childSid && e.why === 'forbid'))
  const input = { messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'child history' }] }] }
  await h.engine.summarize(input, h.child, new AbortController().signal)
  assert.notEqual(h.engine.summarizeCalls[0].input, input, '豁免关：子代理摘要按 guidedCompaction 注入')
  assert.match(JSON.stringify(h.engine.summarizeCalls[0].input.messages), /COMPACTION GUIDANCE/)
})

test('0.6.3 子代理 profiles：豁免关时每次 subagent/start 按自身路由解析并生效；豁免开时不参与；冲突回退原生', async () => {
  const h = subagentHarness({
    tier: 'manual', childTokens: 95000, guidedCompaction: false, subagentExempt: false,
    profiles: [{
      name: 'sub-forbid', models: 'TEST-PROVIDER/TEST-MODEL', tier: 'forbid', overflowTakeover: true, spareOverflow: false,
      guidedCompaction: true, guidedKeepRounds: 2,
    }],
  })
  const childState = sessionStates.get(h.childSid)
  assert.equal(childState.profile?.name, 'sub-forbid')
  assert.deepEqual(childState.profile.models, ['test-provider/test-model'])
  const resolved = traceEvents(h.traceStart).find(e => e.ev === 'profile-resolved' && e.sessionId === h.childSid)
  assert.ok(resolved)
  assert.equal(resolved.via, 'subagent-start')
  // 子代理档位/guided 读 profile 覆盖
  await preStep(h, 1)
  assert.equal(await h.engine.compactIfNeeded(h.child, 'pressure', new AbortController().signal), null)
  assert.ok(traceEvents(h.traceStart).some(e => e.ev === 'compaction-blocked' && e.sessionId === h.childSid && e.why === 'forbid'))
  const input = { messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'child history' }] }] }
  await h.engine.summarize(input, h.child, new AbortController().signal)
  assert.match(JSON.stringify(h.engine.summarizeCalls[0].input.messages), /COMPACTION GUIDANCE/, 'profile guidedCompaction 覆盖全局关')
  // 每次运行重新解析：改 profiles 后新的 subagent/start 按新配置解析
  h.config.profiles = cell([{ name: 'sub-next', models: 'test-provider/test-model', tier: 'off' }])
  await h.listeners['subagent/start']({ id: h.childSid, parentSessionId: h.sid, provider: 'spawn', local: true })
  assert.equal(sessionStates.get(h.childSid).profile?.name, 'sub-next', '每次子代理运行重新解析')
  // 豁免开：subagent/start 不参与 profiles，只记 subagent-exempt
  const on = subagentHarness({
    tier: 'forbid', childTokens: 95000, guidedCompaction: false, subagentExempt: true,
    profiles: [{ name: 'never-applied', models: 'test-provider/test-model', tier: 'forbid' }],
  })
  assert.equal(sessionStates.get(on.childSid)?.profile ?? undefined, undefined)
  assert.equal(traceEvents(on.traceStart).some(e => e.ev === 'profile-resolved' && e.sessionId === on.childSid), false)
  assert.ok(traceEvents(on.traceStart).some(e => e.ev === 'subagent-exempt' && e.sessionId === on.childSid))
  // 冲突：子代理 profileConflict → decide 放行、摘要不注入
  const conflict = subagentHarness({
    tier: 'forbid', childTokens: 95000, guidedCompaction: true, subagentExempt: false,
    profiles: [
      { name: 'c-one', models: 'test-provider/test-model', tier: 'forbid' },
      { name: 'c-two', models: 'test-provider/test-model', tier: 'manual' },
    ],
  })
  assert.equal(sessionStates.get(conflict.childSid).profileConflict, true)
  assert.ok(traceEvents(conflict.traceStart).some(e => e.ev === 'profile-conflict' && e.sessionId === conflict.childSid && e.names.includes('c-one')))
  const cInput = { messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'child history' }] }] }
  await conflict.engine.summarize(cInput, conflict.child, new AbortController().signal)
  assert.equal(conflict.engine.summarizeCalls[0].input, cInput, '冲突子代理摘要不注入')
  const before = conflict.engine.pressureCalls.length
  await preStep(conflict, 1)
  await conflict.engine.compactIfNeeded(conflict.child, 'pressure', new AbortController().signal)
  assert.equal(conflict.engine.pressureCalls.length, before + 1, '冲突子代理决定放行原生')
  // 豁免重新开启：下一次 subagent/start 清掉旧冲突快照（不参与 profiles，也不压住父侧意图）
  conflict.config.subagentExempt = cell(true)
  await conflict.listeners['subagent/start']({ id: conflict.childSid, parentSessionId: conflict.sid, provider: 'spawn', local: true })
  assert.equal(sessionStates.get(conflict.childSid).profile, null, '豁免开清掉旧 profile 快照')
  assert.equal(sessionStates.get(conflict.childSid).profileConflict, false, '豁免开清掉旧冲突')
  assert.ok(traceEvents(conflict.traceStart).some(e => e.ev === 'subagent-exempt' && e.sessionId === conflict.childSid))
})

test('0.6.3 profiles 覆盖工具门控与 state.json：self 工具/never 旁路/compact_subagent/promptBar//compact-sp 文案', async () => {
  // 全局 guided 关 + profile 开：self 工具注册；never 策略下按 profile selfCompactNeverAutoApprove 旁路审批
  const approval = makeApprovalMock({ policy: 'never' })
  const h = selfHarness({
    guidedCompaction: false,
    profiles: [{
      name: 'main-self', models: 'test-provider/test-model', guidedCompaction: true,
      selfCompactNeverAutoApprove: true, selfCompactTool: true, promptBar: false,
      tier: 'manual', overflowTakeover: true, spareOverflow: false,
    }],
    approval,
  })
  const record = selfToolOf(h)
  const value = await record.def.execute({ intent: '重点保留 profile 配置' }, { agent: h.agent, signal: new AbortController().signal })
  assert.equal(value.outcome, 'compacted')
  assert.equal(approval.requests.length, 0, 'profile selfCompactNeverAutoApprove 开启 → never 策略走插件旁路')
  assert.ok(h.session.appends.some(e => e.type === 'approval/asked'))
  assert.ok(h.session.appends.some(e => e.type === 'approval/decided'))
  const st = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })
  assert.equal(st.json.promptBar, false, 'state.json promptBar 读 profile')
  assert.equal(st.json.guide.enabled, true)
  assert.equal(st.json.guide.selfCompactNeverAutoApprove, true)
  assert.equal(st.json.profile, 'main-self')
  // profile selfCompactTool=false 覆盖全局 true → 不注册
  const off = selfHarness({
    guidedCompaction: true,
    profiles: [{ name: 'no-self', models: 'test-provider/test-model', selfCompactTool: false }],
    approval: makeApprovalMock(),
  })
  assert.equal(off.toolRegistrations.some(r => r.def.name === 'request_special_compaction'), false, 'profile selfCompactTool=false 不注册')
  // /compact-sp 门控读会话有效 guided（全局关、profile 开），文案里的轮数读 profile guidedKeepRounds
  const cmdH = mockHarness({
    tier: 'manual', guidedCompaction: false, guidedKeepRounds: 1, surfaceEvents: twoTurnSurface(),
    profiles: [{ name: 'cmd', models: 'test-provider/test-model', guidedCompaction: true, guidedKeepRounds: 3 }],
  })
  const cmd = await compactSpOf(cmdH).handler({ agent: cmdH.agent, signal: new AbortController().signal, rawInput: '保留命令意图' })
  assert.equal(cmd.kind, 'success')
  assert.match(cmd.text, /3 轮参考/, '/compact-sp 文案读 profile guidedKeepRounds')
  assert.equal(cmdH.engine.nowCalls.length, 1)
  // compact_subagent 注册门控读父会话有效值：全局 guided 关 + profile 开
  const subOn = subagentHarness({
    guidedCompaction: false, profiles: [{ name: 'parent-guided', models: 'test-provider/test-model', guidedCompaction: true }],
  })
  assert.ok(subOn.toolRegistrations.some(r => r.def.name === 'compact_subagent'), 'profile guidedCompaction=true 才注册')
  const subOff = subagentHarness({
    guidedCompaction: true, profiles: [{ name: 'parent-tool-off', models: 'test-provider/test-model', subagentCompactTool: false }],
  })
  assert.equal(subOff.toolRegistrations.some(r => r.def.name === 'compact_subagent'), false, 'profile subagentCompactTool=false 不注册')
})

test('0.6.3/0.6.4 profiles 覆盖上下文感知仪表读数（档位/溢出接管/spareOverflow），contextAware 未填跟随全局', async () => {
  const h = mockHarness({
    contextAware: true, contextAwareModels: '*', tokens: 72000, contextWindow: 100000,
    tier: 'off', overflowTakeover: false, spareOverflow: false,
    profiles: [{ name: 'ctx', models: 'test-provider/test-model', tier: 'forbid', overflowTakeover: true, spareOverflow: false }],
  })
  h.listeners['agent/created']({ agent: h.agent })
  const toolRecord = h.toolRegistrations.find(r => r.def.name === 'context_headroom')
  assert.ok(toolRecord, 'context_headroom 工具已注册（contextAware 保持全局）')
  const value = await toolRecord.def.execute({}, { agent: h.agent, signal: new AbortController().signal })
  assert.equal(value.tier, 'forbid', '仪表档位读 profile 覆盖')
  assert.equal(value.takeoverEnabled, true, '溢出接管读 profile 覆盖')
  assert.equal(value.takeoverBlockedByTier, true, 'forbid + spareOverflow=false → 拦截提示')
})

test('0.6.3 子代理豁免关闭：父侧 compact_subagent 与读数上报同样不受影响', async () => {
  const h = subagentHarness({
    subagentExempt: false, guidedCompaction: true, tier: 'forbid', childTokens: 72000, childStatus: 'idle',
    childSurfaceEvents: childThreeTurnSurface(),
  })
  const tool = toolOf(h)
  const value = await tool.def.execute({ agent: 'worker', intent: '豁免关闭时保留接口结论' }, { agent: h.agent, signal: new AbortController().signal })
  assert.equal(value.outcome, 'compacted')
  assert.match(JSON.stringify(h.engine.summarizeCalls.at(-1).input.messages), /豁免关闭时保留接口结论/, '豁免关：父侧意图仍注入')
  await h.listeners['subagent/end']({ id: h.childSid, parentSessionId: h.sid, provider: 'spawn', local: true, stopReason: 'completed' })
  assert.ok(h.agent.injects.some(m => /Subagent worker finished a turn/.test(m.content?.[0]?.text ?? '')), '豁免关：读数上报仍投给父代理')
})

test('0.6.3 profiles 覆盖引擎决策：spareOverflow 放行 forbid 溢出、overflowTakeover 按 profile 开启', async () => {
  // profile tier=forbid + spareOverflow=true（全局 false）→ 溢出恢复放行原生
  const native = { native: true }
  const spilled = mockHarness({
    tier: 'off', spareOverflow: false, tokens: 95000, profiles: [
      { name: 'spare', models: 'test-provider/test-model', tier: 'forbid', spareOverflow: true },
    ],
    engine: makeEngine({ result: native }),
  })
  await preStep(spilled, 1)
  assert.deepEqual(await attemptOverflow(spilled), native, 'profile spareOverflow 放行 forbid 档的溢出恢复')
  assert.equal(traceEvents(spilled.traceStart).some(e => e.ev === 'compaction-blocked' && e.sessionId === spilled.sid), false)
  // 对照：同样 profile tier=forbid 但 spareOverflow=false → 拦截
  const blocked = mockHarness({
    tier: 'off', spareOverflow: false, tokens: 95000, profiles: [
      { name: 'no-spare', models: 'test-provider/test-model', tier: 'forbid', spareOverflow: false },
    ],
  })
  await preStep(blocked, 1)
  assert.equal(await attemptOverflow(blocked), null)
  assert.ok(traceEvents(blocked.traceStart).some(e => e.ev === 'compaction-blocked' && e.sessionId === blocked.sid && e.why === 'forbid-overflow'))
  // profile overflowTakeover=true（全局 false）→ 压力路径进入接管判定（mock 引擎无 nodes → infeasible 回落原生）
  const takeover = mockHarness({
    tier: 'off', overflowTakeover: false, tokens: 96000, profiles: [
      { name: 'takeover', models: 'test-provider/test-model', overflowTakeover: true },
    ],
  })
  await preStep(takeover, 1)
  const beforePressure = takeover.engine.pressureCalls.length
  await attemptPressure(takeover)
  assert.equal(takeover.engine.pressureCalls.length, beforePressure + 1, '接管不可行 → 回落原生压力压缩')
  const infeasible = traceEvents(takeover.traceStart).find(e => e.ev === 'overflow-takeover-infeasible' && e.sessionId === takeover.sid)
  assert.ok(infeasible, 'profile overflowTakeover=true 进入接管判定')
  assert.equal(infeasible.tier, 'off')
  // 对照：全局 overflowTakeover=false 且 profile 未覆盖 → off 档压力直接放行，不进入接管判定
  const plain = mockHarness({ tier: 'off', overflowTakeover: false, tokens: 96000, profiles: [] })
  await preStep(plain, 1)
  await attemptPressure(plain)
  assert.equal(traceEvents(plain.traceStart).some(e => e.ev === 'overflow-takeover-infeasible' && e.sessionId === plain.sid), false)
})

/* -------------------------------------------------------------------------- */
/* 21. 0.6.4：配置范围扩展（全部 volatile 可覆盖）/ 会话有效开关语义（Q-A/Q-B）     */
/* -------------------------------------------------------------------------- */

test('0.6.4 配置：profiles 元素 schema 枚举全部 24 个可覆盖键（扁平），PROFILE_SETTING_KEYS 与 volatile 全集一致；三 Models 字段保留为 deprecated 占位', () => {
  const OVERRIDABLE = [
    'tier', 'promptBar', 'spareOverflow', 'overflowTakeover', 'guidedCompaction', 'guidedKeepRounds',
    'subagentCompactTool', 'selfCompactNeverAutoApprove', 'selfCompactTool',
    'autoResume', 'autoResumeMax', 'autoResumeMinTail',
    'warmup', 'warmupIdleMs', 'warmupAwaitMaxMs',
    'contextAware', 'contextAwareTool', 'contextAwareNote',
    'finalDefense', 'finalDefensePercent', 'finalDefenseTokens', 'finalDefenseNote',
    'outputGuard', 'revealAhead',
  ]
  // 1) PROFILE_SETTING_KEYS = 24 键，与顶层 volatile 全集减去排除项一致
  const volatileKeys = Object.keys(Config.dict).filter(key => Config.dict[key]?.meta?.volatile === true)
  const excluded = ['profiles', 'subagentExempt', 'warmupModels', 'contextAwareModels', 'finalDefenseModels']
  assert.equal(volatileKeys.length, 29, '顶层 volatile 键共 29 个')
  assert.deepEqual([...PROFILE_SETTING_KEYS].sort(), [...volatileKeys].filter(k => !excluded.includes(k)).sort(), 'PROFILE_SETTING_KEYS = 全部 volatile 键 - 排除项')
  assert.equal(PROFILE_SETTING_KEYS.length, 24)
  for (const key of OVERRIDABLE) assert.ok(PROFILE_SETTING_KEYS.includes(key), 'PROFILE_SETTING_KEYS 含 ' + key)
  // 2) 元素 schema 显式枚举 name/models + 24 键（否则设置页写回被 schema 拒）
  const elementFields = Object.keys(Config.dict.profiles.inner.dict)
  assert.deepEqual(elementFields.slice(0, 2), ['name', 'models'])
  assert.deepEqual([...elementFields.slice(2)].sort(), [...OVERRIDABLE].sort(), 'profiles 元素字段 = name/models + 24 个可覆盖键')
  for (const key of excluded) assert.equal(elementFields.includes(key), false, key + ' 不在 profiles 元素 schema 里')
  // 3) 写回往返：24 键全部保留原值；未填键不落默认值
  const values = {
    tier: 'forbid', promptBar: false, spareOverflow: true, overflowTakeover: true, guidedCompaction: true, guidedKeepRounds: 4,
    subagentCompactTool: false, selfCompactNeverAutoApprove: true, selfCompactTool: false,
    autoResume: 'recover', autoResumeMax: 5, autoResumeMinTail: 1234,
    warmup: true, warmupIdleMs: 1500, warmupAwaitMaxMs: 15000,
    contextAware: true, contextAwareTool: false, contextAwareNote: 'note {remaining}',
    finalDefense: true, finalDefensePercent: 12, finalDefenseTokens: 4321, finalDefenseNote: 'defense {remaining}',
    outputGuard: 'off', revealAhead: 0.55,
  }
  assert.equal(Object.keys(values).length, 24)
  const cfg = Config({ profiles: [{ name: 'all', models: 'provider/model', ...values }] })
  const raw = cfg.profiles.get()
  assert.equal(raw.length, 1)
  assert.deepEqual(raw[0], { name: 'all', models: 'provider/model', ...values }, '24 个键经 schema 写回/校验全部保留')
  const partial = Config({ profiles: [{ name: 'p', models: 'p/m', autoResume: 'continue' }] }).profiles.get()
  assert.equal(Object.prototype.hasOwnProperty.call(partial[0], 'warmup'), false, '未填字段不落默认值')
  assert.equal(Object.prototype.hasOwnProperty.call(partial[0], 'autoResumeMax'), false)
  // 4) parseProfiles 只保留 24 键里已填的（扁平）；未填不出现、未知键/排除键被丢弃
  const parsed = parseProfiles([{ name: 'all', models: 'provider/model', ...values, unknownKey: 'x' }])
  assert.deepEqual(parsed[0].settings, values)
  const parsedEx = parseProfiles([{ name: 'ex', models: 'p/m', subagentExempt: false, warmupModels: 'x', contextAwareModels: 'y', finalDefenseModels: 'z' }])
  assert.deepEqual(parsedEx[0].settings, {}, 'subagentExempt 与三 Models 字段不可按配置覆盖')
  // 5) 三 Models 字段仍是顶层 deprecated 占位（旧配置校验不失败），描述标注 deprecated
  for (const key of ['warmupModels', 'contextAwareModels', 'finalDefenseModels']) {
    assert.equal(typeof cfg[key]?.get, 'function', key + ' 仍是 volatile 活单元格')
    const desc = String(Config.dict[key]?.meta?.description ?? '')
    assert.match(desc, /deprecated/i, key + ' 描述注明 deprecated')
    assert.match(desc, /不再被读取/)
    assert.equal(Config.dict[key]?.meta?.default, '*', key + ' 默认值保留')
  }
  const legacy = Config({ warmupModels: 'test-provider/test-model', contextAwareModels: 'a/b', finalDefenseModels: 'c/d' })
  assert.equal(legacy.warmupModels.get(), 'test-provider/test-model', '旧配置写三 Models 字段仍能通过校验')
  assert.equal(legacy.finalDefenseModels.get(), 'c/d')
  for (const key of ['warmup', 'contextAware', 'finalDefense']) {
    const desc = String(Config.dict[key]?.meta?.description ?? '')
    assert.match(desc, /会话有效/, key + ' 描述说明会话有效语义')
  }
})

test('0.6.4 state：effValueOf/effBoolOf/effNumberOf 对新增可覆盖键泛型可用（扁平 profile 元素）', () => {
  const profile = {
    name: 'all', models: 'p/m',
    tier: 'manual', autoResume: 'recover', autoResumeMax: 5, autoResumeMinTail: 1234,
    outputGuard: 'off', revealAhead: 0.55, warmup: true, warmupIdleMs: 1500, warmupAwaitMaxMs: 15000,
    contextAware: true, contextAwareTool: false, contextAwareNote: 'ctx {remaining}',
    finalDefense: true, finalDefensePercent: 12, finalDefenseTokens: 4321, finalDefenseNote: 'def {remaining}',
  }
  const state = {}
  const resolved = resolveProfileForSession(state, [profile], 'P', 'M')
  assert.equal(resolved.conflict, false)
  assert.equal(state.profile.settings.autoResume, 'recover')
  assert.equal(state.profile.settings.warmupIdleMs, 1500)
  const config = makeConfig({ autoResume: 'off', outputGuard: 'auto', revealAhead: 0.2, warmup: false, contextAware: false, finalDefense: false, autoResumeMax: 2, autoResumeMinTail: 8192 })
  assert.equal(effValueOf(state, config, 'autoResume'), 'recover', 'profile 已填 → 覆盖全局')
  assert.equal(effValueOf(state, config, 'outputGuard'), 'off')
  assert.equal(effNumberOf(state, config, 'autoResumeMax'), 5)
  assert.equal(effNumberOf(state, config, 'warmupIdleMs'), 1500)
  assert.equal(effBoolOf(state, config, 'warmup'), true)
  assert.equal(effBoolOf(state, config, 'contextAwareTool'), false)
  assert.equal(effValueOf(state, config, 'finalDefenseNote'), 'def {remaining}')
  // 未填字段跟随全局；无 profile 也跟随全局
  assert.equal(effValueOf(state, config, 'guidedCompaction'), false, '未填 → 全局值')
  assert.equal(effValueOf(state, config, 'spareOverflow'), false)
  const miss = {}
  resolveProfileForSession(miss, [profile], 'p', 'other')
  assert.equal(miss.profile, null)
  assert.equal(effValueOf(miss, config, 'autoResume'), 'off', '未命中 → 全局')
  assert.equal(effNumberOf(miss, config, 'autoResumeMax'), 2)
  assert.equal(effValueOf(undefined, config, 'autoResume'), 'off', 'undefined state → 全局')
  assert.equal(effBoolOf(undefined, config, 'warmup'), false)
})

test('0.6.4 autoResume：模式/上限/门槛按会话有效（配置开覆盖全局 off；配置 off 压过全局开；max/minTail 覆盖全局）', async () => {
  // 全局 off + 命中配置 continue → 自动继续
  const on = mockHarness({ autoResume: 'off', profiles: [{ name: 'resume-on', models: 'test-provider/test-model', autoResume: 'continue' }] })
  await fireTurnEnd(on, 1)
  assert.equal(on.agent.followups.length, 1, '命中配置 autoResume=continue 覆盖全局 off')
  assert.equal(traceEvents(on.traceStart).find(e => e.ev === 'resume-fire')?.mode, 'continue')
  // 全局 continue + 命中配置 off → 不动作（Q-A）
  const off = mockHarness({ autoResume: 'continue', profiles: [{ name: 'resume-off', models: 'test-provider/test-model', autoResume: 'off' }] })
  await fireTurnEnd(off, 1)
  assert.equal(off.agent.followups.length, 0, '配置显式 off 压过全局 continue')
  assert.equal(traceEvents(off.traceStart).filter(e => e.ev === 'resume-fire').length, 0)
  // 未命中配置 → 跟随全局 continue
  const miss = mockHarness({ autoResume: 'continue', profiles: [{ name: 'resume-other', models: 'other/model', autoResume: 'off' }] })
  await fireTurnEnd(miss, 1)
  assert.equal(miss.agent.followups.length, 1, '未命中配置 → 跟随全局')
  // 次数上限按配置覆盖：全局 2、配置 1 → 第 2 次就停手
  const capped = mockHarness({
    autoResume: 'continue', autoResumeMax: 2,
    profiles: [{ name: 'resume-max', models: 'test-provider/test-model', autoResume: 'continue', autoResumeMax: 1 }],
  })
  await fireTurnEnd(capped, 1)
  await fireTurnEnd(capped, 2)
  assert.equal(capped.agent.followups.length, 1, 'profile autoResumeMax=1 覆盖全局 2')
  const exhausted = traceEvents(capped.traceStart).find(e => e.ev === 'resume-exhausted')
  assert.equal(exhausted?.max, 1)
  // state.json resume.mode / resume.max 读会话有效值（在创建后续 harness 前查：挂载会对已知会话重解析 profile）
  const st = await callRoute(capped, '/refuse-compaction/state.json', { query: `sessionId=${capped.sid}&turn=1` })
  assert.equal(st.json.resume.mode, 'continue')
  assert.equal(st.json.resume.max, 1, 'state.json resume.max 读 profile 覆盖')
  // 门槛按配置覆盖：全局 minTail 0、配置 minTail 100000（剩余 62232 < 100000）→ recover 真的压缩
  const compress = mockHarness({
    autoResume: 'recover', autoResumeMinTail: 0, contextWindow: 100000, tokens: 5000, maxTokens: 32768,
    surfaceEvents: twoTurnSurface(),
    profiles: [{ name: 'resume-tail-on', models: 'test-provider/test-model', autoResumeMinTail: 100000 }],
  })
  await fireTurnEnd(compress, 2)
  await preStep(compress, 3, [compress.agent.followups[0]])
  assert.equal(traceEvents(compress.traceStart).find(e => e.ev === 'resume-fire')?.compress, true, 'profile autoResumeMinTail=100000 → 压缩')
  assert.equal(compress.engine.regionCalls.length, 1)
  // 反向：全局 minTail 100000、配置 0 → 只继续不压缩
  const noCompress = mockHarness({
    autoResume: 'recover', autoResumeMinTail: 100000, contextWindow: 100000, tokens: 5000, maxTokens: 32768,
    surfaceEvents: twoTurnSurface(),
    profiles: [{ name: 'resume-tail-off', models: 'test-provider/test-model', autoResumeMinTail: 0 }],
  })
  await fireTurnEnd(noCompress, 2)
  await preStep(noCompress, 3, [noCompress.agent.followups[0]])
  assert.equal(traceEvents(noCompress.traceStart).find(e => e.ev === 'resume-fire')?.compress, false, 'profile autoResumeMinTail=0 → 不压缩')
  assert.equal(noCompress.engine.regionCalls.length, 0)
})

test('0.6.4 finalDefense：阈值/模板按配置覆盖（百分比/token/模板），state.json 读会话有效值', async () => {
  // 全局：percent 5（窗口 100000 → 5000），tokens 0；profile：finalDefense=true, percent 0, tokens 8000, 自定义模板
  const h = mockHarness({
    tokens: 93000, contextWindow: 100000, finalDefense: false, finalDefensePercent: 5, finalDefenseTokens: 0,
    profiles: [{
      name: 'def-custom', models: 'test-provider/test-model', finalDefense: true,
      finalDefensePercent: 0, finalDefenseTokens: 8000, finalDefenseNote: 'profile-defense {remaining}/{threshold}',
    }],
  })
  await preStep(h, 1)
  // 剩余 7000：若用全局阈值 5000 不触发；profile tokens 8000 → 触发
  thinkFrames(h)
  assert.equal(h.agent.steers.length, 1, 'profile finalDefenseTokens=8000 覆盖全局 5%/5000')
  assert.equal(h.agent.steers[0].content[0].text, 'profile-defense 7000/8000', 'profile finalDefenseNote 模板生效')
  const st = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })
  assert.equal(st.json.finalDefense.enabled, true)
  assert.equal(st.json.finalDefense.percent, 0, 'state.json percent 读 profile 覆盖')
  assert.equal(st.json.finalDefense.tokens, 8000)
  assert.equal(st.json.finalDefense.threshold, 8000, 'state.json threshold 按 profile 阈值折算')
  assert.equal(st.json.finalDefense.models, '*', 'state.json 保留旧 models 键（deprecated 全局值）')
})

test('0.6.4 contextAware：revealAhead / contextAwareTool / contextAwareNote / 开关按配置覆盖；state.json 读会话有效值', async () => {
  const h = mockHarness({
    tokens: 50000, contextWindow: 100000, contextAware: true, contextAwareTool: true, revealAhead: 0.2,
    profiles: [{
      name: 'ctx-custom', models: 'test-provider/test-model',
      contextAware: true, contextAwareTool: false, contextAwareNote: 'profile-note {remaining}', revealAhead: 0.9,
    }],
  })
  await flushProbe()
  await preStep(h, 5)
  // 全局 revealAhead 0.2：阈值 67232*0.8≈53785.6 > 50000 不注入；profile revealAhead 0.9 → 阈值 6723.2 → 注入
  assert.equal(contextNoteOf(h), 'profile-note 50000', 'profile revealAhead/contextAwareNote 覆盖全局')
  assert.equal(h.toolRegistrations.length, 0, 'profile contextAwareTool=false 覆盖全局 true → 不注册')
  const st = await callRoute(h, '/refuse-compaction/state.json', { query: `sessionId=${h.sid}&turn=1` })
  assert.equal(st.json.contextAware.enabled, true, 'state.json contextAware.enabled 读会话有效值')
  assert.equal(st.json.contextAware.tool, false, 'state.json contextAware.tool 读 profile 覆盖')
  assert.equal(st.json.revealAhead, 0.9, 'state.json revealAhead 读 profile 覆盖（供客户端仪表阈值）')
  // profile contextAware=false + 全局 true → 不注入、不注册、state.json enabled=false
  const off = mockHarness({
    tokens: 50000, contextAware: true,
    profiles: [{ name: 'ctx-off2', models: 'test-provider/test-model', contextAware: false }],
  })
  await flushProbe()
  await preStep(off, 5)
  assert.equal(contextNoteOf(off), '')
  assert.equal(off.toolRegistrations.length, 0)
  const st2 = await callRoute(off, '/refuse-compaction/state.json', { query: `sessionId=${off.sid}&turn=1` })
  assert.equal(st2.json.contextAware.enabled, false, 'state.json contextAware.enabled 配置关压过全局开')
})

test('0.6.4 outputGuard：开关按配置覆盖（全局 auto + 配置 off → 不压；全局 off + 配置 auto → 压），state.json enabled 读会话有效值', async () => {
  const off = mockHarness({
    tier: 'forbid', contextWindow: 100000, tokens: 70000, maxTokens: 32768, engineConfig: GUARD_ENGINE_CONFIG,
    outputGuard: 'auto', profiles: [{ name: 'guard-off', models: 'test-provider/test-model', outputGuard: 'off' }],
  })
  const out = await fireRequest(off)
  assert.equal(out.maxTokens, 32768, 'profile outputGuard=off 压过全局 auto → 不压')
  assert.equal(traceEvents(off.traceStart).filter(e => e.ev === 'output-guard').length, 0)
  const stOff = await callRoute(off, '/refuse-compaction/state.json', { query: `sessionId=${off.sid}` })
  assert.equal(stOff.json.outputGuard.enabled, false, 'state.json outputGuard.enabled 读 profile off')
  assert.equal(stOff.json.outputGuard.armed, false)
  const on = mockHarness({
    tier: 'forbid', contextWindow: 100000, tokens: 70000, maxTokens: 32768, engineConfig: GUARD_ENGINE_CONFIG,
    outputGuard: 'off', profiles: [{ name: 'guard-on', models: 'test-provider/test-model', outputGuard: 'auto' }],
  })
  const out2 = await fireRequest(on)
  assert.equal(out2.maxTokens, 100000 - 70000 - 4096, 'profile outputGuard=auto 覆盖全局 off → 压')
  const stOn = await callRoute(on, '/refuse-compaction/state.json', { query: `sessionId=${on.sid}` })
  assert.equal(stOn.json.outputGuard.enabled, true)
  assert.equal(stOn.json.outputGuard.armed, true)
})
