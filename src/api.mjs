// Loomy · 网络层
//
// 两条通道（实测 2026-10-26）：
//   业务/积分/目录  INTEGRATION_BASE   鉴权 = token 双头（session 即 token）
//   账号/短信       XFYUN_ACCOUNT_BASE 鉴权 = HMAC-SHA1 签名（客户端公开常量）
//
// 延迟实测（同账号各 3 次）：/points/balance 61~233ms，/points/records 50~78ms。
// ⇒ 热路径只用一次请求；quota 从凭据里取，不为它多发一次。

import { _pure } from "./pure.mjs"
import { secrets, traceId } from "./crypto.mjs"
import { recordUsageRequest } from "./usage-request-log.mjs"
import { createCooldown, createPacer, createRateBudget } from "./pacing.mjs"
import {
  APP_ID,
  AUTH_ERROR_CODES,
  CLIENT_DEVICE_ID,
  CLIENT_MODEL_ID,
  CLIENT_UA,
  CLIENT_VERSION,
  ERROR_CODES,
  INTEGRATION_BASE,
  LEDGER_MAX_PAGES,
  LEDGER_PAGE_SIZE,
  QUERY_COOLDOWN_BASE_MS,
  QUERY_COOLDOWN_MAX_MS,
  REQUEST_TIMEOUT_MS,
  XFYUN_ACCOUNT_BASE,
} from "./constants.mjs"

const {
  beijingCycleDate,
  businessCode,
  dailyConsumedByCycle,
  ensureSuccess,
  isAuthErrorCode,
  looksLikeInsufficientPoints,
  normalizeCode,
  normalizePhone,
  parseModels,
  signedHeaders,
} = _pure

// ════════════════════════════════════════════════════════════════════
// 集成网关（token 双头）
// ════════════════════════════════════════════════════════════════════

function integrationHeaders(session) {
  // 实测：两个头都要，只给 Authorization 上游回鉴权失败
  // UA 恒为官方客户端 UA（CLIENT_UA 是全插件唯一常量）；不写就是 fetch 的默认 `node`，
  // 那是「第三方客户端」的信号头之一。
  return { token: session, Authorization: `Bearer ${session}`, "user-agent": CLIENT_UA }
}

// ── 查询类出站节奏（除聊天外的全部 token 端点）──────────────────────────
//
// 背景：额度 TTL/缓存只能减少**稳态**轮询，挡不住冷启动、宿主重启、面板刷新、
// `clearUsageCache()` 之后「同一秒连打 3–10 个 GET」的突发；翻页也会零间隔连发。
// 上游风控最容易盯的就是这种脚本形态。
//
// 这里给所有 `tokenRequest` 加同一套按 session 的节奏器：
//   ① 串行：同一账号同时只有一个查询在飞；
//   ② 最小间隔 + 抖动：两次查询之间至少 gapMs（默认 900ms）+ 0~jitterMs；
//   ③ 每账号令牌桶：perMinute 次/分钟、最多攒 burst 个，削掉短时连发。
// 聊天请求不经过这里（走 src/chat.mjs 自己的 pacer）。
//
// ⚠ 只在**真实 fetch**（即 `fetcher === fetch`）时启用：单测注入的 stub fetcher
//   不排队，避免每个用例被 900ms 间隔拖慢；`LOOMY_QUERY_PACING=0` 可整体关闭。
// ⚠ 空串必须回退默认值：`Number("") === 0`，否则 `LOOMY_QUERY_GAP_MS=` 会被当成
//   0ms（等于关掉限速），而 `LOOMY_QUERY_PER_MIN=` 会变成 1 次/分钟把查询卡死。
const numOr = (value, fallback) => {
  if (value === undefined || String(value).trim() === "") return fallback
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}
const QUERY_PACING = process.env.LOOMY_QUERY_PACING !== "0"
const QUERY_GAP_MS = numOr(process.env.LOOMY_QUERY_GAP_MS, 900)
const QUERY_JITTER_MS = numOr(process.env.LOOMY_QUERY_JITTER_MS, 300)
const QUERY_PER_MIN = Math.max(1, numOr(process.env.LOOMY_QUERY_PER_MIN, 20))
// burst 取 8：冷启动那一簇固定 7~9 个 GET（identity×2 + balance + onboarding×2 +
// activation + invitations），burst 太小会让首屏排队 10 秒以上；8 足够吃掉一簇。
const QUERY_BURST = Math.max(1, numOr(process.env.LOOMY_QUERY_BURST, 8))
const queryPace = createPacer({ gapMs: QUERY_GAP_MS, jitterMs: QUERY_JITTER_MS })
const queryBudget = createRateBudget({ perMinute: QUERY_PER_MIN, burst: QUERY_BURST })

/** 解析后的限速参数（只读，便于单测断言默认值与环境变量回退）。 */
export const queryPacingConfig = Object.freeze({
  enabled: QUERY_PACING,
  gapMs: QUERY_GAP_MS,
  jitterMs: QUERY_JITTER_MS,
  perMinute: QUERY_PER_MIN,
  burst: QUERY_BURST,
})

/** 这个 fetcher 要不要走查询节奏器（真实 fetch 才走；测试 stub 直接放行）。 */
export function shouldPaceQuery(fetcher) {
  return QUERY_PACING && fetcher === fetch
}

// ── 查询通道的限流冷却（429 / 403 / 503）────────────────────────────────
//
// 节奏器只能让「平峰的突发」不那么像脚本，挡不住「已经被风控盯上」这件事：
// 一旦上游开始回 429，再按 60 秒轮询就是每 60 秒主动再撞一次，`clearUsageCache()`
// 还会把它变成「立刻再撞一次」。上游的惩罚窗口实测长达几分钟到几十分钟，
// 所以这里给查询通道补上和 `src/chat.mjs` 同构的冷却表：撞一次就按账号冻结，
// 冷却期内**零出站**。
//
// 与聊天通道的区别只有一处：查询失败的调用方不需要"重试到成功"，它需要
// **一个能落地的旧读数**。所以冷却期内的失败带上 `stale: true`，调用方据此
// 复用上次成功的读数，而不是把界面刷成"查询失败"。
//
// ⚠ 冷却与节奏器的启用条件不同：节奏器只在真实 fetch 时启用（单测 stub 不该被
//   900ms 拖慢），冷却是**语义**的一部分，stub 也要照做，否则单测测不到它。
const QUERY_COOLDOWN = process.env.LOOMY_QUERY_COOLDOWN !== "0"
const queryCooldown = createCooldown()
// session → 连续被限流的次数。成功一次就清零，所以「偶尔撞一次」永远是 90 秒起。
const queryThrottleStreak = new Map()

/** 第 n 次连续限流的基准冷却：90s × 2^(n-1)，20 分钟封顶（未加抖动）。 */
export function queryCooldownHoldMs(streak) {
  const n = Math.max(1, Number(streak) || 1)
  return Math.min(QUERY_COOLDOWN_MAX_MS, QUERY_COOLDOWN_BASE_MS * 2 ** (n - 1))
}

/**
 * 实际冻结时长：基准值 × 全抖动 `random(0.5, 1.0)`。
 *
 * 为什么要抖动：多账号被同一个封禁动作带进冷却时，固定时长会让它们的
 * 恢复时刻又对齐成同一秒 —— 把"齐发"从限流前搬到限流后，等于没修。
 */
export function queryCooldownMs(streak, { random = Math.random } = {}) {
  const hold = queryCooldownHoldMs(streak)
  return Math.round(hold * (0.5 + random() * 0.5))
}

/** 这个账号还要冷却多久（毫秒）；0 = 可以出站。卡片「限流中」也用它。 */
export function queryCoolingFor(session) {
  return QUERY_COOLDOWN ? queryCooldown.waitFor(String(session ?? "")) : 0
}

/** 连续限流次数（成功即清零）；单测用它断言退避有没有真的复位。 */
export function queryThrottleCount(session) {
  return queryThrottleStreak.get(String(session ?? "")) ?? 0
}

// ── 业务日滚过后的错峰 ────────────────────────────────────────────────
//
// 持久化缓存基本同一时刻过期 → 同 IP 挂着十来个号时，00:05 一到它们会在同一分钟内
// 齐发首读，正是风控最认的"脚本"形状。给每个号一个**固定的**（指纹取模，不是
// 每次随机）0~600 秒偏移：固定才能让"同一批号每天谁先谁后"保持稳定，
// 随机则每天重新洗牌、仍有撞车概率。
//
// 只作用于**跨日后的首次读取**：正常轮询不加延迟（那会把每一次快照都拖慢），
// 进程刚起来的那一次也不加（宿主重启后首屏不该多等 10 分钟）。
const QUERY_DAY_STAGGER = process.env.LOOMY_QUERY_DAY_STAGGER !== "0"
const DAY_STAGGER_SLOT_MS = 10 * 60_000
const DAY_STAGGER_SLOTS = 600

/** 账号指纹 % 600 秒：同一 session 恒定，只用于错峰，不含任何可还原信息。 */
export function queryDayOffsetMs(session) {
  // FNV-1a：只需要稳定分布，不需要密码学性质（结果不落盘、不外发）。
  let h = 0x811c9dc5
  for (const ch of String(session ?? "")) {
    h ^= ch.codePointAt(0)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return (h % DAY_STAGGER_SLOTS) * (DAY_STAGGER_SLOT_MS / DAY_STAGGER_SLOTS)
}

/**
 * 「跨日后首次读取」闸：返回这一次该等多久（毫秒），等过了才算。
 *
 * 只用业务日（东八区）判跨日，不关心具体时刻 —— 一次性推出 00:05 反而会和
 * 上游滚业务日的时刻耦合。
 */
export function createCycleStagger({
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  offsetMs = queryDayOffsetMs,
} = {}) {
  const seenDay = new Map()
  return async function stagger(session) {
    const key = String(session ?? "")
    const day = beijingCycleDate(now())
    const prev = seenDay.get(key)
    // 先记账再等待：并发进来的第二个请求看到的是新日期，不会再等一次。
    seenDay.set(key, day)
    if (prev === undefined || prev === day) return 0
    const wait = offsetMs(key)
    if (wait > 0) await sleep(wait)
    return wait
  }
}

const cycleStagger = createCycleStagger()

/**
 * 一次业务请求。
 *
 * ⚠ 上游有部分错误是 **HTTP 200 + 信封 `{code:"100002"}`**，
 *   所以「状态码 ok」不等于「成功」—— 一律交给 ensureSuccess 判业务码。
 */
export async function tokenRequest(method, pathAndQuery, session, body, what, fetcher = fetch, { strictEnvelope = true } = {}) {
  const key = assertSession(session)
  const headers = { ...integrationHeaders(key), Accept: "application/json" }
  let payload
  if (body !== undefined) headers["Content-Type"] = "application/json"
  if (body !== undefined) payload = JSON.stringify(body)

  // 冷却期内一个字节都不出站：这正是「撞 429 还继续打」的止血点。
  // 抛出去的失败带 stale: true，调用方据此沿用上次成功读数（卡片写「限流中」）。
  const cooling = queryCoolingFor(key)
  if (cooling > 0) throw throttledError(what, `账号限流冷却中`, cooling)

  // 真正轮到自己出站时才记账：限速排队可能等几秒，提前记会让日志时间早于实际发送，
  // 统计窗口也会把「还在排队的」算成已发。仍然在 fetch 之前记，网络失败/超时也计入
  // （那些请求同样已发给上游，风控照样算一次）。缓存命中不会走到这里；写端点由
  // queryKindFor() 过滤掉。
  const send = async () => {
    // 跨日后的第一次读取先等指纹偏移（只对 GET：写端点不该被拖到下一次业务日）。
    // 放在记账之前 —— 记账时间必须是真实发送时间。
    if (method === "GET" && QUERY_DAY_STAGGER) await cycleStagger(key)
    recordUsageRequest({ method, pathAndQuery, what })
    // 每次真正发送才创建超时 signal —— 若在排队前创建，等待时间会吃掉 20 秒预算。
    try {
      return await fetcher(`${INTEGRATION_BASE}${pathAndQuery}`, {
        method,
        headers,
        ...(payload === undefined ? {} : { body: payload }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
    } catch (error) {
      throw networkError(what, error)
    }
  }

  const paceKey = key
  // 只有 fetch 本身的失败才归为网络错误；节奏器/预算桶的异常原样抛出，
  // 免得把编程错误伪装成「网络异常」掩盖问题。
  const res = shouldPaceQuery(fetcher)
    ? await queryPace(paceKey, async () => {
        await queryBudget(paceKey)
        return send()
      })
    : await send()

  const json = await readJson(res)
  if (!res.ok) {
    const message = json === null ? "" : businessMessage(json)
    if (json !== null && isAuthErrorCode(businessCode(json))) throw signInExpired(message || `${what}：登录已失效`)
    // 429 / 403 / 503 都是「上游在拒绝这个账号的查询」，不是请求内容错了：
    // 退避计数 +1、按账号冻结，并把失败标成 stale（这次没有可信的新读数）。
    if (isThrottleStatus(res.status)) throw noteThrottle(paceKey, res.status, what, message)
    throw httpError(res.status, `${what}返回 HTTP ${res.status}${message ? `：${message}` : ""}`)
  }
  if (json === null) throw httpError(502, `${what}失败：响应不是 JSON`)
  // 鉴权失效码无论严格与否都要认出来 —— 它决定宿主要不要把这个号标成需重新登录。
  if (!strictEnvelope) {
    if (isAuthErrorCode(businessCode(json))) throw signInExpired(businessMessage(json) || `${what}：登录已失效`)
  } else {
    ensureSuccess(json, what)
  }
  // 一次完整成功就清零：退避按「连续被限流」计，不按历史累计。
  queryThrottleStreak.delete(paceKey)
  queryCooldown.clear(paceKey)
  return unwrap(json)
}

/** 会被上游当「限流」处理的 HTTP 状态码。403 在 Loomy 上同样是风控拒绝，不是权限问题。 */
function isThrottleStatus(status) {
  return status === 429 || status === 403 || status === 503
}

const THROTTLE_REASON = { 429: "被上游限流", 403: "被上游风控拒绝", 503: "上游暂不可用" }

/**
 * 记一次限流并冻结账号。
 *
 * ⚠ 对外状态码一律回 429 `rate_limited`：宿主按词表分支，403 会被当成鉴权失败
 *   （既不退避也不换号），而这个错其实是「等一会儿就好的」。上游原状态码留在
 *   `upstreamStatus` 里给人看，**不进文案** —— 宿主的目录回退逻辑会按文案里的
 *   `401|403` 判定「登录失效」，把一次限流说成要重新登录就太误导了。
 */
function noteThrottle(key, upstreamStatus, what, message) {
  const streak = (queryThrottleStreak.get(key) ?? 0) + 1
  queryThrottleStreak.set(key, streak)
  const hold = queryCooldownMs(streak)
  queryCooldown.hold(key, hold)
  const reason = `${THROTTLE_REASON[upstreamStatus] ?? "被上游限流"}${message ? `：${message}` : ""}`
  return throttledError(what, reason, hold, upstreamStatus)
}

/**
 * 冷却 / 限流失败。`stale: true` 是给调用方的契约：这次没有拿到新读数，
 * 手上的旧读数仍然有效，别把它当「查询失败」清掉。
 */
function throttledError(what, reason, holdMs, upstreamStatus) {
  const seconds = Math.max(1, Math.ceil(holdMs / 1000))
  const error = Object.assign(new Error(`${what}：${reason}，${seconds} 秒内不再重试`), {
    status: 429,
    code: ERROR_CODES.rateLimited,
    stale: true,
    cooldownMs: Math.max(0, Math.round(holdMs)),
  })
  if (upstreamStatus !== undefined) error.upstreamStatus = upstreamStatus
  return error
}

/** 信封形状在两版接口里出现过两种：`data` 与 `data.data`。都认。 */
function unwrap(json) {
  return json?.data?.data ?? json?.data ?? {}
}

function businessMessage(json) {
  const t = json?.desc ?? json?.message ?? json?.msg
  return typeof t === "string" ? t.trim() : ""
}

function assertSession(session) {
  const s = typeof session === "string" ? session.trim() : ""
  if (!s) throw signInExpired("Loomy 账号缺少 session，请重新登录")
  return s
}

function signInExpired(message) {
  return Object.assign(new Error(message), { signIn: "expired", status: 401 })
}

function httpError(status, message, code) {
  const error = Object.assign(new Error(message), { status })
  if (code) error.code = code
  return error
}

/**
 * 请求**没拿到响应**时的状态码（ERROR-CODES.md §2 的判据）。
 *
 * ⚠ 这两种都不许落 502：502 表示「上游给了明确的错误体（业务错误）」，宿主读到它
 *   就既不退避也不换号，直接把这个错误摔给用户 —— 而连接层失败是「上游那边的事，
 *   重试有意义」。判据（R8）：超时一律 503/504。
 *
 *   超时（AbortSignal.timeout / 20 秒没响应）→ 504 `upstream_timeout`：宿主退避或换号；
 *   其它（断连 / 拒连 / DNS）        → 503 `upstream_unavailable`：暂时不可用，同样可重试。
 */
function networkError(what, error) {
  const detail = String(error?.message ?? error)
  const timedOut =
    error?.name === "TimeoutError" || error?.name === "AbortError" || error?.code === "ABORT_ERR"
  return timedOut
    ? httpError(
        504,
        `${what}超时：${REQUEST_TIMEOUT_MS / 1000} 秒内没有响应（${detail}）`,
        ERROR_CODES.upstreamTimeout,
      )
    : httpError(503, `${what}连不上上游（${detail}）`, ERROR_CODES.upstreamUnavailable)
}

async function readJson(res) {
  try {
    return await res.json()
  } catch {
    return null
  }
}

// ════════════════════════════════════════════════════════════════════
// 余额与额度
// ════════════════════════════════════════════════════════════════════

/**
 * 只读余额（**首选端点**）。
 *
 * `/api/v1/points/balance` 实测只回三个数字，载荷最小 —— 市场现有三家都在用
 * 带 `list` 的 `/points/records`，白拉一页流水。
 *
 * 注意它**不回 dailyQuota**（实测），所以占比还得靠凭据里的 quota 或流水推导。
 */
export async function fetchBalances(session, fetcher = fetch) {
  const data = await tokenRequest("GET", "/api/v1/points/balance", session, undefined, "积分查询", fetcher)
  const permanent = readNum(data.balance)
  // balance 是核心字段：读不到说明形状变了，**不编造成 0**
  if (permanent === undefined) return null
  const daily = readNum(data.dailyBalance) ?? 0
  const total = readNum(data.availableBalance) ?? permanent + daily
  return { permanent, daily, total }
}

/** 当前团队由服务端的账号上下文决定，不能从个人钱包或 isInternal 猜。 */
export async function fetchTeamIdentity(session, fetcher = fetch) {
  const state = await fetchTeamIdentityState(session, fetcher)
  return state.kind === "team" ? state.identity : null
}

/**
 * 身份读数的三态：明确在团队 / 明确为空串的个人模式 / 字段缺失或畸形。
 * 只有 `personal` 可以写入个人身份长缓存；`unknown` 沿用旧的个人余额降级，但不缓存。
 */
export async function fetchTeamIdentityState(session, fetcher = fetch) {
  const data = await fetchTeamContext(session, fetcher)
  if (typeof data?.currentTeamId !== "string") return { kind: "unknown" }
  const id = data.currentTeamId.trim()
  if (!id) return { kind: "personal" }
  const team = Array.isArray(data.teams) ? data.teams.find((row) => row?.teamId === id) : undefined
  return {
    kind: "team",
    identity: { id, name: typeof team?.name === "string" ? team.name.trim() : "" },
  }
}

/** 成员资格与当前身份分开读取；个人模式下仍可有已加入的团队。 */
export async function fetchTeamContext(session, fetcher = fetch) {
  return tokenRequest("GET", "/api/v1/user/identity", session, undefined, "团队身份查询", fetcher)
}

/** 团队共享余额与当前成员的每日额度；只读，不切换团队。 */
export async function fetchTeamBalances(session, fetcher = fetch) {
  return tokenRequest("GET", "/api/v1/team-points/balance", session, undefined, "团队积分查询", fetcher)
}

/** 只用于用户选择身份时；空 teamId 切个人，非空选择已加入的团队。 */
export async function setCurrentTeam(session, teamId, fetcher = fetch) {
  return tokenRequest("POST", "/api/v1/user/current-team", session, teamId ? { teamId } : {}, "切换积分身份", fetcher)
}

/**
 * 从流水推今天的 daily 消耗（降级路径，只在凭据里没有当天 quota 时用）。
 *
 * 翻页而非取一页：耗尽的号可能一天就烧掉几十上百条，只看第一页会把
 * 消耗**算少**，于是把已空的号误报成「还剩很多」—— 那是往反方向错。
 * 上限 LEDGER_MAX_PAGES 页；翻不满就如实标 partial 并放弃推导（宁缺毋谎）。
 *
 * `maxPages` 是给「只要一页」的调用方的：流水校准（α 的 p75）只需要最近 50 条，
 * 为它翻 6 页等于一个号一次读数放 6 个 GET。传 1 时结论必然是 partial ——
 * 那是对的，校准不读 `consumed`，只读 `rows`。
 * ⚠ 返回里带 `rows`（原始流水行）：校准要用 `pointsActual`，再让调用方自己翻一遍
 *   就是**又一次**请求。默认路径（maxPages = 6）的读者只有 `consumed/latestCycle`，
 *   多一个字段不影响它们。
 */
export async function fetchDailyLedger(session, cycleDate, fetcher = fetch, { maxPages = LEDGER_MAX_PAGES } = {}) {
  const dateOf = (r) => (typeof r?.dailyCycleDate === "string" ? r.dailyCycleDate.trim() : "")
  // 只有 debit + daily 的扣分行才算「今天的消耗」，credit / permanent 行不参与停页判据。
  const isDailyDebit = (r) => r?.direction === "debit" && r?.consumeSource === "daily"
  // 至少 1 页、不超过 6 页：传 0/负数/NaN 会让循环一次都不跑并返回一个假的 partial。
  const pages = Math.min(LEDGER_MAX_PAGES, Math.max(1, Math.floor(Number(maxPages) || LEDGER_MAX_PAGES)))
  let rows = []
  let total = 0
  let complete = false
  for (let page = 1; page <= pages; page++) {
    const data = await tokenRequest(
      "GET",
      `/api/v1/points/records?pageNo=${page}&pageSize=${LEDGER_PAGE_SIZE}&recordType=all`,
      session,
      undefined,
      "积分流水查询",
      fetcher,
    )
    const list = Array.isArray(data?.list) ? data.list : []
    rows = rows.concat(list)
    total = readNum(data?.total) ?? rows.length
    if (rows.length >= total || list.length === 0) {
      complete = true
      break
    }
    // 流水按时间倒序返回，所以「本页出现早于本业务日的 daily 扣分」就等于今天的分已经收全。
    // 不加这一条，4387 条流水的账号要翻 88 页才 complete，而这里最多 6 页 —— 永远 partial，
    // 推导永远不发生，卡片就永远写「今日上限未知」（上限因此既不给占比、也让 cap 闸门拒号）。
    //
    // ⚠ 但「本页没有今天的行」≠「今天没花分」：旧快照、或跨日时厂商还没滚业务日时，
    //   首页可能整页都是昨天的行。那种情况直接收尾就会把「未知」写成「今日消耗 0」，
    //   上限于是被当成当前余额、amount 归零，还会被写回凭据固化一整天。
    //   所以日期规则收尾必须两边同时成立：
    //     (a) 已累积的 rows 里真的出现过本业务日的 daily 扣分（证明确实看到了今天）；
    //     (b) 本页确实出现了早于本业务日的 daily 扣分（倒序证据，证明今天已收全）。
    //   credit / permanent 行不参与这两个判据 —— 它们既不算今日消耗，也不能替今天作证。
    const sawToday = rows.some((r) => isDailyDebit(r) && dateOf(r) === cycleDate)
    const sawOlder = list.some((r) => isDailyDebit(r) && dateOf(r) !== "" && dateOf(r) < cycleDate)
    if (sawToday && sawOlder) {
      complete = true
      break
    }
    // ── 「今天一分都没花」的提前收尾（issue #31）────────────────────────
    //
    // 上面的收尾判据要求「见过今天的 daily 扣分 + 见过更早的 daily 扣分」。
    // 可一个**今天还没被用过**的号永远不会有今天的行 → sawToday 恒为 false →
    // 判据永不成立 → 只能翻到 LEDGER_MAX_PAGES。流水多的号（实测 13442 条，
    // 6 页只覆盖 300 条）翻不完 → partial → 上限未知 → 额度行没有 limit/占比
    // → 临期页把它归进「无到期」。
    //
    // 于是闭环：不用就推不出上限 → 不进临期表 → 更不会去用。业务日一滚，
    // 所有还没被用过的号（也就是每天早上的全部号）都沉底。
    //
    // 只在**首页**下这个结论：流水按时间倒序，首页里最新的一条 daily 扣分
    // 早于本业务日 ⇒ 今天确实还没有任何 daily 扣分 ⇒ consumed = 0。
    //
    // 三条自我限制，缺一不可：
    //   (a) 只认 page 1 —— 后续页是更早的历史，从它下结论没有「最新」的依据；
    //   (b) 首页必须**存在** daily 扣分行 —— 全是 credit / permanent 时不下结论
    //       （那些行不能证明「今天没花过分」），照旧翻页；
    //   (c) 结论打 `emptyDay` 标记，调用方据此标 `derived-empty` 并**不写回凭据**
    //       —— 首页万一是不含今天的旧快照，这个上限可能偏低（那时 pools.daily
    //       已经是实时余额，推出来偏保守：号显得更空，不会显得更满），
    //       错也只错这一次读数，不会在凭据里固化一整天。
    if (page === 1 && !sawToday) {
      const newestDaily = list.find((r) => isDailyDebit(r) && dateOf(r) !== "")
      if (newestDaily && dateOf(newestDaily) < cycleDate) {
        return {
          partial: false,
          consumed: 0,
          latestCycle: dateOf(newestDaily),
          today: false,
          emptyDay: true,
          rows,
        }
      }
    }
  }
  if (!complete) return { partial: true, consumed: 0, latestCycle: undefined, rows }

  const consumed = dailyConsumedByCycle(rows, cycleDate)
  // 本业务日一条 daily 都没有：可能今天还没用过（消耗 0），也可能厂商改了字段。
  // 用「流水里出现过的最新业务日」区分这两件事。
  const cycles = new Set()
  for (const r of rows) {
    if (r?.consumeSource === "daily" && typeof r.dailyCycleDate === "string" && r.dailyCycleDate.trim()) {
      cycles.add(r.dailyCycleDate.trim())
    }
  }
  const latestCycle = cycles.size ? [...cycles].sort().at(-1) : undefined
  return { partial: false, consumed, latestCycle, today: latestCycle === cycleDate, rows }
}

// ════════════════════════════════════════════════════════════════════
// 签到（写端点，幂等）
// ════════════════════════════════════════════════════════════════════

/**
 * 触发每日额度刷新。
 *
 * ⚠ `dailyQuota` / `dailyConsumed` / `dailyCycleDate` **只有这个响应里有**，
 *   而它是写端点 —— 所以「打开面板」绝不能调它（会悄悄签到），
 *   只有 magpie 的 checkin 钩子与登录成功后的那一次可以。
 * ⚠ 幂等判据是 `alreadyProcessed`，重复调用同样回 HTTP 200。
 */
export async function claimDailyQuota(session, options = {}) {
  const { fetcher = fetch, inviteCode, deviceId } = options
  // ⚠ 首次登录初始化接受 `{inviteCode, deviceId}`：新账号在这一刻就能把邀请码
  //   带上去（客户端 completeFirstLogin 同款）。老账号传了也无害 —— 服务端
  //   只在首次初始化记录，重复调用不覆盖。
  const body = {}
  if (inviteCode) body.inviteCode = String(inviteCode).trim()
  if (body.inviteCode && deviceId) body.deviceId = String(deviceId)
  try {
    const data = await tokenRequest("POST", "/api/v1/points/first-login", session, body, "每日签到", fetcher)
    // ⚠ 2026-12-04 起上游可能回「要求人机验证」而不是直接发额度。
    //   官方 2.0.0 的形状（`src/adapters/protection/reward-protection.js`）：
    //     { rewardProtection: { rewardGranted, rewardVerification: { verificationId, captchaId, expiresAt } } }
    //   也可能是 HTTP 200 + 同名字段，或 FREE_REWARD_VERIFICATION_REQUIRED 错误码。
    //
    //   以前这里会把它当成普通响应吃掉 —— `alreadyProcessed` 为假、`dailyQuota` 缺失，
    //   于是返回 ok:true 却什么都没发，用户以为签到了其实没有（静默失败）。
    //   现在如实上报，交给 `checkinOutcome` 映射成契约里的 `captcha`。
    const verification =
      data?.rewardProtection?.rewardVerification ??
      data?.rewardVerification ??
      (data?.code === "FREE_REWARD_VERIFICATION_REQUIRED" ? data : undefined)
    if (verification) {
      // 不伪造、不代答：只把「需要人完成验证」这件事说清楚。
      return {
        ok: true,
        needsVerification: true,
        alreadyProcessed: data?.alreadyProcessed === true,
        dailyQuota: readNum(data?.dailyQuota),
        dailyBalance: readNum(data?.dailyBalance),
        dailyCycleDate: typeof data?.dailyCycleDate === "string" ? data.dailyCycleDate.trim() : undefined,
      }
    }
    return {
      ok: true,
      alreadyProcessed: data?.alreadyProcessed === true,
      dailyQuota: readNum(data?.dailyQuota),
      dailyBalance: readNum(data?.dailyBalance),
      dailyConsumed: readNum(data?.dailyConsumed),
      dailyCycleDate: typeof data?.dailyCycleDate === "string" ? data.dailyCycleDate.trim() : undefined,
    }
  } catch (error) {
    // 有的实现把验证要求做成错误码而不是 200 响应体
    const code = String(error?.code ?? error?.body?.code ?? "")
    if (code === "FREE_REWARD_VERIFICATION_REQUIRED") {
      return { ok: true, needsVerification: true, alreadyProcessed: false }
    }
    return { ok: false, message: String(error?.message ?? error).slice(0, 300) }
  }
}

// ════════════════════════════════════════════════════════════════════
// 模型目录
// ════════════════════════════════════════════════════════════════════

/**
 * 模型目录（`GET /api/v1/models`）。
 *
 * ⚠ 走 `tokenRequest` 而不是裸 fetch：模型目录是**同一个账号的另一条无节奏请求**。
 *   以前它绕过了节奏器、预算桶、请求日志和限流冷却 —— 量虽小（目录有 10 分钟缓存），
 *   但正好可以在别人都在冷却时单独把号再捅一次。接进来以后它与其它查询同权：
 *   同一条会话串行、同一个令牌桶、撞 429 一样冻结账号。
 *   `queryKindFor()` 不把模型目录算作「积分查询」，所以请求预算统计口径不变。
 *
 * ⚠ `strictEnvelope: false`：目录端点过去走的是只判 HTTP 状态的裸 GET，实测响应体
 *   也不保证带信封 `code`。换成严格判业务码会把「没有 code」变成 502 —— 目录挂了，
 *   整张模型表退回静态表。这里只拦「明确说登录失效」的那种。
 */
export async function fetchModels(session, fetcher = fetch) {
  const data = await tokenRequest("GET", "/api/v1/models", session, undefined, "模型目录", fetcher, { strictEnvelope: false })
  const models = parseModels(data)
  if (!models.length) throw httpError(502, "Loomy 模型目录为空或格式不认识")
  return models
}

function readNum(value) {
  const n = typeof value === "string" ? Number(value.trim()) : Number(value)
  return Number.isFinite(n) ? n : undefined
}

function readNum2(value, fallback) {
  const n = readNum(value)
  return n === undefined ? fallback : n
}

// ════════════════════════════════════════════════════════════════════
// 账号接口（签名 POST）
// ════════════════════════════════════════════════════════════════════

function clientBase() {
  return {
    appid: APP_ID,
    modelid: CLIENT_MODEL_ID,
    version: CLIENT_VERSION,
    devid: CLIENT_DEVICE_ID,
    ua: CLIENT_UA,
    traceid: traceId(),
  }
}

export async function signedPost(path, param, what, fetcher = fetch) {
  const body = JSON.stringify({ base: clientBase(), param })
  const headers = {
    ...signedHeaders("POST", path, body, secrets),
    "Content-Type": "application/json",
    // 签名只覆盖 method/path/digest/content-type/date/nonce，UA 不在签名内；
    // 但出站请求仍必须带官方客户端 UA（见 constants.mjs 的 CLIENT_UA）。
    "user-agent": CLIENT_UA,
  }
  let res
  try {
    res = await fetcher(`${XFYUN_ACCOUNT_BASE}${path}`, { method: "POST", headers, body, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
  } catch (error) {
    throw networkError(what, error)
  }
  const json = await readJson(res)
  if (!res.ok) throw httpError(res.status, `${what}返回 HTTP ${res.status}`)
  ensureSuccess(json ?? {}, what)
  return json ?? {}
}

/** 发送短信验证码。回 msgid 供 checkCode 用。 */
export async function sendSmsCode(phone, fetcher = fetch) {
  const payload = await signedPost("/login/phone/sendMsgCode", { ccode: "86", phone: normalizePhone(phone), expire: 300 }, "发送验证码", fetcher)
  const msgid = pickMsgid(payload)
  if (!msgid) throw httpError(502, "验证码已发出但上游没有返回 msgid")
  return msgid
}

/** 验证码换 session。Loomy **没有续期接口**，这个 session 就是 14 天的全部。 */
export async function loginBySmsCode(phone, code, msgid, fetcher = fetch) {
  const payload = await signedPost(
    "/login/phone/checkCode",
    { ccode: "86", phone: normalizePhone(phone), mcode: normalizeCode(code), msgid, expire: 14 * 24 * 3600 },
    "登录",
    fetcher,
  )
  const data = payload?.data ?? {}
  const session = typeof data.session === "string" ? data.session.trim() : ""
  const userid = typeof data.userid === "string" ? data.userid.trim() : ""
  if (!session) throw httpError(502, "登录成功但上游没有返回 session")
  return { session, userid }
}

function pickMsgid(payload) {
  for (const v of [payload?.data?.msgid, payload?.data?.msgId, payload?.data?.data?.msgid, payload?.data?.data?.msgId]) {
    if (typeof v === "string" && v.trim()) return v.trim()
  }
  return ""
}

export { looksLikeInsufficientPoints, AUTH_ERROR_CODES, readNum2 as readNumOr }

// ════════════════════════════════════════════════════════════════════
// 新手任务（onboarding）
// ════════════════════════════════════════════════════════════════════

/**
 * 读新手任务状态（**只读**）。
 *
 * `GET /api/v1/onboarding/tasks` 实测回 `{tasks:{key:bool}, earned, total}`。
 * ⚠ 不要在 usage 的热路径上调它（另一个端点 + 会频繁刷新）。
 */
export async function fetchOnboarding(session, fetcher = fetch) {
  const data = await tokenRequest("GET", "/api/v1/onboarding/tasks", session, undefined, "新手任务查询", fetcher)
  return {
    tasks: _pure.normalizeTasks(data?.tasks),
    earned: readNum(data?.earned) ?? _pure.earnedPoints(_pure.normalizeTasks(data?.tasks)),
    total: readNum(data?.total),
  }
}

/**
 * 领取一个任务（**幂等写**）。
 *
 * 判据是响应体的 `alreadyCompleted`（重复领取同样回 200）。
 * 返回 `{ ok, alreadyCompleted, balance }`，不抛错 —— 批量领取不该因一项失败中断。
 */
export async function completeTask(session, key, fetcher = fetch) {
  try {
    const data = await tokenRequest(
      "POST",
      "/api/v1/onboarding/tasks/complete",
      session,
      { key },
      "新手任务领取",
      fetcher,
    )
    return {
      ok: true,
      alreadyCompleted: data?.alreadyCompleted === true,
      balance: readNum(data?.balance),
    }
  } catch (error) {
    return { ok: false, message: String(error?.message ?? error).slice(0, 200) }
  }
}

/**
 * 一次性领完所有未完成的任务。
 *
 * ⚠ 按**分值从高到低**领：万一中途失败，领到的是大的那几项。
 * ⚠ 每项之间不并发：上游对同一账号的并发不友好（对话通道实测会 403），
 *   串行虽然慢一点，但不会把号打成风控。
 */
export async function claimAllTasks(session, tasks, fetcher = fetch) {
  const pending = _pure.pendingTasks(tasks ?? {})
  const claimed = []
  const failed = []
  for (const item of pending) {
    const r = await completeTask(session, item.key, fetcher)
    if (r.ok) claimed.push({ ...item, alreadyCompleted: r.alreadyCompleted })
    else failed.push({ ...item, message: r.message })
  }
  return { claimed, failed }
}

// ════════════════════════════════════════════════════════════════════
// 邀请码（referral）
// ════════════════════════════════════════════════════════════════════
//
// 实测（2026-10-26，两个真实账号）：
//   GET  /api/v1/invitation-codes   → {list:[{inviteCode,usedCount,maxUses,status}]}
//     138****8000 → E4DPT6（上限 1000，已用 0）
//     138****8000 → FDW3CU（上限 1000，已用 0）
//   GET  /api/v1/points/activation  → {activated:false}
//   POST /api/v1/points/activation  → 绑定别人的邀请码（**每个账号只能一次**）
//
// 客户端自己的文案（asar 里 `gde()` 的常量 `nb = 5e3`）：
//   「分享有礼 — 邀请好友双方各获取 5000 积分」
//   ⚠ 是 **5000**，别和「新手任务里 share_soul 的 2000」搞混 —— 两个不同的奖励。
//
// 还有一个更省事的路子：`POST /api/v1/points/first-login` **本身接受
// `{inviteCode, deviceId}`**（见客户端 `completeFirstLogin`）。也就是说新账号
// 在**首次登录初始化**那一刻就能把邀请码带上去，不用事后再绑定一次。
// 我们的 `claimDailyQuota` 调的正是这个端点，所以给它加一个可选参数即可。

/** 查自己的邀请码（只读）。多个码时优先 `status === "active"`。 */
export async function fetchInviteCodes(session, fetcher = fetch) {
  const data = await tokenRequest("GET", "/api/v1/invitation-codes", session, undefined, "邀请码查询", fetcher)
  const list = Array.isArray(data?.list) ? data.list : []
  return list
    .map((x) => ({
      code: typeof x?.inviteCode === "string" ? x.inviteCode.trim() : "",
      usedCount: readNum(x?.usedCount) ?? 0,
      maxUses: readNum(x?.maxUses) ?? 0,
      status: typeof x?.status === "string" ? x.status.trim() : "",
    }))
    .filter((x) => x.code)
}

/** 本账号是否已经用过邀请码（只读）。**用过就不能再用**（客户端文案：兑换一次）。 */
export async function fetchActivation(session, fetcher = fetch) {
  const data = await tokenRequest("GET", "/api/v1/points/activation", session, undefined, "邀请状态查询", fetcher)
  return { activated: data?.activated === true }
}

/**
 * 绑定别人的邀请码（**一次性写**）。
 *
 * 返回 `{ ok, activated, alreadyActivated, message }`，不抛错 ——
 * 失败不该让调用方（登录流程）整个挂掉。
 */
export async function bindInviteCode(session, inviteCode, deviceId, fetcher = fetch) {
  const code = String(inviteCode ?? "").trim()
  if (!code) return { ok: false, message: "缺少邀请码" }
  const body = { inviteCode: code }
  if (deviceId) body.deviceId = String(deviceId)
  try {
    const data = await tokenRequest("POST", "/api/v1/points/activation", session, body, "邀请码绑定", fetcher)
    return {
      ok: true,
      activated: data?.activated === true,
      alreadyActivated: data?.alreadyActivated === true,
    }
  } catch (error) {
    return { ok: false, message: String(error?.message ?? error).slice(0, 200) }
  }
}

// ════════════════════════════════════════════════════════════════════
// 微信扫码登录（thirdAccount/bind/*，同为 HMAC-SHA1 签名 POST）
// ════════════════════════════════════════════════════════════════════
// 客户端 account-service.js 的 4 步：
//   1. bind/auth(code)   → { bind, rcode }（bind=1 已绑手机号 → 直接 skip）
//   2. bind/sendMsg(rcode, phone)         → msgid
//   3. bind/checkCode(rcode, code, msgid) → session + userid + phone
//   4. bind/skip(rcode)                   → session + userid
// ⚠ 微信 code 只在第 1 步用一次，后三步只用 rcode。

export async function bindThirdAccount(code, fetcher = fetch) {
  const payload = await signedPost("/login/thirdAccount/bind/auth", { tcode: { code }, type: "wx" }, "微信授权", fetcher)
  const d = payload?.data ?? {}
  const rcode = typeof d.rcode === "string" ? d.rcode.trim() : ""
  if (!rcode) throw httpError(502, "微信授权响应缺少 rcode")
  return {
    bind: d.bind === 1 ? 1 : 0,
    rcode,
    nickname: typeof d.nickname === "string" && d.nickname ? d.nickname : undefined,
  }
}

export async function bindSkip(rcode, fetcher = fetch) {
  const payload = await signedPost("/login/thirdAccount/bind/skip", { rcode, expire: 14 * 24 * 3600 }, "微信登录", fetcher)
  const d = payload?.data ?? {}
  const session = typeof d.session === "string" ? d.session.trim() : ""
  const userid = typeof d.userid === "string" ? d.userid.trim() : ""
  if (!session) throw httpError(502, "微信登录响应缺少 session")
  return { session, userid }
}

export async function bindSendMsg(rcode, phone, fetcher = fetch) {
  const payload = await signedPost(
    "/login/thirdAccount/bind/sendMsg",
    { rcode, phone: _pure.normalizePhone(phone), ccode: "86", expire: 300 },
    "绑定验证码",
    fetcher,
  )
  const msgid = pickMsgid(payload)
  if (!msgid) throw httpError(502, "绑定手机号响应缺少 msgid")
  return msgid
}

export async function bindCheckCode(rcode, mcode, msgid, fetcher = fetch) {
  const payload = await signedPost(
    "/login/thirdAccount/bind/checkCode",
    { rcode, mcode: _pure.normalizeCode(mcode), msgid, expire: 14 * 24 * 3600 },
    "绑定登录",
    fetcher,
  )
  const d = payload?.data ?? {}
  const session = typeof d.session === "string" ? d.session.trim() : ""
  const userid = typeof d.userid === "string" ? d.userid.trim() : ""
  const phone = typeof d.phone === "string" ? d.phone.trim() : ""
  if (!session) throw httpError(502, "绑定登录响应缺少 session")
  return { session, userid, phone }
}
