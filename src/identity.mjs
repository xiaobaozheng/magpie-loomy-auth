// 身份读数（`GET /api/v1/user/identity`）的共享三态缓存。
//
// 一次冷启动里会有两条路各自想知道「这个号现在在不在团队」：
// `team-mode.sync`（决定「积分账户」开关）与 `usage`（决定读团队池还是个人钱包）。
// 改造前两条路各发各的请求（同一簇里 identity×2~3），纯个人号还要被 team-mode
// 每 10 分钟问一次「你加入团队了吗」。
//
// 这里给出一份两边共用的读数，TTL 按「加入过团队没有」分档（判据见 constants.mjs）：
//   - 结论可信 → 进程内 + 磁盘各存一份，TTL 内两条路都零请求；
//   - 字段缺失 / 畸形 → 本次照旧降级，但**不缓存**，且 60 秒内不重复问同一个问题。
// 磁盘上只有指纹与「团队数量 / 在不在团队 / 读数时间」，teamId 与 session 都不落盘。
//
// ⚠ 「立即重查」的四个触发点（不吃缓存）：拨 team_mode 开关（team-mode 传 force）、
//   手动刷新（clearIdentityCache）、任何 401（invalidateIdentity）、团队余额报
//   「团队已切换或读数不一致」（readTeamUsage 里 invalidateIdentity）。

import { fetchTeamContext } from "./api.mjs"
import { cacheKey, cacheStorePath, identityTtlMs, readCacheStore, updateCacheStore } from "./cache-store.mjs"
import { IDENTITY_SHARED_WINDOW_MS, IDENTITY_TTL_OVERRIDE_MS } from "./constants.mjs"

const entries = new Map() // 指纹 -> 完整读数 { at, until, teams, teamCount, inTeam, currentTeamId }
const attempts = new Map() // 指纹 -> { at, snapshot }：60 秒共享窗口（连「读不出」也算一次）
const inflight = new Map() // 指纹 -> Promise：同一账号并发只出站一次
let loadedPath
let generation = 0

/** 账号指纹：team.mjs 手上只有 session，team-mode 可能只有 uid —— 两条路必须算出同一个键。 */
export function identityKey(credential) {
  const session = typeof credential === "string" ? credential : credential?.session
  if (typeof session === "string" && session.trim()) return cacheKey(session)
  const uid = typeof credential === "string" ? "" : credential?.uid
  return typeof uid === "string" && uid.trim() ? cacheKey(uid) : ""
}

/** 对外只给读数本身，不暴露 until / 内部状态。 */
function view(entry) {
  if (!entry) return null
  return {
    teams: entry.teams,
    teamCount: entry.teamCount,
    inTeam: entry.inTeam,
    currentTeamId: entry.currentTeamId,
    at: entry.at,
  }
}

function ensureLoaded(now) {
  const path = cacheStorePath()
  if (loadedPath === path) return
  loadedPath = path
  entries.clear()
  if (!path) return
  const store = readCacheStore({ path, now })
  for (const [fp, row] of Object.entries(store.identity)) {
    entries.set(fp, {
      at: row.at,
      until: row.at + identityTtlMs(row.teamCount, row.inTeam),
      // 磁盘只有摘要：知道团队数量与「在不在团队」，不知道 teamId / 名字。
      // 团队路径要用 id，会自己再 force 读一次（见 readTeamUsage）。
      teams: null,
      teamCount: row.teamCount,
      inTeam: row.inTeam,
      currentTeamId: row.inTeam ? undefined : "",
    })
  }
}

/**
 * 上游读数 → 快照；`null` 表示这次读不出可信结论（字段缺失 / 畸形），**不缓存**。
 *
 * `teams` 只在「当前在个人」时才必须存在：那时它是「从未加入团队」的唯一判据。
 * 在团队时 `currentTeamId` 非空本身就说明有团队，`teams` 缺了也照样能定 24 小时档。
 */
function normalize(data) {
  if (!data || typeof data !== "object") return null
  if (typeof data.currentTeamId !== "string") return null
  const currentTeamId = data.currentTeamId.trim()
  const teams = Array.isArray(data.teams)
    ? data.teams
      .filter((t) => t && typeof t.teamId === "string" && t.teamId.trim())
      .map((t) => ({
        teamId: t.teamId.trim(),
        status: typeof t.status === "string" ? t.status : "",
        name: typeof t.name === "string" ? t.name.trim() : "",
      }))
    : null
  if (!currentTeamId && !teams) return null
  return {
    teams,
    teamCount: teams ? teams.length : null,
    inTeam: !!currentTeamId,
    currentTeamId,
  }
}

function persistIdentity(fp, entry, now) {
  updateCacheStore((store) => {
    store.identity[fp] = { teamCount: entry.teamCount, inTeam: entry.inTeam, at: entry.at }
  }, { now })
}

function forgetPersistedIdentity(fp, now) {
  updateCacheStore((store) => {
    delete store.identity[fp]
  }, { now })
}

function isAuthFailure(error) {
  return error?.signIn === "expired" || error?.status === 401
}

/**
 * 读身份（唯一入口）。`force` = 「立即重查」的调用方（拨开关 / 切换后校验）。
 * 网络与登录失败原样抛出（usage / team-mode 各自按既有方式报错），
 * 只是顺手把不可信的旧结论作废。
 */
export async function readIdentity(credential, { now = Date.now(), fetcher = fetch, force = false } = {}) {
  const fp = identityKey(credential)
  const session = typeof credential === "string" ? credential : credential?.session
  if (!fp || !session) return null
  ensureLoaded(now)

  if (!force) {
    const cached = entries.get(fp)
    if (cached && now < cached.until) return view(cached)
    // 结论不可缓存（字段缺失）时，同一簇里也不为同一个问题再打一次。
    // 关掉身份缓存（`LOOMY_IDENTITY_TTL=0`）时这个短窗一起关掉，回滚要彻底。
    const windowMs = IDENTITY_TTL_OVERRIDE_MS ?? IDENTITY_SHARED_WINDOW_MS
    const recent = attempts.get(fp)
    if (windowMs > 0 && recent && now - recent.at < windowMs) return recent.snapshot
  }

  const pending = inflight.get(fp)
  if (pending) return pending

  const startedAt = generation
  const run = (async () => {
    let data
    try {
      data = await fetchTeamContext(session, fetcher)
    } catch (error) {
      // 401 / 登录失效：旧结论已经不可信，下一次必须现查。
      if (isAuthFailure(error)) {
        entries.delete(fp)
        attempts.delete(fp)
        forgetPersistedIdentity(fp, now)
      }
      throw error
    }
    const snapshot = normalize(data)
    const result = snapshot ? { ...snapshot, at: now } : null
    // clearIdentityCache() 之后，在途的旧读数既不许回写，也不许被新调用方复用。
    if (startedAt === generation) {
      if (snapshot) {
        entries.set(fp, { ...result, until: now + identityTtlMs(snapshot.teamCount, snapshot.inTeam) })
        persistIdentity(fp, result, now)
      } else if (entries.delete(fp)) {
        forgetPersistedIdentity(fp, now)
      }
      attempts.set(fp, { at: now, snapshot: result })
    }
    return result
  })()
  inflight.set(fp, run)
  try {
    return await run
  } finally {
    if (inflight.get(fp) === run) inflight.delete(fp)
  }
}

/** 单个账号的身份结论作废（401 / 团队读数不一致）：下一次必须现查。 */
export function invalidateIdentity(credential) {
  const fp = identityKey(credential)
  if (!fp) return
  entries.delete(fp)
  attempts.delete(fp)
  inflight.delete(fp)
  updateCacheStore((store) => {
    delete store.identity[fp]
  })
}

/** 全部作废（手动刷新 / 切账号）：内存与磁盘一起清。 */
export function clearIdentityCache() {
  generation += 1
  entries.clear()
  attempts.clear()
  inflight.clear()
  loadedPath = cacheStorePath()
  updateCacheStore((store) => {
    store.identity = {}
  })
}
