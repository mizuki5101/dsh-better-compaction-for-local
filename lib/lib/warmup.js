import { warmupAwaitMaxMsOf, warmupIdleMsOf } from './config.js'
import { configRef, effBoolOf, effNumberOf, reasoningEffortOfSession, sessionAgents, stateOf } from './state.js'
import { routeOf } from './routing.js'
import { trace } from './trace.js'

/** 装配压缩后预热：请求快照、延迟排程、下一轮等待与摘要 reasoningEffort 对齐。 */
export function installWarmup(ctx) {
  /* ------------------------------------------------------------------------ */
  /* 缓存预热原型（实验，默认关闭；只有 /warmup 命令手动触发）                      */
  /* ------------------------------------------------------------------------ */

  /**
   * 最近一次真实请求的选项快照，按 (provider, model) 记。
   * 预热的 prompt 必须与真实请求同源：messages 用 session.deriveMessages()，
   * tools / toolHistory / reasoningEffort 复用这份快照。单独构造一定会漏东西——
   * Qwen 这类模板把 tools 渲染进 prompt 开头，漏一个 tool 前缀就全错。
   */
  const lastRequestOptions = new Map()
  let warmupInFlight = false

  /**
   * 自动预热状态。running 是全局单例（多会话并发时两个预热会抢 slot，比不预热更糟）。
   * key = provider|model|sessionId，version = surface.contentGeneration——任一变化即作废。
   */
  const warmup = {
    running: false,
    promise: null,
    controller: null,
    key: '',
    version: undefined,
    startedAt: 0,
    pendingTimer: null,   // 压缩后等待空闲的定时器
    pendingGen: 0,        // 每次排程递增；pre-step 用它取消待触发
  }

  function warmupKey(provider, model, sessionId) {
    return `${provider}|${model}|${sessionId}`
  }

  /** 排程后、发出前：用户又开始一轮 → 取消（不跟用户抢引擎）。 */
  function cancelPendingWarmup(reason) {
    if (warmup.pendingTimer === null) return false
    clearTimeout(warmup.pendingTimer)
    warmup.pendingTimer = null
    warmup.pendingGen += 1
    trace({ ev: 'warmup-skip', stage: 'idle-cancel', reason })
    return true
  }

  /** 会话/模型/历史任一变化，掐掉正在跑的预热（KV 作废，留着也没用）。 */
  function abortRunningWarmup(reason) {
    if (!warmup.running) return false
    try { warmup.controller?.abort() } catch { /* 忽略 */ }
    trace({ ev: 'warmup-abort', reason })
    return true
  }

  /**
   * 从 `llm/stream` waterfall 记录完整 GenerateOptions——agent/request 的
   * proposed 只有 provider/model/temperature/maxTokens，不含 tools，
   * 用它做预热快照必然漏掉工具声明（Qwen 模板把 tools 渲染进 prompt 开头）。
   * 预热自己发出的那两次流用 warmupInFlight 跳过，避免覆盖真实快照。
   */
  function rememberStreamOptions(options, fromWarmup) {
    try {
      if (fromWarmup === true) return
      // 摘要请求（purpose=compaction）不是正常对话请求：绝不能覆盖预热快照。
      // 真机：原生 /compact 摘要有 138 条 messages、首条是 system，会通过下方
      // 「看起来像 loop-built 真实请求」的检查，把快照的 reasoningEffort 覆盖成
      // undefined（原生摘要当时缺档位）——于是随后的预热按引擎默认 low 渲染，
      // 主对话恢复 high 时缓存又从 token[9] 分叉（23090→23091 的二次 cache=9）。
      if (options?.purpose === 'compaction') return
      const provider = options?.provider
      const model = options?.model
      if (typeof provider !== 'string' || typeof model !== 'string') return
      const messages = options?.messages
      // loop-built 请求：derived history 的第一条是 system 角色；one-shot
      // （标题生成、摘要、各插件的临时调用）只有裸 user 输入。后者绝不能
      // 覆盖快照——否则预热会拿一句「总结标题」当完整历史。
      if (!Array.isArray(messages) || messages.length < 2) return
      const first = messages[0]
      if (first === null || typeof first !== 'object' || first.role !== 'system') return
      lastRequestOptions.set(`${provider}|${model}`, {
        provider,
        model,
        messages: options.messages,
        system: options.system,
        tools: options.tools,
        toolHistory: options.toolHistory,
        reasoningEffort: options.reasoningEffort,
        temperature: options.temperature,
        sessionId: options.sessionId,
        at: Date.now(),
      })
    } catch {
      // 快照失败只影响预热，绝不影响真实请求
    }
  }

  /** 把流式调用完整消费掉：必须自然结束，中途 abort 会让引擎丢掉已 prefill 的 KV。 */
  async function drainStream(stream) {
    let chunks = 0
    for await (const _chunk of stream) chunks += 1
    return chunks
  }

  /**
   * 会话当前的 reasoningEffort：先查本插件记录的 session（noteAgent 见 agent/pre-step），
   * 再尝试宿主的 sessions 服务（按 options.sessionId）。任何失败 → undefined。
   */
  function reasoningEffortForSessionId(sid) {
    if (sid === undefined || sid === null) return undefined
    const key = String(sid)
    if (key === '') return undefined
    const known = reasoningEffortOfSession(sessionAgents.get(key)?.session)
    if (known !== undefined) return known
    try {
      const sessions = typeof ctx.get === 'function' ? ctx.get('sessions') : undefined
      const session = sessions !== undefined && sessions !== null && typeof sessions.get === 'function'
        ? sessions.get(key)
        : undefined
      return reasoningEffortOfSession(session)
    } catch {
      return undefined
    }
  }

  /**
   * 方案 A（0.4.12）：原位补齐原生摘要请求缺失的 reasoningEffort。
   * DSH 0.3.0-rc.4 的 compaction-basic.summarizeWithLlm 构造 options 时不带
   * reasoningEffort；本地 Basalt/Qwen4 把档位写进系统提示词首句（主对话 high →
   * 'Reasoning effort is set to high.'，摘要缺字段 → 引擎默认 low → '...low.'），
   * 从 token[9] 起整个前缀 KV 失效（23088→23089：cache 288121→9，重读 288963）。
   * 这里在 llm/stream waterfall 进入 adapter 前，对 purpose='compaction' 且未显式带
   * reasoningEffort 的请求，从会话请求头补上同一个档位。Cordis 的 next() 不接受新参数，
   * 只能原地改 options；summarizeWithLlm 的 options 是普通可变对象。
   */
  function alignCompactionReasoningEffort(options) {
    try {
      if (options === null || typeof options !== 'object') return
      if (options.purpose !== 'compaction') return
      if (options.reasoningEffort !== undefined) return
      if (Object.isFrozen(options) || !Object.isExtensible(options)) return
      const effort = reasoningEffortForSessionId(options.sessionId)
      if (effort === undefined) {
        trace({ ev: 'compaction-effort-missing', sessionId: options.sessionId ?? null, provider: options.provider ?? null, model: options.model ?? null })
        return
      }
      options.reasoningEffort = effort
      trace({ ev: 'compaction-effort-align', sessionId: options.sessionId ?? null, provider: options.provider ?? null, model: options.model ?? null, reasoningEffort: effort })
    } catch (error) {
      trace({ ev: 'compaction-effort-align-error', err: String(error?.message ?? error) })
    }
  }

  /**
   * 冷跑 + 立刻热跑同一份请求。
   * 两遍耗时之差就是「前缀是否真的被复用」的直接证据——不需要另外抓包。
   */
  async function warmupOnce(agent, signal) {
    const session = agent?.session
    if (session === undefined || session === null) return { ok: false, why: 'no-session' }
    // 0.6.4：开关按会话有效（命中配置用配置值，否则全局值）；手动自检不受旧 warmupModels 门控。
    const warmupSid = String(session.id ?? '')
    const warmupState = warmupSid === '' ? undefined : stateOf(warmupSid)
    if (effBoolOf(warmupState, configRef, 'warmup') !== true) return { ok: false, why: 'off' }
    const selection = typeof agent?.model?.current === 'function' ? agent.model.current() : undefined
    const provider = selection?.provider ?? agent?.options?.provider
    const model = selection?.model ?? agent?.options?.model
    if (typeof provider !== 'string' || typeof model !== 'string') return { ok: false, why: 'no-route' }
    const cached = lastRequestOptions.get(`${provider}|${model}`)
    if (cached === undefined) return { ok: false, why: 'no-request-snapshot' }
    if (!Array.isArray(cached.messages) || cached.messages.length === 0) return { ok: false, why: 'empty-history' }
    if (typeof ctx?.llm?.stream !== 'function') return { ok: false, why: 'no-llm' }

    // 直接复刻上一轮的完整请求（messages/tools/toolHistory/system 全在里面），
    // 只改 maxTokens —— 上一轮的 messages 正是下一轮请求的严格前缀。
    // reasoningEffort 以会话当前请求头为准（防快照缺/旧；读取失败回退快照）。
    const sessionEffort = reasoningEffortOfSession(session)
    const options = {
      ...cached,
      ...(sessionEffort === undefined ? {} : { reasoningEffort: sessionEffort }),
      maxTokens: 1,
      signal,
    }
    delete options.at

    warmupInFlight = true
    let coldMs = 0
    let hotMs = 0
    let coldChunks = 0
    let hotChunks = 0
    try {
      const coldStart = Date.now()
      coldChunks = await drainStream(ctx.llm.stream(options))
      coldMs = Date.now() - coldStart
      const hotStart = Date.now()
      hotChunks = await drainStream(ctx.llm.stream(options))
      hotMs = Date.now() - hotStart
    } finally {
      warmupInFlight = false
    }
    return {
      ok: true,
      coldMs, hotMs, coldChunks, hotChunks,
      messages: cached.messages.length,
      tools: Array.isArray(cached.tools) ? cached.tools.length : 0,
      toolHistory: cached.toolHistory !== undefined,
    }
  }

  /**
   * 自动预热：压缩/大范围改写历史后调用。一次性请求，不 cold+hot 自检——
   * 真实场景里「冷」就是下一轮不预热要付的代价，跑完这一次就等于已经替用户付了。
   *
   * 关键修正（相对 PLAN §5.3 伪代码）：messages 必须用 session.deriveMessages()
   * 取**压缩后**的历史，不能用缓存的 cached.messages（那是压缩前的，前缀全错）。
   * cached 只提供 tools / toolHistory / system / reasoningEffort / temperature。
   */
  async function runWarmup(agent, reason) {
    const skip = (why) => {
      trace({ ev: 'warmup-skip', stage: 'run', reason, why })
      return { ok: false, why }
    }
    if (warmup.running) return skip('already-running')
    const session = agent?.session
    if (session === undefined || session === null) return skip('no-session')
    const sid = String(session.id ?? '')
    if (sid === '') return skip('no-session-id')
    // 0.6.4：开关按会话有效；旧的 warmupModels 生效模型门控已废弃（不再读取）。
    const warmupState = stateOf(sid)
    if (effBoolOf(warmupState, configRef, 'warmup') !== true) return skip('off')

    const selection = typeof agent?.model?.current === 'function' ? agent.model.current() : undefined
    const provider = selection?.provider ?? agent?.options?.provider
    const model = selection?.model ?? agent?.options?.model
    if (typeof provider !== 'string' || typeof model !== 'string') return skip('no-route')
    const cached = lastRequestOptions.get(`${provider}|${model}`)
    if (cached === undefined) return skip('no-snapshot')

    // 压缩后的当前历史（含 system 头部）——这才是下一轮真实请求的严格前缀。
    let messages
    try {
      messages = typeof session.deriveMessages === 'function' ? session.deriveMessages() : undefined
    } catch {
      messages = undefined
    }
    if (!Array.isArray(messages) || messages.length === 0) return skip('no-history')
    if (typeof ctx?.llm?.stream !== 'function') return skip('no-llm')

    // 自适应闸门：上一次同 key 的真实请求如果 messages 很短，这次压缩也没挪多少，
    // 预热省不了什么。用缓存的 messages 长度做粗略估计（0.5s ≈ 700 token）。
    const cachedLength = Array.isArray(cached.messages) ? cached.messages.length : 0
    if (cachedLength > 0 && cachedLength < 3) {
      trace({ ev: 'warmup-skip', stage: 'adaptive', reason: 'tiny-history', messages: cachedLength })
      return { ok: false, why: 'tiny-history' }
    }

    const key = warmupKey(provider, model, sid)
    const version = session?.surface?.contentGeneration
    warmup.running = true
    warmup.key = key
    warmup.version = version
    warmup.startedAt = Date.now()
    const controller = new AbortController()
    warmup.controller = controller

    // reasoningEffort 以会话当前请求头为准（方案 B）：快照可能来自旧请求；
    // 以请求头为准也与下一轮真实主对话一致，避免档位不同的首句系统提示词。
    const sessionEffort = reasoningEffortOfSession(session)
    const options = {
      provider,
      model,
      messages,
      system: cached.system,
      tools: cached.tools,
      toolHistory: cached.toolHistory,
      ...(sessionEffort === undefined && cached.reasoningEffort === undefined ? {} : { reasoningEffort: sessionEffort ?? cached.reasoningEffort }),
      temperature: cached.temperature,
      sessionId: sid,
      maxTokens: 1,
      signal: controller.signal,
    }

    warmup.promise = (async () => {
      warmupInFlight = true
      const t0 = Date.now()
      try {
        const chunks = await drainStream(ctx.llm.stream(options))
        trace({
          ev: 'warmup-done',
          reason,
          ms: Date.now() - t0,
          chunks,
          messages: messages.length,
          tools: Array.isArray(cached.tools) ? cached.tools.length : 0,
          toolHistory: cached.toolHistory !== undefined,
        })
        return { ok: true, ms: Date.now() - t0, chunks }
      } catch (error) {
        trace({ ev: 'warmup-abort', reason: error?.message ?? String(error) })
        return { ok: false, why: 'error', error: String(error?.message ?? error) }
      } finally {
        warmupInFlight = false
        warmup.running = false
        warmup.promise = null
        warmup.controller = null
      }
    })()
    return warmup.promise
  }

  /** 压缩事件 → 延迟一点确认空闲，再发预热。延迟窗口内用户开新轮就取消。 */
  function scheduleWarmup(agent, reason) {
    const sid = String(agent?.session?.id ?? '')
    const warmupState = sid === '' ? undefined : stateOf(sid)
    // 0.6.4：开关按会话有效（命中配置且配置关会压过全局开；未命中跟随全局）；旧 warmupModels 门控已废弃。
    if (effBoolOf(warmupState, configRef, 'warmup') !== true) return
    cancelPendingWarmup('rescheduled')
    const gen = warmup.pendingGen
    const delay = warmupIdleMsOf({ warmupIdleMs: effNumberOf(warmupState, configRef, 'warmupIdleMs') })
    warmup.pendingTimer = setTimeout(() => {
      warmup.pendingTimer = null
      if (gen !== warmup.pendingGen) return
      void runWarmup(agent, reason)
    }, delay)
    trace({ ev: 'warmup-scheduled', reason, delay })
  }

  /**
   * DSH 层排队：预热在跑且属于本 agent 时，等它完成再放行。
   * - 超时只放行、不 abort（保住已填充的 KV；abort 会让引擎全丢）；
   * - 用户点停止（signal abort）→ 掐预热 + 立即放行；
   * - 预热期间历史版本变了 → 掐掉，不必再等。
   */
  async function holdForWarmup(agent, signal) {
    if (!warmup.running || warmup.promise === null) return
    const session = agent?.session
    const sid = String(session?.id ?? '')
    const selection = typeof agent?.model?.current === 'function' ? agent.model.current() : undefined
    const provider = selection?.provider ?? agent?.options?.provider
    const model = selection?.model ?? agent?.options?.model
    if (typeof provider !== 'string' || typeof model !== 'string' || sid === '') return
    if (warmup.key !== warmupKey(provider, model, sid)) {
      // 另一个会话/模型要跑 → 旧预热只会占着 slot 拖慢它，掐掉
      abortRunningWarmup('key-mismatch')
      return
    }

    const version = session?.surface?.contentGeneration
    if (version !== undefined && warmup.version !== undefined && version !== warmup.version) {
      abortRunningWarmup('history-version-changed')
      return
    }

    const waitedAt = Date.now()
    const holdState = sid === '' ? undefined : stateOf(sid)
    const maxMs = warmupAwaitMaxMsOf({ warmupAwaitMaxMs: effNumberOf(holdState, configRef, 'warmupAwaitMaxMs') })
    let timer = null
    let onAbort = null
    let reason = 'done'
    try {
      await Promise.race([
        warmup.promise.then(() => { reason = 'done' }),
        new Promise(resolve => {
          timer = setTimeout(() => { reason = 'timeout'; resolve(undefined) }, maxMs)
        }),
        new Promise(resolve => {
          if (signal?.aborted === true) { reason = 'aborted'; resolve(undefined); return }
          onAbort = () => {
            reason = 'aborted'
            abortRunningWarmup('user-stop')
            resolve(undefined)
          }
          signal?.addEventListener?.('abort', onAbort, { once: true })
        }),
      ])
    } finally {
      if (timer !== null) clearTimeout(timer)
      if (onAbort !== null) signal?.removeEventListener?.('abort', onAbort)
    }
    const waitedMs = Date.now() - waitedAt
    if (reason === 'done') trace({ ev: 'warmup-hold', reason, waitedMs })
    else trace({ ev: reason === 'timeout' ? 'warmup-timeout' : 'warmup-abort', reason, waitedMs })
  }

  function rememberStreamRequest(options) {
    rememberStreamOptions(options, warmupInFlight)
  }

  return { warmup, rememberStreamRequest, alignCompactionReasoningEffort, warmupOnce, scheduleWarmup, holdForWarmup, abortRunningWarmup, cancelPendingWarmup }
}
