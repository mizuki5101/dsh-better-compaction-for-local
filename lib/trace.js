import { appendFileSync, renameSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 轻量文件追踪：宿主日志不落盘，用它定位拦截链路（>1MB 轮转一次）。测试用 DSH_REFUSE_COMPACTION_TRACE 指到临时文件。 */
const TRACE_FILE = process.env.DSH_REFUSE_COMPACTION_TRACE ?? join(homedir(), '.dsh', 'refuse-compaction-trace.ndjson')

export function trace(event) {
  try {
    try {
      if (statSync(TRACE_FILE).size > 1_000_000) renameSync(TRACE_FILE, `${TRACE_FILE}.old`)
    } catch {
      // 首次写入前文件不存在，正常
    }
    appendFileSync(TRACE_FILE, `${JSON.stringify({ time: new Date().toISOString(), ...event })}\n`)
  } catch {
    // 追踪绝不能破坏插件本身
  }
}
