import test from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  configureUsageRequestLog,
  queryKindFor,
  recordUsageRequest,
  setUsageRequestLogEnabled,
  usageRequestCounts,
  usageRequestLogPath,
  usageRequestStats,
  usageRequestWindow,
} from "../src/usage-request-log.mjs"
import { fetchBalances, fetchDailyLedger, tokenRequest } from "../src/api.mjs"
import { _pure } from "../src/pure.mjs"
import { readUsage } from "../src/usage.mjs"

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })

function tempPaths() {
  const dir = mkdtempSync(join(tmpdir(), "loomy-usage-log-"))
  return {
    dir,
    logPath: join(dir, "usage-requests.jsonl"),
    statsPath: join(dir, "usage-request-stats.json"),
  }
}

function setup() {
  const paths = tempPaths()
  const messages = []
  configureUsageRequestLog({
    enabled: true,
    ...paths,
    logger: (entry) => messages.push(`+1 ${entry.label} ${entry.total}`),
  })
  return { ...paths, messages }
}

test("只把积分相关 GET 识别为查询，写端点/模型目录不算", () => {
  assert.equal(queryKindFor("GET", "/api/v1/points/balance"), "balance")
  assert.equal(queryKindFor("GET", "/api/v1/points/records?pageNo=3"), "records")
  assert.equal(queryKindFor("GET", "/api/v1/user/identity"), "identity")
  assert.equal(queryKindFor("POST", "/api/v1/points/activation"), null)
  assert.equal(queryKindFor("GET", "/api/v1/models"), null)
  assert.equal(queryKindFor("GET", "/api/v1/chat/completions"), null)
})

test("累计计数、分项、按天/小时与 JSONL 都会落盘，且不包含 session", () => {
  const paths = setup()
  const now = new Date("2026-12-21T03:00:00.000Z").getTime() // 北京时间 11:00
  recordUsageRequest({ method: "GET", pathAndQuery: "/api/v1/points/balance", what: "积分查询", now })
  recordUsageRequest({ method: "GET", pathAndQuery: "/api/v1/points/records?pageNo=1", what: "积分流水查询", now })
  recordUsageRequest({ method: "GET", pathAndQuery: "/api/v1/points/records?pageNo=2", what: "积分流水查询", now })
  recordUsageRequest({ method: "POST", pathAndQuery: "/api/v1/points/first-login", what: "每日签到", now })
  recordUsageRequest({ method: "GET", pathAndQuery: "/api/v1/models", what: "模型目录", now })

  const stats = JSON.parse(readFileSync(paths.statsPath, "utf8"))
  assert.equal(stats.total, 3)
  assert.equal(stats.byKind.balance, 1)
  assert.equal(stats.byKind.records, 2)
  assert.equal(stats.byDay["2026-12-21"], 3)
  assert.equal(stats.byHour["2026-12-21T11"], 3)

  const lines = readFileSync(paths.logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line))
  assert.equal(lines.length, 3)
  assert.deepEqual(lines.map((entry) => entry.path), [
    "/api/v1/points/balance",
    "/api/v1/points/records",
    "/api/v1/points/records",
  ])
  assert.equal(lines[2].total, 3)
  assert.equal(lines[2].dayTotal, 3)
  assert.equal(lines[2].hour, "2026-12-21T11")
  assert.equal(lines[2].hourTotal, 3)
  assert.equal(JSON.stringify(lines).includes("session"), false)
  assert.equal(JSON.stringify(lines).includes("token"), false)
  assert.deepEqual(paths.messages, ["+1 个人积分余额 1", "+1 积分流水 2", "+1 积分流水 3"])
  assert.deepEqual(usageRequestWindow(now), {
    name: "积分查询请求",
    used: null,
    aside: true,
    display: "今日 3 次 · 本小时 3 次 · 累计 3 次",
    unit: "次",
  })
  assert.deepEqual(usageRequestCounts(now), { enabled: true, today: 3, hour: 3, total: 3 })
})

test("按北京小时分别统计，跨小时不会串数", () => {
  const paths = setup()
  const hour11 = new Date("2026-12-21T03:59:00.000Z").getTime()
  const hour12 = new Date("2026-12-21T04:01:00.000Z").getTime()
  recordUsageRequest({ method: "GET", pathAndQuery: "/api/v1/points/balance", now: hour11 })
  recordUsageRequest({ method: "GET", pathAndQuery: "/api/v1/points/balance", now: hour12 })
  recordUsageRequest({ method: "GET", pathAndQuery: "/api/v1/points/balance", now: hour12 + 1000 })

  const stats = JSON.parse(readFileSync(paths.statsPath, "utf8"))
  assert.equal(stats.byDay["2026-12-21"], 3)
  assert.equal(stats.byHour["2026-12-21T11"], 1)
  assert.equal(stats.byHour["2026-12-21T12"], 2)
  assert.equal(usageRequestWindow(hour12).display, "今日 3 次 · 本小时 2 次 · 累计 3 次")
  assert.deepEqual(usageRequestCounts(hour12), { enabled: true, today: 3, hour: 2, total: 3 })
})

test("关闭日志后不写盘、不计数、不显示，重新开启从历史恢复", () => {
  const paths = setup()
  const now = new Date("2026-12-21T03:00:00.000Z").getTime()
  recordUsageRequest({ method: "GET", pathAndQuery: "/api/v1/points/balance", now })
  const before = readFileSync(paths.statsPath, "utf8")

  assert.equal(setUsageRequestLogEnabled(false), false)
  assert.equal(usageRequestWindow(now), undefined)
  recordUsageRequest({ method: "GET", pathAndQuery: "/api/v1/points/records", now })
  assert.equal(readFileSync(paths.statsPath, "utf8"), before, "关闭后不能再写 stats")
  assert.equal(existsSync(paths.logPath), true)
  assert.equal(readFileSync(paths.logPath, "utf8").trim().split("\n").length, 1, "关闭后不能再追加 JSONL")

  assert.equal(setUsageRequestLogEnabled(true), true)
  assert.equal(usageRequestStats().total, 1, "重新开启应从磁盘恢复历史累计")
  assert.equal(usageRequestWindow(now).display, "今日 1 次 · 本小时 1 次 · 累计 1 次")
  recordUsageRequest({ method: "GET", pathAndQuery: "/api/v1/user/identity", now })
  assert.equal(usageRequestStats().total, 2)
})

test("stats 里的字符串计数不会造成字符串拼接", () => {
  const paths = tempPaths()
  writeFileSync(paths.statsPath, JSON.stringify({
    version: 1,
    total: 7,
    byKind: { balance: "3" },
    byDay: { "2026-12-21": "5" },
    byHour: { "2026-12-21T11": "2" },
  }))
  configureUsageRequestLog({ enabled: true, ...paths })
  const now = new Date("2026-12-21T03:00:00.000Z").getTime()
  assert.deepEqual(usageRequestCounts(now), { enabled: true, today: 0, hour: 0, total: 7 })
  recordUsageRequest({ method: "GET", pathAndQuery: "/api/v1/points/balance", now })
  const stats = JSON.parse(readFileSync(paths.statsPath, "utf8"))
  assert.equal(stats.byKind.balance, 1)
  assert.equal(stats.byDay["2026-12-21"], 1)
  assert.equal(stats.byHour["2026-12-21T11"], 1)
  assert.equal(stats.total, 8)
})

test("重启后从 stats 文件恢复累计数", () => {
  const paths = setup()
  recordUsageRequest({ method: "GET", pathAndQuery: "/api/v1/team-points/balance" })
  configureUsageRequestLog({ enabled: true, ...paths })
  recordUsageRequest({ method: "GET", pathAndQuery: "/api/v1/user/identity" })

  const stats = JSON.parse(readFileSync(paths.statsPath, "utf8"))
  assert.equal(stats.total, 2)
  assert.equal(stats.byKind.team_balance, 1)
  assert.equal(stats.byKind.identity, 1)
})

test("实际积分请求在 fetch 前计数，缓存命中不重复计数", async () => {
  const paths = setup()
  const now = Date.now()
  const session = `S-log-${now}`
  const calls = []
  const fetcher = async (url) => {
    const path = new URL(String(url)).pathname
    calls.push(path)
    if (path.endsWith("/user/identity")) {
      return json({ code: "000000", data: { currentTeamId: "" } })
    }
    if (path.endsWith("/points/balance")) {
      return json({ code: "000000", data: { balance: 5000, dailyBalance: 5000, availableBalance: 5000 } })
    }
    throw new Error(`unexpected ${path}`)
  }
  const credential = {
    session,
    dailyQuota: 5000,
    dailyCycleDate: _pure.beijingCycleDate(now),
  }

  await readUsage(credential, { now, fetcher })
  const first = JSON.parse(readFileSync(paths.statsPath, "utf8"))
  assert.equal(first.total, 2, "个人冷读：身份 + 余额")
  assert.equal(first.byKind.identity, 1)
  assert.equal(first.byKind.balance, 1)

  await readUsage(credential, { now: now + 1000, fetcher })
  const cached = JSON.parse(readFileSync(paths.statsPath, "utf8"))
  assert.equal(cached.total, 2, "60 秒缓存命中不应新增请求")
  assert.equal(calls.length, 2)
})

test("流水每翻一页分别计数；网络失败也按一次发送尝试计数", async () => {
  const paths = setup()
  const recordsCalls = []
  const ledgerFetcher = async (url) => {
    const page = Number(new URL(String(url)).searchParams.get("pageNo") || 1)
    recordsCalls.push(page)
    if (page === 1) {
      return json({
        code: "000000",
        data: { total: 3, list: [{ direction: "credit" }, { direction: "credit" }] },
      })
    }
    return json({ code: "000000", data: { total: 3, list: [{ direction: "credit" }] } })
  }
  await fetchDailyLedger("s", _pure.beijingCycleDate(Date.now()), ledgerFetcher)
  assert.deepEqual(recordsCalls, [1, 2])

  const before = JSON.parse(readFileSync(paths.statsPath, "utf8"))
  assert.equal(before.byKind.records, 2)

  await assert.rejects(() => fetchBalances("s", async () => {
    throw Object.assign(new Error("connection reset"), { code: "ECONNRESET" })
  }))
  const after = JSON.parse(readFileSync(paths.statsPath, "utf8"))
  assert.equal(after.byKind.balance, 1, "连接失败也说明请求已经发出")
})

test("未登录/空 session 在发出前就失败，不污染计数", async () => {
  const paths = setup()
  await assert.rejects(() => tokenRequest("GET", "/api/v1/points/balance", "", undefined, "积分查询", async () => {
    throw new Error("should not fetch")
  }))
  assert.equal(existsSync(paths.statsPath), false)
})

test("可使用 LOOMY_USAGE_REQUEST_LOG 覆盖日志路径", () => {
  const previous = process.env.LOOMY_USAGE_REQUEST_LOG
  try {
    const explicit = join(tempPaths().dir, "custom.jsonl")
    process.env.LOOMY_USAGE_REQUEST_LOG = explicit
    assert.equal(usageRequestLogPath(), explicit)
  } finally {
    if (previous === undefined) delete process.env.LOOMY_USAGE_REQUEST_LOG
    else process.env.LOOMY_USAGE_REQUEST_LOG = previous
  }
})
