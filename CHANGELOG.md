# 更新记录

> 每个版本一节，**一条一行**，说用户能感知的变化。
> 格式与发布流程见 [magpie-plugin-scaffold](https://github.com/Johorion/magpie-plugin-scaffold) 的 [UPDATING.md](https://github.com/Johorion/magpie-plugin-scaffold/blob/main/UPDATING.md)。

## 0.5.8-fork.12 — 2026-12-22

**发布：npm 包名改为 `@feise/magpie-loomy-auth`，并接入 GitHub Actions 自动发布**

- npm 包名改为 `@feise/magpie-loomy-auth`，避开上游 `@johorion/magpie-loomy-auth` 撞名。
- 推 `v*` tag 后由 GitHub Actions 自动测试、建 Release 并发布 npm；支持 npm Trusted Publishing（OIDC），预发布版本显式使用 `latest` tag。
- 仓库自带 `scripts/check.mjs`，CI 不再依赖外部脚手架仓库。
- `package.json` 的 `repository`、`homepage`、`bugs` 指向 `wengchengjian/magpie-loomy-auth`。

## 0.5.8-fork.11 — 2026-12-22

**发布：整理 GitHub 直装入口，方便他人安装本 fork**

- README 的安装命令改为 `magpie plugin add github:xiaobaozheng/magpie-loomy-auth`，并注明 npm 上的 `@johorion/magpie-loomy-auth` 是上游版。
- `package.json` 的 `repository`、`homepage`、`bugs` 均指向 `xiaobaozheng/magpie-loomy-auth`。
- 本版只调整安装入口与元数据，插件行为不变。

## 0.5.8-fork.10 — 2026-12-22

**优化：额度 / 身份 / 团队状态跨重启持久化，并收紧 500 分及以下档位**

- 额度缓存、`personalIdentity`（12 小时）、`teamMode`（10 分钟）按账号指纹写入 `cache.json`；宿主重启后仍在 TTL 内直接复用，消除重启后的 identity + balance + records 冷读风暴。
- 磁盘只存指纹、时间戳和读数（含额度窗口文案与团队 ID），不存 session / token / 手机号；保留原始 `at`/`until`/`syncedAt`，TTL 与北京业务日校验不变，`clearUsageCache()` / 确认切换团队时同步清除对应磁盘条目。
- 档位边界由 1000/100 调整为 **1000/500**（时间不变）：剩余 >1000 展示 30 分钟 / 闸 10 分钟；500 < 剩余 ≤ 1000 展示 5 分钟 / 闸 5 分钟；≤500 展示 60 秒 / 每次聊天前现查。

## 0.5.8-fork.9 — 2026-12-22

**优化：给积分查询加统一出站限速，削平冷启动与翻页突发**

- 同一账号的查询串行 + 900ms 最小间隔 + 0~300ms 抖动，再加 20 次/分钟、burst 8 的令牌桶；冷启动一簇 7~9 个 GET 一次放完，超出排队而不是连发。
- 只作用于积分查询通道；聊天与登录 / 短信 / 微信扫码不受影响；单测注入的 stub fetcher 不排队。
- 支持 `LOOMY_QUERY_PACING=0` 关闭，及 GAP / JITTER / PER_MIN / BURST 覆盖；空串按默认值回退，不会误关限速或卡成 1 次/分钟。
- 请求日志改为在真正出站前记账（排队等待不再算作已发送），网络失败仍计入。
- 限速器自身的异常不再包装成「网络异常」，避免掩盖编程错误。

## 0.5.8-fork.8 — 2026-12-22

**优化：把一次性奖励改成手动开关，并进一步压降查询请求**

- 新增 `自动领取一次性奖励` 开关（默认关）：关闭时新手任务 / 邀请码 / 激活相关的 GET 全部不发出，aside 展示也不拉取；需要领请到 Loomy 客户端手动操作。
- 开关打开后按账号节流：可领项 8 小时一轮，确认没有可领项则打标记 7 天一轮，失败 30 分钟后重试；失败逐项写入日志并提示手动领取。
- 邀请激活终态缓存：确认 `activated: true` 后 7 天内不再查 `/points/activation`。
- 新手任务 aside 缓存对齐领取节奏：成功 8 小时、任务已领完 7 天、失败仍 5 分钟重试。
- 删除内置的两枚社区兜底邀请码：默认只绑 `invites.json` 里自己攒到的码，避免拿本号去绑别人的码；需要固定码用 `LOOMY_INVITE_CODE` 显式指定。
- 额度展示与聊天闸继续分档，并修正 `activatedAt` 时间戳被当成「未激活」的终态缓存 bug；`锁住永久积分` 打开时额度闸再收紧到最多 60 秒，兑现「绝不扣永久积分」。

## 0.5.8-fork.7 — 2026-12-21

**优化：把发往 Loomy 的积分查询请求压下来**

- 额度展示缓存按今日剩余自适应：剩余 >1000 分时 10 分钟查一次，临近耗尽仍 60 秒；聊天前的额度闸固定 60 秒，不放松耗尽判定。
- `readUsage` 增加同 session 在途去重：宿主轮询与聊天请求同时命中过期缓存时只打一套端点。
- `teamMode.sync` 增加 10 分钟同步窗口：开关没拨动时，宿主每次拉模型不再白打一次 `/user/identity`；拨动开关立即联网。
- 一次性奖励的节流时间落盘到 `rewards.json`（只存账号指纹 + 时间戳 + 成败，不存 session），宿主重启不再重放领取请求；失败退避 30 分钟。
- 新手任务窗口为 `null`（已全部领完）时按 6 小时终态缓存；失败仍只缓存 5 分钟。

## 0.5.8-fork.6 — 2026-12-21

**修复：读取开关说明时触发递归栈溢出**

- `auth.options` getter 不再直接调用 `magpie.option`（宿主会经 `optionValue → optionValues → optionsOf` 再读选项，形成无限递归）；用重入标记只取最外层真实开关值，消除 `provider.models: Maximum call stack size exceeded`。
- 新增回归测试：模拟宿主 `optionValue → optionsOf → options` 调用链。

## 0.5.8-fork.5 — 2026-12-21

**改进：积分查询次数直接显示在开关和账号卡片上**

- `积分查询日志` 开关下方直接显示 `今日 N 次 · 本小时 M 次 · 累计 T 次`（关闭时显示 `已关闭 · 今日已记录 N 次 · 累计 T 次`），Magpie 重新拉取 provider 列表时刷新。
- 卡片上的 `积分查询请求` 改为纯文本行（`used: null`），不再画成 0% 额度环，直接显示今日/本小时/累计次数；仍是 `aside: true`，不参与路由。
- stats 文件中的按天/按小时/按类型计数会校验为有限数字，手工改坏时不会出现字符串拼接。

## 0.5.8-fork.4 — 2026-12-21

**新增：积分查询请求的今日/本小时统计与日志开关**

- 卡片新增只读 `积分查询请求` 窗口，显示北京时间今日和本小时实际发往 Loomy 的积分查询次数；`aside: true`，不参与账号路由。
- 账号设置新增 `积分查询日志` 开关（默认开），关闭后停止写 JSONL/stats 并隐藏统计窗口，重新开启会恢复历史累计。
- stats 文件新增 `byHour`，JSONL 每条增加 `hour` / `hourTotal`；日志消息同步显示本小时次数。
- 统计完全在本地聚合，不新增任何 Loomy 请求；判据：`node --test tests/usage-request-log.test.mjs tests/mount.test.mjs`。

## 0.5.7 — 2026-12-15

**修复：会话被误判过期 / 上游偶发繁忙即冻号 / 多 Agent 突发撞限流**

- 会话不再写死 14 天：实测 2026-11-16 的 session 到 2026-12-15 仍可用，本地期限改为 365 天，真正过期以接口 401 为准 —— 不再出现「服务端还活着、magpie 却标『需要重新登录』」。
- 新增第 4 种登录方式「读取本机 Loomy 客户端登录态（自动续期）」：从官方客户端 Local Storage 取回仍有效的 session；chat 遇 401、usage / 模型目录拉取失败时，自动从客户端找回有效 session 并写回本账号，无需手动重登。
- 每账号令牌桶限流（默认 20 次/分钟、突发 4；`LOOMY_RATE_PER_MIN` / `LOOMY_RATE_BURST` 可调），超出排队 —— 削掉 magpie 多 Agent / 工具调用的短时突发，不再直接撞上游令牌桶。
- 过载型 429/503（「模型服务当前繁忙」）先等 3~5 秒重试一次，仍失败只冻结 8 秒，而不是按配额限流冻 90 秒。
- 卡片并发 `maxConcurrency` 4 → 2。
- 新增 `tests/rate-budget.test.mjs`。
- 判据：`node --test tests/*.test.mjs` 227 全绿。

## 0.5.3 — 2026-12-11

**修复：429 被限流后账号被按到「次日重置」，导致 8 个号越用越少（实为其中几个排在队尾）**

- 现象：上游回 429「模型服务当前繁忙」后，被限流的账号显示「9 小时 29 分钟后重置」——不是 ~20 分钟，而是被压到次日 0 点，看着像 8 个号掉到 5 个。
- 根因：`chatFetch` 撞 429/503 时只设了内部冷却，把上游 429 **原样**交给 magpie，没在响应上写标准 `Retry-After`；上游给的是自定义头 `guard-retry-after-ms`（约 20 分钟），magpie 认的是 `Retry-After`，拿不到就按默认「到重置」罚一天。
- 修法：新增 `hostRetryAfterSeconds(response)`（优先 `guard-retry-after-ms`，其次 `Retry-After`，兜底 120s）；429/503 响应统一写回 `Retry-After` 头；内部冷却也改用同一来源；冷却短路的 429 也带 `Retry-After`。
- 效果：被限流的号约 20 分钟自动回池，不再被按到半夜，池子不会「越用越少」。
- 判据：`node --test tests/retry-after.test.mjs`（7 条全绿）。

## 0.5.2 — 2026-12-11

**仅元数据更新：npm 包描述补上「微信扫码登录 / 锁住永久积分」（功能与 0.5.1 完全一致）**

- 0.5.1 是先发布、描述后改的，导致 npm 页面简介仍写着「短信或粘贴」。本版重发一次，让 npm 的 description 与仓库/站点一致。
- 代码零改动；`node --test` 仍 218 全绿。

## 0.5.1 — 2026-12-11

**修复：微信扫码登录的二维码页用了容器 127.0.0.1，NAS 部署时你的浏览器打不开**

- 问题：插件跑在 NAS 容器里，扫码登录起的是容器内 `127.0.0.1:随机端口` 的二维码页；你在自己电脑点开，`127.0.0.1` 指向你电脑、连不到容器 → 页面打不开。
- 修法：容器里（检测到 `MAGPIE_PUBLIC_URL`）改为绑定 **`0.0.0.0:4399`**（docker 已发布 4390-4399），二维码页地址拼成 **NAS 局域网地址** `http://<MAGPIE_PUBLIC_URL 主机名>:4399/wechat/qr`（如 `http://192.168.5.14:4399/wechat/qr`），同网段电脑可直接打开。
- 端口可用环境变量 `LOOMY_WX_LOGIN_PORT` 覆盖（默认 4399）；本地桌面（无 `MAGPIE_PUBLIC_URL`）仍走 `127.0.0.1` 随机端口并自动开浏览器。
- 实测：NAS 容器内 `0.0.0.0:4399` 绑定成功，宿主 `curl http://192.168.5.14:4399/` 返回 200。

## 0.5.0 — 2026-12-11

**新增「微信扫码登录」——第三条登录方式**

- 走讯飞公开的微信开放平台 AppID（`wx18d60be432287cf8`）的 `qrconnect` 流程，纯 HTTP：取授权页 uuid → 拉二维码 → 长轮询拿 `wx_code` → 走 `thirdAccount/bind/*` 签名四步换 session，绕开那个 404 回调页。
- 插件起一个 `127.0.0.1:随机端口` 的本地二维码页（内联二维码 + 轮询 + 首次绑手机号表单），并自动打开系统浏览器；返回 `opened:true` 防宿主重复打开。
- 复用现有 HMAC-SHA1 签名（`signedPost`），没有新增签名逻辑。
- 登录方式从 2 条变 3 条：**微信扫码 / 短信 / 粘贴 session**。
- 判据：`node --test` 218 全绿（新增 `tests/wechat.test.mjs`：uuid 解析 / 轮询状态机 / 二维码 data URL / 本地二维码页冒烟）。

## 0.4.0 — 2026-12-11

**新增「锁住永久积分」开关 + 修复粘贴登录 prompt.type 被写成密钥的严重 bug**

### 1. 锁住永久积分（插件设置里的开关，默认关）

- 背景：Loomy 今日 5000 用完后，上游**静默继续扣永久积分且不报错**（"耗尽" 是静默降级，不是错误）。magpie 只把永久池当 `aside`，通常是最后一档才用，但真到「只剩永久积分的号」时仍会烧。
- 开启后：`chatFetch` 的本地闸改成**只看今日赠送额度**（新增 `dailyExhausted`），今日见底直接回 429「已锁定永久积分…本次未消耗永久积分」，不撞上游 → **永久积分一分不烧**。永久积分 > 0 但今日为 0 的号，锁定期间等同不可用（用户语义：没有临时额度就是没有可用账号）。
- 读不到今日额度（上限未知的 aside 窗口）时**放行**（保守，不挡好号）。
- 选项只在真 magpie 里声明；测试用 `client:{}` 天然为空，不影响既有断言。

### 2. 修复：粘贴 session 登录的 prompt.type 被误写成一段密钥

- `index.mjs` 第二个登录方式（粘贴 session）的 `prompts[0].type` 本该是 `"text"`，却被写成一段密钥值 → magpie 认不出该输入项，粘贴 session 登录入口失效。
- 已改回 `"text"`；并在 `mount.test.mjs` 加断言：所有 auth 方法的 `prompt.type` 必须是 `text/number/select/confirm` 之一，防回归。

判据：`node --test` 204 全绿（含新增 `tests/lock.test.mjs` 6 条 + prompt.type 校验）。

## 0.3.1 — 2026-12-11

**恢复一次性奖励自动领取（新手任务 + 邀请码），改挂 usage 刷新，不再是签到**

- 0.3.0 删签到钩子时，把挂在签到里的「新手任务 / 邀请码」一次性领取也一起删了。这一版把它**单独**加回来，
  触发点换成 `auth.usage` 刷新（magpie 算额度 / 做路由一定会调），按账号 **12 小时**节流，后台 fire-and-forget。
- **仍然没有签到钩子**：卡片上不会出现签到入口，签到 outcome 也不存在了。
- 只在真 magpie 里跑（`client.auth.set` 存在时）；测试用 `client:{}` 天然不触发，不影响任何单测的请求次数断言。
- 对新号：登录后首次刷新额度即自动兑换邀请码（+5000）；新手任务在完成后最多 12 小时内自动领取。对已完成的老号：无写请求。

判据：`node --test` 198 全绿；真号实测 usage 返回 399ms（后台领取不拖慢），已完成号后台只发 2 个只读 GET（`onboarding/tasks`+`points/activation`）、0 写；`client:{}` 对照不触发领取。

## 0.3.0 — 2026-12-11

**删除签到钩子：Loomy 没有每日签到，卡上不再出现签到入口**

### 变更

- **删掉 `auth.checkin` 钩子**。magpie 据此判定 `checkin: false`，卡片上不再显示签到按钮，也不再每天调它。
- 原因（2026-12-11 十个真号实测）：Loomy 的每日 5000 额度由上游按北京 0 点**自动发放**，任何签到接口都不产出额度——
  零使用号也是 5000；主号 00:01 就扣 daily（插件 09:02 才跑）；被 `daily-check-in` 403 拒的号额度照样满；调它 Δ=0；账本无「每日 +5000」入账；
  `points/first-login` 只是**一次性注册奖励**端点，永远 `alreadyProcessed:true`。旧版报「今日额度已刷新」是**假成功**。
- 原挂在签到里的**新手任务 / 邀请码一次性领取**一并移除（用户已知悉：现有号早已领完，仅未来的新号不再自动领）。
- `src/invite-store.mjs` 码库模块与其测试保留，但当前没有钩子调用它。

### 判据

- `node --test` 198 全绿（含「八个钩子齐全」「登录只打 models + first-login 两条端点」）
- `node scripts/check-ua.mjs .` 0 失败 0 警告

## 0.2.1 — 2026-12-11

**删掉「假签到」：Loomy 没有每日签到这回事，钩子不再谎报「今日额度已刷新」**

### 1. 为什么删

十个真号实测（2026-12-11）：

- 今天零使用、零流水的 8 个号，`dailyBalance` 全是 **5000** —— 没签到就已经满额；
- `主号` 在 **00:01** 就在扣 daily（本插件 09:02 才跑签到）；
- 真签到端点 `/api/workspace/points/daily-check-in` 对 3 个号直接 **403 FREE_REWARD_REJECTED**，可这 3 个号额度照样 5000；
- 对 10 个号调 `daily-check-in`，余额 **Δ=0**；积分流水账本里从无「每日 +5000」入账。

**结论**：Loomy 的每日 5000 额度是**上游按北京 0 点自动发放**的，不经过任何签到接口。旧版本
在签到里调 `points/first-login`（那是一次性注册奖励端点，永远返回 `alreadyProcessed: true`），
再报「今日额度已刷新（5000/5000）」—— 这是**假成功**，额度一分没动。

### 2. 改成了什么

- **签到钩子不再调 first-login 假装刷新**。没有一次性奖励可领时，如实返回 `outcome: "inactive"`，
  文案「Loomy 每日 5000 额度由上游自动发放，无需签到」。
- **保留钩子里真会发积分的两件事**：领新手任务（一次性 ~10,000）、兑换邀请码（一次性 +5,000）。
  真领到了才报 `outcome: "claimed"` 并给 `credit`，否则不编造。
- **注册奖励仍在登录时发**（`points/first-login` 一次性 +5000，只发一次），不受影响。
- 额度上限本身由 usage 从积分流水推导，不再依赖签到这一步。

判据：`node --test` 198 全绿；`node scripts/check-ua.mjs .` 0 失败 0 警告。

## 0.2.0 — 2026-12-10

**对齐桌面客户端 2.0.0（图标 / 请求头 / 客户端版本）+ 出站节奏与 429 冷却**

### 1. 换成桌面客户端的真图标

上一版图标取自官网（黑发白 T 那张，圆形徽标）。这一版从安装包本体抠：
`D:\AI\Loomy\Loomy.exe` 的 PE 资源树 `RT_ICON` 有 7 帧（16/24/32/48/64/128/256），
取 256×256 那帧（棕发白卫衣、画面更满）。官网 favicon 是圆形徽标，画进 magpie 的
圆角方框里四角会留空 —— 客户端内置的才是应用图标。

同时更新 `assets/icon.png`、`src/icon.mjs`、`package.json.magpie.icon` 三处。

### 2. 客户端版本 0.9.39 → 2.0.0

逆向 `resources/loomy-release.json` 与 `loomy-build.json`：桌面版现在报的是
**2.0.0**（build `38a6555…`，2026-12-02）。插件的 `loomy-version` 与
`CLIENT_VERSION` 都还是 0.9.39，等于一直自称一个两个月前的旧客户端。

### 3. 补上 `X-Loomy-Client`

逆向 `src/adapters/models/client-identity.js`：桌面版每个请求都带
`X-Loomy-Client: loomy-desktop/<app.getVersion()>`，是 Core 请求指纹的一部分
（`loomy-core docs/2026-11-27-desktop-client-fingerprint.md` §3）。
插件此前一个都没有 —— 上游看到的是「不带客户端名字的请求」。

### 4. 出站节奏 + 429 冷却（新增 `src/pacing.mjs`）

**头不是变量，时序才是。** 逐档加头测过：只有 UA / +traceparent / +trace 全套 /
+X-Loomy-Client / 全套+Device-ID，五档**全部 429** —— 换头改不了任何东西。

四轮压测才压出干净结论（每轮都比上一轮少一个干扰变量）：

```
① 多账号混测        → 非单调（200ms 全过、400/600/800 全挂）
                      账号权限不同（3 个新号只有 spark-x2.6-low），方差盖过间隔
② 按间隔聚合 3×4    → 0ms 8% / 1000ms 67% / 1500ms 50%
                      连打累积冷却，前组污染后组
③ 单账号 + 洗脱 60s → 600ms 8/8、1500ms 第 1 次就挂
                      洗脱不够（撞 429 后实测要 83 秒恢复）
④ 单账号 + 洗脱 100s + net 重试 + 12 连发   ← 结论在这
```

| 间隔 | 结果 | 429 |
|---|---|---|
| 600ms | 4/10 | 4 |
| 700ms | 11/12 | 1 |
| 750ms | 10/10 | 0 |
| 800ms | 8/12 | 3 |
| **900ms** | 5/5 · 9/10 · 12/12 · 11/12 | **0（累计 39 次请求 0 个 429）** |
| 1050ms | 10/10 | 0 |
| 1200ms | 5/5 | 0 |

**900ms 是观测到的第一个「多轮 0×429」的档位。** 800ms 反而撞 3 个 ——
上游按**令牌桶**补桶，不是固定最低速率，所以「某档刚好过」不代表能继续压低。

实现：

- 同一账号串行，最小间隔 **900ms** + 0~300ms 抖动（固定间隔本身就是机器指纹）；
- 撞 429/503 冻结该账号 **90 秒**（实测 83 秒才恢复；Loomy 不带 `Retry-After`），
  期间直接回 429 + `code: rate_limited`，不再打上游；
- 原样返回 Response，不读 body、不转格式 —— 流式首块不会丢。

### 4.1 两个不是 429 的失败形态（别混为一谈）

压测里还撞到两种，性质完全不同，插件现在的处理是对的：

- **503 `no_provider_error`** —— 上游可调度实例为 0（容量）。跟限流无关，
  同一时刻有的号 200、有的号 503，是账号被钉在不同的上游实例上。
- **net / 连接超时** —— 本机链路抖动。压测时自动重试，不计入 429 统计。

### 5. 隐藏模型：查清了，确实没有

用 10 个真实账号逐一拉 `GET /api/v1/models`：

```
7 个账号 → 12 条：spark-x2.6 / deepseek-v4.1-flash-1017 / Hy4-Flash /
                 GLM-5.3-Flash / qwen3.8-flash / auto
                 + 3 条 image（seedream-5.5 / Hy-Image-3.5 / seedream-5-lite）
                 + 3 条 video（seedance-2-0-fast / 2-0 / 2-5）
3 个账号 → 2 条：只有 spark-x2.6-low / spark-x2.6-4b（小号权限）
```

**没有按账号藏起来的对话模型。** 差异只是「新号只有小模型」。

视频模型（seedance-*）实测 429「模型服务当前繁忙」，不是「未开放」——
上游标了 `type: chat` 但 `output_modalities` 只有 `["video"]`，
插件按 output_modalities 过滤掉是对的（选中必然失败）。

`node --test` 198 通过 0 失败；`check-ua` 0 违规。

## 0.1.40 — 2026-12-04

修 issue #31：今日池零消耗时上限永远推不出来，额度行没有 `resetsAt`、不进临期表。

- **`resetsAt` 改为无条件给**（`src/pure.mjs` 的 `windowsOf`）：重置时刻是北京次日 00:05，
  与「上限知不知道」无关。以前只在 `quota.cycleDate` 存在时才给，而上限推不出来时它是
  `undefined`，于是三条分支里有两条整行没有 `resetsAt` —— 临期页把它归进「无到期」。
- **首页零消耗提前收尾**（`src/api.mjs` 的 `fetchDailyLedger`）：收尾判据要求「见过今天的
  daily 行 + 见过更早的」，可今天没用过的号永远等不到今天的行，判据永不成立 → 翻满 6 页
  → `partial` → 上限未知。现在首页里最新一条 daily 扣分早于本业务日 ⇒ `consumed=0`。
- **标记 `emptyDay` / `derived-empty`**（`src/api.mjs` / `src/pure.mjs` / `src/usage.mjs`）：
  这个上限靠的是「首页快照」，所以**不写回凭据**（`quotaToRemember` 跳过）。推低了只影响
  一次读数（而且方向保守：用实时 `pools.daily` 算，号显得更空而不是更满），不会固化一整天。
- 顺带：零消耗的号从「翻满 6 页」变成「1 页」，少 5 次请求。

真机验证（三个今日未使用的号）：`limit=5000`、`used=0`、`resetsAt=2026-12-04T16:05:00Z`
全部出现，修复前这三项都没有。

## 0.1.39 — 2026-12-04

- **签到不再静默失败**：上游 2026-12-04 起对发积分的端点加了极验人机验证
  （`rewardProtection.rewardVerification` / `FREE_REWARD_VERIFICATION_REQUIRED`）。
  以前插件会把它当普通响应吃掉，返回「已刷新」但实际没发额度；现在识别出来并
  映射成契约里的 `captcha`，提示到官方客户端完成一次签到。
- 不绕过验证：`pass_token` 是极验私钥签的、`verificationId` 一次性，
  伪造不了；能做到的只有打码平台/人工，收益（每天几分）不抵账号风险。

## 0.1.38 — 2026-12-03

跟随 Loomy 2.0.0（2026-12-03 发布）的目录变化：

- **视频模型不再混进对话目录**：上游把 `seedance-*` 的 `type` 标成了 `chat`，但输出模态只有
  `["video"]`，实测一律 `404 该模型暂未开放`。改为按 `capabilities.output_modalities` 判断
  （`type` 是上游自己标错过的字段）。
- **已下架模型不再被补回菜单**：上游删掉 MiniMax-M3 / Kimi-k2.6 / qwen-3.8-max / mimo-v2.5 /
  spark-x 时不报错 —— 请求这些 id 仍 200，但 `model` 被静默换成 `spark-x2.6`。活目录拉成功时
  只补 `auto` 一条，其余以上游当轮下发为准。
- **dated 判定改成清单**：上游把 DeepSeek 的 dated id 从 `deepseek-v4-flash-1017` 换成了
  `deepseek-v4.1-flash-1017`，死认旧 id 会误判成「只有裸名」而藏掉固定版入口。
- 静态兜底表按当前上游实况重写（新增 `Hy4-Flash`，移除 5 个已下架模型与 3 个视频模型）。

## 0.1.37 — 2026-12-01

- 粘贴 session 的登录补上 OAuth 回调（宿主不再报 `sign-in gave nothing to finish it with`）—— 感谢 @zqr10159 的 #23。
- 发图时用途头改发 `kb.vision`（官方客户端识图走的就是它），纯文本请求仍 `chat.message`（#22）。
- 上游 2026-12-01 移除了 dated `deepseek-v4-flash-1017`：规则改为「两条都在时优先 dated，只剩裸名就展示裸名」，不再从静态表补回已被移除的 id（#25）。

## 0.1.36 — 2026-11-23

**并入「脱离客户端」这条线的能力：安全加固 + 提示词剥离 + 会话亲和**

- 登录只剩两条**纯网络**路径（短信 / 粘贴 session）：删除 `src/desktop.mjs`，不再读本机其它应用的文件，也不再扫本机登录态做邀请候选。
- 新增 `src/hardening.mjs`：凭据脱敏（session / Bearer / JWT / 手机号）、上游主机白名单（`loomyad.xunfei.cn` / `account.xfinfr.com`，仅 https 且拒绝重定向）。
- 新增 `src/prompt.mjs`：本插件不注入任何 system；若请求里出现官方那整段灵魂提示词，发送前剥掉（快路径只多一次子串查找）。
- 新增 `src/invite-store.mjs`：自动邀请改用插件自己的码库（只存邀请码 + 状态 + 归属指纹，不存 session），并内置兜底码；`LOOMY_INVITE_CODE` 可覆盖。
- 追踪头补上官方 opencode 路径必带的 `x-session-affinity`（会话稳定，影响后端粘滞与前缀缓存）。
- `docs/internals.md` 增补：Loomy 客户端内核是 opencode 1.14.22（抓包取证）、两条聊天路径的头差异、以及「慢在首字排队、不在吐字」的实测口径更正。

## 0.1.35 — 2026-11-23

- 首次读取到团队身份时只记录、不再下发切换：此前宿主还没声明这个开关时读到的「关」会被当成用户意图，把本来在团队里的账号静默切到个人。

## 0.1.34 — 2026-11-23

- 切回个人时明确更新账号身份徽标，避免保留此前的团队名称。

## 0.1.33 — 2026-11-23

- 将个人 / 团队选择移到账号卡片内，与账号信息显示在一起。

## 0.1.32 — 2026-11-23

- 积分账户直接选择「个人 / 团队」，在支持即时选项的 Magpie 中点选即切换并刷新额度，无须保存。
- 按已加入团队的成员资格显示选项，个人模式仍可切回团队；未加入团队不显示设置。移除恢复文件依赖。

## 0.1.31 — 2026-11-23

- 增加供应商卡顶部的个人与团队身份选择，切到哪个身份就显示哪个钱包，无需重新登录。
- 在开关触发的目录刷新入口切换服务端身份并验证结果，额度查询始终只读；按稳定账号分别保存恢复目标，不复制登录令牌，重启后仍可恢复。
- 在切换成功后清除旧额度缓存；切换失败不报成功，网络中断也保留原团队用于重试和恢复。

## 0.1.30 — 2026-11-23

- 显示 Loomy 当前团队名称、团队共享剩余积分和当前成员每日剩余 / 上限；未选团队时保留个人钱包显示。
- 按团队共享池和成员每日额度判断耗尽，不再用个人钱包误拦团队请求，也不把每日限额重置误报为团队充值。
- 保持团队额度查询只读、按账号缓存；缺字段 / 团队切换中的读数报未知或错误，跨业务日不沿用昨日已耗尽的缓存。

## 0.1.29 — 2026-11-20

**跟上 2026-11-20 的上游变化：Spark-X2.6 不再免费；补齐「转云端 agent」的排障判据**

- `Spark-X2.6` 从「限时免费 x0.0」变成 **x2.5 收费**，并且成了上游默认模型
  （`is_default_model` / `is_default_small_model`）。静态兜底表原本把它标成
  `free: true`，会让 magpie 的 Free-first 路由把它当零成本优先派发 —— 用户以为免费却在烧积分。
  现在只有 `spark-x` 还是 `x0.0`。
- 目录里不再列出 `spark-x` / `MiniMax-M3` / `Kimi-k2.6` / `qwen-3.8-max` / `mimo-v2.5`，
  但它们**仍可调用**（同一天逐个实测 200），静态表继续保留，只在兜底时出现。
- 文档补了这次「转云端 agent」的实测结论（`docs/internals.md`「2026-11-20 上游变化」+
  `AGENTS.md` 坑表第 20 条）：**没有新客户端**（`latest.yml` 仍 0.9.39）、**没有新端点**
  （`/api/v1/agent/*` 全 404）；随机 503 的 body 是
  `{"error":{"type":"no_provider_error","metadata":{"provider_name":"venus"}}}`，
  是上游可调度实例为 0，不是鉴权；工具调用照常可用（`finish_reason: tool_calls`），
  基础模型也没有 Loomy 人设（它自称讯飞星火），所以没有官方提示词需要剥离。

## 0.1.28 — 2026-11-18

**聊天请求补齐官方客户端的追踪头（挂起 / 首字极慢 / 504 延迟未开始）**

- 逆向官方客户端 0.9.39（`app.asar` 的 `electron/utils/request-headers.js` 与 `electron/llm/llm-completion.js`）：`/chat/completions` **必带** `traceparent`，官方源码注释原文是「缺 traceparent 时会挂死直到超时」
- 现在按官方取值补齐 `traceparent` / `ChatId` / `MsgId` / `TurnId` / `InvokeOrigin` / `X-Loomy-Request-Purpose` / `loomy-version`；`ChatId` 由 magpie 会话 id 派生，同一会话跨轮稳定
- 本插件自己造的 `x-loomy-session` 不再发往上游（官方客户端没有这个头），只用来推导 `ChatId`
- ⚠ 这是**协议对齐**，不会让上游拥塞变快：2026-11-18 同时段实测 `deepseek-v4-flash-1017` 首字 12~144 秒（历史中位数 4~5 秒），而 GLM-5.3-Flash 26 秒、MiniMax-M3 15 秒 —— 503「该模型服务暂时不可用」的直接来源仍是 Loomy 侧 1017 后端容量

## 0.1.27 — 2026-11-15

**今日额度恢复成「N / M 积分」；DeepSeek 菜单只留固定快照**

- **DeepSeek 只给 dated 的 `deepseek-v4-flash-1017`**：静态兜底表与实时目录都不再提供未固定的裸名 `DeepSeek-V4.1-Flash` —— 裸名不写快照日期，不能用来承诺固定版本；现在菜单里的 DeepSeek 只请求 dated 1017，不再把未固定裸名当作 1017 选项
- **流水几千条的长账也能推出今日上限**：翻流水改成每页 50 条（100 条时上游回的是一份不含当天记录的旧快照，插件永远看不到今天的扣分），并且翻到「早于本业务日的 daily 扣分」就提前收尾，不必翻完 80 多页；卡片与账号列表从「今日上限未知」回到可读的「N / M 积分」占比
- **提前收尾不误判**：只有「已看到本业务日的 daily 扣分」和「本页出现早于本业务日的 daily 扣分」同时成立才认定完整 —— credit 行、永久池、缺日期行、未来日期行都不参与停页判据，避免把昨天的旧快照当成「今日消耗 0」（上限被当成余额、金额归零，还会被写回一整天），也避免少算今天的花费
- **翻满 6 页仍拿不全就如实标 partial**：继续显示「今日上限未知」，不编一个数出来 —— 宁缺毋谎

## 0.1.26 — 2026-11-08

**带图请求不再整轮 400 失败**

- 实测 8 个对话模型 × 两种图片投递形态：`image_url` data URI 只要落到讯飞自研后端（spark / dashscope）就**整条 400**（`请求有误，请重试；若多次出现请更新应用版本` / `暂不支持该图片格式`），而 `<image_base64>` 文本标记在**全部 8 个模型**上都 200
- 预改写判据从「只有 deepseek 系」改为**只认实测吃不下的那一批**：minimax / qwen-3.8-max / qwen3.8-flash / kimi / spark- / auto（大小写不敏感，`group/` 前缀也算）；**deepseek 移出清单**（实测它接受 `image_url`，同图 `prompt_tokens` 219 对标记形态的 102，且把图文本化正是把 token 放大到撞爆上下文的原因），GLM 与 mimo 同样保留原生视觉
- **兜底**：模型名没命中判据、却仍因图片格式回 400 时，把同一个 body 转成标记形态**本地重发一次**（只一次，重发也失败就返回第二次的结果）；重发后的响应带排障头 `x-loomy-image-retry: 1`
- 重发判据**锚定上游错误信封的 `error.message` 开头**，并拒绝「body 里本来就含这句文案」（用户贴报错截图/日志时会出现这种回声）与「已经含 `<image_base64>`」两种情形 —— 否则一个无关的 400 就会把大请求重发一遍、白烧一次额度
- 超大请求上那条**通用** `请求有误，请重试` 400（请求体 > 200 万字符时）也接进 too-long 通道，改写成 magpie 认得的「上下文超出长度限制」，让 agent 压缩上下文而不是整轮失败
- 长对话里开了图片的那一轮不再因为后端漂移就整个失败，用户直接看到回答

## 0.1.25 — 2026-11-05

**图标换成 Loomy 官方 logo（插件卡片 + 供应商两处都换）**

- 来源：Loomy 官网 `https://loomy.xunfei.cn/` 的 `<link rel="icon" href="/icon.png" sizes="1024x1024">`，1024×1024 原图。
- 之前用的是讯飞开放平台的 `ex` 字标（`magpie.icon`）和客户端 `app.ico` 的 256 档（`src/icon.mjs`），两个都不是 Loomy 自己的形象。
- 按原图的薄荷绿 `#72E3AD` 把透明四角填成方形，加 28% 圆角（对齐 magpie `.pm-logo` 的 10/36），缩到 256（供应商）/ 128（卡片）。
- `index.mjs` 的 `auth.icon` 与 `package.json` 的 `magpie.icon` 现在指向同一张官方图。

## 0.1.24 — 2026-11-05

**图标提亮，深色主题下不再发黑**

讯飞官方 favicon 是 `(13,53,82)` 的深蓝，放在 magpie 深色主题的 `--pill` 灰底上几乎看不见（0.1.23 截图里只剩一个影子）。现在把深蓝提到 `#60a5fa`（同色相、提亮），裁掉透明边后等比撑满 96×96，其余不变。
## 0.1.23 — 2026-11-05

**卡片图标内嵌官方图；`magpie.summary` 补上（按语言的对象）**

- 图标原来是指向 `raw.githubusercontent.com` 的 URL，大陆网络下拉不到、卡片经常空着；
  现改官方 60×60 图等比放到 128×128 透明画布内嵌为 data URI（3.7 KB），不依赖网络。
- `magpie.summary` 新增 `{"zh": …, "en": …}`（151 B / 153 B，上限 300）。Johorion/magpie#394
  的 `ownSummary` 读 `map[string]string`，之前没有这个字段，卡片上没有任何一句话。


## 0.1.22 — 2026-11-04

**出站 UA 全部换成官方客户端 UA（同步脚手架 0.3.10 的坑表第 38 条）**

- 上游网关按 `<product>/<version>` 形态识别「第三方客户端」，命中即回
  `403 {"error_code":"TM.00000001","error_msg":"网络繁忙，请稍后重试"}`；而 magpie 给插件宿主
  的 UA 固定是 `magpie/<version>`，插件不显式覆盖就原样透传，同样命中
- 本仓库所有打上游的出站点改为显式带**官方客户端** UA；不再出现 `<包名>/<版本号>`、
  `node`、`Bun/…` 或截断的 Mozilla
- 新增 `scripts/check-ua.mjs`（`npm run check:ua`，0 = 合规）、`AGENTS.md` 坑表第 17 条、
  `CHECKLIST.md` 的 UA 勾选项

**错误出口对齐 ERROR-CODES.md（CI「供应商插件规定」判的两条 R2 / R8）**

- 本地额度闸那记 429 的 `code` 从自造的 `insufficient_points` 改成词表里的
  `rate_limited`（429 · 可退避 · 换号有救），错误体补 `status: 429`。词表外的码宿主不认识，
  等于既不退避也不换号
- 请求**没拿到响应**时不再一律 502：20 秒超时 → `504 upstream_timeout`，断连/拒连/DNS →
  `503 upstream_unavailable`。502 表示「上游给了明确的错误体（业务错误）」，落在这里
  宿主会既不退避也不换号，把一个「重试就好」的错误直接摔给用户
- 词表收敛到 `src/constants.mjs` 的 `ERROR_CODES`，新增 `tests/error-codes.test.mjs`
  锁住 R2 / R8 / R9（76 条测试全过）

## 0.1.21 — 2026-10-31

- **显示名迁移到 `magpie.name`**：`package.json` 的 `name` 改回 ASCII slug `magpie-plugin-loomy-auth`（bun 依赖键，避免 `plugin update` 报 `unrecognised dependency format`）；卡片标题由 `magpie.name: "讯飞 Loomy"` 提供（magpie 0.1.2404 的 `magpie.name` 修复）
- provider 名保持 `讯飞 Loomy`；`registry-entry.json` 的 `name` 同步，`package` 仍是 npm 包名
## 0.1.20 — 2026-10-31

- **卡片显示名改为「讯飞 Loomy」**：按新约定写成 `<中文> <English>`，英文部分照厂商官方写法 `Loomy`；provider 的 `name` 同步改，市场条目的 `name` 也同步。官方站点（https://loomy.xunfei.cn/）的标题与 description 只写「Loomy」，中文部分是厂商名「讯飞」，没有独立中文产品名
- **npm 包名仍是 `magpie-plugin-loomy-auth`**：`publish:npm` 在发布瞬间注入，仓库里的 `name` 只负责显示

## 0.1.19 — 2026-10-30

- **「内容太长了」不再整轮失败**：上游回 `400 内容太长了，请精简输入或开启新对话`，而 magpie 的 `tooLongRe` 中文只认 `上下文(长度)?(超|过长)` 与 `超(过|出)…上下文` —— 一个「上下文」都没有，于是被当普通错误冻结账号、组里其它成员一次没被问、整轮会话直接失败。现在在 `chatFetch` 里把这句话改写成 `上下文超出长度限制`，其余字段与状态码原样，magpie 据此判定「该压缩上下文」而不是失败
- **`npm test` 在 Node 24 上跑不起来**：`node --test tests/` 会把目录当模块路径解析 ⇒ `MODULE_NOT_FOUND`。改成 `node --test tests/*.test.mjs`（68 条全过）

## 0.1.18 — 2026-10-28

- **修正文档里的错误说法**：AGENTS 与 CHECKLIST 都写着「本仓库没有 .github/workflows ⇒ Release 手工建」，实际本仓库**有** `release.yml` —— 推 tag 后 workflow 自动建 Release。上一版发布时 `release.mjs` 打出「交给 release.yml」才暴露出来

## 0.1.17 — 2026-10-28

- **AGENTS 新增「零、magpie 升级时：只看稳定版」** —— magpie 有「更新渠道：每个版本 / 稳定版」，用户默认跑稳定版。两渠道实测差 **400 多个版本**（每版本 0.1.1763 / 稳定版 0.1.1327），但插件相关的契约字段**一条不差** ⇒ 追每版本几乎全是白跑。判断依据只有一条：**稳定版版本号变了**才需要重新同步

## 0.1.16 — 2026-10-28

- **新增 `AGENTS.md`** —— 给 AI 执行者的入口：按「你在哪一步」给阅读顺序，外加本仓库 15 条会静默出错的坑（症状 → 判据 → 出处）。核心那条就是本插件存在的理由：`usage` 不上报 `used` 会让**被用空的号以「满额」排队首**
- **新增 `CHECKLIST.md`** —— A 表 13 项代码交付前（含 usage 三态、签到 outcome 六值、热路径端点、刷新节流），B 表发版前七步
- [README](./README.md) —— 顶部加指路三行；发布是七步，`git push` 只是第 4 步
- [CHANGELOG](./CHANGELOG.md) 与 `publish-npm.mjs` 里的脚手架链接从旧名 `magpie-plugin-template` 改为 `magpie-plugin-scaffold`
- `package.json` 的 `files` 补上这两份，否则 npm 包里没有它们

## 0.1.15 — 2026-10-27

- **插件不再写 magpie 自己的缓存** —— 删掉 `src/self-register.mjs` 与 index 里的调用：`~/.cache/magpie/plugin-market.json` 属于 magpie，每次加载都去改它等于把 registry 条目盖掉
- **卡片标题与文案改由 registry 条目承担** —— 提交到 `magpie-community/plugins` 的条目是唯一受支持的做法
- 其余行为（登录、模型、积分、签到）**一行未动**，凭据形状不变，不用重新登录

## 0.1.14 — 2026-10-26

首次留档。0.1.5–0.1.13 是同一天的连续迭代，没有分开记 —— 下面这些是这个插件**现在**
给用户的东西：

- **两种积分池分开上报** —— 今日池参与路由，永久池只显示不参与；空号不会再以「满额」的姿态排在队首
- **签到一次做完三件事** —— 刷新今日额度、领 10,000 新手任务积分、兑换邀请码，全部幂等
- **免费模型按厂商口径判定** —— 不靠「倍率是 0」猜
- **邀请码只判断「这个号是否已被邀请过」** —— 不做多余判断
- **256px 图标** —— 卡片上不再是糊的
- **README 重写** —— 开头给数字、功能一条一行、安装放最后、参考源逐条列出
- **新增 `CHANGELOG.md`**，并让推 tag 自动生成 GitHub Release
- **仓库里的 `name` 改成 `Loomy`** —— 卡片标题就是包名（`plugins/package.json` 的依赖键由包内 `name` 决定），改这里才永久生效：`add` / `update` 不会再把它重置回 `magpie-plugin-loomy-auth`
- **新增 `publish-npm.mjs`** —— npm 上的包名仍是 `magpie-plugin-loomy-auth`（registry 不接受含大写的新包名）；发布改用 `npm run publish:npm`，别再裸跑 `npm publish`

## 更早

未留档 —— `git log --oneline` 是唯一的记录。
