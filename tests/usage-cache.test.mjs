// 额度缓存的新鲜度：展示轮询用自适应长 TTL，聊天前的额度闸固定 60 秒。
import { test } from "node:test"
import assert from "node:assert/strict"

import {
  readUsage,
  usageCacheTtlMs,
  clearUsageCache,
} from "../src/usage.mjs"
import {
  USAGE_CACHE_TTL_MS,
  USAGE_CACHE_TTL_LONG_MS,
  USAGE_CACHE_LONG_TTL_MIN_POINTS,
  USAGE_FAIL_TTL_MS,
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
    if (path === "/api/v1/user/identity") return json({ currentTeamId: "" })
    if (path === "/api/v1/points/balance") {
      if (gated) await gate
      return json({ balance: 0, dailyBalance: daily, availableBalance: daily })
    }
    throw new Error(`unexpected ${path}`)
  }
  return { fetcher, calls, release: () => release() }
}

test("TTL 选择：剩余充足 10 分钟，临近耗尽 / 读不出剩余都退回 60 秒", () => {
  const personal = (remaining) => ({
    windows: [{ name: "今日积分", limit: 5000, amount: 5000 - remaining }],
  })
  assert.equal(usageCacheTtlMs(personal(USAGE_CACHE_LONG_TTL_MIN_POINTS + 1)), USAGE_CACHE_TTL_LONG_MS)
  assert.equal(usageCacheTtlMs(personal(USAGE_CACHE_LONG_TTL_MIN_POINTS)), USAGE_CACHE_TTL_MS)
  assert.equal(usageCacheTtlMs(personal(0)), USAGE_CACHE_TTL_MS)
  assert.equal(usageCacheTtlMs({ windows: [{ name: "今日积分", aside: true }] }), USAGE_CACHE_TTL_MS)
  assert.equal(usageCacheTtlMs({ error: "boom", windows: [] }), USAGE_FAIL_TTL_MS)
  assert.equal(usageCacheTtlMs({ _team: { balance: 900, remaining: 1200 }, windows: [] }), USAGE_CACHE_TTL_MS)
  assert.equal(usageCacheTtlMs({ _team: { balance: 5000, remaining: 4000 }, windows: [] }), USAGE_CACHE_TTL_LONG_MS)
  assert.equal(usageCacheTtlMs({ _team: { balance: 5000 }, windows: [] }), USAGE_CACHE_TTL_LONG_MS)
})

test("展示轮询：剩余充足时 60 秒内不重查，10 分钟后才刷新", async () => {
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

test("剩余低于阈值仍按 60 秒刷新", async () => {
  clearUsageCache()
  const { fetcher, calls } = personalStub({ daily: 500 })
  const cred = credential()
  await readUsage(cred, { now: NOW, fetcher })
  await readUsage(cred, { now: NOW + USAGE_CACHE_TTL_MS, fetcher })
  assert.equal(calls.filter((p) => p.endsWith("/points/balance")).length, 2)
})

test("聊天前的额度闸用 maxAgeMs 把长 TTL 压回 60 秒", async () => {
  clearUsageCache()
  const { fetcher, calls } = personalStub({ daily: 3500 })
  const cred = credential()
  await readUsage(cred, { now: NOW, fetcher })
  await readUsage(cred, { now: NOW + USAGE_CACHE_TTL_MS + 1, fetcher, maxAgeMs: USAGE_CACHE_TTL_MS })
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
    if (path === "/api/v1/user/identity") return json({ currentTeamId: "" })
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
