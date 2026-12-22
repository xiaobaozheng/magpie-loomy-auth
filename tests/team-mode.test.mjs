import { test, beforeEach } from "node:test"
import assert from "node:assert/strict"
import { createTeamModeController } from "../src/team-mode.mjs"
import { clearIdentityCache } from "../src/identity.mjs"
import { IDENTITY_WITH_TEAM_TTL_MS } from "../src/constants.mjs"
import { LoomyAuthPlugin } from "../index.mjs"
// 身份读数现在是跨用例共享的三态缓存（按账号指纹）；每个用例都从「宿主刚重启」开始。
beforeEach(() => clearIdentityCache())
const credential = (uid = "example-user") => ({ session: `session-${uid}`, uid })
const json = (data) => new Response(JSON.stringify({ code: "000000", data }))

function setup({ current = "team-example", teams = [{ teamId: "team-example", status: "active" }] } = {}) {
  let selected, failPost = false, ignorePost = false
  const calls = []
  // 既有用例逐次调用 sync 断言网络行为：身份缓存由 beforeEach 清空，等价于每次都是冷启动。
  const controller = createTeamModeController({
    readOption: () => selected ?? controller.options()[0]?.default,
  })
  const fetcher = async (url, init) => {
    const path = new URL(url).pathname
    calls.push({ path, method: init.method, body: init.body })
    if (path.endsWith("/identity")) return json({ currentTeamId: current, teams })
    assert.equal(path, "/api/v1/user/current-team")
    if (!ignorePost) current = JSON.parse(init.body).teamId ?? ""
    if (failPost) throw new Error("response lost")
    return json({})
  }
  return { controller, fetcher, calls,
    set selected(v) { selected = v }, set current(v) { current = v }, get current() { return current },
    set failPost(v) { failPost = v }, set ignorePost(v) { ignorePost = v }, set teams(v) { teams = v },
  }
}

test("首次跟随服务端；两端是个人 / 团队并即时应用", async () => {
  const s = setup()
  assert.deepEqual(s.controller.options(), [])
  assert.equal(await s.controller.sync(credential(), s.fetcher), false)
  const o = s.controller.options()[0]
  assert.equal(o.key, "team_mode")
  assert.equal(o.default, true)
  assert.equal(o.offLabel, "个人")
  assert.equal(o.onLabel, "团队")
  assert.equal(o.immediate, true)
  assert.equal(o.placement, "accounts")
  assert.doesNotMatch(JSON.stringify(o), /临时|开启|关闭|temporar/i)
  assert.equal(s.calls.filter(c => c.method === "POST").length, 0)
})
test("首次 sync 绝不下发切换：宿主此时还没声明开关，读到的「关」不是用户意图", async () => {
  // 真实宿主的顺序是「先声明开关、再重拉模型」，而 options() 在首次 sync 前是空的 ——
  // 此刻读 team_mode 只会拿到「未声明 ⇒ 缺省 false」。若把它当用户意图，
  // 已经在团队里的账号会被静默切到个人（GET identity → POST current-team {} → GET identity）。
  let current = "team-example"
  const calls = []
  const controller = createTeamModeController({ readOption: () => false })
  const fetcher = async (url, init) => {
    const path = new URL(url).pathname
    calls.push({ path, method: init.method, body: init.body })
    if (path.endsWith("/identity")) {
      return json({ currentTeamId: current, teams: [{ teamId: "team-example", status: "active" }] })
    }
    if (path.endsWith("/current-team")) {
      current = JSON.parse(init.body).teamId ?? ""
      return json({})
    }
    throw new Error(`unexpected path ${path}`)
  }
  assert.equal(await controller.sync(credential(), fetcher), false)
  assert.equal(calls.filter(c => c.method === "POST").length, 0, "首次同步不许改服务端身份")
  assert.equal(current, "team-example", "团队身份必须原样保留")
  assert.equal(controller.options()[0].default, true, "首次同步后开关默认值应等于服务端身份")
})

test("团队切个人再切团队，直接调用官方接口并查身份确认", async () => {
  const s = setup()
  await s.controller.sync(credential(), s.fetcher)
  s.controller.options()
  s.selected = false
  assert.equal(await s.controller.sync(credential(), s.fetcher), true)
  assert.equal(s.current, "")
  assert.equal(s.calls.find(c => c.method === "POST").body, "{}")
  assert.equal(s.controller.options()[0].default, false)
  s.selected = true
  assert.equal(await s.controller.sync(credential(), s.fetcher), true)
  assert.equal(s.current, "team-example")
})
test("个人模式保留成员选项，不依赖切换前保存恢复文件", async () => {
  const s = setup({ current: "" })
  await s.controller.sync(credential(), s.fetcher)
  assert.equal(s.controller.options()[0].default, false)
  s.selected = true
  await s.controller.sync(credential(), s.fetcher)
  assert.equal(s.current, "team-example")
})
test("未加入团队或成员非 active 时隐藏，也不 POST", async () => {
  for (const teams of [[], [{ teamId: "pending", status: "pending" }], [{ teamId: "gone", status: "inactive" }]]) {
    const s = setup({ current: "", teams })
    s.selected = true
    await s.controller.sync(credential(), s.fetcher)
    assert.deepEqual(s.controller.options(), [])
    assert.equal(s.calls.filter(c => c.method === "POST").length, 0)
  }
})
test("退出团队隐藏设置，查询失败保留已知成员状态", async () => {
  const s = setup()
  await s.controller.sync(credential(), s.fetcher)
  // 身份还在 TTL 内 → 这次离线根本不会出站；要让「查询失败」真的发生，
  // 必须先让身份结论过期（等价于宿主重启 / 手动刷新）。
  clearIdentityCache()
  await assert.rejects(s.controller.sync(credential(), async () => { throw new Error("offline") }))
  assert.equal(s.controller.options().length, 1)
  s.current = ""
  s.teams = []
  clearIdentityCache()
  await s.controller.sync(credential(), s.fetcher)
  assert.deepEqual(s.controller.options(), [])
})
test("多个团队优先当前团队；切个人再切团队仍选同一个", async () => {
  const s = setup({ current: "second", teams: [{ teamId: "first", status: "active" }, { teamId: "second", status: "active" }] })
  await s.controller.sync(credential(), s.fetcher)
  s.controller.options()
  s.selected = false
  await s.controller.sync(credential(), s.fetcher)
  assert.equal(s.current, "")
  s.selected = true
  await s.controller.sync(credential(), s.fetcher)
  assert.equal(s.current, "second")
})
test("服务端未切成功报错；响应断开后可重试", async () => {
  const s = setup()
  await s.controller.sync(credential(), s.fetcher) // 基线：首次 sync 只记录，不下发
  s.controller.options()
  s.selected = false
  s.ignorePost = true
  await assert.rejects(s.controller.sync(credential(), s.fetcher), /未生效/)
  s.ignorePost = false
  s.failPost = true
  await assert.rejects(s.controller.sync(credential(), s.fetcher), /切换积分身份/)
  s.failPost = false
  await s.controller.sync(credential(), s.fetcher)
  assert.equal(s.current, "")
})
test("同账号并发刷新不重复切换；客户端自行切换会使额度缓存失效", async () => {
  const s = setup()
  await s.controller.sync(credential(), s.fetcher)
  s.controller.options()
  s.selected = false
  await Promise.all([s.controller.sync(credential(), s.fetcher), s.controller.sync(credential(), s.fetcher)])
  assert.equal(s.calls.filter(c => c.method === "POST").length, 1)
  const external = setup()
  await external.controller.sync(credential("ext"), external.fetcher)
  external.current = ""
  // 官方客户端改了身份：本地只能等身份 TTL 到期（或手动刷新）才发现。
  clearIdentityCache()
  assert.equal(await external.controller.sync(credential("ext"), external.fetcher), true)
})
test("多账号隔离团队目标", async () => {
  const s = setup()
  await s.controller.sync(credential("one"), s.fetcher) // 账号一基线（只记录）
  s.controller.options()
  s.selected = false
  s.current = ""
  s.teams = [{ teamId: "other", status: "active" }]
  await s.controller.sync(credential("two"), s.fetcher) // 账号二基线：记住自己的目标 other
  s.selected = true
  await s.controller.sync(credential("two"), s.fetcher) // 只有账号二被拨到团队
  assert.equal(s.current, "other")
})

test("开关未变化时身份 TTL 内不再打 identity，到期后重新同步", async () => {
  let now = 1_000_000
  let selected = true
  const calls = []
  const controller = createTeamModeController({
    readOption: () => selected,
    now: () => now,
  })
  const fetcher = async (url) => {
    const path = new URL(url).pathname
    calls.push(path)
    return json({ currentTeamId: "team-example", teams: [{ teamId: "team-example", status: "active" }] })
  }
  const cred = credential()

  await controller.sync(cred, fetcher)
  assert.equal(calls.length, 1, "首次观察必须联网")

  await controller.sync(cred, fetcher)
  assert.equal(calls.length, 1, "TTL 内开关未变 => 跳过")

  // 有团队 → 24 小时档（不再是原来的 10 分钟同步窗口）。
  now += IDENTITY_WITH_TEAM_TTL_MS - 1
  await controller.sync(cred, fetcher)
  assert.equal(calls.length, 1, "24 小时档内零请求")

  now += 1
  await controller.sync(cred, fetcher)
  assert.equal(calls.length, 2, "身份 TTL 到期重新同步")
})

test("用户拨动开关时不受 TTL 限制，立刻联网下发", async () => {
  let now = 1_000_000
  let selected = true
  let current = "team-example"
  const calls = []
  const controller = createTeamModeController({
    readOption: () => selected,
    now: () => now,
  })
  const fetcher = async (url, init) => {
    const path = new URL(url).pathname
    calls.push(`${init.method} ${path}`)
    if (path.endsWith("/identity")) {
      return json({ currentTeamId: current, teams: [{ teamId: "team-example", status: "active" }] })
    }
    current = JSON.parse(init.body).teamId ?? ""
    return json({})
  }
  const cred = credential()

  await controller.sync(cred, fetcher)
  controller.options()
  selected = false
  assert.equal(await controller.sync(cred, fetcher), true)
  assert.equal(current, "")
  assert.equal(calls.filter((c) => c.startsWith("POST")).length, 1)
})
test("旧宿主隐藏设置（无 magpie → options 为空）", async () => {
  const p = await LoomyAuthPlugin({})
  assert.deepEqual(p.auth.options, [])
  assert.equal(p.auth.methods.length, 4) // 微信扫码 / 短信 / 本机客户端自动导入 / 粘贴
})
