// 查询通道的限流冷却（R2）+ 流水只取一页（R5.1）+ 跨日错峰（R5.2）+ 模型目录进通道（R5.3）
//
// 背景（实测画像）：查询通道没有任何限流退避，撞 429 之后失败只缓存 5 秒 ——
// 于是「每 60 秒轮询」变成「每分钟主动再撞一次」，`clearUsageCache()` 更狠，
// 等于立刻再撞一次。上游惩罚窗口实测 83 秒起步，继续打只会把窗口越拖越长。
//
// ⚠ 全离线：fetcher 都是桩，不打真实上游、不读凭据、不读环境变量。
// ⚠ 每个用例用**不同的 session 字符串**：冷却表是模块级按 session 共享的，
//   共用一个 session 会让上一条用例留下的冷却污染下一条。

import { test } from "node:test"
import assert from "node:assert/strict"

import {
  createCycleStagger,
  fetchDailyLedger,
  fetchModels,
  queryCooldownHoldMs,
  queryCooldownMs,
  queryCoolingFor,
  queryDayOffsetMs,
  queryThrottleCount,
  tokenRequest,
} from "../src/api.mjs"

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

/** 前 n 次按 `status` 失败，之后成功；返回 fetcher 与调用计数。 */
function scripted(responses) {
  const calls = []
  const fetcher = async (url, init = {}) => {
    calls.push({ url: String(url), headers: init.headers ?? {} })
    const step = responses[Math.min(calls.length - 1, responses.length - 1)]
    return typeof step === "function" ? step(calls.length) : step
  }
  return { fetcher, calls }
}

const ok = (data = { ok: true }) => () => json({ code: "000000", data })
const throttled = (status = 429) => () => json({ code: "100005", desc: "请求过于频繁" }, status)

// ── R2 ① 撞限流 → 冻结，且冷却期内一个字节都不出站 ────────────────────

test("429 → 失败带 stale:true，账号进冷却，冷却期内零出站", async () => {
  const session = "cooldown-zero-egress-session"
  const { fetcher, calls } = scripted([throttled(429), ok()])

  await assert.rejects(
    () => tokenRequest("GET", "/api/v1/points/balance", session, undefined, "积分查询", fetcher),
    (error) => {
      assert.equal(error.status, 429, "限流对外一律是 429（宿主按词表分支）")
      assert.equal(error.code, "rate_limited")
      assert.equal(error.stale, true, "没有新读数 → 调用方要沿用上次成功读数")
      assert.ok(error.cooldownMs >= 45_000 && error.cooldownMs <= 90_000, `首次冷却落在 90s 全抖动区间，实际 ${error.cooldownMs}`)
      return true
    },
  )
  assert.equal(calls.length, 1)
  assert.ok(queryCoolingFor(session) > 0, "撞完必须真的处于冷却")

  // 冷却期内：连续 3 次调用都不许出站，也不再抛「上游又拒了一次」之外的东西
  for (let i = 0; i < 3; i += 1) {
    await assert.rejects(
      () => tokenRequest("GET", "/api/v1/points/balance", session, undefined, "积分查询", fetcher),
      (error) => error.stale === true && error.status === 429,
    )
  }
  assert.equal(calls.length, 1, "冷却期内 calls 必须还是 1（零出站）")
})

test("403 / 503 同样按限流处理（Loomy 的 403 是风控拒绝，不是权限问题）", async () => {
  for (const status of [403, 503]) {
    const session = `cooldown-status-${status}`
    const { fetcher, calls } = scripted([throttled(status), ok()])
    await assert.rejects(
      () => tokenRequest("GET", "/api/v1/points/identity", session, undefined, "团队身份查询", fetcher),
      (error) => {
        assert.equal(error.status, 429, `${status} 对外映射成 429，别让宿主当鉴权失败`)
        assert.equal(error.stale, true)
        assert.equal(error.upstreamStatus, status, "上游原状态码留在结构化字段里")
        assert.doesNotMatch(error.message, /401|403|登录|失效/, "文案里不能出现让宿主误判「登录失效」的词")
        return true
      },
    )
    await assert.rejects(() => tokenRequest("GET", "/api/v1/points/identity", session, undefined, "团队身份查询", fetcher))
    assert.equal(calls.length, 1, `${status} 之后也必须零出站`)
  }
})

test("登录失效（HTTP 200 + code 100002）不进限流冷却", async () => {
  const session = "cooldown-auth-expired-session"
  const { fetcher } = scripted([() => json({ code: "100002", desc: "登录已失效" })])
  await assert.rejects(
    () => tokenRequest("GET", "/api/v1/points/balance", session, undefined, "积分查询", fetcher),
    (error) => error.signIn === "expired" && error.status === 401 && !error.stale,
  )
  assert.equal(queryCoolingFor(session), 0, "鉴权失效该由宿主标记重新登录，不该被当成限流冻住")
  assert.equal(queryThrottleCount(session), 0)
})

// ── R2 ② 退避时长：单调递增、封顶、全抖动 ────────────────────────────

test("退避基准：90s × 2^n，20 分钟封顶（单调不减）", () => {
  const holds = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => queryCooldownHoldMs(n))
  assert.deepEqual(holds, [90_000, 180_000, 360_000, 720_000, 1_200_000, 1_200_000, 1_200_000, 1_200_000])
  for (let i = 1; i < holds.length; i += 1) {
    assert.ok(holds[i] >= holds[i - 1], `第 ${i + 1} 次不许比第 ${i} 次短`)
  }
  assert.ok(Math.max(...holds) <= 20 * 60_000, "封顶 20 分钟")
})

test("抖动是 0.5~1.0 倍区间内的随机值（多账号不会同时解冻）", () => {
  for (const n of [1, 3, 6]) {
    assert.equal(queryCooldownMs(n, { random: () => 0 }), Math.round(queryCooldownHoldMs(n) * 0.5))
    assert.equal(queryCooldownMs(n, { random: () => 1 }), queryCooldownHoldMs(n))
  }
  const values = new Set()
  for (let i = 0; i < 40; i += 1) values.add(queryCooldownMs(2))
  assert.ok(values.size > 1, "抖动必须真的随机（固定时长会把齐发搬到解冻时刻）")
  for (const v of values) assert.ok(v >= 90_000 && v <= 180_000, `第 2 次落在 [90s, 180s]，实际 ${v}`)
})

test("退避计数按「连续被限流」累计，成功即归零（用关掉冷却的实例验证增长）", async () => {
  const saved = process.env.LOOMY_QUERY_COOLDOWN
  process.env.LOOMY_QUERY_COOLDOWN = "0"
  try {
    // 关掉冷却后每次都会真的出站，才能连续制造两次 429 观察增长。
    const mod = await import(`../src/api.mjs?nocd=${Date.now()}`)
    const s = "cooldown-growth-session"
    const first = scripted([throttled(429), throttled(429)])
    const e1 = await mod.tokenRequest("GET", "/api/v1/points/balance", s, undefined, "积分查询", first.fetcher).catch((e) => e)
    assert.equal(mod.queryThrottleCount(s), 1)
    assert.ok(e1.cooldownMs >= 45_000 && e1.cooldownMs <= 90_000, `第 1 次 90s 档，实际 ${e1.cooldownMs}`)

    const e2 = await mod.tokenRequest("GET", "/api/v1/points/balance", s, undefined, "积分查询", first.fetcher).catch((e) => e)
    assert.equal(first.calls.length, 2, "冷却关掉时必须真的再出站")
    assert.equal(mod.queryThrottleCount(s), 2)
    assert.ok(e2.cooldownMs >= 90_000 && e2.cooldownMs <= 180_000, `第 2 次进 180s 档，实际 ${e2.cooldownMs}`)

    await mod.tokenRequest("GET", "/api/v1/points/balance", s, undefined, "积分查询", async () => json({ code: "000000", data: {} }))
    assert.equal(mod.queryThrottleCount(s), 0, "成功后必须清零")
    assert.equal(mod.queryCoolingFor(s), 0)
  } finally {
    if (saved === undefined) delete process.env.LOOMY_QUERY_COOLDOWN
    else process.env.LOOMY_QUERY_COOLDOWN = saved
  }
})

// ── R5.1 流水只取一页 ───────────────────────────────────────────────

const LEDGER_TODAY = "2026-11-14"

function ledgerStub(pages, total) {
  const calls = []
  const fetcher = async (url) => {
    calls.push(String(url))
    const pageNo = Number(new URL(String(url)).searchParams.get("pageNo"))
    const list = pages[pageNo - 1] ?? []
    return json({ code: "000000", data: { list, total } })
  }
  return { fetcher, calls }
}

const debitRow = (points) => ({
  direction: "debit",
  consumeSource: "daily",
  dailyCycleDate: LEDGER_TODAY,
  pointsActual: points,
})

test("maxPages=1：只发 1 次 records，并带回原始行（供 4 小时校准复用）", async () => {
  const pages = Array.from({ length: 6 }, () => Array.from({ length: 50 }, () => debitRow(10)))
  const { fetcher, calls } = ledgerStub(pages, 100_000) // 长账本：默认路径会翻满 6 页

  const out = await fetchDailyLedger("ledger-maxpage1-session", LEDGER_TODAY, fetcher, { maxPages: 1 })

  assert.equal(calls.length, 1, "只要一页就只许发一次 records")
  assert.match(calls[0], /pageNo=1&pageSize=50/, "仍然是实测能拿到当天记录的 pageSize=50")
  assert.equal(out.partial, true, "只翻一页必然是 partial —— 校准不读 consumed，只读 rows")
  assert.equal(out.rows.length, 50, "把原始行带回去，否则调用方要再翻一遍")
  assert.equal(out.rows[0].pointsActual, 10)
})

test("maxPages 默认仍是 6 页封顶；非法值退回默认，不会返回假的 partial", async () => {
  const pages = Array.from({ length: 8 }, () => [debitRow(1)])
  const capped = ledgerStub(pages, 100_000)
  await fetchDailyLedger("ledger-default-session", LEDGER_TODAY, capped.fetcher)
  assert.equal(capped.calls.length, 6, "默认行为不变：6 页封顶")

  const zero = ledgerStub(pages, 100_000)
  await fetchDailyLedger("ledger-zero-session", LEDGER_TODAY, zero.fetcher, { maxPages: 0 })
  assert.equal(zero.calls.length, 6, "maxPages=0 不能变成「一页都不翻」")
})

// ── R5.2 跨日错峰 ───────────────────────────────────────────────────

test("指纹偏移落在 0~600 秒，同一账号恒定、不同账号散开", () => {
  const sessions = Array.from({ length: 24 }, (_, i) => `stagger-session-${i}`)
  const offsets = sessions.map((s) => queryDayOffsetMs(s))
  for (const ms of offsets) {
    assert.ok(ms >= 0 && ms <= 600_000, `偏移必须在 0~600 秒，实际 ${ms}`)
    assert.equal(ms % 1000, 0, "整秒粒度")
  }
  assert.equal(queryDayOffsetMs("stagger-session-7"), queryDayOffsetMs("stagger-session-7"), "同一账号每天固定先后")
  assert.ok(new Set(offsets).size > 1, "固定偏移若不分散就失去错峰意义")
})

test("错峰只作用于跨日后的首次读取，正常轮询与进程首次读取不加延迟", async () => {
  let clock = new Date("2026-11-14T12:00:00Z").getTime()
  const slept = []
  const stagger = createCycleStagger({
    now: () => clock,
    sleep: async (ms) => { slept.push(ms) },
    offsetMs: () => 123_000,
  })
  const session = "stagger-behavior-session"

  assert.equal(await stagger(session), 0, "进程刚起来那次不加延迟（首屏不该等）")
  assert.equal(await stagger(session), 0, "同一天的正常轮询不加延迟")
  assert.deepEqual(slept, [])

  clock += 24 * 3600_000 // 跨到下一个业务日
  assert.equal(await stagger(session), 123_000, "跨日后的首次读取按指纹偏移错峰")
  assert.deepEqual(slept, [123_000])
  assert.equal(await stagger(session), 0, "当天第二次起恢复正常，不再延迟")
  assert.deepEqual(slept, [123_000])
})

// ── R5.3 模型目录接入查询通道 ───────────────────────────────────────

test("fetchModels 走查询通道：目录撞 429 一样冻结账号", async () => {
  const session = "models-cooldown-session"
  const { fetcher, calls } = scripted([throttled(429)])

  await assert.rejects(() => fetchModels(session, fetcher), (error) => error.stale === true && error.status === 429)
  assert.equal(calls.length, 1)
  assert.ok(queryCoolingFor(session) > 0, "模型目录不许在账号冷却期单独出站")

  // 戴上官方 UA（模型目录也是同一套 token 双头，不能留 fetch 默认的 node UA）
  assert.equal(calls[0].headers["user-agent"], "Loomy|Desktop|Electron|macOS")
})

test("fetchModels 不要求信封 code（目录端点实测形状与积分端点不同），仍然解析出目录", async () => {
  const session = "models-lenient-session"
  const { fetcher } = scripted([
    () => json({ data: [{ id: "auto", type: "chat", capabilities: { output_modalities: ["text"] } }] }),
  ])
  const models = await fetchModels(session, fetcher)
  assert.equal(models.length, 1)
  assert.equal(models[0].id, "auto")
})
