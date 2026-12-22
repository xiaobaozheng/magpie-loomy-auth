// 额度 / 身份 / 团队模式的跨重启缓存。
//
// 背景：这些缓存原来只在内存里，宿主一重启（更新插件、代理变化、崩溃重启）
// 全部清零；Magpie 随即对每个账号重新拉 usage/models，一口气打出
// identity + balance + records 的冷读风暴，也是上游风控最敏感的形态。
//
// 约定：
//   ⚠ 只存**账号指纹**（sha256），绝不落盘 session / token；身份分区连 teamId
//     都不存，只有「团队数量 / 在不在团队 / 读数时间」；
//   ⚠ 保留原始 at / until / syncedAt，读取方照旧按 TTL 和业务日校验，
//     重启不会让过期读数「续命」；
//   ⚠ 文件损坏 / 目录不可写时静默退回空缓存，缓存永远不能挡住登录或聊天；
//   ⚠ 单测环境（NODE_TEST_CONTEXT）默认关闭落盘，避免污染真实缓存；
//     专门的持久化测试用 LOOMY_CACHE_STORE 显式指定临时文件。

import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import {
  IDENTITY_NO_TEAM_TTL_MS,
  IDENTITY_TTL_OVERRIDE_MS,
  IDENTITY_WITH_TEAM_TTL_MS,
} from "./constants.mjs"

const STORE_VERSION = 1
// 严格拒绝晚于当前时间（含很小的未来偏移）的条目，防止坏钟让 TTL 续命。
const CLOCK_SKEW_MS = 5 * 60_000
// 磁盘上最多保留 24 小时的 usage / teamMode 条目（真实 TTL 最长为 30 分钟，
// 这里只是防止坏钟或长时间不写导致文件无限增长）。identity 有自己的 7 天档，
// 按 `identityTtlMs()` 单独淘汰，不受这条限制。
const MAX_KEEP_MS = 24 * 60 * 60_000
const LOCK_TIMEOUT_MS = 1_000
const LOCK_STALE_MS = 10_000
const lockSleep = new Int32Array(new SharedArrayBuffer(4))

export function cacheStorePath() {
  const explicit = String(process.env.LOOMY_CACHE_STORE ?? "").trim()
  if (explicit) return explicit
  if (process.env.NODE_TEST_CONTEXT) return ""
  const base = process.platform === "win32"
    ? (process.env.APPDATA || join(homedir(), "AppData", "Roaming"))
    : join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"))
  return join(base, "magpie-plugin-loomy-auth", "cache.json")
}

/** 账号指纹：缓存文件只认这个，不认明文 session。 */
export function cacheKey(secret) {
  return createHash("sha256").update(String(secret ?? "")).digest("hex")
}

function isPlainObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

function emptyStore() {
  return { version: STORE_VERSION, usage: {}, identity: {}, teamMode: {} }
}

/**
 * 身份读数的分档 TTL（判据见 `constants.mjs` 的 IDENTITY_*）：`teams` 为空才是
 * 「从未加入团队」的终态，其余（在团队，或在个人但有可选团队）都可能被用户拨动。
 */
export function identityTtlMs(teamCount, inTeam) {
  if (IDENTITY_TTL_OVERRIDE_MS !== undefined) return IDENTITY_TTL_OVERRIDE_MS
  if (inTeam || (Number.isFinite(teamCount) && teamCount > 0)) return IDENTITY_WITH_TEAM_TTL_MS
  return IDENTITY_NO_TEAM_TTL_MS
}

/**
 * 身份摘要：`teamCount` 是 `teams` 的数量，`inTeam` 是「`currentTeamId` 是否为空」
 * 的取反。**不存 teamId 与 session** —— 团队 id / 名字要么现查，要么由
 * team-mode 自己的分区提供。
 */
function sanitizeIdentity(row) {
  if (!isPlainObject(row) || !Number.isFinite(row.at)) return undefined
  if (typeof row.inTeam !== "boolean") return undefined
  if (row.teamCount !== null && !(Number.isInteger(row.teamCount) && row.teamCount >= 0)) return undefined
  return { teamCount: row.teamCount, inTeam: row.inTeam, at: row.at }
}

function sanitizeTeamMode(row) {
  if (!isPlainObject(row) || !Number.isFinite(row.syncedAt) || !Array.isArray(row.teams)) return undefined
  const teams = row.teams
    .filter((t) => isPlainObject(t) && typeof t.teamId === "string" && t.teamId.trim())
    .map((t) => ({
      teamId: t.teamId.trim(),
    }))
  return {
    teams,
    current: typeof row.current === "string" ? row.current : "",
    target: typeof row.target === "string" ? row.target : "",
    optionOn: row.optionOn === true,
    syncedAt: row.syncedAt,
  }
}

/** 读整个缓存文件；不存在 / 损坏 / 版本不符都返回空表。 */
export function readCacheStore({ path = cacheStorePath(), now = Date.now() } = {}) {
  if (!path) return emptyStore()
  try {
    if (!existsSync(path)) return emptyStore()
    const parsed = JSON.parse(readFileSync(path, "utf8"))
    if (!isPlainObject(parsed) || parsed.version !== STORE_VERSION) return emptyStore()
    const store = emptyStore()

    for (const [key, row] of Object.entries(isPlainObject(parsed.usage) ? parsed.usage : {})) {
      if (!isPlainObject(row) || !Number.isFinite(row.at)) continue
      if (row.at > now || now - row.at > MAX_KEEP_MS) continue
      if (!isPlainObject(row.value) || row.value.error || !Array.isArray(row.value.windows)) continue
      store.usage[key] = { at: row.at, value: row.value }
    }

    for (const [key, row] of Object.entries(isPlainObject(parsed.identity) ? parsed.identity : {})) {
      const clean = sanitizeIdentity(row)
      if (!clean) continue
      // 坏钟（条目时间在未来）不许把 TTL 往后推；小幅未来时间戳按它自己的 at 计龄。
      if (clean.at > now + CLOCK_SKEW_MS) continue
      if (now - clean.at >= identityTtlMs(clean.teamCount, clean.inTeam)) continue
      store.identity[key] = clean
    }

    for (const [key, row] of Object.entries(isPlainObject(parsed.teamMode) ? parsed.teamMode : {})) {
      const clean = sanitizeTeamMode(row)
      if (!clean) continue
      if (clean.syncedAt > now || now - clean.syncedAt > MAX_KEEP_MS) continue
      store.teamMode[key] = clean
    }

    return store
  } catch {
    return emptyStore()
  }
}

function prune(store, now) {
  for (const [key, row] of Object.entries(store.usage)) {
    if (!row || now - row.at > MAX_KEEP_MS || row.at > now) delete store.usage[key]
  }
  for (const [key, row] of Object.entries(store.identity)) {
    if (!row || row.at > now + CLOCK_SKEW_MS || now - row.at >= identityTtlMs(row.teamCount, row.inTeam)) {
      delete store.identity[key]
    }
  }
  for (const [key, row] of Object.entries(store.teamMode)) {
    if (!row || now - row.syncedAt > MAX_KEEP_MS || row.syncedAt > now) delete store.teamMode[key]
  }
}

function writeCacheStore(store, { path, now }) {
  if (!path) return false
  prune(store, now)
  const text = JSON.stringify(store, null, 2)
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(tmp, text, "utf8")
    renameSync(tmp, path)
    return true
  } catch {
    try { rmSync(tmp, { force: true }) } catch {}
    return false
  }
}

function sleepSync(ms) {
  Atomics.wait(lockSleep, 0, 0, ms)
}

function acquireWriteLock(path) {
  const lockPath = `${path}.lock`
  const started = Date.now()
  for (;;) {
    try {
      mkdirSync(lockPath)
      return lockPath
    } catch (error) {
      if (error?.code !== "EEXIST") return ""
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS) {
          const stale = `${lockPath}.stale.${process.pid}.${Math.random().toString(36).slice(2)}`
          try {
            renameSync(lockPath, stale)
            rmSync(stale, { recursive: true, force: true })
          } catch {}
          continue
        }
      } catch {}
      if (Date.now() - started >= LOCK_TIMEOUT_MS) return ""
      sleepSync(5 + Math.floor(Math.random() * 10))
    }
  }
}

function releaseWriteLock(lockPath) {
  if (!lockPath) return
  try { rmSync(lockPath, { recursive: true, force: true }) } catch {}
}

/**
 * 读-改-写整个缓存文件。mutator(store) 里改对应分区；失败静默返回 false。
 * 每次写前顺手淘汰过期条目，文件不会无限增长。
 */
export function updateCacheStore(mutator, { path = cacheStorePath(), now = Date.now() } = {}) {
  if (!path || typeof mutator !== "function") return false
  try {
    mkdirSync(dirname(path), { recursive: true })
  } catch {
    return false
  }
  const lockPath = acquireWriteLock(path)
  if (!lockPath) return false
  try {
    const store = readCacheStore({ path, now })
    try {
      mutator(store)
    } catch {
      return false
    }
    return writeCacheStore(store, { path, now })
  } finally {
    releaseWriteLock(lockPath)
  }
}

/** 测试用：删掉整个缓存文件。 */
export function removeCacheStore(path = cacheStorePath()) {
  if (!path) return
  try { rmSync(path, { force: true }) } catch {}
}
