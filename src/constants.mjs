// Loomy（讯飞）供应商插件 · 常量
//
// 两个网关（实测，2026-10-26）：
//   业务/积分/模型目录  https://loomyad.xunfei.cn   鉴权 = token 双头（session）
//   账号/短信登录        https://account.xfinfr.com  鉴权 = HMAC-SHA1 签名（公开客户端常量）

export { ICON } from "./icon.mjs"

export const PROVIDER = "loomy"
export const PROVIDER_NAME = "讯飞 Loomy"

export const INTEGRATION_BASE = trim(process.env.LOOMY_POINTS_BASE_URL) || "https://loomyad.xunfei.cn"
export const XFYUN_ACCOUNT_BASE =
  trim(process.env.LOOMY_ACCOUNT_BASE_URL) || "https://account.xfinfr.com"

export const NPM = "@ai-sdk/openai-compatible"

/**
 * 会话不是 14 天固定过期：实测 2026-11-16 登录的 session 在 2026-12-15 仍能读写
 * （余额/身份接口 200）。此前写死 14 天会让 magpie 在服务端会话仍有效时把账号
 * 标成「需要重新登录」。这里只给一个很长的本地期限，真正的过期以接口 401 为准。
 */
export const SESSION_TTL_MS = 365 * 24 * 3600_000

/** 模型目录进程内缓存 */
export const CATALOG_TTL_MS = 10 * 60_000

/**
 * 新手任务（aside 展示）进程内缓存。
 *
 * 它是一次性奖励、领完就没，只做 aside 展示、不参与路由。
 * 这个端点只在「自动领取一次性奖励」开关打开时才会被拉；既然开了也只按
 * 8 小时一轮，展示缓存就跟着对齐 8 小时 —— 多等几个小时不影响「还剩多少可领」
 * 这个 aside 的用途，却能把它从每天 ~24 次压到 ~3 次。
 */
export const ONBOARDING_TTL_MS = 8 * 60 * 60_000

/** 新手任务查询失败后的重试间隔（失败时保留上一次成功值）。 */
export const ONBOARDING_FAIL_TTL_MS = 5 * 60_000

/**
 * 额度进程内缓存（成功）。
 *
 * ⚠ 这是「剩余见底 / 读不出剩余」时的展示 TTL，也是失败重试之外的最短保鲜期。
 *   展示按剩余量分三档（见 `usageCacheTtlMs()`），剩余见底反而要求更勤：
 *   见底那几十分钟正是「再发一次就白撞 400」的窗口，宁可多看几眼。
 * ⚠ 成功与失败分别存：失败短 TTL，否则一次网络抖动会让界面 60 秒都显示
 *   「查询失败」，用户重试也没用。
 */
export const USAGE_CACHE_TTL_MS = 5 * 60_000
export const USAGE_FAIL_TTL_MS = 5_000
/**
 * 失败 TTL 指数退避的封顶（R2）：5s → 10s → … 最多到这个值。
 * 不封顶的话一次长时间 429 会把重试间隔推到几小时，冷却结束后第一轮也读不到数。
 */
export const USAGE_FAIL_TTL_MAX_MS = 10 * 60_000

/** 展示轮询的中间档：剩余已不宽裕但还没见底时，30 分钟足够。 */
export const USAGE_CACHE_TTL_MID_MS = 30 * 60_000

/**
 * 额度缓存的「长 TTL」：只用于**展示轮询**路径，且仅当今天还剩很多分时才启用。
 *
 * 宿主大约每 60 秒拉一次 usage；60 秒 TTL 和轮询周期严丝合缝，等于每分钟
 * 都真打一次 `/points/balance`（实测日志中位数 63.4 秒一次）。剩余充足时
 * 把展示读数放宽到 2 小时，一天能省掉绝大部分轮询请求；剩余低于阈值就
 * 逐档退回（>500 分 30 分钟，<=500 分 5 分钟），保证临近耗尽时判定依然及时。
 *
 * ⚠ 为什么封在 2 小时而不是更久：同一个账号可能在官方客户端 / 另一台机器上被
 *   消耗，本地读数看不见。读数放太久的代价是「看起来很富裕的空号」继续排在
 *   队首，比多打几次 `/points/balance` 贵得多。
 * ⚠ 聊天前的额度闸不走这条路径，而是走下面的分档（见 `gateMaxAgeMs()`）。
 */
export const USAGE_CACHE_TTL_LONG_MS = 2 * 3600_000

/**
 * 团队读数的展示 TTL 硬封：团队池是**队友共享**的，本地看不见别人花掉的部分，
 * 所以不跟个人号的 2 小时档走，最多 30 分钟。
 */
export const USAGE_CACHE_TTL_TEAM_MAX_MS = 30 * 60_000

/** 今日剩余高于这个值才允许用长 TTL；读不出「今日剩余」一律退回最短档。 */
export const USAGE_CACHE_LONG_TTL_MIN_POINTS = 1000

/**
 * 聊天前额度闸的「新鲜度分档」。
 *
 * 闸门的目的不是展示，而是**在已知额度耗尽时别把请求发出去**。判错的两个方向
 * 代价不对称：漏拦 = 上游回一次错误（有明确文案）；错拦 = 好号发不出请求。
 *
 * R4 起闸门改走**推算**（见 `src/usage.mjs` 的 `predictedRemaining()`）：
 * 保留上次真读作底座，按放行过的聊天数递减，只有越档 / 2 小时 / 400 / 跨日 /
 * 手动刷新才真读。所以这里的 RICH 档同时是「估算路径的对账上限」——
 * 没有样本可推算时，它又退回旧的三档语义。
 *
 *   - 剩余 > 1000（或有可用的 α 估算）：最多容忍 2 小时旧读数；
 *   - 剩余 500 < x ≤ 1000（无估算时）：5 分钟；
 *   - 剩余 <= 500（无估算时）：**每次请求前现查**（maxAge = 0），不做推测。
 *   - 读不出剩余：退回 60 秒，和原来一致。
 */
export const USAGE_GATE_TTL_RICH_MS = 2 * 3600_000
export const USAGE_GATE_TTL_MID_MS = 5 * 60_000
/** 越档那一刻不再容忍任何缓存（「真读」的五个触发之一）。 */
export const USAGE_GATE_TTL_NEAR_MS = 0
export const USAGE_GATE_TTL_UNKNOWN_MS = 60_000
/**
 * 「锁住永久积分」开着时的闸门新鲜度，**独立于展示 TTL**。
 *
 * 上游今日额度用完后会**静默扣永久积分且不报错**，这一档必须真值 ——
 * 既不能按剩余量放宽，也不能吃推算。以前这里借的是展示常量，改展示 TTL
 * 就会连带改掉这个承诺，所以单独立一条。
 */
export const USAGE_GATE_LOCK_MAX_AGE_MS = 60_000
/** 剩余不高于这个值就必须现查；展示轮询的中间档也用同一条边界。 */
export const USAGE_GATE_NEAR_POINTS = 500
/** 推算剩余向下跨过这个值时立刻对账一次（1000 / 500 / 100 三档中最靠下的一档）。 */
export const USAGE_GATE_CROSS_MIN_POINTS = 100

/**
 * 卡片上「读数于 N 分钟前」的显示门槛：读数旧过 10 分钟才追加。
 *
 * 读数是真值、不是估算，但宿主 60 秒刷一次卡片，不加门槛会把每一个窗口都写成
 * 「读数于 1 分钟前」—— 满屏噪音反而让人看不见真正过期的读数。
 */
export const USAGE_DISPLAY_READ_AGE_MIN_MS = 10 * 60_000

/**
 * 新手任务已全部领完（窗口为 null）的缓存时长：一次性奖励不会自己「没领」。
 * 与 `maybeClaimRewards` 的「没有可领项 → 7 天」保持一致。
 */
export const ONBOARDING_DONE_TTL_MS = 7 * 24 * 3600_000

/**
 * 身份读数（`GET /api/v1/user/identity`）的分档缓存（fork 本地优化）。
 *
 * 同一份读数回答两件事：**当前在不在团队**（读团队池还是个人钱包、开关的默认值），
 * 以及**这个号到底加入过团队没有**（「积分账户」开关要不要出现）。
 *
 * 改造前这张表是两套：`team.mjs` 只缓存「当前=个人」12 小时，`team-mode.mjs`
 * 又每 10 分钟无条件重查一次 —— 对纯个人号来说，一天有一百多次请求在问一个
 * 答案长期不变的问题（实测两个账号的 `teams` 恒为 `[]`）。
 *
 * 分档按「加入过团队没有」而不是「当前在不在团队」：
 *   - `teams: []`（从未加入团队）：只有主动加团才会变          → 7 天；
 *   - 有团队（`currentTeamId === ""` 的在个人 与 已在团队 都算）：用户随时可能拨开关 → 24 小时。
 *
 * ⚠ 代价（已知并接受）：在官方客户端加团后，**拨开关 / 手动刷新 / 重启之前**
 *   卡片仍按个人钱包显示，最长到 7 天。反过来这 7 天换来的是纯个人号
 *   identity 请求 ≈ 0。
 *
 * 回滚：`LOOMY_IDENTITY_TTL=<毫秒>` 覆盖两档（`0` = 关掉身份缓存，每次现查）。
 */
export const IDENTITY_NO_TEAM_TTL_MS = 7 * 24 * 3600_000
export const IDENTITY_WITH_TEAM_TTL_MS = 24 * 3600_000

/**
 * 一次冷启动会从两条路各问一次身份（`team-mode.sync` 决定开关、`usage` 决定钱包）。
 * 结论可缓存时第二次本来就免费；这个短窗兜住「结论不可缓存」的那一次
 * （字段缺失 / 畸形），也兜住两边几乎同时发起的情况 —— 同一簇里 identity 只出站一次。
 */
export const IDENTITY_SHARED_WINDOW_MS = 60_000

/** `LOOMY_IDENTITY_TTL` 的合法值才覆盖分档；空串 / 非数字 / 负数一律忽略。 */
export const IDENTITY_TTL_OVERRIDE_MS = envMs("LOOMY_IDENTITY_TTL")

/**
 * 耗尽闸的提前量：剩余额度低于这个值就**按已耗尽处理**。
 *
 * 为什么：每日池耗尽时上游的报错形态是 HTTP 400「积分余额不足」，
 * 会白烧一次请求还可能被 harness 归类重试；而本地余额读数最多旧 60 秒。
 * 留 1 分的提前量，宁可早停 1 分也不要撞上游报错。
 */
export const USAGE_LEAD_POINTS = 1

/**
 * 推导每日池上限时翻流水的上限（条/页）。
 * ⚠ 不能是 100：实测上游 `pageSize=100` 返回的是一份**不含当天记录**的旧快照
 *   （total 比 pageSize≤80 时少掉当天的条数，首页直接跳到昨天），
 *   于是推导永远看不到今天的扣分、`partial` 也永远为真。
 *   50 已实测能拿到当天记录。
 */
export const LEDGER_PAGE_SIZE = 50
export const LEDGER_MAX_PAGES = 6

/**
 * 查询通道被上游限流后的冷却（`src/api.mjs` 的 `tokenRequest`）。
 *
 * 90 秒是实测出来的下限：撞 429 到恢复要 **83 秒**（见 `src/pacing.mjs` 顶部的
 * 压测实录），给短了等于白撞一次。之后按 90s × 2^n 翻倍，20 分钟封顶 ——
 * 上游的惩罚窗口本身就长，次数多了再按 90 秒重试只是继续惹它。
 */
export const QUERY_COOLDOWN_BASE_MS = 90_000
export const QUERY_COOLDOWN_MAX_MS = 20 * 60_000

/**
 * 流水校准页的硬频控：α_ledger 用的 `pointsActual` 要比差分法准，但它是
 * **额外 1 个 GET**。即使对账频繁，也最多 4 小时取一页；期间沿用已学到的 α。
 */
export const LEDGER_CALIBRATION_TTL_MS = 4 * 3600_000

/**
 * α_ledger 的样本窗口（条）：只取最近这么多条 daily 扣分算 p75。
 * 窗口太大就会把「昨天那种一次性的超长上下文请求」也拌进来。
 */
export const LEDGER_CALIBRATION_SAMPLES = 20

/**
 * 一次聊天按多少积分估算 —— α 的保守默认值。
 *
 * 只在**有样本但算不出正数**（α ≤ 0：那一轮放行的都是免费模型）时兜底用；
 * 一个样本都没有时**不外推**（见 `predictedRemaining()`）。取 100 而不是更小的
 * 值，是因为 α 偏大只会让估算剩余偏低 → 早一次对账（多 1 个 GET）；
 * 偏小则会让空号看起来还有钱 → 派活 → 白撞一次 400。
 */
export const USAGE_EST_POINTS_PER_CHAT = 100


export const SUCCESS_CODE = "000000"
/** 登录态失效的业务码（上游部分错误是 HTTP 200 + 信封 code）。 */
export const AUTH_ERROR_CODES = ["020002", "100002"]

/**
 * ERROR-CODES.md §3 词表里本插件真正用到的几个码。
 *
 * ⚠ `code` 是**机器读**的稳定标识，只能取词表内的值 —— 自造一个码等于没给：
 *   宿主按词表分支，词表外就是「不认识」，既不退避也不换号。CI 的「供应商插件规定」
 *   会静态判这一条（R2），历史上 `insufficient_points` 就是这么挂的。
 *
 * 只列用到的；加码要改 ERROR-CODES.md，不许各插件自己造词。
 */
export const ERROR_CODES = Object.freeze({
  /** 429 · 可退避 · 换号有救 —— 限流 / 账号冷却，本地额度闸也归这一桶 */
  rateLimited: "rate_limited",
  /** 503 · 可重试 —— 连不上上游（断连 / 拒连 / DNS），是上游那边出事，不是请求的问题 */
  upstreamUnavailable: "upstream_unavailable",
  /** 504 · 可重试 —— 等到超时 / 流被截断，宿主该退避或换号，不是「业务错误」 */
  upstreamTimeout: "upstream_timeout",
})

export const REQUEST_TIMEOUT_MS = 20_000
export const CHAT_TIMEOUT_MS = 300_000

/** 上游业务日按东八区计（实测 dailyCycleDate 与北京时间一致）。 */
export const BEIJING_UTC_OFFSET_MS = 8 * 3600_000

// ── 账号接口的公开客户端常量（随 Loomy 客户端分发，不是用户凭据）──
// 配了环境变量就用用户的（常量被厂商旋转时自救）。
export const SIGN_ACCESS_KEY_ID = trim(process.env.LOOMY_XFYUN_ACCESS_KEY_ID) || "2thryby66wxi53sk"
export const SIGN_ACCESS_KEY_SECRET =
  trim(process.env.LOOMY_XFYUN_ACCESS_KEY_SECRET) || "zsak6eadrbawz683wf5r3m2snrwj868r"
export const APP_ID = trim(process.env.LOOMY_XFYUN_APP_ID) || "GM3LOOMY"

export const CLIENT_MODEL_ID = "Web"
export const CLIENT_DEVICE_ID = "web"
/**
 * 官方 Loomy 桌面客户端的 UA —— **本插件唯一的 UA 常量**。
 * 三处出站都要用它：chat（loader 的 fetch）· 业务/积分网关 · 账号签名 API；
 * 与签名体 `base.ua` 是同一个值。
 * 禁止出现 `magpie/…` / `magpie-…/…` 形态：上游网关按 `<product>/<version>`
 * 认第三方客户端，命中即 403；不显式设置时 fetch 的默认 UA（`node`）同样不合规。
 */
export const CLIENT_UA = "Loomy|Desktop|Electron|macOS"
export const CLIENT_VERSION = "2.0.0"

/**
 * 聊天请求的 `loomy-version` —— 逆向自**官方客户端 0.9.39**（2026-10-10 发布）。
 *
 * ⚠ 与 `CLIENT_VERSION` 分开：那个是账号签名体里的 `base.version`（业务接口），
 *   这个只出现在 `/chat/completions` 的 `loomy-version` 头里，官方填的是
 *   Electron `app.getVersion()`（= 客户端版本号）。
 *   客户端升级后这里要跟着改；改错不会报错，只会让上游看到的客户端版本对不上。
 */
export const LOOMY_CHAT_VERSION = "2.0.0"

function trim(v) {
  return typeof v === "string" ? v.trim().replace(/\/+$/, "") : ""
}

/** 环境变量里的毫秒数；空串回退 undefined（`Number("") === 0` 会把「没配」读成 0）。 */
function envMs(name) {
  const raw = trim(process.env[name] ?? "")
  if (!raw) return undefined
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : undefined
}
