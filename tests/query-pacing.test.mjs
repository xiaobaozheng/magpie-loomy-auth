// 查询类出站节奏：真实 fetch 才排队；测试注入的 stub 直接放行（不能拖慢单测）。
import { test } from "node:test"
import assert from "node:assert/strict"

import { shouldPaceQuery, tokenRequest } from "../src/api.mjs"

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

test("shouldPaceQuery：真实 fetch 走节奏器，注入的 stub 不走", () => {
  const stub = async () => json({ code: "000000", data: {} })
  assert.equal(shouldPaceQuery(stub), false, "stub fetcher 不该被 900ms 间隔拖慢")
  const expected = process.env.LOOMY_QUERY_PACING !== "0"
  assert.equal(shouldPaceQuery(fetch), expected, "真实 fetch 在未关闭时走节奏器")
})

test("tokenRequest 用 stub fetcher 时不被限速（多个请求应很快完成）", async () => {
  let calls = 0
  const stub = async () => {
    calls += 1
    return json({ code: "000000", data: { ok: true } })
  }
  const started = Date.now()
  for (let i = 0; i < 8; i += 1) {
    await tokenRequest("GET", "/api/v1/points/balance", "s".repeat(32), undefined, "积分查询", stub)
  }
  assert.equal(calls, 8)
  assert.ok(Date.now() - started < 1000, "stub 路径不应引入 900ms 串行等待")
})

test("queryPacingConfig：空串环境变量回退默认值（不会误关限速或卡成 1 次/分钟）", async () => {
  const keys = ["LOOMY_QUERY_GAP_MS", "LOOMY_QUERY_JITTER_MS", "LOOMY_QUERY_PER_MIN", "LOOMY_QUERY_BURST"]
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
  for (const key of keys) process.env[key] = ""
  try {
    // 查询串让 Node 重新实例化模块，读到的是刚设置的空串环境变量。
    const mod = await import(`../src/api.mjs?empty-env=${Date.now()}`)
    assert.deepEqual(
      { gapMs: mod.queryPacingConfig.gapMs, jitterMs: mod.queryPacingConfig.jitterMs, perMinute: mod.queryPacingConfig.perMinute, burst: mod.queryPacingConfig.burst },
      { gapMs: 900, jitterMs: 300, perMinute: 20, burst: 8 },
      "空串必须回退默认值，而不是被 Number('') 变成 0",
    )
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  }
})
