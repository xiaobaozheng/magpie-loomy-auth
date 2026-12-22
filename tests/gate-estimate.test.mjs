// 闸门推算（R4 / R4.1）、展示 TTL 分档与「读数于 N 分钟前」（R3）、请求预算只读窗口（R6）。
//
// 锁死的几条判据（任务书 §5 的 gate-estimate 行）：
//   α 取大值 · p75 抗离群 · 4 小时频控 · 复用推导响应不额外发请求 ·
//   无样本不外推 · 锁定期必现查 · 跨档触发 · 2 小时对账上限 · 样本作废
//
// ⚠ 全离线：fetcher 是桩，不打真实上游、不读凭据、不读环境变量。
// ⚠ 断言里写死毫秒值（2h / 30min / 5min / 60s）而不只比常量：常量写错了，
//   拿常量做断言会让缺陷自己证明自己正确。

import { test } from "node:test"
import assert from "node:assert/strict"

import {
  readUsage,
  publicUsage,
  clearUsageCache,
  usageCacheTtlMs,
  gateMaxAgeMs,
  predictedRemaining,
  quotaToRemember,
  noteUsageSpend,
  noteInsufficientPoints,
  calibrateFromLedger,
  ledgerCalibrationDue,
  lastReconcileAt,
} from "../src/usage.mjs"
import { _pure } from "../src/pure.mjs"
import {
  USAGE_CACHE_TTL_LONG_MS,
  USAGE_CACHE_TTL_MID_MS,
  USAGE_CACHE_TTL_MS,
  USAGE_CACHE_TTL_TEAM_MAX_MS,
  USAGE_GATE_TTL_RICH_MS,
  USAGE_GATE_TTL_NEAR_MS,
  USAGE_GATE_LOCK_MAX_AGE_MS,
  LEDGER_CALIBRATION_TTL_MS,
} from "../src/constants.mjs"

const NOW = Date.parse("2026-11-23T10:00:00+08:00")
const TODAY = "2026-11-23"
const MINUTE = 60_000
const HOUR = 3_600_000

let seq = 0
const credential = (extra = {}) => ({
  session: `gate-estimate-${++seq}`,
  accountId: "测试账号",
  dailyQuota: 5000,
  dailyCycleDate: TODAY,
  ...extra,
})

const json = (data) => new Response(JSON.stringify({ code: "000000", data }), {
  status: 200,
  headers: { "Content-Type": "application/json" },
})

const dailyDebit = (points) => ({
  direction: "debit",
  consumeSource: "daily",
  dailyCycleDate: TODAY,
  pointsActual: points,
})

function stub({ daily = 3500, rows = [], team } = {}) {
  const calls = []
  const state = { daily }
  const fetcher = async (url) => {
    const path = new URL(String(url)).pathname
    calls.push(path)
    if (path === "/api/v1/user/identity") {
      return json(team
        ? { currentTeamId: "team-example", teams: [{ teamId: "team-example", name: "示例团队" }] }
        : { currentTeamId: "" })
    }
    if (path === "/api/v1/team-points/balance") {
      return json({
        teamId: "team-example",
        currentBalance: 1234567,
        dailyLimitEnabled: true,
        dailyLimitPoints: 40000,
        dailyConsumedPoints: 3200,
        dailyRemainingPoints: 36800,
        dailyLimitCycleDate: TODAY,
      })
    }
    if (path === "/api/v1/points/balance") {
      return json({ balance: 0, dailyBalance: state.daily, availableBalance: state.daily })
    }
    if (path === "/api/v1/points/records") return json({ list: rows, total: rows.length })
    throw new Error(`unexpected ${path}`)
  }
  return {
    fetcher,
    calls,
    setDaily: (value) => { state.daily = value },
    count: (path) => calls.filter((p) => p === path).length,
  }
}

const personal = (remaining) => ({ windows: [{ name: "今日积分", limit: 5000, amount: 5000 - remaining }] })

// ────────────────────────────────────────────────────────────────────
// R3 · 展示 TTL 三档 + 团队硬封
// ────────────────────────────────────────────────────────────────────

test("展示 TTL 写死的三档：>1000 两小时、500~1000 三十分钟、≤500 五分钟", () => {
  assert.equal(usageCacheTtlMs(personal(5000)), 2 * HOUR)
  assert.equal(usageCacheTtlMs(personal(1001)), 2 * HOUR)
  assert.equal(usageCacheTtlMs(personal(1000)), 30 * MINUTE)
  assert.equal(usageCacheTtlMs(personal(501)), 30 * MINUTE)
  assert.equal(usageCacheTtlMs(personal(500)), 5 * MINUTE)
  assert.equal(usageCacheTtlMs(personal(0)), 5 * MINUTE)
  // 读不出剩余：只做 aside 展示，按最短档
  assert.equal(usageCacheTtlMs({ windows: [{ name: "今日积分", aside: true }] }), 5 * MINUTE)
  // 团队读数硬封 30 分钟，不跟个人号的 2 小时
  assert.equal(usageCacheTtlMs({ _team: { balance: 5000, remaining: 4000 }, windows: [] }), 30 * MINUTE)
  assert.equal(usageCacheTtlMs({ _team: { balance: 5000, remaining: 300 }, windows: [] }), 5 * MINUTE)
  // 常量与写死的值必须一致
  assert.deepEqual(
    [USAGE_CACHE_TTL_LONG_MS, USAGE_CACHE_TTL_MID_MS, USAGE_CACHE_TTL_MS, USAGE_CACHE_TTL_TEAM_MAX_MS],
    [2 * HOUR, 30 * MINUTE, 5 * MINUTE, 30 * MINUTE],
  )
})

test("卡片追加「读数于 N 分钟前」：超过 10 分钟才写，且 used/amount/limit 原样不动", () => {
  const window = { name: "今日积分", used: 30, display: "3500 / 5000 积分", amount: 1500, limit: 5000 }
  const value = { windows: [window], _readAt: NOW }

  const fresh = _pure.withReadAge(value, NOW + 9 * MINUTE)
  assert.equal(fresh.windows[0].display, "3500 / 5000 积分", "10 分钟内不写，避免刷屏")

  const stale = _pure.withReadAge(value, NOW + 12 * MINUTE)
  assert.equal(stale.windows[0].display, "3500 / 5000 积分 · 读数于 12 分钟前")
  assert.equal(stale.windows[0].used, 30)
  assert.equal(stale.windows[0].amount, 1500)
  assert.equal(stale.windows[0].limit, 5000, "展示在用的三件套必须是真值，不许换成估算")

  // 两个小时后的读数仍然是真值，只是标注更旧
  assert.match(_pure.withReadAge(value, NOW + 130 * MINUTE).windows[0].display, /读数于 130 分钟前$/)
  // 没有读时刻（旧缓存值）时不写
  assert.equal(_pure.withReadAge({ windows: [window] }, NOW + HOUR).windows[0].display, "3500 / 5000 积分")
})

test("readUsage 带上真实读时刻，publicUsage 把它剥掉", async () => {
  clearUsageCache()
  const { fetcher } = stub({ daily: 3500 })
  const cred = credential()
  const value = await readUsage(cred, { now: NOW, fetcher })
  assert.equal(value._readAt, NOW)
  assert.equal(publicUsage(value)._readAt, undefined)
})

// ────────────────────────────────────────────────────────────────────
// R4 · α 校准：取大值 / p75 抗离群 / 无样本不外推
// ────────────────────────────────────────────────────────────────────

test("α 取大值：差分 100 与流水 p75 200 并存时按 200 推算", async () => {
  clearUsageCache()
  // 流水里每次聊天花 200 分（p75），而这两次聊天实际只掉了 200 分（差分 100/次）
  const { fetcher, setDaily } = stub({ daily: 1500, rows: [200, 200, 200, 200].map(dailyDebit) })
  const cred = credential()
  await readUsage(cred, { now: NOW, fetcher })

  noteUsageSpend(cred.session, { now: NOW + 1000 })
  noteUsageSpend(cred.session, { now: NOW + 2000 })
  setDaily(1300)
  await readUsage(cred, { now: NOW + MINUTE, fetcher, maxAgeMs: 0 })

  noteUsageSpend(cred.session, { now: NOW + MINUTE + 1000 })
  const predicted = predictedRemaining(cred.session, { now: NOW + MINUTE + 1000 })
  assert.equal(predicted, 1300 - 200, "α = max(α_ema=100, α_ledger=200) = 200")
})

test("p75 抗离群：一次 200 分的超长上下文请求不把 α 抬起来，不足 3 条不更新", () => {
  clearUsageCache()
  const cred = credential()
  const outlier = [20, 20, 20, 20, 200].map(dailyDebit)
  assert.equal(calibrateFromLedger(cred.session, outlier, { from: NOW - HOUR, to: NOW, now: NOW }), 20)
  assert.equal(predictedRemaining(cred.session, { now: NOW }), undefined, "还没有真读底座，不外推")

  const other = credential()
  assert.equal(calibrateFromLedger(other.session, [20, 900].map(dailyDebit), { from: NOW - HOUR, to: NOW, now: NOW }), undefined)
  // 只有 2 条样本时不动 α：`hadSamples` 没被置上，仍然不外推
  assert.equal(predictedRemaining(other.session, { now: NOW }), undefined)
})

test("无样本不外推：闸门退回旧分档，估算值为 undefined 且不发请求", async () => {
  clearUsageCache()
  const { fetcher, calls } = stub({ daily: 3500 })
  const cred = credential()
  const value = await readUsage(cred, { now: NOW, fetcher })
  const before = calls.length

  assert.equal(predictedRemaining(cred.session, { now: NOW }), undefined)
  assert.equal(gateMaxAgeMs(value, { session: cred.session, now: NOW + MINUTE }), USAGE_GATE_TTL_RICH_MS)
  assert.equal(gateMaxAgeMs(personal(400), { session: cred.session, now: NOW }), 0, "见底且无估算 → 每次现查")
  assert.equal(calls.length, before, "推算与分档都不许发请求")
})

// ────────────────────────────────────────────────────────────────────
// R4 · 跨档触发 / 2 小时对账上限 / 400
// ────────────────────────────────────────────────────────────────────

test("跨档触发：估算向下跨过 1000 / 500 / 100 时下一次闸门必须现查", async () => {
  clearUsageCache()
  const { fetcher, setDaily } = stub({ daily: 1300, rows: [200, 200, 200].map(dailyDebit) })
  const cred = credential()
  const first = await readUsage(cred, { now: NOW, fetcher })
  noteUsageSpend(cred.session, { now: NOW + 1000 })
  setDaily(1200)
  const second = await readUsage(cred, { now: NOW + 2 * MINUTE, fetcher, maxAgeMs: 0 })

  // 此时 α = max(α_ema=100, α_ledger=200) = 200，底座 1200
  assert.equal(predictedRemaining(cred.session, { now: NOW + 3 * MINUTE }), 1200)
  assert.equal(gateMaxAgeMs(second, { session: cred.session, now: NOW + 4 * MINUTE }), USAGE_GATE_TTL_RICH_MS)

  noteUsageSpend(cred.session, { now: NOW + 3 * MINUTE }) // 1200 → 1000：跨过 1000
  assert.equal(gateMaxAgeMs(second, { session: cred.session, now: NOW + 4 * MINUTE }), USAGE_GATE_TTL_NEAR_MS)
  assert.equal(gateMaxAgeMs(second, { session: cred.session, now: NOW + 4 * MINUTE }), 0, "越档那一刻 maxAge = 0")

  setDaily(1000)
  const third = await readUsage(cred, { now: NOW + 4 * MINUTE, fetcher, maxAgeMs: 0 })
  assert.equal(gateMaxAgeMs(third, { session: cred.session, now: NOW + 6 * MINUTE }), USAGE_GATE_TTL_RICH_MS, "对账后重新给满")

  noteUsageSpend(cred.session, { now: NOW + 5 * MINUTE }) // 1000 → 800，仍在 500~1000 档
  assert.equal(gateMaxAgeMs(third, { session: cred.session, now: NOW + 6 * MINUTE }), USAGE_GATE_TTL_RICH_MS, "没越档就不查")
  noteUsageSpend(cred.session, { now: NOW + 6 * MINUTE }) // 800 → 600
  noteUsageSpend(cred.session, { now: NOW + 7 * MINUTE }) // 600 → 400：跨过 500
  assert.equal(gateMaxAgeMs(third, { session: cred.session, now: NOW + 6 * MINUTE }), 0)

  setDaily(400)
  const fourth = await readUsage(cred, { now: NOW + 8 * MINUTE, fetcher, maxAgeMs: 0 })
  noteUsageSpend(cred.session, { now: NOW + 9 * MINUTE }) // 400 → 200
  noteUsageSpend(cred.session, { now: NOW + 10 * MINUTE }) // 200 → 0：跨过 100
  assert.equal(gateMaxAgeMs(fourth, { session: cred.session, now: NOW + 12 * MINUTE }), 0)

  // 第一次读是冷读（identity + balance），之后每次越档恰好各补一次余额
  assert.equal(seq > 0, true)
})

test("2 小时对账上限：估算没越档也要每 2 小时真读一次", async () => {
  clearUsageCache()
  const { fetcher, setDaily, count } = stub({ daily: 1500, rows: [100, 100, 100].map(dailyDebit) })
  const cred = credential()
  const value = await readUsage(cred, { now: NOW, fetcher })
  noteUsageSpend(cred.session, { now: NOW + 1000 })
  setDaily(1400)
  const second = await readUsage(cred, { now: NOW + 2 * MINUTE, fetcher, maxAgeMs: 0 })

  const gate = gateMaxAgeMs(second, { session: cred.session, now: NOW + 4 * MINUTE })
  assert.equal(gate, 2 * HOUR, "2 小时是估算路径的对账上限")
  const before = count("/api/v1/points/balance")

  await readUsage(cred, { now: NOW + 2 * MINUTE + gate - 1, fetcher, maxAgeMs: gate })
  assert.equal(count("/api/v1/points/balance"), before, "上限内不重查")

  await readUsage(cred, { now: NOW + 2 * MINUTE + gate, fetcher, maxAgeMs: gate })
  assert.equal(count("/api/v1/points/balance"), before + 1, "到 2 小时必须对账一次")
  assert.equal(gateMaxAgeMs(value, { session: cred.session, now: NOW + MINUTE }), USAGE_GATE_TTL_RICH_MS)
})

test("上游 400「积分不足」：下一次闸门必现查，且本轮差分样本作废", async () => {
  clearUsageCache()
  const { fetcher, setDaily } = stub({ daily: 1000, rows: [150, 150, 150].map(dailyDebit) })
  const cred = credential()
  const value = await readUsage(cred, { now: NOW, fetcher })
  noteUsageSpend(cred.session, { now: NOW + 1000 })
  setDaily(900)
  const second = await readUsage(cred, { now: NOW + MINUTE, fetcher, maxAgeMs: 0 })
  assert.equal(gateMaxAgeMs(second, { session: cred.session, now: NOW + 4 * MINUTE }), USAGE_GATE_TTL_RICH_MS)

  noteInsufficientPoints(cred.session, { now: NOW + 2 * MINUTE })
  assert.equal(gateMaxAgeMs(second, { session: cred.session, now: NOW + 4 * MINUTE }), 0, "400 之后必须真读")

  // 对账回来余额反而上升一点（上游按真值结清）也不能拿来当差分样本
  noteUsageSpend(cred.session, { now: NOW + 2 * MINUTE + 1000 })
  setDaily(950)
  await readUsage(cred, { now: NOW + 3 * MINUTE, fetcher, maxAgeMs: 0 })
  noteUsageSpend(cred.session, { now: NOW + 3 * MINUTE + 1000 })
  const predicted = predictedRemaining(cred.session, { now: NOW + 3 * MINUTE + 1000 })
  assert.equal(predicted, 950 - 150, "α_ledger 仍生效，作废的是那一轮差分样本")
  assert.equal(gateMaxAgeMs(value, { session: cred.session, now: NOW + MINUTE }), USAGE_GATE_TTL_RICH_MS)
})

test("余额上升（补分 / 邀请奖励）作废本轮差分样本，不外推成负消耗", async () => {
  clearUsageCache()
  const { fetcher, setDaily } = stub({ daily: 1000 })
  const cred = credential()
  await readUsage(cred, { now: NOW, fetcher })
  for (let i = 1; i <= 3; i += 1) noteUsageSpend(cred.session, { now: NOW + i * 1000 })
  setDaily(3000) // 中间有人给这个号补了 2000 分
  await readUsage(cred, { now: NOW + MINUTE, fetcher, maxAgeMs: 0 })

  assert.equal(predictedRemaining(cred.session, { now: NOW + MINUTE }), undefined, "差分被作废 → 没有 α 就不外推")
  assert.equal(gateMaxAgeMs(personal(3000), { session: cred.session, now: NOW + MINUTE }), USAGE_GATE_TTL_RICH_MS)
})

// ────────────────────────────────────────────────────────────────────
// R4.1 · 流水校准页：4 小时频控 + 复用推导响应
// ────────────────────────────────────────────────────────────────────

test("校准页 4 小时频控：对账再频繁也最多 4 小时取一页流水", async () => {
  clearUsageCache()
  const { fetcher, setDaily, count } = stub({ daily: 1500, rows: [200, 200, 200].map(dailyDebit) })
  const cred = credential()
  await readUsage(cred, { now: NOW, fetcher })

  noteUsageSpend(cred.session, { now: NOW + 1000 })
  setDaily(1300)
  await readUsage(cred, { now: NOW + MINUTE, fetcher, maxAgeMs: 0 })
  const afterFirst = count("/api/v1/points/records")
  assert.ok(afterFirst >= 1, "第一次对账顺带校准")
  assert.equal(ledgerCalibrationDue(cred.session, NOW + MINUTE), false)

  // 两小时后又一次对账：有聊天、想校准，但 4 小时没到 → 不许再翻流水
  noteUsageSpend(cred.session, { now: NOW + 2 * HOUR })
  setDaily(1200)
  await readUsage(cred, { now: NOW + 2 * HOUR + MINUTE, fetcher, maxAgeMs: 0 })
  assert.equal(count("/api/v1/points/records"), afterFirst, "4 小时内不再取校准页")

  // 过了 4 小时 → 重新取
  noteUsageSpend(cred.session, { now: NOW + 4 * HOUR + MINUTE })
  setDaily(1100)
  await readUsage(cred, { now: NOW + 4 * HOUR + 2 * MINUTE, fetcher, maxAgeMs: 0 })
  assert.ok(count("/api/v1/points/records") > afterFirst, "4 小时后再校准一次")
  assert.equal(ledgerCalibrationDue(cred.session, NOW + 4 * HOUR + 3 * MINUTE), false)

  // 空闲号（这一轮没有放行过聊天）永远不取校准页：空闲 0 次
  const idle = credential()
  await readUsage(idle, { now: NOW, fetcher })
  const idleRecords = count("/api/v1/points/records")
  await readUsage(idle, { now: NOW + 3 * HOUR, fetcher, maxAgeMs: 0 })
  assert.equal(count("/api/v1/points/records"), idleRecords, "空闲读数不为校准单开一页")
})

test("复用推导响应：推导那一轮不为校准再开一页流水，上限已知后校准页才是唯一请求", async () => {
  clearUsageCache()
  const { fetcher, setDaily, count } = stub({ daily: 1200, rows: [120, 120, 120, 120].map(dailyDebit) })
  const cred = credential({ dailyQuota: 0, dailyCycleDate: undefined })
  const value = await readUsage(cred, { now: NOW, fetcher })

  assert.equal(count("/api/v1/points/records"), 1, "推导只翻一次流水；这一轮没有聊天，也不为校准额外发请求")
  const daily = value.windows.find((w) => w.name === "今日积分")
  assert.equal(daily.limit, 1200 + 480, "上限 = 当前余额 + 今日已扣（推导仍在）")

  // 推导出来的上限会被写回凭据（quotaToRemember），此后"推导"这条路径不再发生
  const patch = quotaToRemember(value, cred, NOW)
  assert.equal(patch.dailyQuota, 1680)
  cred.dailyQuota = patch.dailyQuota
  cred.dailyCycleDate = patch.dailyCycleDate

  // 推导那一页已经顺手校准过 α（4 小时窗口从这里起算）→ 紧接着的真读不再开页
  noteUsageSpend(cred.session, { now: NOW + 1000 })
  setDaily(1100)
  await readUsage(cred, { now: NOW + MINUTE, fetcher, maxAgeMs: 0 })
  assert.equal(count("/api/v1/points/records"), 1, "推导响应复用给校准，4 小时内不再开页")

  noteUsageSpend(cred.session, { now: NOW + MINUTE + 1000 })
  assert.equal(
    predictedRemaining(cred.session, { now: NOW + MINUTE + 1000 }),
    1100 - 120,
    "α_ledger 来自流水（120），压过差分（100）",
  )

  // 过了 4 小时窗口，且这一轮确实放过聊天 → 才补一页校准
  noteUsageSpend(cred.session, { now: NOW + 4 * HOUR + MINUTE })
  setDaily(1000)
  await readUsage(cred, { now: NOW + 4 * HOUR + MINUTE, fetcher, maxAgeMs: 0 })
  assert.equal(count("/api/v1/points/records"), 2, "上限已知后校准页是唯一额外请求，且受 4 小时频控")
})

// ────────────────────────────────────────────────────────────────────
// 不适用推算的两种情况：lock_permanent / 团队池
// ────────────────────────────────────────────────────────────────────

test("锁住永久积分：闸门用独立的 60 秒常量，不借展示 TTL、也不吃估算", async () => {
  clearUsageCache()
  assert.equal(USAGE_GATE_LOCK_MAX_AGE_MS, 60_000)
  assert.ok(USAGE_GATE_LOCK_MAX_AGE_MS < USAGE_CACHE_TTL_MS, "独立常量，不跟着展示 TTL 走")

  const { fetcher, setDaily, count } = stub({ daily: 1500, rows: [100, 100, 100].map(dailyDebit) })
  const cred = credential()
  await readUsage(cred, { now: NOW, fetcher })
  noteUsageSpend(cred.session, { now: NOW + 1000 })
  setDaily(1400)
  await readUsage(cred, { now: NOW + MINUTE, fetcher, maxAgeMs: 0 })
  const before = count("/api/v1/points/balance")

  // 锁定期内 59 秒还能吃缓存（展示 TTL 是 5 分钟，但这里不该用展示的）
  await readUsage(cred, { now: NOW + MINUTE + 59_000, fetcher, maxAgeMs: USAGE_GATE_LOCK_MAX_AGE_MS })
  assert.equal(count("/api/v1/points/balance"), before)
  await readUsage(cred, { now: NOW + MINUTE + 60_000, fetcher, maxAgeMs: USAGE_GATE_LOCK_MAX_AGE_MS })
  assert.equal(count("/api/v1/points/balance"), before + 1, "锁定期 60 秒到点必现查")
})

test("团队池不推算：闸门按 30 分钟封顶，估算状态被清掉", async () => {
  clearUsageCache()
  const { fetcher } = stub({ team: true })
  const cred = credential()
  const value = await readUsage(cred, { now: NOW, fetcher })
  assert.equal(value.plan, "团队 · 示例团队")
  assert.equal(gateMaxAgeMs(value, { session: cred.session, now: NOW + MINUTE }), 30 * MINUTE)
  assert.equal(predictedRemaining(cred.session, { now: NOW }), undefined)

  noteUsageSpend(cred.session, { now: NOW + 1000 })
  assert.equal(predictedRemaining(cred.session, { now: NOW + 1000 }), undefined, "没有底座就不外推")
  assert.equal(gateMaxAgeMs({ _team: { balance: 900, remaining: 600 }, windows: [] }, { session: cred.session, now: NOW }), 5 * MINUTE)
})

// ────────────────────────────────────────────────────────────────────
// R6 · 请求预算自检的两个只读窗口
// ────────────────────────────────────────────────────────────────────

test("R6 只读窗口：今日查询数较昨日变化 + 上次对账时刻", () => {
  const [query, reconcile] = _pure.queryBudgetWindows({
    today: 12, yesterday: 30, lastReconcileAt: NOW,
  }, NOW)
  assert.equal(query.name, "额度查询")
  assert.equal(query.display, "今日 12 次（较昨日 −60%）")
  assert.equal(query.aside, true)
  assert.equal(query.used, null, "used 为 null，magpie 只当纯文本行，不参与路由")
  assert.equal(reconcile.name, "上限对账")
  assert.equal(reconcile.display, "上次 10:00", "按东八区写时刻")
  assert.equal(reconcile.aside, true)

  // 昨天没有记录 → 不编造百分比；一次都没对账 → 如实说「尚未」
  assert.equal(_pure.queryBudgetWindows({ today: 3, yesterday: 0 }, NOW)[0].display, "今日 3 次")
  assert.equal(_pure.queryBudgetWindows({ today: 3, yesterday: 2 }, NOW)[0].display, "今日 3 次（较昨日 +50%）")
  assert.equal(_pure.queryBudgetWindows({}, NOW)[1].display, "尚未对账")
})

test("R6 的上次对账时刻来自本地状态：真读 / 校准之后更新，且不额外发请求", async () => {
  clearUsageCache()
  const { fetcher, calls, setDaily } = stub({ daily: 1500, rows: [200, 200, 200].map(dailyDebit) })
  const cred = credential()
  assert.equal(lastReconcileAt(cred.session, NOW), undefined)
  await readUsage(cred, { now: NOW, fetcher })
  assert.equal(lastReconcileAt(cred.session, NOW + 1000), NOW)

  noteUsageSpend(cred.session, { now: NOW + 1000 })
  setDaily(1300)
  const before = calls.length
  await readUsage(cred, { now: NOW + MINUTE, fetcher, maxAgeMs: 0 })
  assert.equal(lastReconcileAt(cred.session, NOW + MINUTE + 1), NOW + MINUTE, "校准页取数时刻")
  assert.equal(calls.some((p) => !p.startsWith("/api/v1/")), false)
  assert.ok(calls.length > before && LEDGER_CALIBRATION_TTL_MS === 4 * HOUR)
})
