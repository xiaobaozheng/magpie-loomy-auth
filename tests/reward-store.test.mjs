import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { loadRewardAttempts, rememberRewardAttempt } from "../src/reward-store.mjs"

const tempPath = () => join(mkdtempSync(join(tmpdir(), "loomy-rewards-")), "rewards.json")

test("记录成功后重新加载仍在（跨宿主重启）", () => {
  const path = tempPath()
  assert.equal(rememberRewardAttempt("owner-a", { at: 1_000, ok: true, path }), true)
  assert.deepEqual(loadRewardAttempts(path, 2_000), { "owner-a": { at: 1_000, ok: true } })
})

test("失败也记录，但 ok=false 供上层用更短退避", () => {
  const path = tempPath()
  rememberRewardAttempt("owner-a", { at: 1_000, ok: false, path })
  assert.deepEqual(loadRewardAttempts(path, 2_000), { "owner-a": { at: 1_000, ok: false } })
})

test("不同账号指纹互不影响，30 天后淘汰", () => {
  const path = tempPath()
  rememberRewardAttempt("owner-a", { at: 1_000, ok: true, path })
  rememberRewardAttempt("owner-b", { at: 2_000, ok: true, path })
  assert.deepEqual(Object.keys(loadRewardAttempts(path, 3_000)).sort(), ["owner-a", "owner-b"])
  const later = 3_000 + 30 * 24 * 3600_000
  assert.deepEqual(loadRewardAttempts(path, later), {})
})

test("empty / activatedAt 跨重启保留（activatedAt 一旦写入不会被后续尝试清掉）", () => {
  const path = tempPath()
  rememberRewardAttempt("owner-a", { at: 1_000, ok: true, empty: true, path })
  assert.deepEqual(loadRewardAttempts(path, 2_000), { "owner-a": { at: 1_000, ok: true, empty: true } })

  // 先确认已激活，再跑一次普通尝试（不带 activatedAt），终态戳应保留
  rememberRewardAttempt("owner-a", { at: 3_000, ok: true, activatedAt: 3_000, path })
  rememberRewardAttempt("owner-a", { at: 4_000, ok: false, path })
  const loaded = loadRewardAttempts(path, 5_000)
  assert.equal(loaded["owner-a"].activatedAt, 3_000, "activatedAt 是终态，不能被后续失败尝试抹掉")
})

test("文件损坏时退回空表，不抛错", () => {
  const path = tempPath()
  writeFileSync(path, "{not json", "utf8")
  assert.deepEqual(loadRewardAttempts(path, 1_000), {})
  assert.equal(rememberRewardAttempt("owner-a", { at: 1_000, ok: true, path }), true)
  assert.deepEqual(loadRewardAttempts(path, 2_000), { "owner-a": { at: 1_000, ok: true } })
})
