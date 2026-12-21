// 新手任务（aside 展示）的进程内缓存。
//
// 它是一次性奖励、只做 aside 展示、不参与路由：
//   - 成功结果按 ONBOARDING_TTL_MS 缓存（60 分钟）；
//   - 窗口为 null（任务已全部领完）按 ONBOARDING_DONE_TTL_MS 缓存（6 小时）：
//     终态不会自己变回去，没必要每小时重查；
//   - 失败只按 ONBOARDING_FAIL_TTL_MS 缓存（5 分钟），并保留上一次成功值，
//     一次网络抖动不许让这一格消失一小时；
//   - 同一 session 的并发调用共享同一个 in-flight Promise，不重复打端点。

import { ONBOARDING_TTL_MS, ONBOARDING_DONE_TTL_MS, ONBOARDING_FAIL_TTL_MS } from "./constants.mjs"

export function createOnboardingCache({ fetchWindow, now = () => Date.now() } = {}) {
  const cache = new Map() // session -> { at, value, failed }
  const pending = new Map() // session -> Promise
  const versions = new Map() // session -> number（forget 后让在途请求不再回写）

  const forget = (session) => {
    cache.delete(session)
    pending.delete(session)
    versions.set(session, (versions.get(session) ?? 0) + 1)
  }

  const windowFor = (credential) => {
    const key = credential.session
    const hit = cache.get(key)
    const ttl = hit?.failed
      ? ONBOARDING_FAIL_TTL_MS
      : hit?.value === null ? ONBOARDING_DONE_TTL_MS : ONBOARDING_TTL_MS
    if (hit && now() - hit.at < ttl) return Promise.resolve(hit.value)
    const inflight = pending.get(key)
    if (inflight) return inflight

    const version = versions.get(key) ?? 0
    const run = Promise.resolve()
      .then(() => fetchWindow(credential))
      .then(
        (value) => {
          if ((versions.get(key) ?? 0) === version) {
            cache.set(key, { at: now(), value, failed: false })
          }
          return value
        },
        () => {
          // 失败：不抛错（一个加分项不许让整张卡片报错），保留上次成功值
          const value = cache.get(key)?.value ?? null
          if ((versions.get(key) ?? 0) === version) {
            cache.set(key, { at: now(), value, failed: true })
          }
          return value
        },
      )
      .finally(() => {
        if (pending.get(key) === run) pending.delete(key)
      })
    pending.set(key, run)
    return run
  }

  return { windowFor, forget }
}
