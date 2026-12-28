import { SUBAGENT_NOTICE_SOURCE_KIND } from './config.js'

/**
 * 子代理登记表（内存，按子会话 id）：{ sessionId, parentSessionId, name, status, snapshot, at }。
 * 数据来源是 subagent/start、subagent/end 生命周期事件；subagent/end 时现测子会话压力。
 * 主模型经工具调用时读这张表做后代校验与读数展示，不做任何模型可达的查询工具。
 */
const subagentRegistry = new Map()
let subagentNoticeCounter = 0

/**
 * 该会话是否是子代理会话：登记行键为子会话 id，subagent/end 后行保留（status='idle'），
 * 所以运行中、已释放（常驻/休眠）的子代理都能命中。进程重启清空（可接受：子代理运行
 * 不以子代理身份跨重启恢复）。
 */
function isSubagentSession(sid) {
  try {
    return subagentRegistry.has(sid)
  } catch {
    return false
  }
}

/**
 * 向父代理投一条子代理上下文消息。wake=false 用 inject（进 next-step，不唤醒空闲父代理，
 * 适合「结果返回时的读数上报」——完成通知本身会唤醒父）；wake=true 用 steer（父在回合里
 * 则下一步看到，空闲则开新回合，适合「最终防线」这类需要父代理立刻行动的信号）。
 * 这是「信号」而非「放行」：父代理唯一的动作是发起带意图的特殊压缩。
 */
function notifyParentOfSubagent(parentAgent, text, summary, wake = false) {
  try {
    if (parentAgent === undefined || parentAgent === null) return false
    const deliver = wake ? parentAgent.steer : parentAgent.inject
    if (typeof deliver !== 'function') return false
    subagentNoticeCounter += 1
    deliver.call(parentAgent, {
      id: 'refuse-compaction-subagent-notice-' + Date.now().toString(36) + '-' + subagentNoticeCounter,
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: SUBAGENT_NOTICE_SOURCE_KIND, form: 'notice', summary },
    })
    return true
  } catch {
    return false
  }
}

export { subagentRegistry, isSubagentSession, notifyParentOfSubagent }
