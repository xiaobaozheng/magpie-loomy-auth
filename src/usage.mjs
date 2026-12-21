// Loomy · 额度读取（本插件唯一要写对的地方）
//
// ════════════════════════════════════════════════════════════════════
// 一次 usage() 做什么
// ════════════════════════════════════════════════════════════════════
//
//   1. 读服务端当前团队：团队模式只查 team-points/balance（共享池 + 成员每日额度）。
//      个人模式仍只读 `/api/v1/points/balance`，沿用下列个人上限推导。
//   2. 上限（dailyQuota）按优先序取：
//        a. 凭据里记的（登录/签到时拿到）—— **0 额外请求**
//        b. 流水推导：dailyBalance + Σ(本业务日 consumeSource=daily 扣分)
//           —— 只在 a 过期或缺失时发，且翻页上限 6 页
//        c. 都没有 → 「上限未知」，画 aside，**不谎报占比**
//   3. 组成 windows（见 pure.windowsOf）
//
// ⚠ 为什么不能每次都用流水推导：`records` 带 `list`，耗尽的号一天上百条，
//   每次界面重绘都翻 6 页是浪费 —— 而 quota 一天只变一次（签到时）。
// ⚠ 为什么不能在 usage 里调 `first-login`：它是**写**端点。magpie 会频繁刷
//   这个卡片，在只读路径上调写端点 == 「打开面板就签到」。
//
// ════════════════════════════════════════════════════════════════════
// 缓存
// ════════════════════════════════════════════════════════════════════
//
// 按 session 键控，成功/失败分别存：失败短 TTL（5s）让用户重试立刻生效，
// 不能把一次网络抖动缓存 60 秒、让界面 60 秒都显示「查询失败」。

import { _pure } from "./pure.mjs"
import {
  USAGE_CACHE_TTL_MS,
  USAGE_CACHE_TTL_MID_MS,
  USAGE_CACHE_TTL_LONG_MS,
  USAGE_CACHE_LONG_TTL_MIN_POINTS,
  USAGE_FAIL_TTL_MS,
  USAGE_LEAD_POINTS,
  USAGE_GATE_TTL_RICH_MS,
  USAGE_GATE_TTL_MID_MS,
  USAGE_GATE_TTL_UNKNOWN_MS,
  USAGE_GATE_NEAR_POINTS,
} from "./constants.mjs"
import { fetchBalances, fetchDailyLedger } from "./api.mjs"
import { readTeamUsage, clearPersonalIdentityCache } from "./team.mjs"
import { cacheKey, cacheStorePath, readCacheStore, updateCacheStore } from "./cache-store.mjs"

const { beijingCycleDate, balanceLine, windowsOf } = _pure

const cache = new Map() // session -> { at, value }
const persistedUsage = new Map() // 指纹 -> { at, value }（cache.json 的 usage 分区）
let persistedPath
const cacheSeq = new Map() // session -> 最近一次冷读序号
const pending = new Map() // session -> 正在进行的冷读 Promise
let cacheGeneration = 0

function ensurePersistedLoaded(now) {
  const path = cacheStorePath()
  if (persistedPath === path) return
  persistedPath = path
  persistedUsage.clear()
  if (!path) return
  const store = readCacheStore({ path, now })
  for (const [fp, row] of Object.entries(store.usage)) persistedUsage.set(fp, row)
}

/** 磁盘上不存手机号 / 账号标签，返回时再从凭据补回来。 */
function withoutUser(value) {
  if (!value || typeof value !== "object") return value
  const { user, ...rest } = value
  return rest
}

function withUser(value, credential) {
  const user = credential?.accountId || credential?.phone
  if (!user || !value || value.user) return value
  return { ...value, user }
}

function persistUsage(fp, at, value) {
  if (!value || value.error) return
  updateCacheStore((store) => {
    store.usage[fp] = { at, value: withoutUser(value) }
  }, { now: at })
}

/**
 * 读不出「今日剩余」时返回 undefined（调用方退回短 TTL）。
 *
 * 个人模式只看「今日积分」这一条：永久池不参与耗尽闸，用它算剩余会让
 * 每日额度已空的号看起来还很富裕。
 */
function dailyRemaining(value) {
  if (!value || value.error) return undefined
  if (value._team) {
    const balance = Number.isFinite(value._team.balance) ? value._team.balance : undefined
    const remaining = Number.isFinite(value._team.remaining) ? value._team.remaining : undefined
    if (remaining === undefined) return balance
    if (balance === undefined) return remaining
    return Math.min(remaining, balance)
  }
  const windows = Array.isArray(value.windows) ? value.windows : []
  const today = windows.find((w) => w?.name === "今日积分")
  if (!today) return undefined
  if (Number.isFinite(today.limit) && Number.isFinite(today.amount)) return today.limit - today.amount
  return undefined
}

/**
 * 一条缓存值该保鲜多久：失败 5 秒；剩余充足 30 分钟；不宽裕 5 分钟；见底 60 秒。
 *
 * 与聊天闸（`gateMaxAgeMs`）分成两套：展示可以更懒，闸门必须更紧。
 */
export function usageCacheTtlMs(value) {
  if (value?.error) return USAGE_FAIL_TTL_MS
  const remaining = dailyRemaining(value)
  if (remaining === undefined) return USAGE_CACHE_TTL_MS
  if (remaining > USAGE_CACHE_LONG_TTL_MIN_POINTS) return USAGE_CACHE_TTL_LONG_MS
  if (remaining > USAGE_GATE_NEAR_POINTS) return USAGE_CACHE_TTL_MID_MS
  return USAGE_CACHE_TTL_MS
}

/**
 * 聊天前额度闸允许的最大缓存年龄：按**上一次读数里的剩余量**分档。
 *
 * 分档依据是「读数旧了会不会影响判断」，而不是一律 60 秒：
 * 剩余充足时，10 分钟前的读数照样能说明「还有额度」；
 * 剩余见底时，60 秒前的读数都不够，必须现查一次。
 *
 * 返回 0 表示「不要用缓存」——`readUsage` 里 `now - hit.at < 0` 恒不成立。
 */
export function gateMaxAgeMs(value) {
  const remaining = dailyRemaining(value)
  if (remaining === undefined) return USAGE_GATE_TTL_UNKNOWN_MS
  if (remaining > USAGE_CACHE_LONG_TTL_MIN_POINTS) return USAGE_GATE_TTL_RICH_MS
  if (remaining > USAGE_GATE_NEAR_POINTS) return USAGE_GATE_TTL_MID_MS
  return 0
}

/**
 * 只读缓存，不发请求：给额度闸挑分档用。
 *
 * 跨业务日的旧读数直接当作没有 —— 否则零点过后会拿昨天的剩余量决定今天的保鲜期。
 */
export function peekUsage(credential, { now = Date.now() } = {}) {
  const hit = cache.get(credential.session)
  if (hit && beijingCycleDate(hit.at) === beijingCycleDate(now)) return withUser(hit.value, credential)
  ensurePersistedLoaded(now)
  const disk = persistedUsage.get(cacheKey(credential.session))
  if (!disk || beijingCycleDate(disk.at) !== beijingCycleDate(now)) return undefined
  return withUser(disk.value, credential)
}

/**
 * 读一个账号的额度，返回 magpie 的 usage 结果。
 *
 * @param credential credentialOf() 的结果
 * @param now epoch 毫秒（注入以便测试）
 * @param maxAgeMs 可选的缓存上限（聊天前的额度闸按剩余量分档传入，禁止用长 TTL；
 *                 「锁住永久积分」开着时调用方会再收紧到最多 60 秒）
 */
export async function readUsage(credential, { now = Date.now(), fetcher = fetch, maxAgeMs } = {}) {
  const key = credential.session
  const fp = cacheKey(key)
  ensurePersistedLoaded(now)
  const hit = cache.get(key)
  if (hit && beijingCycleDate(hit.at) === beijingCycleDate(now)) {
    const ttl = maxAgeMs === undefined
      ? usageCacheTtlMs(hit.value)
      : Math.min(usageCacheTtlMs(hit.value), maxAgeMs)
    const age = now - hit.at
    if (age >= 0 && age < ttl) return withUser(hit.value, credential)
  }

  // 宿主重启后内存为空，但磁盘上的读数仍在 TTL 内 → 直接复用，不再打上游。
  const disk = persistedUsage.get(fp)
  if (disk && beijingCycleDate(disk.at) === beijingCycleDate(now)) {
    const ttl = maxAgeMs === undefined
      ? usageCacheTtlMs(disk.value)
      : Math.min(usageCacheTtlMs(disk.value), maxAgeMs)
    const age = now - disk.at
    if (age >= 0 && age < ttl) {
      const value = withUser(disk.value, credential)
      cache.set(key, { at: disk.at, value })
      return value
    }
  }

  // 同一 session 的并发冷读共享同一个请求：tray 轮询与聊天请求同时命中
  // 过期缓存时，不再各打一整套端点。
  const inflight = pending.get(key)
  if (inflight) return inflight

  const generation = cacheGeneration
  const requestSeq = (cacheSeq.get(key) ?? 0) + 1
  cacheSeq.set(key, requestSeq)
  const run = (async () => {
    let value
    try {
      value = await compute(credential, now, fetcher)
    } catch (error) {
      value = {
        error: String(error?.message ?? error).slice(0, 300),
        windows: [],
        ...(error?.signIn === "expired" ? { signIn: "expired" } : {}),
      }
    }
    // clearUsageCache() 之后，旧请求既不许回写，也不许被新的调用方复用。
    if (generation === cacheGeneration && cacheSeq.get(key) === requestSeq) {
      cache.set(key, { at: now, value })
      if (!value.error) {
        const persisted = { at: now, value: withoutUser(value) }
        persistedUsage.set(fp, persisted)
        persistUsage(fp, now, value)
      }
    }
    return value
  })()
  pending.set(key, run)
  try {
    return await run
  } finally {
    if (pending.get(key) === run) pending.delete(key)
  }
}

async function compute(credential, now, fetcher) {
  const team = await readTeamUsage(credential, now, fetcher)
  if (team) return team

  const pools = await fetchBalances(credential.session, fetcher)
  if (!pools) {
    return { error: "积分读数异常（上游没有返回 balance）", windows: [], signIn: "kept" }
  }

  const cycleDate = beijingCycleDate(now)
  const remembered = { value: credential.dailyQuota, cycleDate: credential.dailyCycleDate }
  const covered = _pure.quotaCoversCycle(credential.dailyCycleDate, now)

  let derived
  if (!covered || !(credential.dailyQuota > 0)) {
    // 凭据里没有当天上限 → 用流水推一次（这是**降级路径**，不是主路径）
    try {
      const ledger = await fetchDailyLedger(credential.session, cycleDate, fetcher)
      if (!ledger.partial && (ledger.today || pools.daily > 0)) {
        const value = pools.daily + ledger.consumed
        if (value > 0) {
          // emptyDay：今天还没有任何 daily 扣分，今日池没被触动 → 上限 = 当前余额 + 0。
          // 这个来源不写回凭据（见 quotaToRemember）：首页可能是旧快照，
          // 估低的那一次读数会自愈，不该在凭据里固化一整天。
          derived = {
            value,
            cycleDate,
            consumed: ledger.consumed,
            source: ledger.emptyDay ? "derived-empty" : "derived",
          }
        }
      }
    } catch {
      // 推导失败不算错：退回「上限未知」，绝不因此把额度说成 0
      derived = undefined
    }
  }

  const quota = _pure.mergeQuotaReadings(remembered, derived, now)
  const windows = windowsOf(pools, quota, now)

  return {
    ...(credential.accountId || credential.phone
      ? { user: credential.accountId || credential.phone }
      : {}),
    balance: balanceLine(pools.total),
    plan: "个人",
    windows,
    signIn: "kept",
    // 内部字段，交给 index.mjs 决定要不要写回凭据
    _quota: quota,
  }
}

/**
 * usage 结果 → 是否值得把 quota 写回凭据。
 *
 * 只在**推导出当天上限**且凭据里还没有/已过期时写 —— 这样下一次 usage
 * 走 a 路径、0 额外请求。（签到路径拿到的实测值优先，会覆盖它。）
 */
export function quotaToRemember(value, credential, now = Date.now()) {
  const quota = value?._quota
  if (!quota?.known || !(quota.value > 0)) return undefined
  // 「今天还没花过」推出来的上限（derived-empty）**不写回**：
  // 它靠的是「首页没有今天的 daily 扣分」，而首页可能是旧快照。
  // 不写回的代价只是下一次读数重新推一遍（多一次流水请求），
  // 写回错的代价是这个号一整天都被按错的上限路由。
  if (quota.source === "derived-empty") return undefined
  if (!quota.cycleDate) return undefined
  if (!_pure.quotaCoversCycle(quota.cycleDate, now)) return undefined
  const same = credential.dailyQuota === quota.value && credential.dailyCycleDate === quota.cycleDate
  return same ? undefined : { dailyQuota: quota.value, dailyCycleDate: quota.cycleDate }
}

/** 去掉内部字段，交给 magpie 的对象必须是纯净的 usage 形状。 */
export function publicUsage(value) {
  if (!value) return { error: "查询失败", windows: [] }
  const { _quota, _team, ...rest } = value
  return rest
}

/**
 * 热路径闸：这个账号现在还能发请求吗？
 *
 * 只在**缓存里已有读数**且两池皆空时才拦（`USAGE_LEAD_POINTS` 的提前量见常量注释）。
 * 缓存为空时**放行** —— 宁可让上游回一次「积分余额不足」，也不要因为
 * 本地没读到数就把一个好好的号挡住。
 */
export function exhausted(value) {
  if (!value || value.error) return false
  if (value._team) {
    const { balance, remaining } = value._team
    return (Number.isFinite(balance) && balance <= USAGE_LEAD_POINTS)
      || (Number.isFinite(remaining) && remaining <= USAGE_LEAD_POINTS)
  }
  const windows = Array.isArray(value.windows) ? value.windows : []
  if (!windows.length) return false
  const total = Number(String(value.balance ?? "").replace(/[^\d.-]/g, ""))
  return Number.isFinite(total) && total <= USAGE_LEAD_POINTS
}

export function clearUsageCache() {
  cacheGeneration += 1
  cache.clear()
  cacheSeq.clear()
  pending.clear()
  persistedUsage.clear()
  persistedPath = cacheStorePath()
  updateCacheStore((store) => {
    store.usage = {}
  })
  clearPersonalIdentityCache()
}

/**
 * 「锁住永久积分」时的热路径闸：**只看今日赠送额度**，不看永久积分。
 *
 * 为什么要单独一个判据：Loomy 今日 5000 用完后，上游会**静默继续扣永久积分
 * 且不报错**（见 loomy-balance-rank 的实测说明）。普通 `exhausted` 看的是
 * 两池合计，永久积分 > 0 时不会拦 → 请求照发 → 永久积分被烧。
 * 锁定时改用本函数：今日额度见底就拦，等于「永久积分不参与」。
 *
 * 读不到今日额度（上限未知的 aside 窗口）时**放行** —— 与 exhausted 同一
 * 保守取向：宁可让上游报一次错，也不要因为本地没数就挡死一个好号。
 */
export function dailyExhausted(value) {
  if (!value || value.error) return false
  if (value._team) {
    const { remaining } = value._team
    return Number.isFinite(remaining) && remaining <= USAGE_LEAD_POINTS
  }
  const windows = Array.isArray(value.windows) ? value.windows : []
  const w = windows.find((x) => x?.name === "今日积分")
  if (!w) return false
  const used = Number(w.used)
  if (Number.isFinite(used) && used >= 100) return true
  if (Number.isFinite(w.limit) && Number.isFinite(w.amount)) {
    return w.limit - w.amount <= USAGE_LEAD_POINTS
  }
  return false
}
