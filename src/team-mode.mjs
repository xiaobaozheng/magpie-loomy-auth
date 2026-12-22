// 布尔值仅是宿主的存储形式；用户选择的是个人 / 团队。
import { createHash } from "node:crypto"
import { setCurrentTeam } from "./api.mjs"
import { cacheStorePath, readCacheStore, updateCacheStore } from "./cache-store.mjs"
import { invalidateIdentity, readIdentity } from "./identity.mjs"

const joined = (rows) => (Array.isArray(rows) ? rows : [])
  .filter((t) => t?.status === "active" && typeof t.teamId === "string" && t.teamId.trim())
  .map((t) => ({ teamId: t.teamId.trim(), name: t.name ?? "" }))

/** 要切回哪个团队：当前团队 > 上次的目标（仍在）> 第一个可选团队。 */
const teamTarget = (teams, current, previousTarget) =>
  teams.find((t) => t.teamId === current)?.teamId
  ?? teams.find((t) => t.teamId === previousTarget)?.teamId
  ?? teams[0]?.teamId

export function createTeamModeController({ readOption, now = Date.now }) {
  const accounts = new Map(), inFlight = new Map()
  let persistedPath
  let hostDeclared = false
  // 宿主重启后恢复上次的团队状态；条目本身由 cache-store 按 24 小时淘汰。
  function ensureLoaded() {
    const path = cacheStorePath()
    if (persistedPath === path) return
    persistedPath = path
    if (!path) return
    const store = readCacheStore({ path, now: now() })
    for (const [key, row] of Object.entries(store.teamMode)) {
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
      onLabels: { en: "Team", "zh-TW": "團隊", ja: "團隊", de: "Team" },
      default: !!account.current, placement: "accounts", immediate: true,
    }]
  }
  async function apply(credential, key, fetcher) {
    ensureLoaded()
    const at = now()
    const previous = accounts.get(key)
    const restored = previous?.restored === true
    // 宿主重启后、还没调用过 options()（= 还没声明 team_mode）时，readOption() 的
    // false 只是「未声明 ⇒ 缺省 false」，不是用户意图；这段时间只复用磁盘状态，
    // 绝不下发切换。
    if (restored && !hostDeclared) {
      // 身份读数走共享缓存：不刷新未知信息，TTL 内这里零请求。
      const snapshot = await readIdentity(credential, { now: at, fetcher })
      if (!snapshot) return false
      const teams = snapshot.teams ? joined(snapshot.teams) : previous.teams
      const current = snapshot.currentTeamId ?? previous.current
      const target = teamTarget(teams, current, previous.target)
      const changed = previous.current !== current
      remember(key, { teams, current, target, optionOn: !!current, syncedAt: at, restored: true })
      return changed
    }

    // 每条 sync 读一次身份，但读的是共享三态缓存（`src/identity.mjs`）：
    // 宿主每次拉模型都会调 sync()，它不再有自己的定时器 —— 身份还在 TTL 内
    // 就零请求，过期了才真的联网。只有「用户拨了开关」才必须现查。
    const optionNow = previous ? readOption() === true : undefined
    const toggled = !!previous && previous.optionOn !== optionNow
    const snapshot = await readIdentity(credential, { now: at, fetcher, force: toggled })
    if (!snapshot) {
      // 读不出可信身份：保留已知成员状态，不下发切换。
      if (previous) previous.restored = false
      return false
    }
    const teams = snapshot.teams ? joined(snapshot.teams) : previous?.teams ?? []
    const current = snapshot.currentTeamId ?? previous?.current ?? ""
    const target = teamTarget(teams, current, previous?.target)

    // ⚠ 第一次观察只记录、绝不下发切换。
    // 宿主是「先声明开关、再重拉模型」的顺序，而 `options()` 在第一次 sync 之前是空的：
    // 此刻向宿主读这个键，拿到的只会是「未声明 ⇒ 缺省 false」。
    // 拿它当用户意图，就会把本来在团队里的账号静默切到个人（实测调用序：
    // GET identity → POST current-team {} → GET identity）。
    // 首次只把「开关 = 服务端当前身份」记下来，和 `options()` 里 default 的定义保持一致；
    // 之后只有在宿主读数与上次记录不同（= 用户真的拨了开关）时才写服务端。
    if (!previous) {
      remember(key, {
        teams, current, target, optionOn: !!current, syncedAt: at,
        ...(!hostDeclared ? { restored: true } : {}),
      })
      return false
    }

    previous.restored = false
    const changed = previous.current !== current
    if (!teams.length) {
      // 退出团队 / 成员失效：开关消失，也不 POST。
      remember(key, { teams, current, target, optionOn: !!current, syncedAt: at })
      return changed
    }
    if (!toggled) {
      // 开关没动：只刷新基线（服务端可能被官方客户端改过），不发任何写请求。
      remember(key, { teams, current, target, optionOn: optionNow, syncedAt: at })
      return changed
    }
    // 查询期间用户可能已经拨回来了，按最新读数下发。
    const optionLatest = readOption() === true
    const desired = optionLatest ? target : ""
    if (current === desired) {
      remember(key, { teams, current, target, optionOn: optionLatest, syncedAt: at })
      return changed
    }
    await setCurrentTeam(credential.session, desired, fetcher)
    // 切换后必须现查校验：缓存里还是切换前的结论，命中它就会误报「未生效」。
    const verified = await readIdentity(credential, { now: at, fetcher, force: true })
    // 失败时不落 optionOn：宿主读数仍是新值，下一次 sync 会重试。
    if (!verified || verified.currentTeamId !== desired) {
      invalidateIdentity(credential)
      throw new Error("积分账户切换未生效，请重试")
    }
    remember(key, {
      teams: verified.teams ? joined(verified.teams) : teams,
      current: desired, target, optionOn: optionLatest, syncedAt: at,
    })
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
