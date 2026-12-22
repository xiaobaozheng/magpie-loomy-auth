// Loomy（讯飞）· magpie 供应商插件
//
// ═══════════════════════════════════════════════════════════════════════
// 这个插件解决的问题
// ═══════════════════════════════════════════════════════════════════════
//
// 市场上现有的 Loomy 插件把积分卡片报错了，而**这不是外观问题**：
// magpie 按每个非 aside 窗口的 `used` 给账号排序，报错就让一个被蹬空的号
// 以 `used:0` 的姿态排在队伍最前面。实测三天路由日志：
//
//     组内被选中 256 / 2592 = 9.9%   其中 255 次命中余额为 0 的那个号
//     带失败迹象 11 次，含「Loomy: 积分余额不足，请获取积分后再试」
//
// 本插件把两池读数按 magpie 的真实语义上报：
//
//   今日池   —— **参与路由**，真实占比（used / amount / limit / resetsAt 齐全）
//   永久池   —— `aside`，只显示余额。它无周期、无上限，不该驱动路由
//   皆空时   —— 合成一条 `used: 100` 的参与路由窗口，让这个号**沉底**
//
// ⚠ 签到钩子（原第 ⑥ 项）已按用户要求**删除**：实测 Loomy 没有「每日签到」，
// 每日 5000 额度由上游按北京 0 点**自动发放**，任何签到接口都不产出额度。
// 详见 CHANGELOG 0.3.0。新手任务 / 邀请码这两件真会发积分的一次性奖励，
// 已挪到登录收尾（settleNewAccount）里做。
//
// ═══════════════════════════════════════════════════════════════════════
// 钩子清单（签到钩子已删，原第 ⑥ 项作废，其余一项不缺）
// ═══════════════════════════════════════════════════════════════════════
//
//   ① config(cfg)                      声明 provider + 静态模型表
//   ② auth.methods[].authorize()       三种登录（桌面端导入 / 短信 / 粘贴 session）
//   ③ auth.refresh                      Loomy 无续期接口 —— 显式返回 undefined
//   ④ auth.loader(getAuth, provider)    请求接管（token 双头 + 图片改写 + 额度闸）
//   ⑤ auth.usage(getAuth, provider)     两池窗口（本插件的核心）
//   ⑥ provider.models(provider,{auth})  每账号真实目录（失败退回静态表）
//   ⑦ "chat.headers"(input, output)     会话保持
//   ⑧ accountId / uid / icon / maxConcurrency
//
// ═══════════════════════════════════════════════════════════════════════
// 三条铁律（踩过就知道）
// ═══════════════════════════════════════════════════════════════════════
//
// 1. `config.models` 必须有内容 —— 未登录也要有，否则卡片显示 "0 models"
// 2. `authorize()` 立刻返回 —— 真正等登录的是 `callback()`，否则和 magpie 死锁
// 3. 入口模块**只导出工厂** —— magpie 把每个函数导出都当插件工厂调用，
//    所以 helper 全在 `_pure` 这个非函数对象与各 src 模块里
//
// ═══════════════════════════════════════════════════════════════════════
// Loomy 协议要点（全部实测，2026-10-26）
// ═══════════════════════════════════════════════════════════════════════
//
//   session 有效期 14 天，**没有续期接口** —— 过期只能重登（本插件不伪造 refresh）
//   `POST /api/v1/points/first-login` 是每日额度刷新，幂等，判据是 `alreadyProcessed`
//   `dailyQuota` / `dailyConsumed` / `dailyCycleDate` **只在这个响应里**
//   `/api/v1/points/balance` 只回 3 个数，是读余额的最小端点
//   `/api/v1/points/records` 的每条 debit 带 `consumeSource` + `dailyCycleDate`
//   `/api/v1/models` 含 image 型条目，必须按 `type === "chat"` 过滤
//   deepseek 系模型只认 `<image_base64>` 标记，不认 `image_url` data URI
//   业务日按东八区；部分错误是 HTTP 200 + 信封 code

import { readFileSync, readdirSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { _pure } from "./src/pure.mjs"
import {
  CATALOG_TTL_MS,
  ICON,
  NPM,
  PROVIDER,
  PROVIDER_NAME,
  SESSION_TTL_MS,
  USAGE_GATE_LOCK_MAX_AGE_MS,
  INTEGRATION_BASE,
} from "./src/constants.mjs"
import { claimDailyQuota, loginBySmsCode, fetchBalances, sendSmsCode, fetchOnboarding, claimAllTasks, bindInviteCode, fetchActivation, fetchInviteCodes } from "./src/api.mjs"
import { staticModels, liveModels } from "./src/models.mjs"
import {
  readUsage,
  publicUsage,
  quotaToRemember,
  clearUsageCache,
  gateMaxAgeMs,
  peekUsage,
  noteUsageSpend,
  noteInsufficientPoints,
  lastReconcileAt,
} from "./src/usage.mjs"
import { chatFetch } from "./src/chat.mjs"
import { createTeamModeController } from "./src/team-mode.mjs"
import { startWechatLogin, openBrowser } from "./src/wx-login.mjs"
import { inviteCandidates, ownerTag, rememberInviteCodes } from "./src/invite-store.mjs"
import { loadRewardAttempts, rememberRewardAttempt } from "./src/reward-store.mjs"
import { createOnboardingCache } from "./src/onboarding-cache.mjs"
import {
  configureUsageRequestLog,
  setUsageRequestLogEnabled,
  usageRequestCounts,
  usageRequestLogPath,
  usageRequestStats,
  usageRequestWindow,
} from "./src/usage-request-log.mjs"

const API_URL = `${INTEGRATION_BASE}/api/v1`

export const LoomyAuthPlugin = async ({ client, magpie } = {}) => {
  const teamMode = magpie?.option ? createTeamModeController({
    readOption: () => magpie.option(PROVIDER, "team_mode") === true,
  }) : null

  // 「锁住永久积分」开关：只在真 magpie（有 option）里声明；测试用 client:{} 天然为空。
  const lockPermanent = () => (magpie?.option ? magpie.option(PROVIDER, "lock_permanent") === true : false)
  const LOCK_PERMANENT_OPTION = {
    key: "lock_permanent",
    label: "锁住永久积分",
    offLabel: "关",
    onLabel: "开",
    labels: { en: "Lock permanent credits", "zh-TW": "鎖住永久積分", ja: "永久クレジットをロック", de: "Permanent-Guthaben sperren" },
    offLabels: { en: "Off", "zh-TW": "關", ja: "オフ", de: "Aus" },
    onLabels: { en: "On", "zh-TW": "開", ja: "オン", de: "An" },
    default: false,
    placement: "accounts",
    immediate: true,
  }

  // 「自动领取一次性奖励」开关：默认关。
  // 新手任务 / 邀请码都是一次性奖励，但检查它们需要 GET activation / invitations，
  // 而且旧版还会拿本号去绑内置的社区码。默认关闭后，没主动打开的用户不会再为
  // 这些一次性奖励产生任何请求。
  const autoClaimRewards = () => (magpie?.option ? magpie.option(PROVIDER, "auto_claim_rewards") === true : false)
  const AUTO_CLAIM_OPTION = {
    key: "auto_claim_rewards",
    label: "自动领取一次性奖励",
    offLabel: "关",
    onLabel: "开",
    labels: {
      en: "Auto-claim one-time rewards",
      "zh-TW": "自動領取一次性獎勵",
      ja: "一回限りの報酬を自動受取",
      de: "Einmalige Belohnungen automatisch abholen",
    },
    offLabels: { en: "Off", "zh-TW": "關", ja: "オフ", de: "Aus" },
    onLabels: { en: "On", "zh-TW": "開", ja: "オン", de: "An" },
    description: "开启后每 8 小时检查一次新手任务/邀请码；确认没有可领项则改为 7 天一次。默认关闭。",
    default: false,
    placement: "accounts",
    immediate: true,
  }
  const log = (message, level = "info") => {
    try {
      client?.app?.log?.({ service: "loomy", level, message })
    } catch {
      // 没有日志通道就算了
    }
  }

  // 请求计数只在真 Magpie（有 app.log）或显式配置了日志路径时开启；
  // 单元测试用 client:{} 不会写真实用户目录。
  const requestLogAvailable =
    typeof client?.app?.log === "function" || Boolean(String(process.env.LOOMY_USAGE_REQUEST_LOG ?? "").trim())
  const usageRequestLogWanted = () =>
    !magpie?.option || magpie.option(PROVIDER, "usage_request_log") !== false
  const syncUsageRequestLog = () =>
    setUsageRequestLogEnabled(requestLogAvailable && usageRequestLogWanted())
  // ⚠ 不能在 options getter 里直接调 magpie.option：宿主的 optionValue 会经
  // optionValues → optionsOf(auth) 再读一次 options，形成无限递归（实测
  // 「provider.models: Maximum call stack size exceeded」）。用重入标记挡住
  // 内层那次读取，只让最外层拿宿主的真实开关值。
  let readingUsageRequestLogOption = false
  // 每次 Magpie 重新拉取 provider 列表都会调用 options getter；这里读内存计数，
  // 不访问网络，所以设置面板打开时就能在开关下面看到具体次数。
  const usageRequestLogOption = () => {
    const counts = usageRequestCounts()
    let enabled = counts.enabled
    if (!readingUsageRequestLogOption && magpie?.option) {
      readingUsageRequestLogOption = true
      try {
        enabled = usageRequestLogWanted()
      } finally {
        readingUsageRequestLogOption = false
      }
    }
    const words = enabled
      ? {
          zh: `今日 ${counts.today} 次 · 本小时 ${counts.hour} 次 · 累计 ${counts.total} 次 · 只统计发往 Loomy 的积分查询`,
          "zh-TW": `今日 ${counts.today} 次 · 本小時 ${counts.hour} 次 · 累計 ${counts.total} 次 · 只統計發往 Loomy 的積分查詢`,
          en: `Today ${counts.today} · this hour ${counts.hour} · total ${counts.total} · counts only points queries sent to Loomy`,
          ja: `今日 ${counts.today} 回 · この時間 ${counts.hour} 回 · 累計 ${counts.total} 回 · Loomy へのポイント照会のみ`,
          de: `Heute ${counts.today} · diese Stunde ${counts.hour} · gesamt ${counts.total} · zählt nur Punkteabfragen an Loomy`,
        }
      : {
          zh: `已关闭 · 今日已记录 ${counts.today} 次 · 累计 ${counts.total} 次`,
          "zh-TW": `已關閉 · 今日已記錄 ${counts.today} 次 · 累計 ${counts.total} 次`,
          en: `Off · ${counts.today} recorded today · ${counts.total} total`,
          ja: `オフ · 本日 ${counts.today} 回記録 · 累計 ${counts.total} 回`,
          de: `Aus · heute ${counts.today} erfasst · gesamt ${counts.total}`,
        }
    return {
      key: "usage_request_log",
      label: "积分查询日志",
      offLabel: "关",
      onLabel: "开",
      labels: { en: "Points request log", "zh-TW": "積分查詢日誌", ja: "ポイント照会ログ", de: "Punkteabfrage-Protokoll" },
      offLabels: { en: "Off", "zh-TW": "關", ja: "オフ", de: "Aus" },
      onLabels: { en: "On", "zh-TW": "開", ja: "オン", de: "An" },
      description: words.zh,
      descriptions: words,
      default: true,
      placement: "accounts",
      immediate: true,
    }
  }
  configureUsageRequestLog({
    enabled: requestLogAvailable && usageRequestLogWanted(),
    logger: (entry) => {
      log(`积分查询 +1：${entry.label}（${entry.path}）· 累计 ${entry.total} 次 · 今日 ${entry.dayTotal} 次 · 本小时 ${entry.hourTotal} 次`)
    },
  })

  // ── 官方客户端登录态（自动续期来源）────────────────────────────────
  // 官方 Loomy 客户端把 {"phone","maskedPhone","session","userid","loggedInAt"}
  // 写在自己的 Local Storage leveldb 里（键 loomy-auth-session）。服务端会话
  // 是长期的，客户端每次启动/刷新都会把它更新成最新 session；所以在本地记录
  // 被 401 时，重新读这份登录态就能无感续上，不需要用户重登。
  const desktopSessions = () => {
    const appdata = String(process.env.APPDATA || "").trim() || join(homedir(), "AppData", "Roaming")
    const out = []
    const seen = new Set()
    for (const base of [join(appdata, "Loomy"), join(appdata, "loomy")]) {
      const dir = join(base, "Local Storage", "leveldb")
      let names = []
      try { names = readdirSync(dir) } catch { continue }
      for (const name of names) {
        if (!/\.(log|ldb)$/i.test(name)) continue
        let text
        try { text = readFileSync(join(dir, name)).toString("latin1") } catch { continue }
        const re = /loomy-auth-session[\s\S]{0,1500}?"session":"([0-9a-f]{32})"/gi
        let m
        while ((m = re.exec(text))) {
          const seg = text.slice(m.index, m.index + 1500)
          const session = m[1]
          if (seen.has(session)) continue
          seen.add(session)
          out.push({
            session,
            phone: /"phone":"([^"]*)"/.exec(seg)?.[1] || "",
            maskedPhone: /"maskedPhone":"([^"]*)"/.exec(seg)?.[1] || "",
            userid: /"userid":"([^"]*)"/.exec(seg)?.[1] || "",
            loggedInAt: /"loggedInAt":"([^"]*)"/.exec(seg)?.[1] || "",
          })
        }
      }
    }
    return out
  }

  // 把客户端里的一个「还活着」的 session 写回本账号记录；返回新 session 或 null。
  // 客户端可能存了多个账号的旧记录，所以逐个用余额接口验一次，只认第一个有效的。
  const adoptDesktopSession = async (current, providerId = PROVIDER) => {
    for (const d of desktopSessions()) {
      if (!d?.session || d.session === current?.session) continue
      try { await fetchBalances(d.session) } catch { continue }
      const body = {
        type: "oauth",
        access: d.session,
        refresh: "",
        expires: Date.now() + SESSION_TTL_MS,
        accountId: d.maskedPhone || d.phone || current?.accountId || `Loomy ${d.session.slice(-6)}`,
        uid: d.userid || current?.uid || "",
        ...(d.phone ? { phone: d.phone } : {}),
      }
      try { await client?.auth?.set?.({ path: { id: providerId }, body }) } catch {}
      log(`已从本机 Loomy 客户端续上登录态（${d.maskedPhone || d.phone || "同账号"}）`)
      return d.session
    }
    return null
  }

  // 请求前校验一次（5 分钟缓存）：本地 session 已被服务端拒绝时，先换客户端里的有效
  // 登录态，再发真正请求——上游登录失效是 HTTP 200 + 业务码，光看 HTTP 状态抓不到。
  const sessionChecked = new Map()
  const ensureSession = async (cred, providerId = PROVIDER) => {
    const at = sessionChecked.get(cred.session) || 0
    if (Date.now() - at < 5 * 60_000) return cred
    try {
      await fetchBalances(cred.session)
      sessionChecked.set(cred.session, Date.now())
      return cred
    } catch (error) {
      const renewed = await adoptDesktopSession(cred, providerId)
      if (!renewed) throw error
      sessionChecked.set(renewed, Date.now())
      return { ...cred, session: renewed }
    }
  }

  // 卡片标题与文案不在这里做 —— 那是 registry 条目的职责（registry-entry.json）。
  // 插件不写 magpie 自己的缓存目录：那份文件属于 magpie，插件只读不写。

  // 目录进程内缓存：session -> { at, models }
  const catalog = new Map()

  // 新手任务：一次性可领的 1 万分，只做 aside 展示（不参与路由）。
  // 它是另一个端点、而 usage 会被频繁刷新，所以单独缓存：
  // 成功 8 小时、任务已领完 7 天、失败 5 分钟并保留上次成功值
  // （见 src/onboarding-cache.mjs）。只有打开「自动领取一次性奖励」才会拉它。
  const onboarding = createOnboardingCache({
    fetchWindow: async (credential) => {
      const state = await fetchOnboarding(credential.session)
      return _pure.onboardingWindow(state.tasks, state.total)
    },
  })
  const onboardingWindowFor = onboarding.windowFor

  /**
   * 把 quota 写回凭据，让下次 usage 走「0 额外请求」的快路径。
   *
   * ⚠ magpie 的 `client.auth.set` 是**整体替换**（不是合并），
   *   所以必须带回原记录的其它字段；而 `keyFor(id)` 在账号作用域里
   *   会把 id 解析成**当前账号**的键，因此这里写的就是当前账号。
   */
  /**
   * 登录后的收尾：初始化当天额度并写回凭据（让下次 usage 走零请求快路径）。
   *
   * ⚠ 签到钩子已按用户要求删除（Loomy 无每日签到，每日 5000 由上游 0 点自动发），
   *   原挂在签到里的新手任务 / 邀请码一次性领取也一并移除。登录只做这一件事。
   */
  const settleNewAccount = async (session) => {
    const claim = await claimDailyQuota(session)
    return quotaPatch(claim)
  }

  // ── 一次性奖励自动领取（新手任务 ~1 万 + 邀请码 5 千）──────────────────
  // ⚠ **不是签到**：没有 auth.checkin 钩子，卡上不会出现签到入口。
  // 触发点是 usage 刷新（magpie 为了算额度 / 做路由一定会调）。默认**不跑**，
  // 只有用户在设置里打开「自动领取一次性奖励」才会进入下面的节流逻辑。
  // 后台 fire-and-forget —— 绝不 await、绝不抛错、绝不影响 usage 的返回值。
  // 跨宿主重启的「上次尝试」表：只存账号指纹 + 时间戳 + 结果，不存 session。
  const rewardAttempts = loadRewardAttempts()
  const rewardClaiming = new Set()
  // 有活儿可干（领到东西 / 还有任务没领完）→ 8 小时一轮；
  // 确认什么都没得领 → 7 天一轮；失败 30 分钟重试。
  const REWARD_CLAIM_TTL_MS = 8 * 60 * 60_000
  const REWARD_IDLE_TTL_MS = 7 * 24 * 60 * 60_000
  const REWARD_RETRY_TTL_MS = 30 * 60_000
  // 已确认绑定过邀请码（终态，不会再变）→ 7 天内连 activation 都不查。
  const REWARD_ACTIVATED_TTL_MS = 7 * 24 * 60 * 60_000

  const collectInviteCandidates = async (excludeSession) => inviteCandidates(excludeSession)

  /**
   * 给本账号挑一个可用的邀请码。
   *
   * 返回 `{ activated, picked, noCandidate, error }`：
   *   - `activated: true` → 已绑过，终态；
   *   - `picked` → 值得尝试绑定的码（调用方去发 POST）；
   *   - `noCandidate: true` → 自己码库里没有别人的码，没得绑；
   *   - `error` → 查询本身失败，调用方按失败重试。
   */
  const pickInviteFor = async (session, { activated = false } = {}) => {
    if (activated) return { activated: true }
    let applied
    try {
      const st = await fetchActivation(session)
      if (st.activated) return { activated: true }
      applied = st.appliedInvitationCode
    } catch (e) {
      return { activated: false, error: e }
    }
    let selfCode
    try {
      const mine = await fetchInviteCodes(session)
      selfCode = mine[0]?.code
      try { rememberInviteCodes(mine, { owner: ownerTag(session) }) } catch {}
    } catch {
      selfCode = undefined
    }
    const candidates = await collectInviteCandidates(session)
    const picked = _pure.pickInviteCode(candidates, selfCode)
    if (!picked) return { activated: false, noCandidate: true }
    if (applied && picked.code === applied) return { activated: true }
    return { activated: false, picked: picked.code }
  }

  /**
   * 真去领：新手任务（幂等）+ 邀请码（幂等，每号一次）。全部 best-effort。
   *
   * 返回 `{ ok, worked, empty, activated }`：
   *   - `worked`：确实领到了东西 → 按 8 小时节流；
   *   - `empty`：确认「没有任务、也没有可绑的码」→ 按 7 天节流；
   *   - `activated`：邀请码终态的时间戳（调用方落盘）。
   */
  const claimOneTimeRewards = async (session, { activated = false } = {}) => {
    let ok = true
    let worked = false
    let noTasks = true
    // `activated` 可能是布尔 true（首次确认）或上次落盘的时间戳（终态缓存）。
    // 两者都要「跳过 activation 查询」；只认 `=== true` 会把时间戳当成没激活。
    let activatedAt = Number.isFinite(activated) && activated > 0
      ? activated
      : activated === true ? Date.now() : 0
    let noInviteWork = false

    try {
      const state = await fetchOnboarding(session)
      const pending = _pure.pendingTasks(state.tasks ?? {}).length
      noTasks = pending === 0
      const { claimed, failed } = await claimAllTasks(session, state.tasks)
      if (claimed.length > 0) {
        worked = true
        const gained = claimed.reduce((n, x) => n + x.points, 0)
        onboarding.forget(session)
        clearUsageCache()
        log(`自动领取：新手任务 ${claimed.length} 项(+${gained} 分)`)
      }
      if (failed.length > 0) {
        ok = false
        for (const item of failed) {
          log(
            `新手任务领取失败：${item.title ?? item.key}（${item.points} 分）— ${item.message}；请到 Loomy 客户端手动领取`,
            "warn",
          )
        }
      }
      // 有任务却一项都没领到 → 按失败处理，30 分钟后重试，别把问题锁 8 小时。
      if (pending > 0 && claimed.length === 0) ok = false
    } catch (e) {
      ok = false
      noTasks = false
      log(`新手任务领取跳过：${e?.message ?? e}；请到 Loomy 客户端手动领取`, "warn")
    }

    if (activatedAt) {
      // 已绑定过邀请码：终态，不发任何请求。
      return { ok, worked, empty: ok && noTasks, activated: activatedAt }
    }

    try {
      const pick = await pickInviteFor(session)
      if (pick.activated) {
        activatedAt = Date.now()
      } else if (pick.error) {
        ok = false
        log(`邀请状态查询失败：${pick.error?.message ?? pick.error}`, "warn")
      } else if (pick.picked) {
        const r = await bindInviteCode(session, pick.picked)
        if (r.ok) {
          activatedAt = Date.now()
          if (!r.alreadyActivated) {
            worked = true
            clearUsageCache()
            log(`自动领取：已兑换邀请码 ${pick.picked}`)
          }
        } else {
          ok = false
          log(
            `邀请码绑定失败：${pick.picked} — ${r.message ?? "上游未接受"}；请到 Loomy 客户端手动兑换`,
            "warn",
          )
        }
      } else if (pick.noCandidate) {
        noInviteWork = true
      }
    } catch (e) {
      ok = false
      log(`邀请码兑换跳过：${e?.message ?? e}；请到 Loomy 客户端手动兑换`, "warn")
    }

    return {
      ok,
      worked,
      empty: ok && noTasks && (Boolean(activatedAt) || noInviteWork),
      activated: activatedAt,
    }
  }

  // 触发入口：只在真 magpie 里跑（有 client.auth.set + 开关）；测试用 client:{} 天然不触发，
  // 因此不会改动任何单测里 usage 的请求次数断言。
  const maybeClaimRewards = (credential) => {
    if (!autoClaimRewards()) return
    if (typeof client?.auth?.set !== 'function') return
    const session = credential?.session
    if (!session) return
    const owner = ownerTag(session)
    const last = rewardAttempts[owner]
    const now = Date.now()
    const activatedRecent = Number.isFinite(last?.activatedAt)
      && now - last.activatedAt < REWARD_ACTIVATED_TTL_MS

    if (last) {
      const ttl = last.ok === false
        ? REWARD_RETRY_TTL_MS
        : last.empty === true
          ? REWARD_IDLE_TTL_MS
          : REWARD_CLAIM_TTL_MS
      if (now - last.at < ttl) return
    }
    if (rewardClaiming.has(owner)) return
    rewardClaiming.add(owner)

    const done = (result) => {
      const row = {
        at: Date.now(),
        ok: result.ok === true,
        empty: result.empty === true,
        activatedAt: Number.isFinite(result.activated) && result.activated > 0 ? result.activated : undefined,
      }
      rewardAttempts[owner] = {
        at: row.at,
        ok: row.ok,
        ...(row.empty ? { empty: true } : {}),
        ...(row.activatedAt ? { activatedAt: row.activatedAt } : {}),
      }
      rememberRewardAttempt(owner, row)
    }

    Promise.resolve()
      .then(() => claimOneTimeRewards(session, { activated: activatedRecent ? last.activatedAt : false }))
      .then(done, (e) => {
        done({ ok: false })
        log(`自动领取异常：${e?.message ?? e}`, 'warn')
      })
      .finally(() => rewardClaiming.delete(owner))
  }
  const remember = async (provider, auth, patch) => {
    if (!patch) return
    const body = { ...(auth ?? {}), ...patch }
    try {
      await client?.auth?.set?.({ path: { id: provider }, body })
    } catch (e) {
      log(`额头上限写回失败（不影响功能，只是下次多一次推导）：${e?.message ?? e}`, "warn")
    }
  }

  return {
    // ═══ ① 声明 provider ═══════════════════════════════════════════
    config: async (cfg) => {
      cfg.provider ??= {}
      // ⚠ 用 ??= ：不要覆盖用户在 plugins.json 里配的
      cfg.provider[PROVIDER] ??= {
        name: PROVIDER_NAME,
        npm: NPM,
        api: API_URL,
        // ⚠ 未登录时也必须有内容，否则 magpie 显示 "0 models"
        models: staticModels(),
      }
    },

    auth: {
      provider: PROVIDER,
      icon: ICON,
      maxConcurrency: 2,
      get options() {
        return magpie?.option
          ? [...(teamMode?.options() ?? []), LOCK_PERMANENT_OPTION, AUTO_CLAIM_OPTION, usageRequestLogOption()]
          : []
      },
      // Loomy 没有续期接口；这个值只影响 magpie 何时「尝试」续期，
      // 而 refresh 恒返回 undefined，所以不会真的去续。
      refreshLead: 60_000,

      // ═══ ② 登录 ═══════════════════════════════════════════════════
      methods: [
        {
          type: "oauth",
          label: "微信扫码登录",
          authorize: async () => {
            let flow
            try {
              flow = await startWechatLogin({})
            } catch (error) {
              return { type: "failed", error: String(error?.message ?? error) }
            }
            // 只有桌面平台能替用户开浏览器；NAS(linux) 上浏览器在用户电脑上，用 url 让用户点开。
            const canOpen = process.platform === "win32" || process.platform === "darwin"
            if (canOpen) openBrowser(flow.loginUrl)
            log(`微信扫码登录页：${flow.loginUrl}`)
            return {
              url: flow.loginUrl,
              method: "auto",
              instructions: `用手机微信扫码登录：请在本机浏览器打开 ${flow.loginUrl} 并用微信扫一扫（首次需在页内绑定手机号）。`,
              opened: canOpen,
              callback: async () => {
                try {
                  const r = await flow.result
                  const patch = await settleNewAccount(r.session)
                  return {
                    type: "success",
                    access: r.session,
                    refresh: "",
                    expires: Date.now() + SESSION_TTL_MS,
                    accountId: r.phone ? _pure.maskPhone(r.phone) : (r.nickname || "Loomy 微信"),
                    uid: r.userid,
                    ...(r.phone ? { phone: r.phone } : {}),
                    ...(r.nickname ? { nickname: r.nickname } : {}),
                    ...patch,
                  }
                } catch (error) {
                  return { type: "failed", error: String(error?.message ?? error) }
                } finally {
                  try { await flow.close() } catch {}
                }
              },
            }
          },
        },
        {
          type: "oauth",
          label: "手机号 + 短信验证码",
          prompts: [
            { type: "text", key: "phone", message: "手机号（中国大陆 11 位）", placeholder: "13800000000" },
          ],
          authorize: async (inputs) => {
            // ⚠ authorize 不许抛异常：抛出去 magpie 只会看到一次失败，
            //   用户拿不到「为什么」。所以校验收成返回值。
            let phone
            try {
              phone = _pure.normalizePhone(inputs?.phone)
            } catch (error) {
              return { type: "failed", error: String(error?.message ?? error) }
            }
            const msgid = await sendSmsCode(phone)
            log(`验证码已发送（尾号 ${phone.slice(-4)}）`)
            return {
              url: "",
              method: "code",
              instructions: `验证码已发送至 ${_pure.maskPhone(phone)}，输入 6 位数字完成登录。`,
              callback: async (code) => {
                const { session, userid } = await loginBySmsCode(phone, code, msgid)
                const patch = await settleNewAccount(session)
                return {
                  type: "success",
                  access: session,
                  refresh: "",
                  expires: Date.now() + SESSION_TTL_MS,
                  accountId: _pure.maskPhone(phone),
                  uid: userid,
                  phone,
                  ...patch,
                }
              },
            }
          },
        },
        {
          type: "oauth",
          label: "读取本机 Loomy 客户端登录态（自动续期）",
          authorize: async () => {
            const d = desktopSessions()[0]
            if (!d?.session) {
              return { type: "failed", error: "没有在本机 Loomy 客户端里找到登录态：请先打开并登录官方客户端" }
            }
            return {
              url: "",
              method: "auto",
              instructions: "正在验证本机 Loomy 客户端登录态",
              callback: async () => {
                try {
                  await liveModels(d.session, {})
                } catch {
                  return { type: "failed", error: "客户端登录态无效或已过期，请在客户端重新登录" }
                }
                const patch = await settleNewAccount(d.session)
                return {
                  type: "success",
                  access: d.session,
                  refresh: "",
                  expires: Date.now() + SESSION_TTL_MS,
                  accountId: d.maskedPhone || d.phone || `Loomy ${d.session.slice(-6)}`,
                  uid: d.userid || "",
                  ...(d.phone ? { phone: d.phone } : {}),
                  ...patch,
                }
              },
            }
          },
        },
        {
          type: "oauth",
          label: "粘贴 session（Loomy 客户端登录态）",
          prompts: [
            {
              type: "text",
              key: "session",
              message: "Loomy session（同时是模型网关的 token）",
              placeholder: "粘贴 session 字符串",
            },
            {
              type: "text",
              key: "note",
              message: "备注名（可选）",
              placeholder: "例如 138****0000",
              validate: () => undefined,
            },
          ],
          authorize: async (inputs) => {
            const session = String(inputs?.session ?? "").trim()
            if (!session) return { type: "failed", error: "请粘贴 session" }
            const note = String(inputs?.note ?? "").trim()
            return {
              url: "",
              method: "auto",
              instructions: "正在验证登录态",
              callback: async () => {
                try {
                  await liveModels(session, {})
                } catch {
                  return { type: "failed", error: "session 无效或已过期（拉取模型目录失败）" }
                }
                const patch = await settleNewAccount(session)
                return {
                  type: "success",
                  access: session,
                  refresh: "",
                  expires: Date.now() + SESSION_TTL_MS,
                  accountId: note || `Loomy ${session.slice(-6)}`,
                  ...patch,
                }
              },
            }
          },
        },
      ],

      // ═══ ③ 续期 ═══════════════════════════════════════════════════
      /**
       * Loomy **没有续期接口**（实测：无 refresh 端点，会话固定 14 天）。
       *
       * 所以这里显式返回 undefined —— **不伪造 refresh_token**。
       * 伪造的后果比过期更糟：magpie 会以为能自动续，于是把账号标记成
       * 「可恢复」，用户永远等不到「请重新登录」的提示。
       * 过期时由 usage / loader 打 `signIn: "expired"` 让它如实标记。
       */
      async refresh() {
        return undefined
      },

      // ═══ ④ 请求接管 ═══════════════════════════════════════════════
      async loader(getAuth, provider) {
        const auth = await getAuth()
        const credential = _pure.credentialOf(auth)
        if (!credential) return {}

        return {
          baseURL: API_URL,
          // AI SDK 会用它发 `Authorization: Bearer <apiKey>`，但我们在 fetch
          // 里把它删掉换成真的 token 双头，所以这里给个占位值即可。
          apiKey: "loomy-session",
          async fetch(input, init) {
            syncUsageRequestLog()
            // ⚠ 每次重新读 auth —— 可能已被写回/标记
            const fresh = await getAuth()
            let current = _pure.credentialOf(fresh) ?? credential
            try { current = await ensureSession(current, provider?.id ?? PROVIDER) } catch {}
            // 额度闸走**推算**（见 src/usage.mjs 的 gateMaxAgeMs / predictedRemaining）：
            // 底座是上次真读，按放行过的聊天数递减。真读只剩五种触发：估算越档、
            // 上次真读超 2 小时、上游 400、业务日滚过、清缓存（手动刷新）——
            // 见底的号因此不再「每条聊天前现查」。
            // 「锁住永久积分」开着时**不推算**，仍按独立常量 60 秒真读：上游今日额度
            // 用完后会静默扣永久积分，这一档必须真值，不能吃任何估算。
            const lock = lockPermanent()
            const cachedUsage = peekUsage(current)
            const gateTtl = lock
              ? USAGE_GATE_LOCK_MAX_AGE_MS
              : gateMaxAgeMs(cachedUsage, { session: current.session })
            const usageValue = await readUsage(current, { maxAgeMs: gateTtl })
              .catch(() => undefined)
            const call = (credential) => chatFetch({
              input,
              init,
              credential,
              session: credential.session,
              usageValue,
              lockPermanent: lock,
            })
            const response = await call(current)
            noteChatOutcome(current.session, response)
            if (response.status !== 401) return response
            const renewed = await adoptDesktopSession(current, provider?.id ?? PROVIDER)
            if (!renewed) return response
            const retried = await call({ ...current, session: renewed })
            noteChatOutcome(renewed, retried)
            return retried
          },
        }
      },

      // ═══ ⑤ 额度 ═══════════════════════════════════════════════════
      /**
       * 本插件的核心。语义与判据见 `src/pure.mjs` 的 `windowsOf` 注释表。
       *
       * 一句话：**今日池参与路由、永久池只展示、皆空时让这个号沉底。**
       */
      async usage(getAuth, provider) {
        syncUsageRequestLog()
        const auth = await getAuth()
        const credential = _pure.credentialOf(auth)
        if (!credential) return { error: "未登录", windows: [] }

        let value
        try {
          value = await readUsage(credential)
        } catch (error) {
          const renewed = await adoptDesktopSession(credential, provider?.id ?? PROVIDER)
          if (!renewed) throw error
          credential.session = renewed
          value = await readUsage(credential)
        }

        // 把推导出来的当天上限记回凭据 → 下次 usage 零额外请求
        const patch = quotaToRemember(value, credential)
        if (patch) await remember(provider?.id ?? PROVIDER, auth, patch)

        const now = Date.now()
        // 「读数于 N 分钟前」只动 display，`used/amount/limit` 仍是这次读数的真值。
        const usage = publicUsage(_pure.withReadAge(value, now))
        const requestWindow = usageRequestWindow(now)
        // R6 · 请求预算自检：两个只读窗口，纯本地统计，不发任何请求。
        // 「额度查询」跟着请求日志开关走（日志关着就没有可读的数字）；
        // 「上限对账」来自闸门推算的状态，与日志无关，总是画。
        const byDay = usageRequestStats().byDay
        const [queryWindow, reconcileWindow] = _pure.queryBudgetWindows({
          today: byDay[_pure.beijingCycleDate(now)] ?? 0,
          yesterday: byDay[_pure.beijingCycleDate(now - 86_400_000)] ?? 0,
          lastReconcileAt: lastReconcileAt(credential.session, now),
        }, now)
        const budgetWindows = requestWindow
          ? [requestWindow, queryWindow, reconcileWindow]
          : [reconcileWindow]
        usage.windows = [...(usage.windows ?? []), ...budgetWindows]
        // 新手任务：一次性可领的 1 万分，只做 aside 展示（不参与路由）。
        // 只有打开「自动领取一次性奖励」才拉这个端点：关闭时连展示都不查，
        // 关闭后一次性奖励相关的 GET 全部归零（领取引导仍可在 Loomy 客户端完成）。
        // 缓存见 src/onboarding-cache.mjs（成功 8 小时 / 领完 7 天 / 失败 5 分钟重试）。
        const extra = value._team || !autoClaimRewards()
          ? undefined
          : await onboardingWindowFor(credential)
        if (extra) usage.windows = [...(usage.windows ?? []), extra]

        // 顺带把能自动领的一次性奖励领了（后台、节流、绝不影响本次 usage 返回）
        maybeClaimRewards(credential)
        return usage
      },
    },

    // ═══ ⑦ 每账号的模型目录 ═══════════════════════════════════════
    provider: {
      id: PROVIDER,
      name: PROVIDER_NAME,

      async models(provider, { auth } = {}) {
        syncUsageRequestLog()
        const fallback = staticModels()
        const credential = _pure.credentialOf(auth)
        if (!credential) return fallback

        // Magpie 拨动 provider 开关只会调用 models；不要在 usage 里切换身份。
        if (teamMode) {
          try {
            if (await teamMode.sync(credential)) {
              clearUsageCache()
              catalog.delete(credential.session)
            }
          } catch (error) {
            clearUsageCache()
            catalog.delete(credential.session)
            throw error
          }
        }

        const hit = catalog.get(credential.session)
        if (hit && Date.now() - hit.at < CATALOG_TTL_MS) return hit.models

        try {
          const models = await liveModels(credential.session, fallback)
          catalog.set(credential.session, { at: Date.now(), models })
          return models
        } catch (error) {
          // 本地 session 被拒时，先读本机 Loomy 客户端里的登录态再试一次。
          const renewed = await adoptDesktopSession(credential, provider?.id ?? PROVIDER)
          if (renewed) {
            try {
              const models = await liveModels(renewed, fallback)
              catalog.set(renewed, { at: Date.now(), models })
              return models
            } catch {}
          }
          log(`目录拉取失败，回退静态表：${error?.message ?? error}`, "warn")
          // 登录被拒 → 标记账号（magpie 会提示重新登录）
          if (error?.signIn === "expired" || /401|403|登录|失效/.test(String(error?.message))) {
            throw Object.assign(new Error("Loomy 登录已失效，请重新登录"), { signIn: "expired" })
          }
          return fallback
        }
      },
    },

    // ═══ ⑧ 每请求加头 ═════════════════════════════════════════════
    /**
     * 同一会话多轮不变；上游没有 cache 头可用，但把会话 id 带上便于
     * 上游/日志关联（与 market 上其它 provider 的做法一致）。
     */
    "chat.headers": async (input, output) => {
      const id = input?.model?.providerID ?? input?.provider?.info?.id
      if (id !== PROVIDER || !input?.sessionID) return
      output.headers["x-loomy-session"] = String(input.sessionID).slice(0, 128)
    },
  }
}

/**
 * 一次聊天**出站之后**记账（R4 的 α 靠它对账）。
 *
 * ⚠ 被本地闸拦下的请求（`chat.mjs` 回的 429）一个字节都没发出去，记进去等于
 *   凭空把估算剩余往下推 —— 下一次闸门就会白对一次账，所以 429 / 401 都不记。
 * ⚠ 上游回「积分余额不足」（HTTP 400）是估算被证伪的证据：打个标让下一次闸门
 *   必须真读，而不是继续按估算放行。
 */
function noteChatOutcome(session, response) {
  const status = Number(response?.status)
  if (!Number.isFinite(status)) return
  if (status === 429 || status === 401) return
  if (status === 400 && typeof response.clone === "function") {
    response.clone().text()
      .then((text) => {
        if (_pure.looksLikeInsufficientPoints(text)) noteInsufficientPoints(session)
      })
      .catch(() => {})
  }
  // 只有 2xx 算「真的花掉了」：4xx / 5xx 是上游拒了或没答完，一点积分都没扣，
  // 记进去等于凭空把估算往下推，下一次闸门会白对一次账。
  if (status < 200 || status >= 300) return
  noteUsageSpend(session)
}

/** 从额度初始化响应里挑出要写回凭据的上限字段（拿不到就不写，不编造）。 */
function quotaPatch(claim) {
  const value = Number(claim?.dailyQuota)
  if (!Number.isFinite(value) || value <= 0) return {}
  return {
    dailyQuota: value,
    ...(claim?.dailyCycleDate ? { dailyCycleDate: claim.dailyCycleDate } : {}),
  }
}

// 供测试引用（⚠ 入口文件不要导出函数，否则会被 magpie 当插件工厂调用）
export const _internal = {
  PROVIDER,
  API_URL,
  pure: _pure,
  staticModels,
  liveModels,
  readUsage,
  publicUsage,
  quotaToRemember,
  quotaPatch,
  claimDailyQuota,
  fetchBalances,
  fetchOnboarding,
  usageRequestLogPath,
  usageRequestStats,
  usageRequestWindow,
}
