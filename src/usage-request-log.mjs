// 积分查询请求日志。
//
// 目的：回答一个具体问题 —— 这个插件到底向 Loomy 发了多少次查询积分的请求。
// 只记录真正发往上游的 GET 查询；缓存命中、参数校验失败、写端点都不算。
//
// 落盘位置与邀请码库一致，放在插件自己的数据目录：
//   Windows: %APPDATA%\magpie-plugin-loomy-auth\
//   其它:    ~/.config/magpie-plugin-loomy-auth/
//
// 两个文件：
//   usage-requests.jsonl       每次请求一行（不含 session / token）
//   usage-request-stats.json   累计总数、按类型、按天与按小时统计
//
// 可用 LOOMY_USAGE_REQUEST_LOG 覆盖 JSONL 路径；测试也可直接传路径。

import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

const STORE_VERSION = 1
const KEEP_DAYS = 120
const KEEP_HOURS = 24 * 7

const QUERY_KINDS = new Map([
  ["/api/v1/points/balance", "balance"],
  ["/api/v1/points/records", "records"],
  ["/api/v1/team-points/balance", "team_balance"],
  ["/api/v1/user/identity", "identity"],
  ["/api/v1/onboarding/tasks", "onboarding"],
  ["/api/v1/points/activation", "activation"],
  ["/api/v1/invitation-codes", "invitations"],
])

const KIND_LABELS = {
  balance: "个人积分余额",
  records: "积分流水",
  team_balance: "团队积分余额",
  identity: "团队身份",
  onboarding: "新手任务",
  activation: "邀请状态",
  invitations: "邀请码",
}

let state = {
  enabled: false,
  logPath: "",
  statsPath: "",
  logger: null,
  stats: emptyStats(),
}

function dataBase() {
  const base = process.platform === "win32"
    ? (process.env.APPDATA || join(homedir(), "AppData", "Roaming"))
    : join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"))
  return join(base, "magpie-plugin-loomy-auth")
}

export function usageRequestLogPath() {
  const explicit = String(process.env.LOOMY_USAGE_REQUEST_LOG ?? "").trim()
  return explicit || join(dataBase(), "usage-requests.jsonl")
}

export function usageRequestStatsPath(logPath = usageRequestLogPath()) {
  const explicit = String(process.env.LOOMY_USAGE_REQUEST_STATS ?? "").trim()
  return explicit || join(dirname(logPath), "usage-request-stats.json")
}

function emptyStats() {
  return {
    version: STORE_VERSION,
    total: 0,
    byKind: {},
    byDay: {},
    byHour: {},
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
}

function beijingDay(ms) {
  return new Date(ms + 8 * 3600_000).toISOString().slice(0, 10)
}

function beijingHour(ms) {
  return new Date(ms + 8 * 3600_000).toISOString().slice(0, 13)
}

// 计数只接受有限的非负数；手工改坏 stats 文件时退回 0，避免字符串拼接。
function countsOf(source) {
  const out = {}
  if (!source || typeof source !== "object" || Array.isArray(source)) return out
  for (const [key, value] of Object.entries(source)) {
    if (Number.isFinite(value)) out[key] = Math.max(0, Math.floor(value))
  }
  return out
}

function countAt(source, key) {
  const value = source?.[key]
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0
}

function loadStats(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"))
    if (parsed?.version !== STORE_VERSION || !Number.isFinite(parsed.total)) return emptyStats()
    return {
      ...emptyStats(),
      ...parsed,
      total: Math.max(0, Math.floor(parsed.total)),
      byKind: countsOf(parsed.byKind),
      byDay: countsOf(parsed.byDay),
      byHour: countsOf(parsed.byHour),
    }
  } catch {
    return emptyStats()
  }
}

function pruneDays(byDay, today) {
  const cutoff = beijingDay(Date.parse(`${today}T00:00:00Z`) - KEEP_DAYS * 24 * 3600_000)
  for (const day of Object.keys(byDay)) {
    if (day < cutoff) delete byDay[day]
  }
}

function pruneHours(byHour, now) {
  const cutoff = beijingHour(now - KEEP_HOURS * 3600_000)
  for (const hour of Object.keys(byHour)) {
    if (hour < cutoff) delete byHour[hour]
  }
}

function writeStats(path, stats) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(stats, null, 2), "utf8")
}

/**
 * 打开/关闭计数。插件工厂有 client.app.log 时打开；测试可注入临时路径。
 * 关闭时 recordUsageRequest() 是零 IO 的 no-op。
 */
export function configureUsageRequestLog({
  enabled = true,
  logPath = usageRequestLogPath(),
  statsPath = usageRequestStatsPath(logPath),
  logger = null,
} = {}) {
  state = {
    enabled: enabled === true,
    logPath,
    statsPath,
    logger: typeof logger === "function" ? logger : null,
    // 即使当前关闭也读一次历史，设置面板才能显示「此前累计」而不是 0。
    stats: loadStats(statsPath),
  }
  return state.enabled
}

/**
 * 运行时切换计数，不重载插件。
 *
 * 关闭时保留磁盘上的历史；再次打开会从 stats 文件恢复，避免界面把累计数重置为 0。
 */
export function setUsageRequestLogEnabled(enabled) {
  const next = enabled === true
  if (state.enabled === next) return state.enabled
  state.enabled = next
  if (next) state.stats = loadStats(state.statsPath)
  return state.enabled
}

/** 只认真正发往积分相关端点的 GET；写端点、模型目录、聊天请求都不计。 */
export function queryKindFor(method, pathAndQuery) {
  if (String(method).toUpperCase() !== "GET") return null
  const raw = String(pathAndQuery ?? "").split("?")[0]
  const path = raw.length > 1 ? raw.replace(/\/+$/, "") : raw
  return QUERY_KINDS.get(path) ?? null
}

/**
 * 记录一次实际发送的积分查询。
 *
 * 调用点必须在 fetch 之前：超时/断连这类没有响应的请求也已发给上游，风控同样会看到。
 * 返回值仅用于测试/诊断；写盘失败不会影响请求本身。
 */
export function recordUsageRequest({ method, pathAndQuery, what = "", now = Date.now() } = {}) {
  if (!state.enabled) return undefined
  const kind = queryKindFor(method, pathAndQuery)
  if (!kind) return undefined

  const path = String(pathAndQuery ?? "").split("?")[0]
  const day = beijingDay(now)
  const hour = beijingHour(now)
  const stats = state.stats
  stats.total += 1
  stats.byKind[kind] = (stats.byKind[kind] ?? 0) + 1
  stats.byDay[day] = (stats.byDay[day] ?? 0) + 1
  stats.byHour[hour] = (stats.byHour[hour] ?? 0) + 1
  stats.updatedAt = new Date(now).toISOString()
  pruneDays(stats.byDay, day)
  pruneHours(stats.byHour, now)

  const entry = {
    time: new Date(now).toISOString(),
    method: "GET",
    path,
    kind,
    what: String(what ?? "").slice(0, 80),
    total: stats.total,
    day,
    dayTotal: stats.byDay[day],
    hour,
    hourTotal: stats.byHour[hour],
  }

  try {
    mkdirSync(dirname(state.logPath), { recursive: true })
    appendFileSync(state.logPath, `${JSON.stringify(entry)}\n`, "utf8")
  } catch {
    // 日志是诊断功能，不能因为目录不可写而挡住真正的请求。
  }
  try {
    writeStats(state.statsPath, stats)
  } catch {
    // stats 写失败时，进程内计数仍然有效；下次重启会从旧 stats 恢复。
  }

  try {
    if (state.logger) state.logger({ ...entry, label: KIND_LABELS[kind] ?? kind })
  } catch {
    // 宿主日志通道异常同样不影响请求。
  }
  return entry
}

/** 当前进程内累计快照（主要供测试/诊断）。 */
export function usageRequestStats() {
  return {
    ...state.stats,
    byKind: { ...state.stats.byKind },
    byDay: { ...state.stats.byDay },
    byHour: { ...state.stats.byHour },
  }
}

/**
 * 当前统计快照，供设置项说明和只读窗口使用。
 * 只读内存，不访问网络，也不会触发任何 Loomy 请求。
 */
export function usageRequestCounts(now = Date.now()) {
  const day = beijingDay(now)
  const hour = beijingHour(now)
  return {
    enabled: state.enabled,
    today: countAt(state.stats.byDay, day),
    hour: countAt(state.stats.byHour, hour),
    total: Math.max(0, Math.floor(Number(state.stats.total) || 0)),
  }
}

/**
 * 给 Magpie 的只读窗口：展示今日 / 本小时实际发出的积分查询数。
 *
 * `used: null` + `aside: true`：Magpie 会把这一行当纯文本（不画 0% 额度环），
 * 也不参与账号路由排序。
 */
export function usageRequestWindow(now = Date.now()) {
  if (!state.enabled) return undefined
  const counts = usageRequestCounts(now)
  return {
    name: "积分查询请求",
    used: null,
    aside: true,
    display: `今日 ${counts.today} 次 · 本小时 ${counts.hour} 次 · 累计 ${counts.total} 次`,
    unit: "次",
  }
}
