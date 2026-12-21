// 一次性奖励的「上次尝试」记录，跨插件宿主重启保留。
//
// 背景：新手任务 / 邀请码领取是幂等的，但节流时间原来只在内存里。
// 宿主每次重启（更新插件、切面板）都会当作「没领过」，于是重放
// onboarding + activation + invitations 一整套 GET。
//
// ⚠ 只存**账号指纹 + 时间戳 + 成败**，绝不存 session。
// ⚠ 文件损坏或目录不可写时静默退回空表：自动领取是锦上添花，不能挡住登录。

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

const STORE_VERSION = 1
// 必须比「什么都不用领」的 7 天终态更长，否则终态标记会在到期前被淘汰掉。
const KEEP_MS = 30 * 24 * 3600_000

export function rewardStorePath() {
  const explicit = String(process.env.LOOMY_REWARD_STORE ?? "").trim()
  if (explicit) return explicit
  const base = process.platform === "win32"
    ? (process.env.APPDATA || join(homedir(), "AppData", "Roaming"))
    : join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"))
  return join(base, "magpie-plugin-loomy-auth", "rewards.json")
}

/**
 * ownerTag -> { at, ok, empty?, activatedAt? }；超过 30 天的条目顺手淘汰。
 *
 * `empty`：上次跑完确认「没有可领的任务、也没有可绑的码」，之后按 7 天节流。
 * `activatedAt`：确认已绑定过邀请码（终态，不会再变），7 天内连 `/points/activation`
 * 都不用查。
 */
export function loadRewardAttempts(path = rewardStorePath(), now = Date.now()) {
  try {
    if (!existsSync(path)) return {}
    const parsed = JSON.parse(readFileSync(path, "utf8"))
    if (parsed?.version !== STORE_VERSION) return {}
    if (!parsed.entries || typeof parsed.entries !== "object" || Array.isArray(parsed.entries)) return {}
    const out = {}
    for (const [owner, row] of Object.entries(parsed.entries)) {
      if (!row || !Number.isFinite(row.at)) continue
      if (now - row.at >= KEEP_MS) continue
      out[owner] = {
        at: row.at,
        ok: row.ok === true,
        ...(row.empty === true ? { empty: true } : {}),
        ...(Number.isFinite(row.activatedAt) ? { activatedAt: row.activatedAt } : {}),
      }
    }
    return out
  } catch {
    return {}
  }
}

/** 记一次尝试。返回是否写盘成功（失败不影响调用方）。 */
export function rememberRewardAttempt(
  owner,
  { at = Date.now(), ok = false, empty = false, activatedAt, path = rewardStorePath() } = {},
) {
  if (!owner) return false
  try {
    const entries = loadRewardAttempts(path, at)
    const prev = entries[owner]
    // activatedAt 一旦确认就保留；empty 只反映最近一次尝试。
    const activated = Number.isFinite(activatedAt) ? activatedAt : prev?.activatedAt
    entries[owner] = {
      at,
      ok: ok === true,
      ...(empty === true ? { empty: true } : {}),
      ...(Number.isFinite(activated) ? { activatedAt: activated } : {}),
    }
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify({ version: STORE_VERSION, entries }, null, 2), "utf8")
    return true
  } catch {
    return false
  }
}
