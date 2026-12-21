import { test } from "node:test"
import assert from "node:assert/strict"

import { createOnboardingCache } from "../src/onboarding-cache.mjs"
import {
  ONBOARDING_TTL_MS,
  ONBOARDING_DONE_TTL_MS,
  ONBOARDING_FAIL_TTL_MS,
} from "../src/constants.mjs"

const cred = (session) => ({ session })
const win = { name: "新手任务", aside: true, display: "还剩 9500 积分可领" }

test("成功结果按 60 分钟缓存，过期后重查", async () => {
  let now = 1_000_000
  let calls = 0
  const cache = createOnboardingCache({
    now: () => now,
    fetchWindow: async () => (++calls, win),
  })
  const c = cred("S-onboarding-ttl")

  assert.deepEqual(await cache.windowFor(c), win)
  now += ONBOARDING_TTL_MS - 1
  assert.deepEqual(await cache.windowFor(c), win)
  assert.equal(calls, 1, "TTL 内不重查")

  now += 1
  assert.deepEqual(await cache.windowFor(c), win)
  assert.equal(calls, 2, "TTL 到了重新查")
})

test("失败只缓存 5 分钟并保留上次成功值，恢复后更新", async () => {
  let now = 0
  let fail = false
  let calls = 0
  const cache = createOnboardingCache({
    now: () => now,
    fetchWindow: async () => {
      calls++
      if (fail) throw new Error("network")
      return win
    },
  })
  const c = cred("S-onboarding-fail")

  assert.deepEqual(await cache.windowFor(c), win)
  now += ONBOARDING_TTL_MS
  fail = true
  assert.deepEqual(await cache.windowFor(c), win, "失败时保留上次成功值")
  assert.equal(calls, 2)

  now += ONBOARDING_FAIL_TTL_MS - 1
  assert.deepEqual(await cache.windowFor(c), win)
  assert.equal(calls, 2, "失败 TTL 内不重试")

  now += 1
  fail = false
  assert.deepEqual(await cache.windowFor(c), win)
  assert.equal(calls, 3, "失败 TTL 到后重试")
})

test("首次失败不抛错、返回 null，并在 5 分钟后重试", async () => {
  let now = 0
  let fail = true
  let calls = 0
  const cache = createOnboardingCache({
    now: () => now,
    fetchWindow: async () => {
      calls++
      if (fail) throw new Error("network")
      return win
    },
  })
  const c = cred("S-onboarding-first-fail")

  assert.equal(await cache.windowFor(c), null, "失败不抛错、不画这一格")
  now += ONBOARDING_FAIL_TTL_MS - 1
  assert.equal(await cache.windowFor(c), null)
  assert.equal(calls, 1)

  now += 1
  fail = false
  assert.deepEqual(await cache.windowFor(c), win)
  assert.equal(calls, 2)
})

test("同一 session 的并发调用共享同一个 in-flight 请求", async () => {
  let calls = 0
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const cache = createOnboardingCache({
    now: () => 0,
    fetchWindow: async () => {
      calls++
      await gate
      return win
    },
  })
  const c = cred("S-onboarding-inflight")

  const a = cache.windowFor(c)
  const b = cache.windowFor(c)
  release()
  assert.deepEqual(await a, win)
  assert.deepEqual(await b, win)
  assert.equal(calls, 1, "并发只打一次端点")
})

test("不同 session 各自缓存", async () => {
  let calls = 0
  const cache = createOnboardingCache({
    now: () => 0,
    fetchWindow: async () => (++calls, win),
  })
  await cache.windowFor(cred("S-a"))
  await cache.windowFor(cred("S-b"))
  await cache.windowFor(cred("S-a"))
  assert.equal(calls, 2)
})

test("窗口为 null（任务已全部领完）按 6 小时终态缓存", async () => {
  let now = 0
  let calls = 0
  const cache = createOnboardingCache({
    now: () => now,
    fetchWindow: async () => (++calls, null),
  })
  const c = cred("S-onboarding-done")

  assert.equal(await cache.windowFor(c), null)
  now += ONBOARDING_DONE_TTL_MS - 1
  assert.equal(await cache.windowFor(c), null)
  assert.equal(calls, 1, "终态内不重查")

  now += 1
  assert.equal(await cache.windowFor(c), null)
  assert.equal(calls, 2, "终态到期后才重查")
})

test("失败得到的 null 仍只缓存 5 分钟，不套用终态长 TTL", async () => {
  let now = 0
  let calls = 0
  const cache = createOnboardingCache({
    now: () => now,
    fetchWindow: async () => {
      calls++
      if (calls === 1) throw new Error("network")
      return null
    },
  })
  const c = cred("S-onboarding-fail-null")

  assert.equal(await cache.windowFor(c), null)
  now += ONBOARDING_FAIL_TTL_MS
  assert.equal(await cache.windowFor(c), null)
  assert.equal(calls, 2, "失败 5 分钟后重试（随后拿到真正的终态）")
})

test("forget 后立刻重查，且旧的在途请求不再回写缓存", async () => {
  let calls = 0
  let releaseFirst
  const firstGate = new Promise((resolve) => { releaseFirst = resolve })
  const cache = createOnboardingCache({
    now: () => 0,
    fetchWindow: async () => {
      calls++
      if (calls === 1) await firstGate
      return win
    },
  })
  const c = cred("S-onboarding-forget")

  const old = cache.windowFor(c)
  cache.forget(c.session)
  releaseFirst()
  assert.deepEqual(await old, win)

  assert.deepEqual(await cache.windowFor(c), win)
  assert.equal(calls, 2, "forget 后不沿用旧的缓存/在途结果")
  await cache.windowFor(c)
  assert.equal(calls, 2, "新结果正常写入缓存")
})
