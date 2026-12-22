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
  USAGE_CACHE_TTL_TEAM_MAX_MS,
  USAGE_CACHE_LONG_TTL_MIN_POINTS,
  USAGE_FAIL_TTL_MS,
  USAGE_LEAD_POINTS,
  USAGE_GATE_TTL_RICH_MS,
  USAGE_GATE_TTL_MID_MS,
  USAGE_GATE_TTL_NEAR_MS,
  USAGE_GATE_TTL_UNKNOWN_MS,
  USAGE_GATE_NEAR_POINTS,
  USAGE_GATE_CROSS_MIN_POINTS,
  USAGE_EST_POINTS_PER_CHAT,
  LEDGER_CALIBRATION_TTL_MS,
  LEDGER_CALIBRATION_SAMPLES,
  LEDGER_PAGE_SIZE,
} from "./constants.mjs"
import { fetchBalances, fetchDailyLedger, tokenRequest } from "./api.mjs"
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

/** 磁盘上不存手机号 / 账号标签，返回时再从凭据补回来；`_readAt` 由磁盘行自己的 `at` 承担。 */
function withoutUser(value) {
  if (!value || typeof value !== "object") return value
  const { user, _readAt, ...rest } = value
  return rest
}

/** 记下这次读数的时刻（`now` 是调用方注入的时间，不是 Date.now()）。 */
function stampReadAt(value, at) {
  return value && typeof value === "object" ? { ...value, _readAt: at } : value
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
 * 一条缓存值该保鲜多久（**展示**用）：失败 5 秒；剩余充足 2 小时；不宽裕 30 分钟；
 * 见底 / 读不出剩余 5 分钟；团队读数硬封 30 分钟。
 *
 * 2 小时是上限而不是目标：同账号可能在官方客户端 / 另一台机器被消耗，本地看不见，
 * 读数越旧，「看起来很富裕的空号」越容易继续排队首。团队池还有队友在花，
 * 所以单独封到 30 分钟 —— 见 `USAGE_CACHE_TTL_TEAM_MAX_MS`。
 *
 * ⚠ 与聊天闸（`gateMaxAgeMs`）分成两套：展示可以更懒，闸门按估算对账。
 */
export function usageCacheTtlMs(value) {
  if (value?.error) return USAGE_FAIL_TTL_MS
  const remaining = dailyRemaining(value)
  if (remaining === undefined) return USAGE_CACHE_TTL_MS
  const ttl = remaining > USAGE_CACHE_LONG_TTL_MIN_POINTS
    ? USAGE_CACHE_TTL_LONG_MS
    : remaining > USAGE_GATE_NEAR_POINTS
      ? USAGE_CACHE_TTL_MID_MS
      : USAGE_CACHE_TTL_MS
  return value?._team ? Math.min(ttl, USAGE_CACHE_TTL_TEAM_MAX_MS) : ttl
}

// ════════════════════════════════════════════════════════════════════
// 闸门推算（R4）
// ════════════════════════════════════════════════════════════════════
//
// 见底的号以前是「每条聊天前现查」（`gateMaxAgeMs` 返回 0），一天几百次 GET，
// 这是本插件最像脚本的一处形状。改成本地推算：
//
//     估算剩余 = R0 − 放行聊天数 × α        α = max(α_ema, α_ledger)
//
//   R0        上一次真读的剩余（底座）
//   α_ema     Δ余额 / 期间放行次数（差分校准，零额外请求）
//   α_ledger  近 N 条 daily 流水的 `pointsActual` 的 p75（精确值，见 R4.1）
//
// ⚠ 取大值而不是平均：α 偏大只会让估算剩余偏低 → 早一次对账（多 1 个 GET）；
//   α 偏小会让空号看起来还有钱 → 派活 → 白撞一次上游 400。代价不对称。
// ⚠ 误差方向只能是**偏乐观**（本机看不见别处的消耗），代价上限是一次 400：
//   收到 400 立刻对账，随即按真值标耗尽。
// ⚠ 估算**不参与展示**：卡片的 `used/amount/limit` 永远是读数真值。

const estimate = new Map() // session -> 估算状态
/** α_ema 的权重：单次超长上下文请求不该把 α 直接拉到那个量级。 */
const ALPHA_EMA_WEIGHT = 0.3

const estimateKey = (session) => String(session ?? "")

/**
 * 本业务日的估算状态；`create` 时补一条。
 *
 * ⚠ 跨业务日只换底座、不丢校准：α 描述的是「这个号每次聊天花多少分」，
 *   换天依然成立；作废的是「昨天那个剩余量当底座」这件事本身。
 */
function freshEstimate(session, now, { create = false } = {}) {
  const key = estimateKey(session)
  const hit = estimate.get(key)
  const cycleDate = beijingCycleDate(now)
  if (hit && hit.cycleDate === cycleDate) return hit
  if (!create) return undefined
  const state = {
    at: undefined,
    remaining: undefined,
    chats: 0,
    cycleDate,
    alphaEma: hit?.alphaEma,
    alphaLedger: hit?.alphaLedger,
    calibratedAt: undefined,
    hadSamples: hit?.hadSamples === true,
    forceFresh: false,
    voidWindow: false,
  }
  estimate.set(key, state)
  return state
}

/**
 * 当前 α：`max(α_ema, α_ledger)`，只认正数。
 *
 * 有样本却算不出正数（那一轮放行的全是免费模型）→ 视为无效样本，退到保守默认
 * `USAGE_EST_POINTS_PER_CHAT`；**一个样本都没有则返回 undefined**，
 * 调用方据此退回按剩余量分档的旧逻辑，绝不凭空外推。
 */
function alphaOf(state) {
  if (!state) return undefined
  const valid = [state.alphaEma, state.alphaLedger].filter((a) => Number.isFinite(a) && a > 0)
  if (valid.length) return Math.max(...valid)
  return state.hadSamples ? USAGE_EST_POINTS_PER_CHAT : undefined
}

function predictOf(state) {
  const alpha = alphaOf(state)
  if (alpha === undefined || !Number.isFinite(state?.remaining)) return undefined
  return state.remaining - state.chats * alpha
}

/** 剩余量落在哪一档（1000 / 500 / 100 三条边界，与闸门、展示共用同一把尺子）。 */
function tierOf(remaining) {
  if (remaining > USAGE_CACHE_LONG_TTL_MIN_POINTS) return 3
  if (remaining > USAGE_GATE_NEAR_POINTS) return 2
  if (remaining > USAGE_GATE_CROSS_MIN_POINTS) return 1
  return 0
}

/** 估算剩余；没有底座 / 没有 α 时返回 undefined（= 不外推）。 */
export function predictedRemaining(session, { now = Date.now() } = {}) {
  const state = freshEstimate(session, now)
  return state ? predictOf(state) : undefined
}

/**
 * 记账：这一次聊天**真的出站了**（被本地闸拦下的不算，见 index.mjs）。
 *
 * 记账时就判「估算剩余有没有向下跨过 1000 / 500 / 100」—— 跨档那一刻是五种
 * 「必须真读」的触发之一，标上 `forceFresh` 让下一次闸门返回 0。
 */
export function noteUsageSpend(session, { chats = 1, now = Date.now() } = {}) {
  const state = freshEstimate(session, now, { create: true })
  const before = predictOf(state)
  state.chats += Math.max(1, Math.floor(chats))
  const after = predictOf(state)
  if (before !== undefined && after !== undefined && tierOf(after) < tierOf(before)) {
    state.forceFresh = true
  }
}

/**
 * 真读之后更新底座与 α_ema（由 `readUsage` 在成功读数后自动调用）。
 *
 * 差分样本的窗口 = 上一次真读 → 这一次真读，分母是这段时间**放行过的聊天数**。
 * 余额上升（补分 / 邀请奖励）会把这个窗口的样本作废：那时「Δ余额」不再是
 * 消耗，拿它算 α 会得到一个负值。团队读数则整份状态清掉（共享池看不见队友）。
 */
function noteUsageRead(session, value, now) {
  if (!value || value.error) return
  if (value._team) {
    estimate.delete(estimateKey(session))
    return
  }
  const cycleDate = beijingCycleDate(now)
  const prev = freshEstimate(session, now)
  const remaining = dailyRemaining(value)
  const state = freshEstimate(session, now, { create: true })
  const base = prev?.remaining
  const chats = Number.isFinite(prev?.chats) ? prev.chats : 0
  if (chats > 0 && Number.isFinite(base) && Number.isFinite(remaining) && !prev.voidWindow) {
    const drop = base - remaining
    if (drop > 0) {
      const sample = drop / chats
      state.alphaEma = Number.isFinite(state.alphaEma)
        ? state.alphaEma * (1 - ALPHA_EMA_WEIGHT) + sample * ALPHA_EMA_WEIGHT
        : sample
      state.hadSamples = true
    } else if (drop === 0) {
      // 放行过却一分没扣（那一轮全落在免费模型上）：记下「有样本」，
      // α 由 `alphaOf` 退到保守默认，而不是当成 0 分/次去无限乐观。
      state.hadSamples = true
    }
  }
  state.at = now
  state.cycleDate = cycleDate
  state.remaining = remaining
  state.chats = 0
  state.forceFresh = false
  state.voidWindow = false
}

/**
 * 上游回「积分余额不足」：估算被证伪 → 下次闸门必现查，本轮差分样本作废。
 */
export function noteInsufficientPoints(session, { now = Date.now() } = {}) {
  const state = freshEstimate(session, now, { create: true })
  state.forceFresh = true
  state.voidWindow = true
}

/** p75（线性插值）：先排序再取分位，单点极大值不会挪动它。 */
function percentile(values, q) {
  const sorted = [...values].sort((a, b) => a - b)
  if (!sorted.length) return undefined
  const pos = (sorted.length - 1) * q
  const low = Math.floor(pos)
  const high = Math.ceil(pos)
  if (low === high) return sorted[low]
  return sorted[low] + (sorted[high] - sorted[low]) * (pos - low)
}

/** α_ledger 的校准页是否到期（硬频控 4 小时；期间沿用已学到的 α）。 */
export function ledgerCalibrationDue(session, now = Date.now()) {
  const state = freshEstimate(session, now)
  return !Number.isFinite(state?.calibratedAt) || now - state.calibratedAt >= LEDGER_CALIBRATION_TTL_MS
}

/**
 * 用流水校准页里的 `pointsActual` 校准 α_ledger。
 *
 * ⚠ 取 **p75** 而不是最大值：一次超长上下文的 Agent 请求能把扣除抬到几百上千，
 *   用它当 α 会让一个好号十几次聊天就被「估算耗尽」。
 * ⚠ 不足 3 条样本不动 α：一两条不够判断「大多数请求花多少」。
 * ⚠ 流水按时间倒序返回（见 `fetchDailyLedger` 的停页判据），所以头 N 条就是最近的 N 次。
 */
export function calibrateFromLedger(session, rows, { from, to = Date.now(), now = to } = {}) {
  const state = freshEstimate(session, now, { create: true })
  const points = _pure.ledgerPointsForWindow(rows, from, to)
  if (points.length < 3) return undefined
  const alpha = percentile(points.slice(0, LEDGER_CALIBRATION_SAMPLES), 0.75)
  if (!(alpha > 0)) return undefined
  state.alphaLedger = alpha
  state.hadSamples = true
  state.calibratedAt = now
  return alpha
}

/** 上次对账时刻（优先流水校准页，其次真读）—— R6 的只读窗口用。 */
export function lastReconcileAt(session, now = Date.now()) {
  const state = freshEstimate(session, now)
  if (!state) return undefined
  return Number.isFinite(state.calibratedAt) ? state.calibratedAt : state.at
}

/** 流水响应里的原始行（不同版本的 `fetchDailyLedger` 用 `rows` / `list` 两种名字）。 */
function rowsOf(ledger) {
  if (Array.isArray(ledger?.rows)) return ledger.rows
  if (Array.isArray(ledger?.list)) return ledger.list
  return undefined
}

/**
 * 校准页：只取第 1 页（`pageSize=50`）。
 *
 * ⚠ 不走 `fetchDailyLedger`：它的返回值是为「推导上限」设计的（只有 `consumed`
 *   合计），拿不到逐条 `pointsActual`；而 α 要的正是逐条精确扣分。
 *   推导路径本来就要翻流水，那条路的响应会经 `rowsOf()` 复用（零额外请求）；
 *   这里只负责「上限已知、单纯校准」那一种情形，**恰好一页**。
 * ⚠ 同一条查询通道（`tokenRequest`）：计入请求日志、受限流退避与节奏器约束。
 */
async function fetchLedgerPage(session, fetcher) {
  const data = await tokenRequest(
    "GET",
    `/api/v1/points/records?pageNo=1&pageSize=${LEDGER_PAGE_SIZE}&recordType=all`,
    session,
    undefined,
    "积分流水查询",
    fetcher,
  )
  return Array.isArray(data?.list) ? data.list : []
}

/** 上次真读之后放行过几次聊天（0 = 这一轮没有新的 α 样本可采）。 */
function chatsSinceRead(session, now) {
  const state = freshEstimate(session, now)
  return Number.isFinite(state?.chats) ? state.chats : 0
}

/** 校准样本的起点：上次真读；今天还没读过就取本业务日 00:00。 */
function calibrationFrom(session, now) {
  const state = freshEstimate(session, now)
  if (Number.isFinite(state?.at)) return state.at
  return _pure.parseCycle(beijingCycleDate(now)) ?? now - LEDGER_CALIBRATION_TTL_MS
}

/**
 * 聊天前额度闸允许的最大缓存年龄。
 *
 * 有可用估算时，闸门不再问「读数还新不新」，而是问「估算有没有被打破」：
 *   - 估算剩余向下跨过 1000 / 500 / 100（`noteUsageSpend` 打的标）→ 现查；
 *   - 否则最多容忍 2 小时 —— 这是**对账上限**：本机看不见的消耗攒够 2 小时
 *     就该核一次，否则空号会一直「看起来还有钱」。
 * 400、业务日滚过、手动刷新也各有对应路径（前者打标，后两者直接让缓存作废）。
 *
 * 没有任何样本时**不外推**，退回旧的三档（充足 2 小时 / 不宽裕 5 分钟 / 见底现查）。
 * 团队池读数为共享池，被队友消耗的部分本地看不见 → 不推算，只按 30 分钟封顶。
 *
 * 返回 0 表示「不要用缓存」——`readUsage` 里 `now - hit.at < 0` 恒不成立。
 */
export function gateMaxAgeMs(value, { session, now = Date.now() } = {}) {
  const remaining = dailyRemaining(value)
  if (value?._team) return Math.min(legacyGateMaxAgeMs(remaining), USAGE_CACHE_TTL_TEAM_MAX_MS)
  const state = session === undefined ? undefined : freshEstimate(session, now)
  if (!state || predictOf(state) === undefined) return legacyGateMaxAgeMs(remaining)
  return state.forceFresh ? USAGE_GATE_TTL_NEAR_MS : USAGE_GATE_TTL_RICH_MS
}

function legacyGateMaxAgeMs(remaining) {
  if (remaining === undefined) return USAGE_GATE_TTL_UNKNOWN_MS
  if (remaining > USAGE_CACHE_LONG_TTL_MIN_POINTS) return USAGE_GATE_TTL_RICH_MS
  if (remaining > USAGE_GATE_NEAR_POINTS) return USAGE_GATE_TTL_MID_MS
  return USAGE_GATE_TTL_NEAR_MS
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
 * @param maxAgeMs 可选的缓存上限（聊天前的额度闸传入 `gateMaxAgeMs()` 的结果；
 *                 「锁住永久积分」开着时调用方会换成独立的 60 秒常量）
 *
 * 返回值的 `_readAt` 是这次读数**真正打上游**的时刻（缓存命中时是那次读数的时刻），
 * 卡片据此写「读数于 N 分钟前」；它对 magpie 不可见（见 `publicUsage`）。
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
    if (age >= 0 && age < ttl) return stampReadAt(withUser(hit.value, credential), hit.at)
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
      return stampReadAt(value, disk.at)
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
      // 只有真正打上游的那次读数才算「底座」—— 缓存命中的旧值不能拿来
      // 重设估算（那会把 R0 换成一个已经花掉一部分的旧数，等于漏记账）。
      noteUsageRead(credential.session, value, now)
    }
    return stampReadAt(value, now)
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

  // 流水只在两种情况下翻页，且**共用同一次响应**：
  //   ① 凭据里没有当天上限 → 推导（降级路径，要翻全，否则消耗会算少）；
  //   ② α_ledger 的校准页到期（4 小时一次，只要 1 页）。
  // ②不会为自己单开一轮轮询：它只在「本来就要真读」的这一刻顺带取一页。
  const needDerived = !covered || !(credential.dailyQuota > 0)
  // 校准页只为「这一轮真的放过聊天」而取：空闲号的空闲读数是纯展示，
  // 它连一次 α 样本都不会产生 —— 那种时候多翻一页流水是纯浪费（空闲 0 次）。
  const wantCalibration = chatsSinceRead(credential.session, now) > 0
    && ledgerCalibrationDue(credential.session, now)
  let ledger
  let ledgerRows
  if (needDerived) {
    // 推导要翻全：只看首页会把消耗算少，已空的号会被误报成「还剩很多」。
    try {
      ledger = await fetchDailyLedger(credential.session, cycleDate, fetcher)
      ledgerRows = rowsOf(ledger)
    } catch {
      // 推导失败不算错：退回「上限未知」，绝不因此把额度说成 0
      ledger = undefined
    }
  } else if (wantCalibration) {
    // 只为校准：1 页就够（α 要的是逐条 pointsActual，不是合计）。
    try {
      ledgerRows = await fetchLedgerPage(credential.session, fetcher)
    } catch {
      ledgerRows = undefined
    }
  }

  let derived
  if (needDerived && ledger) {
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
  }

  // 已经拿到手的流水分页顺手喂给 α_ledger（免费）—— 为校准再发一次同样的 GET 没有意义。
  if (ledgerRows) {
    calibrateFromLedger(credential.session, ledgerRows, {
      from: calibrationFrom(credential.session, now),
      to: now,
    })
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
  const { _quota, _team, _readAt, ...rest } = value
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

/**
 * 清掉全部读数缓存与推算状态。
 *
 * 这也是「手动刷新」的那条路：估算的底座与已学的样本一起作废（作废条件之一），
 * 下一次额度闸必然真读。
 */
export function clearUsageCache() {
  cacheGeneration += 1
  cache.clear()
  cacheSeq.clear()
  pending.clear()
  persistedUsage.clear()
  estimate.clear()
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
