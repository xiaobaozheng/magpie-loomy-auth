// 身份三态缓存（`src/identity.mjs`）：分档 TTL、冷启动去重、立即重查、落盘摘要。
//
// 口径来自改造任务书 R1：`teams: []` → 7 天；有团队（在个人或已在团队）→ 24 小时；
// 字段缺失 / 畸形 → 不缓存。判据是「一次冷启动里 identity 只出站一次」。
import { test, beforeEach } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { readUsage } from "../src/usage.mjs"
import { readTeamUsage } from "../src/team.mjs"
import { createTeamModeController } from "../src/team-mode.mjs"
import { clearIdentityCache, readIdentity } from "../src/identity.mjs"
import { cacheKey } from "../src/cache-store.mjs"
import {
  IDENTITY_NO_TEAM_TTL_MS,
  IDENTITY_SHARED_WINDOW_MS,
  IDENTITY_WITH_TEAM_TTL_MS,
} from "../src/constants.mjs"

const NOW = Date.parse("2026-12-22T10:00:00+08:00")
const TODAY = "2026-12-22"
const HOUR = 3600_000
const json = (data, code = "000000", status = 200) => new Response(JSON.stringify({ code, data }), {
  status, headers: { "Content-Type": "application/json" },
})

let seq = 0
const credential = () => ({ session: `identity-test-${++seq}`, dailyQuota: 5000, dailyCycleDate: TODAY })
const identityPaths = (calls) => calls.filter((p) => p === "/api/v1/user/identity").length
const forbid = () => async (url) => { throw new Error(`不该出站：${url}`) }

function stub({ identity = () => json({ currentTeamId: "", teams: [] }), team = () => json({}) } = {}) {
  const calls = []
  const fetcher = async (url) => {
    const path = new URL(String(url)).pathname
    calls.push(path)
    if (path === "/api/v1/user/identity") return identity()
    if (path === "/api/v1/points/balance") return json({ balance: 0, dailyBalance: 3500, availableBalance: 3500 })
    if (path === "/api/v1/team-points/balance") return team()
    throw new Error(`unexpected ${path}`)
  }
  return { fetcher, calls }
}

const teamIdentity = (id = "team-1") => ({
  currentTeamId: id,
  teams: [{ teamId: id, status: "active", name: "示例团队" }],
})
const teamBalance = (id = "team-1") => ({
  teamId: id, currentBalance: 5000, dailyLimitEnabled: true, dailyLimitPoints: 4000,
  dailyConsumedPoints: 0, dailyRemainingPoints: 4000, dailyLimitCycleDate: TODAY,
  dailyLimitTimezone: "Asia/Shanghai",
})

/** 落盘测试用：临时 cache.json + 显式 LOOMY_CACHE_STORE。 */
function withStore(fn) {
  const dir = mkdtempSync(join(tmpdir(), "loomy-identity-"))
  const path = join(dir, "cache.json")
  const saved = process.env.LOOMY_CACHE_STORE
  process.env.LOOMY_CACHE_STORE = path
  return Promise.resolve()
    .then(() => fn(path))
    .finally(() => {
      if (saved === undefined) delete process.env.LOOMY_CACHE_STORE
      else process.env.LOOMY_CACHE_STORE = saved
      rmSync(dir, { recursive: true, force: true })
      clearIdentityCache()
    })
}

// 身份结论是进程级共享缓存（这正是去重的意义），每个用例从「宿主刚重启」开始。
beforeEach(() => clearIdentityCache())

test("冷启动一簇：team-mode.sync 与 usage 共用一次 identity", async () => {
  const cred = credential()
  const { fetcher, calls } = stub()
  const controller = createTeamModeController({ readOption: () => false, now: () => NOW })
  // 宿主的真实调用序：先拉模型（sync），再拉额度（usage）。
  await controller.sync(cred, fetcher)
  await readUsage(cred, { now: NOW, fetcher })
  await readUsage(cred, { now: NOW, fetcher })
  assert.deepEqual(calls, ["/api/v1/user/identity", "/api/v1/points/balance"])
  assert.equal(identityPaths(calls), 1)
})

test("冷启动两条路并发：在途请求共享，identity 也只出站一次", async () => {
  const cred = credential()
  let release
  let identityCalls = 0
  const pending = new Promise((resolve) => { release = resolve })
  const { fetcher, calls } = stub({
    identity: () => {
      identityCalls += 1
      return pending
    },
  })
  const controller = createTeamModeController({ readOption: () => false, now: () => NOW })
  const both = Promise.all([controller.sync(cred, fetcher), readUsage(cred, { now: NOW, fetcher })])
  await new Promise((resolve) => setImmediate(resolve))
  release(json({ currentTeamId: "", teams: [] }))
  await both
  assert.equal(identityCalls, 1)
  assert.equal(identityPaths(calls), 1)
})

test("纯个人号（teams 为空）：7 天档内不再问身份，到点才重查", async () => {
  const cred = credential()
  const { fetcher, calls } = stub()
  assert.equal(await readTeamUsage(cred, NOW, fetcher), null)
  assert.equal(identityPaths(calls), 1)

  assert.equal(await readTeamUsage(cred, NOW + IDENTITY_NO_TEAM_TTL_MS - 1, fetcher), null)
  assert.equal(identityPaths(calls), 1, "7 天档内零请求")

  assert.equal(await readTeamUsage(cred, NOW + IDENTITY_NO_TEAM_TTL_MS, fetcher), null)
  assert.equal(identityPaths(calls), 2, "到期后重新查身份")
})

test("在个人但有可选团队：按 24 小时档，不是 7 天", async () => {
  const cred = credential()
  const { fetcher, calls } = stub({ identity: () => json({ currentTeamId: "", teams: teamIdentity().teams }) })
  assert.equal(await readTeamUsage(cred, NOW, fetcher), null)
  assert.equal(await readTeamUsage(cred, NOW + IDENTITY_WITH_TEAM_TTL_MS - 1, fetcher), null)
  assert.equal(identityPaths(calls), 1)
  assert.equal(await readTeamUsage(cred, NOW + IDENTITY_WITH_TEAM_TTL_MS, fetcher), null)
  assert.equal(identityPaths(calls), 2)
})

test("已在团队：24 小时档内只重读团队余额，不重问身份", async () => {
  const cred = credential()
  const { fetcher, calls } = stub({
    identity: () => json(teamIdentity()),
    team: () => json(teamBalance()),
  })
  assert.equal((await readTeamUsage(cred, NOW, fetcher)).plan, "团队 · 示例团队")
  assert.deepEqual(calls, ["/api/v1/user/identity", "/api/v1/team-points/balance"])

  assert.equal((await readTeamUsage(cred, NOW + IDENTITY_WITH_TEAM_TTL_MS - 1, fetcher)).plan, "团队 · 示例团队")
  assert.deepEqual(calls.slice(2), ["/api/v1/team-points/balance"], "24 小时档内不再问身份")

  assert.equal((await readTeamUsage(cred, NOW + IDENTITY_WITH_TEAM_TTL_MS, fetcher)).plan, "团队 · 示例团队")
  assert.deepEqual(calls.slice(3), ["/api/v1/user/identity", "/api/v1/team-points/balance"])
})

test("拨 team_mode 开关：必须现查身份，切换后再现查校验一次", async () => {
  const cred = credential()
  let selected = true
  let current = "team-1"
  const calls = []
  const fetcher = async (url, init) => {
    const path = new URL(String(url)).pathname
    calls.push(`${init.method} ${path}`)
    if (path === "/api/v1/user/identity") return json({ currentTeamId: current, teams: teamIdentity().teams })
    if (path === "/api/v1/user/current-team") {
      current = JSON.parse(init.body).teamId ?? ""
      return json({})
    }
    throw new Error(`unexpected ${path}`)
  }
  const controller = createTeamModeController({ readOption: () => selected, now: () => NOW })
  await controller.sync(cred, fetcher) // 首次观察：只记录，不下发
  controller.options()
  assert.equal(await controller.sync(cred, fetcher), false)
  assert.equal(calls.length, 1, "开关没动 → 身份缓存命中，零请求")

  selected = false
  assert.equal(await controller.sync(cred, fetcher), true)
  assert.deepEqual(calls.slice(1), [
    "GET /api/v1/user/identity",
    "POST /api/v1/user/current-team",
    "GET /api/v1/user/identity",
  ], "拨开关必须现查 → 下发 → 再校验")
  assert.equal(current, "")
})

test("字段缺失 / 畸形：不缓存、不落盘，60 秒共享窗口过后重新现查", async () => {
  await withStore(async (path) => {
    for (const malformed of [{}, { currentTeamId: "" }, { currentTeamId: "", teams: "nope" }]) {
      clearIdentityCache()
      const cred = credential()
      const { fetcher, calls } = stub({ identity: () => json(malformed) })
      assert.equal(await readTeamUsage(cred, NOW, fetcher), null, "读不出身份时沿用个人降级")
      assert.equal(identityPaths(calls), 1)
      assert.equal(
        await readTeamUsage(cred, NOW + IDENTITY_SHARED_WINDOW_MS - 1, fetcher),
        null,
        "同一簇内不为同一个问题再打一次",
      )
      assert.equal(identityPaths(calls), 1)
      assert.equal(await readTeamUsage(cred, NOW + IDENTITY_SHARED_WINDOW_MS, fetcher), null)
      assert.equal(identityPaths(calls), 2, "窗口过后重新现查")
      assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).identity, {}, "不可信的读数绝不落盘")
    }
  })
})

test("落盘只有指纹与摘要：不含 session、不含 teamId", async () => {
  await withStore(async (path) => {
    const cred = credential()
    await readTeamUsage(cred, NOW, stub().fetcher)
    const raw = readFileSync(path, "utf8")
    assert.equal(raw.includes(cred.session), false, "缓存文件不能含明文 session")
    const saved = JSON.parse(raw)
    assert.deepEqual(saved.identity[cacheKey(cred.session)], { teamCount: 0, inTeam: false, at: NOW })
    assert.equal("personalIdentity" in saved, false, "旧分区已被 identity 取代")
  })
})

test("重启后：纯个人 7 天档内零请求，团队态必须现查一次拿团队 id", async () => {
  await withStore(async (path) => {
    const personal = credential()
    const team = credential()
    writeFileSync(path, JSON.stringify({
      version: 1,
      usage: {},
      teamMode: {},
      identity: {
        [cacheKey(personal.session)]: { teamCount: 0, inTeam: false, at: NOW },
        [cacheKey(team.session)]: { teamCount: 1, inTeam: true, at: NOW },
      },
    }), "utf8")

    assert.equal(await readTeamUsage(personal, NOW + HOUR, forbid()), null)

    const { fetcher, calls } = stub({
      identity: () => json(teamIdentity()),
      team: () => json(teamBalance()),
    })
    assert.equal((await readTeamUsage(team, NOW + HOUR, fetcher)).plan, "团队 · 示例团队")
    assert.deepEqual(calls, ["/api/v1/user/identity", "/api/v1/team-points/balance"], "团队 id 不落盘，必须现查")
  })
})

test("团队余额报「团队已切换或读数不一致」：作废身份结论，下一次现查", async () => {
  const cred = credential()
  let identityCalls = 0
  const { fetcher } = stub({
    identity: () => {
      identityCalls += 1
      return json(teamIdentity())
    },
    team: () => json(teamBalance("another-team")),
  })
  await assert.rejects(readTeamUsage(cred, NOW, fetcher), /团队已切换/)
  assert.equal(identityCalls, 1)
  await assert.rejects(readTeamUsage(cred, NOW + 1000, fetcher), /团队已切换/)
  assert.equal(identityCalls, 2, "读数对不上就不能继续贴旧团队")
})

test("身份 401：缓存结论作废，下一次不吃缓存", async () => {
  const cred = credential()
  let expired = false
  let identityCalls = 0
  const { fetcher } = stub({
    identity: () => {
      identityCalls += 1
      return expired ? json({}, "100002", 401) : json({ currentTeamId: "", teams: [] })
    },
  })
  assert.equal(await readTeamUsage(cred, NOW, fetcher), null)
  assert.equal(identityCalls, 1)

  expired = true
  await assert.rejects(readIdentity(cred, { now: NOW + 1000, fetcher, force: true }), /登录|401/)
  expired = false
  assert.equal(await readTeamUsage(cred, NOW + 2000, fetcher), null)
  assert.equal(identityCalls, 3, "401 之后必须现查，不能吃旧的个人结论")
})

test("手动刷新（clearUsageCache）让身份立即作废", async () => {
  const { clearUsageCache } = await import("../src/usage.mjs")
  const cred = credential()
  const { fetcher, calls } = stub()
  await readUsage(cred, { now: NOW, fetcher })
  assert.equal(identityPaths(calls), 1)
  clearUsageCache()
  await readUsage(cred, { now: NOW + 1000, fetcher })
  assert.equal(identityPaths(calls), 2, "手动刷新后必须重新问一次身份")
})

test("回滚开关 LOOMY_IDENTITY_TTL=0：每次都要现查", () => {
  // 常量的环境变量在模块加载时读定，只能在独立进程里验。
  const script = `
    import { readTeamUsage } from "./src/team.mjs"
    const json = (d) => new Response(JSON.stringify({ code: "000000", data: d }), { headers: { "Content-Type": "application/json" } })
    let n = 0
    const fetcher = async () => { n += 1; return json({ currentTeamId: "", teams: [] }) }
    await readTeamUsage({ session: "env-ttl" }, 1_000_000, fetcher)
    await readTeamUsage({ session: "env-ttl" }, 1_000_001, fetcher)
    process.stdout.write(String(n))
  `
  const run = (env) => execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: process.cwd(), env: { ...process.env, ...env }, encoding: "utf8",
  }).trim()
  assert.equal(run({ LOOMY_IDENTITY_TTL: "0" }), "2", "0 = 关掉身份缓存")
  assert.equal(run({ LOOMY_IDENTITY_TTL: "" }), "1", "空串不能被当成 0")
})
