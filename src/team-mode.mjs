// 布尔值仅是宿主的存储形式；用户选择的是个人 / 团队。
import { createHash } from "node:crypto"
import { fetchTeamContext, setCurrentTeam } from "./api.mjs"
import { TEAM_SYNC_TTL_MS } from "./constants.mjs"
import { cacheStorePath, readCacheStore, updateCacheStore } from "./cache-store.mjs"

const currentId = (data) => typeof data?.currentTeamId === "string" ? data.currentTeamId.trim() : ""
const joined = (data) => Array.isArray(data?.teams)
  ? data.teams.filter(t => t?.status === "active" && typeof t.teamId === "string" && t.teamId.trim())
  : []

export function createTeamModeController({ readOption, now = Date.now, syncTtlMs = TEAM_SYNC_TTL_MS }) {
  const accounts = new Map(), inFlight = new Map()
  let persistedPath
  let hostDeclared = false
  // 宿主重启后恢复上次的团队状态；只恢复仍在同步窗口内的条目。
  function ensureLoaded() {
    const path = cacheStorePath()
    if (persistedPath === path) return
    persistedPath = path
    if (!path) return
    const t = now()
    const store = readCacheStore({ path, now: t })
    for (const [key, row] of Object.entries(store.teamMode)) {
      if (t - row.syncedAt >= syncTtlMs) continue
      if (accounts.has(key)) continue
      accounts.set(key, {
        teams: row.teams,
        current: row.current,
        target: row.target,
        optionOn: row.optionOn,
        syncedAt: row.syncedAt,
        // 本次宿主进程还没确认过开关。重启后首次 sync 只建基线，绝不下发切换：
        // 宿主可能还没把 team_mode 读出来（magpie.option 暂时返回 false）。
        restored: true,
      })
    }
  }
  function remember(key, state) {
    accounts.set(key, state)
    updateCacheStore((store) => {
      store.teamMode[key] = {
        teams: state.teams.map((t) => ({ teamId: t.teamId })),
        current: state.current ?? "",
        target: state.target ?? "",
        optionOn: state.optionOn === true,
        syncedAt: state.syncedAt,
      }
    }, { now: now() })
  }
  function options() {
    ensureLoaded()
    const account = [...accounts.values()].find(a => a.teams.length)
    if (!account) return []
    hostDeclared = true
    return [{
      key: "team_mode", label: "积分账户", offLabel: "个人", onLabel: "团队",
      labels: { en: "Credit account", "zh-TW": "積分帳戶", ja: "ポイントアカウント", de: "Guthabenkonto" },
      offLabels: { en: "Personal", "zh-TW": "個人", ja: "個人", de: "Persönlich" },
      onLabels: { en: "Team", "zh-TW": "團隊", ja: "チーム", de: "Team" },
      default: !!account.current, placement: "accounts", immediate: true,
    }]
  }
  async function apply(credential, key, fetcher) {
    ensureLoaded()
    const previous = accounts.get(key)
    const restored = previous?.restored === true

    // 宿主重启后、还没调用过 options()（= 还没声明 team_mode）时，readOption() 的
    // false 只是「未声明 ⇒ 缺省 false」，不是用户意图；这段时间只复用磁盘状态，
    // 绝不下发切换。TTL 过了也只刷新服务端基线。
    if (restored && !hostDeclared) {
      if (previous.syncedAt !== undefined && now() - previous.syncedAt < syncTtlMs) return false
      const data = await fetchTeamContext(credential.session, fetcher)
      const teams = joined(data), current = currentId(data)
      const target = teams.find(t => t.teamId === current)?.teamId
        ?? teams.find(t => t.teamId === previous.target)?.teamId
        ?? teams[0]?.teamId
      const changed = previous.current !== current
      remember(key, { teams, current, target, optionOn: !!current, syncedAt: now(), restored: true })
      return changed
    }

    // 宿主每次拉模型都会调 sync()；开关没拨动时没必要每 10 分钟就打一次
    // /user/identity。先读本地开关（零请求），再决定要不要联网。
    const optionNow = previous ? readOption() === true : undefined
    if (restored && previous) {
      // 宿主已声明开关：读数与磁盘一致 → 确认恢复状态，TTL 内零请求；
      // 不一致 → 视为用户真的改了开关，走下面的正常切换流程。
      previous.restored = false
      if (
        previous.optionOn === optionNow
        && previous.syncedAt !== undefined
        && now() - previous.syncedAt < syncTtlMs
      ) return false
    } else if (
      previous
      && previous.optionOn === optionNow
      && previous.syncedAt !== undefined
      && now() - previous.syncedAt < syncTtlMs
    ) return false

    const data = await fetchTeamContext(credential.session, fetcher)
    const teams = joined(data), current = currentId(data)
    const target = teams.find(t => t.teamId === current)?.teamId
      ?? teams.find(t => t.teamId === previous?.target)?.teamId
      ?? teams[0]?.teamId
    let changed = !!previous && previous.current !== current
    if (!teams.length) {
      remember(key, {
        teams, current, target, optionOn: !!current, syncedAt: now(),
        ...(!hostDeclared ? { restored: true } : {}),
      })
      return changed
    }
    // ⚠ 第一次观察只记录、绝不下发切换。
    // 宿主是「先声明开关、再重拉模型」的顺序，而 `options()` 在第一次 sync 之前是空的：
    // 此刻向宿主读这个键，拿到的只会是「未声明 ⇒ 缺省 false」。
    // 拿它当用户意图，就会把本来在团队里的账号静默切到个人（实测调用序：
    // GET identity → POST current-team {} → GET identity）。
    // 首次只把「开关 = 服务端当前身份」记下来，和 `options()` 里 default 的定义保持一致；
    // 之后只有在宿主读数与上次记录不同（= 用户真的拨了开关）时才写服务端。
    // 再读一次：查询期间用户可能已经拨了开关，按最新读数下发。
    const firstObservation = !previous
    const optionOn = firstObservation ? !!current : readOption() === true
    if (firstObservation || previous.optionOn === optionOn) {
      remember(key, {
        teams, current, target, optionOn, syncedAt: now(),
        ...(firstObservation && !hostDeclared ? { restored: true } : {}),
      })
      return changed
    }
    const desired = optionOn ? target : ""
    if (current === desired) {
      remember(key, { teams, current, target, optionOn, syncedAt: now() })
      return changed
    }
    await setCurrentTeam(credential.session, desired, fetcher)
    const verified = await fetchTeamContext(credential.session, fetcher)
    // 失败时不落 optionOn：宿主读数仍是新值，下一次 sync 会重试。
    if (currentId(verified) !== desired) throw new Error("积分账户切换未生效，请重试")
    remember(key, { teams: joined(verified), current: desired, target, optionOn, syncedAt: now() })
    return true
  }
  return {
    options,
    async sync(credential, fetcher = fetch) {
      const key = createHash("sha256").update(credential.uid || credential.session).digest("hex")
      const pending = (inFlight.get(key) ?? Promise.resolve()).catch(() => {}).then(() => apply(credential, key, fetcher))
      inFlight.set(key, pending)
      try { return await pending } finally {
        if (inFlight.get(key) === pending) inFlight.delete(key)
      }
    },
  }
}
