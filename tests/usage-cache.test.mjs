// 额度缓存的新鲜度：展示轮询按剩余量分三档（2h/30min/5min，团队读数硬封 30min），
// 聊天前的额度闸改走推算（见 tests/gate-estimate.test.mjs），无样本时退回旧分档。
import { test } from "node:test"
import assert from "node:assert/strict"

import {
  readUsage,
  usageCacheTtlMs,
  gateMaxAgeMs,
  peekUsage,
  clearUsageCache,
} from "../src/usage.mjs"
import {
  USAGE_CACHE_TTL_MS,
  USAGE_CACHE_TTL_MID_MS,
  USAGE_CACHE_TTL_LONG_MS,
  USAGE_CACHE_TTL_TEAM_MAX_MS,
  USAGE_CACHE_LONG_TTL_MIN_POINTS,
  USAGE_FAIL_TTL_MS,
  USAGE_GATE_TTL_RICH_MS,
  USAGE_GATE_TTL_MID_MS,
  USAGE_GATE_TTL_UNKNOWN_MS,
} from "../src/constants.mjs"

const NOW = Date.parse("2026-11-23T10:00:00+08:00")
const TODAY = "2026-11-23"
const json = (data) => new Response(JSON.stringify({ code: "000000", data }), {
  status: 200, headers: { "Content-Type": "application/json" },
})

let seq = 0
const credential = () => ({
  session: `usage-cache-${++seq}`,
  accountId: "测试账号",
  dailyQuota: 5000,
  dailyCycleDate: TODAY,
})

function personalStub({ daily = 3500, gated = false } = {}) {
  const calls = []
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const fetcher = async (url) => {
    const path = new URL(String(url)).pathname
    calls.push(path)
    // 真实上游一定回 teams；缺它时身份不做缓存（「从未加入团队」无从判断）。
    if (path === "/api/v1/user/identity") return json({ currentTeamId: "", teams: [] })
    if (path === "/api/v1/points/balance") {
      if (gated) await gate
      return json({ balance: 0, dailyBalance: daily, availableBalance: daily })
    }
    throw new Error(`unexpected ${path}`)
  }
  return { fetcher, calls, release: () => release() }
}

test("TTL 选择：剩余充足 2 小时、不宽裕 30 分钟、见底 / 读不出剩余 5 分钟", () => {
  const personal = (remaining) => ({
    windows: [{ name: "今日积分", limit: 5000, amount: 5000 - remaining }],
  })
  assert.equal(usageCacheTtlMs(personal(USAGE_CACHE_LONG_TTL_MIN_POINTS + 1)), USAGE_CACHE_TTL_LONG_MS)
  assert.equal(usageCacheTtlMs(personal(USAGE_CACHE_LONG_TTL_MIN_POINTS)), USAGE_CACHE_TTL_MID_MS)
  assert.equal(usageCacheTtlMs(personal(501)), USAGE_CACHE_TTL_MID_MS)
  assert.equal(usageCacheTtlMs(personal(500)), USAGE_CACHE_TTL_MS)
  assert.equal(usageCacheTtlMs(personal(0)), USAGE_CACHE_TTL_MS)
  assert.equal(usageCacheTtlMs({ windows: [{ name: "今日积分", aside: true }] }), USAGE_CACHE_TTL_MS)
  assert.equal(usageCacheTtlMs({ error: "boom", windows: [] }), USAGE_FAIL_TTL_MS)
  // 团队读数：按剩余量分档后**硬封 30 分钟** —— 共享池被队友花掉的部分本地看不见
  assert.equal(usageCacheTtlMs({ _team: { balance: 900, remaining: 600 }, windows: [] }), USAGE_CACHE_TTL_TEAM_MAX_MS)
  assert.equal(usageCacheTtlMs({ _team: { balance: 900, remaining: 500 }, windows: [] }), USAGE_CACHE_TTL_MS)
  assert.equal(usageCacheTtlMs({ _team: { balance: 5000, remaining: 4000 }, windows: [] }), USAGE_CACHE_TTL_TEAM_MAX_MS)
  assert.equal(usageCacheTtlMs({ _team: { balance: 5000 }, windows: [] }), USAGE_CACHE_TTL_TEAM_MAX_MS)
})

test("额度闸分档：无估算时剩余充足 2 小时、偏少 5 分钟、见底必须现查", () => {
  const personal = (remaining) => ({
    windows: [{ name: "今日积分", limit: 5000, amount: 5000 - remaining }],
  })
  assert.equal(gateMaxAgeMs(personal(5000)), USAGE_GATE_TTL_RICH_MS)
  assert.equal(gateMaxAgeMs(personal(USAGE_CACHE_LONG_TTL_MIN_POINTS + 1)), USAGE_GATE_TTL_RICH_MS)
  assert.equal(gateMaxAgeMs(personal(USAGE_CACHE_LONG_TTL_MIN_POINTS)), USAGE_GATE_TTL_MID_MS)
  assert.equal(gateMaxAgeMs(personal(501)), USAGE_GATE_TTL_MID_MS)
  assert.equal(gateMaxAgeMs(personal(500)), 0)
  assert.equal(gateMaxAgeMs(personal(0)), 0)
  assert.equal(gateMaxAgeMs({ windows: [{ name: "今日积分", aside: true }] }), USAGE_GATE_TTL_UNKNOWN_MS)
  assert.equal(gateMaxAgeMs({ error: "boom", windows: [] }), USAGE_GATE_TTL_UNKNOWN_MS)
  assert.equal(gateMaxAgeMs(undefined), USAGE_GATE_TTL_UNKNOWN_MS)
})

test("peekUsage 只读缓存：不触发请求，跨业务日视为没有", async () => {
  clearUsageCache()
  const { fetcher, calls } = personalStub({ daily: 3500 })
  const cred = credential()
  assert.equal(peekUsage(cred, { now: NOW }), undefined)
  await readUsage(cred, { now: NOW, fetcher })
  const before = calls.length
  assert.equal(peekUsage(cred, { now: NOW + 1000 }).balance, "3500 积分")
  assert.equal(calls.length, before, "peekUsage 不许发请求")
  assert.equal(peekUsage(cred, { now: NOW + 86_400_000 }), undefined)
})

test("展示轮询：剩余充足时 60 秒内不重查，2 小时后才刷新", async () => {
  clearUsageCache()
  const { fetcher, calls } = personalStub({ daily: 3500 })
  const cred = credential()
  await readUsage(cred, { now: NOW, fetcher })
  assert.deepEqual(calls, ["/api/v1/user/identity", "/api/v1/points/balance"])

  await readUsage(cred, { now: NOW + USAGE_CACHE_TTL_MS + 1, fetcher })
  assert.equal(calls.length, 2, "长 TTL 内不重查")

  const value = await readUsage(cred, { now: NOW + USAGE_CACHE_TTL_LONG_MS, fetcher })
  assert.equal(value.balance, "3500 积分")
  assert.deepEqual(calls.slice(2), ["/api/v1/points/balance"], "个人身份已缓存，只补一次余额")
})

test("剩余不宽裕按 30 分钟刷新，见底才退回 5 分钟", async () => {
  clearUsageCache()
  const { fetcher, calls } = personalStub({ daily: 800 })
  const cred = credential()
  await readUsage(cred, { now: NOW, fetcher })
  await readUsage(cred, { now: NOW + USAGE_CACHE_TTL_MS, fetcher })
  assert.equal(calls.filter((p) => p.endsWith("/points/balance")).length, 1, "30 分钟档内不重查")
  await readUsage(cred, { now: NOW + USAGE_CACHE_TTL_MID_MS, fetcher })
  assert.equal(calls.filter((p) => p.endsWith("/points/balance")).length, 2)

  clearUsageCache()
  const near = personalStub({ daily: 450 })
  const nearCred = credential()
  await readUsage(nearCred, { now: NOW, fetcher: near.fetcher })
  await readUsage(nearCred, { now: NOW + USAGE_CACHE_TTL_MS, fetcher: near.fetcher })
  assert.equal(near.calls.filter((p) => p.endsWith("/points/balance")).length, 2, "见底按 5 分钟刷新")
})

test("聊天前的额度闸用 maxAgeMs 把长 TTL 压回短档", async () => {
  clearUsageCache()
  const { fetcher, calls } = personalStub({ daily: 3500 })
  const cred = credential()
  await readUsage(cred, { now: NOW, fetcher })
  await readUsage(cred, { now: NOW + USAGE_CACHE_TTL_MS + 1, fetcher, maxAgeMs: USAGE_CACHE_TTL_MS })
  assert.equal(calls.filter((p) => p.endsWith("/points/balance")).length, 2)
})

test("剩余见底时额度闸忽略缓存：1 秒后也必须现查", async () => {
  clearUsageCache()
  const { fetcher, calls } = personalStub({ daily: 450 })
  const cred = credential()
  await readUsage(cred, { now: NOW, fetcher })
  const at = NOW + 1
  await readUsage(cred, { now: at, fetcher, maxAgeMs: gateMaxAgeMs(peekUsage(cred, { now: at })) })
  assert.equal(calls.filter((p) => p.endsWith("/points/balance")).length, 2)
})

test("同一 session 的并发冷读共享一个在途请求", async () => {
  clearUsageCache()
  const { fetcher, calls, release } = personalStub({ daily: 3500, gated: true })
  const cred = credential()
  const a = readUsage(cred, { now: NOW, fetcher })
  const b = readUsage(cred, { now: NOW, fetcher })
  await new Promise((resolve) => setImmediate(resolve))
  release()
  assert.deepEqual(await a, await b)
  assert.equal(calls.filter((p) => p.endsWith("/points/balance")).length, 1, "并发只打一次余额")
})

test("在途时清缓存：新调用不复用旧请求，旧结果也不回写", async () => {
  clearUsageCache()
  let balanceCalls = 0
  let releaseSlow
  const slow = new Promise((resolve) => { releaseSlow = resolve })
  const calls = []
  const fetcher = async (url) => {
    const path = new URL(String(url)).pathname
    calls.push(path)
    // 真实上游一定回 teams；缺它时身份不做缓存（「从未加入团队」无从判断）。
    if (path === "/api/v1/user/identity") return json({ currentTeamId: "", teams: [] })
    balanceCalls += 1
    if (balanceCalls === 1) await slow
    return json({ balance: 0, dailyBalance: 3500, availableBalance: 3500 })
  }
  const cred = credential()
  const old = readUsage(cred, { now: NOW, fetcher })
  await new Promise((resolve) => setImmediate(resolve))
  clearUsageCache()
  const fresh = await readUsage(cred, { now: NOW + 1000, fetcher })
  assert.equal(fresh.balance, "3500 积分")
  releaseSlow()
  assert.equal((await old).balance, "3500 积分")
  const cached = await readUsage(cred, { now: NOW + 2000, fetcher })
  assert.equal(cached.balance, "3500 积分")
  assert.equal(balanceCalls, 2, "旧在途请求的结果没有额外触发第三次")
})
