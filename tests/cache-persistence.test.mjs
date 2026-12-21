// 跨重启缓存：usage / personalIdentity / teamMode 落盘后，重启不得再打冷读；
// 同时必须守住 TTL、业务日、额度闸和显式清除语义。
import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { readUsage, clearUsageCache } from "../src/usage.mjs"
import { clearPersonalIdentityCache } from "../src/team.mjs"
import { createTeamModeController } from "../src/team-mode.mjs"
import { cacheKey } from "../src/cache-store.mjs"
import {
  PERSONAL_IDENTITY_TTL_MS,
  TEAM_SYNC_TTL_MS,
} from "../src/constants.mjs"

const NOW = Date.parse("2026-11-23T10:00:00+08:00")
const TODAY = "2026-11-23"
const json = (data) => new Response(JSON.stringify({ code: "000000", data }), {
  status: 200, headers: { "Content-Type": "application/json" },
})

let seq = 0
const nextId = () => `${Date.now()}-${++seq}-${Math.random().toString(36).slice(2)}`

function withStore(fn) {
  const dir = mkdtempSync(join(tmpdir(), "loomy-cache-"))
  const path = join(dir, "cache.json")
  const saved = process.env.LOOMY_CACHE_STORE
  process.env.LOOMY_CACHE_STORE = path
  return Promise.resolve()
    .then(() => fn(path))
    .finally(() => {
      if (saved === undefined) delete process.env.LOOMY_CACHE_STORE
      else process.env.LOOMY_CACHE_STORE = saved
      rmSync(dir, { recursive: true, force: true })
    })
}

function stub({ daily = 3500 } = {}) {
  const calls = []
  const fetcher = async (url) => {
    const path = new URL(String(url)).pathname
    calls.push(path)
    if (path === "/api/v1/user/identity") return json({ currentTeamId: "" })
    if (path === "/api/v1/points/balance") return json({ balance: 0, dailyBalance: daily, availableBalance: daily })
    throw new Error(`unexpected ${path}`)
  }
  return { fetcher, calls }
}

function forbiddenFetcher() {
  return async () => {
    throw new Error("不应再打上游：应从磁盘缓存恢复")
  }
}

test("usage 落盘：重启后 TTL 内零请求，文件不含明文 session 与账号标签", async () => {
  await withStore(async (path) => {
    const session = `persist-session-${nextId()}`
    const cred = { session, accountId: "测试账号", dailyQuota: 5000, dailyCycleDate: TODAY }
    const { fetcher, calls } = stub({ daily: 3500 })
    await readUsage(cred, { now: NOW, fetcher })
    assert.equal(calls.length, 2)

    const raw = readFileSync(path, "utf8")
    assert.equal(raw.includes(session), false, "缓存文件不能含明文 session")
    assert.equal(raw.includes("测试账号"), false, "缓存文件不能含账号标签")
    const saved = JSON.parse(raw)
    assert.ok(saved.usage[cacheKey(session)], "按 session 指纹存 usage")

    // 模拟插件宿主重启：新模块实例、空内存缓存，只共享磁盘文件。
    const fresh = await import(`../src/usage.mjs?restart=${nextId()}`)
    const value = await fresh.readUsage(cred, { now: NOW + 60_000, fetcher: forbiddenFetcher() })
    assert.equal(value.balance, "3500 积分")
    assert.equal(value.user, "测试账号", "磁盘没存的 user 要从凭据补回")
    assert.equal(JSON.parse(readFileSync(path, "utf8")).usage[cacheKey(session)].value.user, undefined)
  })
})

test("持久化缓存仍服从额度闸 maxAgeMs 与跨业务日失效", async () => {
  await withStore(async () => {
    const session = `gate-session-${nextId()}`
    const cred = { session, dailyQuota: 5000, dailyCycleDate: TODAY }
    await readUsage(cred, { now: NOW, fetcher: stub({ daily: 3500 }).fetcher })

    const fresh = await import(`../src/usage.mjs?gate=${nextId()}`)
    const gated = stub({ daily: 3400 })
    const value = await fresh.readUsage(cred, { now: NOW + 60_000, fetcher: gated.fetcher, maxAgeMs: 1000 })
    assert.equal(value.balance, "3400 积分")
    assert.ok(gated.calls.some((p) => p.endsWith("/points/balance")), "maxAgeMs 过期必须重新查")

    // 同一份磁盘缓存在北京业务日切换后必须作废（即使 30 分钟 TTL 还没过）。
    const nextDay = NOW + 24 * 60 * 60_000
    const fresh2 = await import(`../src/usage.mjs?day=${nextId()}`)
    const day2 = stub({ daily: 4900 })
    const dayValue = await fresh2.readUsage(cred, { now: nextDay, fetcher: day2.fetcher })
    assert.equal(dayValue.balance, "4900 积分")
    assert.ok(day2.calls.some((p) => p.endsWith("/points/balance")), "跨业务日必须重查")
  })
})

test("clearUsageCache 同时清掉磁盘上的 usage 与个人身份缓存", async () => {
  await withStore(async (path) => {
    const session = `clear-session-${nextId()}`
    const cred = { session, dailyQuota: 5000, dailyCycleDate: TODAY }
    await readUsage(cred, { now: NOW, fetcher: stub({ daily: 3500 }).fetcher })
    assert.ok(JSON.parse(readFileSync(path, "utf8")).usage[cacheKey(session)])
    assert.ok(JSON.parse(readFileSync(path, "utf8")).personalIdentity[cacheKey(session)])

    clearUsageCache()
    const saved = JSON.parse(readFileSync(path, "utf8"))
    assert.deepEqual(saved.usage, {})
    assert.deepEqual(saved.personalIdentity, {})

    const fresh = await import(`../src/usage.mjs?clear=${nextId()}`)
    const again = stub({ daily: 3600 })
    const value = await fresh.readUsage(cred, { now: NOW + 1000, fetcher: again.fetcher })
    assert.equal(value.balance, "3600 积分")
    assert.deepEqual(again.calls, ["/api/v1/user/identity", "/api/v1/points/balance"])
  })
})

test("personalIdentity 落盘：重启后 12h 内不再查 identity，过期后重查", async () => {
  await withStore(async () => {
    const session = `identity-session-${nextId()}`
    const cred = { session }
    const mod1 = await import(`../src/team.mjs?id1=${nextId()}`)
    const calls = []
    const fetcher = async (url) => {
      calls.push(new URL(String(url)).pathname)
      return json({ currentTeamId: "" })
    }
    assert.equal(await mod1.readTeamUsage(cred, NOW, fetcher), null)
    assert.deepEqual(calls, ["/api/v1/user/identity"])

    const mod2 = await import(`../src/team.mjs?id2=${nextId()}`)
    assert.equal(await mod2.readTeamUsage(cred, NOW + 60_000, forbiddenFetcher()), null)

    const mod3 = await import(`../src/team.mjs?id3=${nextId()}`)
    const after = []
    const fetcher2 = async (url) => {
      after.push(new URL(String(url)).pathname)
      return json({ currentTeamId: "" })
    }
    assert.equal(await mod3.readTeamUsage(cred, NOW + PERSONAL_IDENTITY_TTL_MS + 1, fetcher2), null)
    assert.deepEqual(after, ["/api/v1/user/identity"])

    clearPersonalIdentityCache()
    const mod4 = await import(`../src/team.mjs?id4=${nextId()}`)
    const cleared = []
    const fetcher3 = async (url) => {
      cleared.push(new URL(String(url)).pathname)
      return json({ currentTeamId: "" })
    }
    assert.equal(await mod4.readTeamUsage(cred, NOW + PERSONAL_IDENTITY_TTL_MS + 2, fetcher3), null)
    assert.deepEqual(cleared, ["/api/v1/user/identity"])
  })
})

test("teamMode 落盘：重启后同步窗口内零 identity；过期或开关变化才查", async () => {
  await withStore(async () => {
    const uid = `team-${nextId()}`
    const cred = { session: `session-${uid}`, uid }
    const first = createTeamModeController({ readOption: () => true, now: () => NOW, syncTtlMs: TEAM_SYNC_TTL_MS })
    const calls = []
    const fetcher = async (url) => {
      calls.push(new URL(String(url)).pathname)
      return json({ currentTeamId: "team-1", teams: [{ teamId: "team-1", status: "active", name: "测试团队" }] })
    }
    assert.equal(await first.sync(cred, fetcher), false)
    assert.deepEqual(calls, ["/api/v1/user/identity"])
    assert.equal(first.options()[0]?.default, true)

    // 重启后的新控制器：options() 与 sync() 都应直接命中磁盘状态，不再查 identity。
    const second = createTeamModeController({
      readOption: () => true,
      now: () => NOW + 60_000,
      syncTtlMs: TEAM_SYNC_TTL_MS,
    })
    assert.equal(second.options()[0]?.default, true, "options() 也恢复团队状态")
    assert.equal(await second.sync(cred, forbiddenFetcher()), false)

    // 超过 10 分钟同步窗口 → 重新查一次 identity。
    const third = createTeamModeController({
      readOption: () => true,
      now: () => NOW + TEAM_SYNC_TTL_MS + 1,
      syncTtlMs: TEAM_SYNC_TTL_MS,
    })
    const later = []
    const fetcher3 = async (url) => {
      later.push(new URL(String(url)).pathname)
      return json({ currentTeamId: "team-1", teams: [{ teamId: "team-1", status: "active", name: "测试团队" }] })
    }
    await third.sync(cred, fetcher3)
    assert.deepEqual(later, ["/api/v1/user/identity"])
  })
})

test("teamMode 重启首次 sync：宿主还没读回开关（false）时绝不下发切换", async () => {
  await withStore(async () => {
    const uid = `restart-${nextId()}`
    const cred = { session: `session-${uid}`, uid }
    let current = "team-1"
    const fetcher = async (url, init) => {
      const path = new URL(String(url)).pathname
      if (path.endsWith("/identity")) {
        return json({ currentTeamId: current, teams: [{ teamId: "team-1", status: "active", name: "测试团队" }] })
      }
      if (path.endsWith("/current-team")) {
        current = JSON.parse(init.body).teamId ?? ""
        return json({})
      }
      throw new Error(`unexpected path ${path}`)
    }
    const first = createTeamModeController({ readOption: () => true, now: () => NOW, syncTtlMs: TEAM_SYNC_TTL_MS })
    await first.sync(cred, fetcher)
    assert.equal(current, "team-1")

    // 重启后宿主尚未声明开关，magpie.option 暂时返回 false；且 sync 先于 options()。
    const second = createTeamModeController({ readOption: () => false, now: () => NOW + 60_000, syncTtlMs: TEAM_SYNC_TTL_MS })
    const calls = []
    const spy = async (url, init) => {
      calls.push({ path: new URL(String(url)).pathname, method: init.method })
      return fetcher(url, init)
    }
    assert.equal(await second.sync(cred, spy), false)
    assert.deepEqual(calls, [], "TTL 内直接复用磁盘状态，零请求")
    assert.equal(current, "team-1", "不得把团队静默切成个人")
    // 宿主还没声明 options()，再 sync 一次也不能把暂时的 false 当用户意图。
    assert.equal(await second.sync(cred, spy), false)
    assert.deepEqual(calls, [], "声明前连续 sync 仍然零请求、零 POST")
    assert.equal(current, "team-1")
    assert.equal(second.options()[0]?.default, true, "随后 options() 仍能展示团队状态")

    // 宿主正常声明开关为 true 后，仍然零请求。
    const third = createTeamModeController({ readOption: () => true, now: () => NOW + 120_000, syncTtlMs: TEAM_SYNC_TTL_MS })
    assert.equal(await third.sync(cred, forbiddenFetcher()), false)
  })
})

test("teamMode 过期条目重启：空 options 声明前连续 sync 也不得 POST 切个人", async () => {
  await withStore(async () => {
    const uid = `expired-restart-${nextId()}`
    const cred = { session: `session-${uid}`, uid }
    let current = "team-1"
    const fetcher = async (url, init) => {
      const path = new URL(String(url)).pathname
      if (path.endsWith("/identity")) {
        return json({ currentTeamId: current, teams: [{ teamId: "team-1", status: "active" }] })
      }
      if (path.endsWith("/current-team")) {
        current = JSON.parse(init.body).teamId ?? ""
        return json({})
      }
      throw new Error(`unexpected path ${path}`)
    }
    const first = createTeamModeController({ readOption: () => true, now: () => NOW, syncTtlMs: TEAM_SYNC_TTL_MS })
    await first.sync(cred, fetcher)

    // 重启时磁盘条目已过期，且宿主先返回空 options（尚未声明 team_mode）。
    let clock = NOW + TEAM_SYNC_TTL_MS + 1
    const second = createTeamModeController({
      readOption: () => false,
      now: () => clock,
      syncTtlMs: TEAM_SYNC_TTL_MS,
    })
    assert.deepEqual(second.options(), [], "过期条目在重新拉取前不声明开关")
    const calls = []
    const spy = async (url, init) => {
      calls.push({ path: new URL(String(url)).pathname, method: init.method })
      return fetcher(url, init)
    }
    assert.equal(await second.sync(cred, spy), false)
    assert.deepEqual(calls, [{ path: "/api/v1/user/identity", method: "GET" }])
    assert.equal(current, "team-1")

    // 刷新后的基线仍带 restored 语义；再过期一次也只能查 identity，不能 POST。
    clock += TEAM_SYNC_TTL_MS + 1
    assert.equal(await second.sync(cred, spy), false)
    assert.equal(calls.some(c => c.method === "POST"), false, "宿主声明开关前不得下发切换")
    assert.equal(calls.filter(c => c.path === "/api/v1/user/identity").length, 2)
    assert.equal(current, "team-1", "不得把团队静默切成个人")
  })
})

test("teamMode 无可用磁盘条目：空 options 声明前连续 sync 也不得 POST 切个人", async () => {
  for (const oldStore of [false, true]) {
    await withStore(async (path) => {
      const uid = `no-restore-${oldStore}-${nextId()}`
      const cred = { session: `session-${uid}`, uid }
      let current = "team-1"
      if (oldStore) {
        const old = NOW - 25 * 60 * 60_000
        writeFileSync(path, JSON.stringify({
          version: 1,
          usage: {},
          personalIdentity: {},
          teamMode: {
            [cacheKey(uid)]: {
              teams: [{ teamId: "team-1" }],
              current: "team-1",
              target: "team-1",
              optionOn: true,
              syncedAt: old,
            },
          },
        }), "utf8")
      }
      const fetcher = async (url, init) => {
        const pathname = new URL(String(url)).pathname
        if (pathname.endsWith("/identity")) {
          return json({ currentTeamId: current, teams: [{ teamId: "team-1", status: "active" }] })
        }
        if (pathname.endsWith("/current-team")) {
          current = JSON.parse(init.body).teamId ?? ""
          return json({})
        }
        throw new Error(`unexpected path ${pathname}`)
      }
      const controller = createTeamModeController({
        readOption: () => false,
        now: () => NOW,
        syncTtlMs: TEAM_SYNC_TTL_MS,
      })
      assert.deepEqual(controller.options(), [], "未建立团队基线前不声明开关")
      const calls = []
      const spy = async (url, init) => {
        calls.push({ path: new URL(String(url)).pathname, method: init.method })
        return fetcher(url, init)
      }
      assert.equal(await controller.sync(cred, spy), false)
      assert.equal(await controller.sync(cred, spy), false)
      assert.equal(calls.some(c => c.method === "POST"), false, "宿主声明开关前不得下发切换")
      assert.equal(current, "team-1", "不得把团队静默切成个人")
    })
  }
})

test("teamMode 重启后宿主声明开关且用户改成个人：仍按正常流程切换", async () => {
  await withStore(async () => {
    const uid = `switch-${nextId()}`
    const cred = { session: `session-${uid}`, uid }
    let current = "team-1"
    const fetcher = async (url, init) => {
      const path = new URL(String(url)).pathname
      if (path.endsWith("/identity")) {
        return json({ currentTeamId: current, teams: [{ teamId: "team-1", status: "active" }] })
      }
      if (path.endsWith("/current-team")) {
        current = JSON.parse(init.body).teamId ?? ""
        return json({})
      }
      throw new Error(`unexpected path ${path}`)
    }
    const first = createTeamModeController({ readOption: () => true, now: () => NOW, syncTtlMs: TEAM_SYNC_TTL_MS })
    await first.sync(cred, fetcher)

    // 重启后宿主已通过 options() 声明开关，且用户读数为 false → 这是真的改成个人。
    const second = createTeamModeController({ readOption: () => false, now: () => NOW + 60_000, syncTtlMs: TEAM_SYNC_TTL_MS })
    assert.equal(second.options()[0]?.default, true)
    assert.equal(await second.sync(cred, fetcher), true)
    assert.equal(current, "", "用户明确改成个人时应正常下发切换")
  })
})

test("缓存文件损坏时静默退回空缓存，不影响正常查询", async () => {
  await withStore(async (path) => {
    writeFileSync(path, "{ not json", "utf8")
    const session = `corrupt-${nextId()}`
    const cred = { session, dailyQuota: 5000, dailyCycleDate: TODAY }
    const fresh = await import(`../src/usage.mjs?corrupt=${nextId()}`)
    const s = stub({ daily: 3700 })
    const value = await fresh.readUsage(cred, { now: NOW, fetcher: s.fetcher })
    assert.equal(value.balance, "3700 积分")
    assert.ok(existsSync(path))
  })
})

test("磁盘缓存写回不持久化失败值", async () => {
  await withStore(async (path) => {
    const session = `error-${nextId()}`
    const cred = { session, dailyQuota: 5000, dailyCycleDate: TODAY }
    const fresh = await import(`../src/usage.mjs?err=${nextId()}`)
    const failing = async (url) => {
      if (new URL(String(url)).pathname === "/api/v1/user/identity") return json({ currentTeamId: "" })
      throw new Error("network down")
    }
    const value = await fresh.readUsage(cred, { now: NOW, fetcher: failing })
    assert.ok(value.error)
    const saved = JSON.parse(readFileSync(path, "utf8"))
    assert.equal(saved.usage[cacheKey(session)], undefined)
  })
})

test("远未来 / 未来时间戳的磁盘缓存不被信任", async () => {
  await withStore(async (path) => {
    const session = `future-${nextId()}`
    const fp = cacheKey(session)
    const cred = { session, dailyQuota: 5000, dailyCycleDate: TODAY }
    const farFuture = NOW + 365 * 24 * 60 * 60_000
    writeFileSync(path, JSON.stringify({
      version: 1,
      usage: {
        [fp]: { at: NOW + 3_600_000, value: { balance: "9999 积分", windows: [{ name: "今日积分", limit: 5000, amount: 0 }] } },
      },
      personalIdentity: { [fp]: { until: farFuture } },
      teamMode: {},
    }), "utf8")

    const fresh = await import(`../src/usage.mjs?future=${nextId()}`)
    const s = stub({ daily: 3700 })
    const value = await fresh.readUsage(cred, { now: NOW, fetcher: s.fetcher })
    assert.equal(value.balance, "3700 积分")
    assert.deepEqual(s.calls, ["/api/v1/user/identity", "/api/v1/points/balance"], "未来条目被丢弃，必须重查")

    // 5 分钟时钟容差以内的小幅未来 at 也不能当作「刚刚读取」直接命中。
    const small = cacheKey(`small-${session}`)
    writeFileSync(path, JSON.stringify({
      version: 1,
      usage: {
        [small]: { at: NOW + 30_000, value: { balance: "8888 积分", windows: [{ name: "今日积分", limit: 5000, amount: 0 }] } },
      },
      personalIdentity: {},
      teamMode: {},
    }), "utf8")
    const smallCred = { ...cred, session: `small-${session}` }
    const fresh2 = await import(`../src/usage.mjs?future2=${nextId()}`)
    const s2 = stub({ daily: 3600 })
    const value2 = await fresh2.readUsage(smallCred, { now: NOW, fetcher: s2.fetcher })
    assert.equal(value2.balance, "3600 积分")
    assert.ok(s2.calls.includes("/api/v1/points/balance"))
  })
})
