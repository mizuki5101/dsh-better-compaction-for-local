  /**
   * 会话当前路由（provider/model）。优先本步的 modelSelection，其次 agent.model.current()，
   * 再退回上一次请求 header / AgentOptions。拿不到返回空路由（门控按 exa 语义不命中）。
   */
export function routeOf(agent, selection) {
    let provider = selection?.provider
    let model = selection?.model
    try {
      if ((typeof provider !== 'string' || provider === '' || typeof model !== 'string' || model === '')
        && typeof agent?.model?.current === 'function') {
        const current = agent.model.current()
        provider = current?.provider ?? provider
        model = current?.model ?? model
      }
      if (typeof provider !== 'string' || provider === '' || typeof model !== 'string' || model === '') {
        const config = agent?.session?.requestHeader?.()?.config
        provider = config?.provider ?? provider
        model = config?.model ?? model
      }
      if (typeof provider !== 'string' || provider === '' || typeof model !== 'string' || model === '') {
        provider = agent?.options?.provider ?? provider
        model = agent?.options?.model ?? model
      }
    } catch { /* 读不到路由 = 空路由，门控不命中 */ }
    return {
      provider: typeof provider === 'string' ? provider : '',
      model: typeof model === 'string' ? model : '',
    }
  }
