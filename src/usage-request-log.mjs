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
//   usage-request-stats.json   累计总数、按类型、按天统计
//
// 可用 LOOMY_USAGE_REQUEST_LOG 覆盖 JSONL 路径；测试也可直接传路径。

import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

const STORE_VERSION = 1
const KEEP_DAYS = 120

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
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
}

function beijingDay(ms) {
  return new Date(ms + 8 * 3600_000).toISOString().slice(0, 10)
}

function loadStats(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"))
    if (parsed?.version !== STORE_VERSION || !Number.isFinite(parsed.total)) return emptyStats()
    return {
      ...emptyStats(),
      ...parsed,
      total: Math.max(0, Math.floor(parsed.total)),
      byKind: parsed.byKind && typeof parsed.byKind === "object" ? parsed.byKind : {},
      byDay: parsed.byDay && typeof parsed.byDay === "object" ? parsed.byDay : {},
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
    stats: enabled === true ? loadStats(statsPath) : emptyStats(),
  }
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
  const stats = state.stats
  stats.total += 1
  stats.byKind[kind] = (stats.byKind[kind] ?? 0) + 1
  stats.byDay[day] = (stats.byDay[day] ?? 0) + 1
  stats.updatedAt = new Date(now).toISOString()
  pruneDays(stats.byDay, day)

  const entry = {
    time: new Date(now).toISOString(),
    method: "GET",
    path,
    kind,
    what: String(what ?? "").slice(0, 80),
    total: stats.total,
    day,
    dayTotal: stats.byDay[day],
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
  }
}
