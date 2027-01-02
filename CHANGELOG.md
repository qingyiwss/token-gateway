## [1.23.0] - 2027-01-02

### Added / 新增

- 总览页活跃会话显示账号昵称与 token 消耗（050）：会话粘性记录新增累计 `tokens`（`promptTokens + completionTokens`）并在 `GET /admin/api/sessions` 返回；总览页「活跃会话」表的绑定账号列改为展示 `渠道 · 账号昵称/尾号`（悬停保留原始 ID），「请求 / 消耗」列在有 token 消耗时同步展示千分位 token 数（如 `· 12,450 tok`）。 · Overview active sessions show account nicknames and token spend (050): session affinity now accumulates `tokens` (`promptTokens + completionTokens`) and exposes it via `GET /admin/api/sessions`; the Overview active-sessions table displays `provider · nickname` (with the raw account ID on hover) and appends formatted token usage (e.g. `· 12,450 tok`) alongside requests and credits.

### Fixed / 修复

- 节流等待唤醒边界竞态：修复 `pool.js` 在判定最小间隔节流与计算 `wakeAt` 之间若时钟已越过 `resetAt`、`entry.wakeAt > nowMs` 过滤将有限唤醒退化为 `Infinity`，导致请求误睡满整个排队超时（默认 30 秒）后返回 429 的问题；改为按是否存在有限唤醒时刻判断，已过点即 1ms 后立即重试。 · Throttle wake-up boundary race: fixed a race in `pool.js` where clock advancement past `resetAt` between throttle detection and `wakeAt` calculation dropped the finite wake timestamp to `Infinity`, causing queued requests to sleep the entire queue timeout before returning 429; now any positive `wakeAt` is preserved and retries immediately after 1ms if already elapsed.

## [1.22.0] - 2027-01-02

### Changed / 变更

- 账号池「主号进度 + 活跃会话」重构（049）：渠道头部的旧大绿标签改为紧凑「默认主号 + 迷你进度条 + 步长数字」；账号行状态列移除过时的「排队」标签，主号改用简洁 `主号` 徽章 + 48px 迷你进度条，并复用 `/admin/api/sessions` 为承载活跃会话的账号展示可点击的 `N 活跃会话` 徽章（一键直达总览页会话表）。 · Modernized Accounts slot progress and live session badges (049): replaced legacy slot tags with a compact default-holder chip and 48px progress bar in channel headers; removed the obsolete "waiting" tag in account rows, switched active holders to a concise holder badge with inline progress bar, and surfaced clickable `N active sessions` badges jumping straight to the Overview sessions table.
- 精简并对齐站内规则说明（049）：规则抽屉从 ~180 行压缩为 4 块一屏速查（选号 4 步主链路、组合路由 3 条规则、6 行异常风控速查表、3 条关键提醒），全面对齐 4 渠道、044 会话粘性与错峰占槽、045 推理档位归一及 046 兜底排序现状；同步精简组合路由页与系统设置页的重复说明。 · Streamlined and updated in-app routing rules (049): condensed the rules drawer from ~180 lines into four scannable sections aligned with all 4 providers, 044 session stickiness/staggering, 045 effort normalization, and 046 fallback expiry ordering; trimmed duplicated copy on the Combos and Settings pages.

### Fixed / 修复

- 左侧导航栏按钮靠左对齐（049）：为 `.nav button` 显式补充 `justify-content: flex-start`，修复无计数角标的菜单项被全局按钮居中样式覆盖的问题，统一品牌标题、分组标签与导航项的左对齐基线。 · Left-aligned sidebar navigation items (049): added `justify-content: flex-start` to `.nav button` so items without count badges no longer inherit global button centering, aligning brand, group labels, and nav buttons on the same left axis.

## [1.21.0] - 2027-01-02

### Added / 新增

- Windows 托盘动态悬浮提示（048）：托盘图标悬停与右键菜单首行直接显示在线账号数与当前活跃会话数（复用每 5 秒 `/health` 探活，零新增请求，内置 63 字符安全截断）。 · Dynamic Windows tray tooltip (048): tray hover text and top status menu item now show live enabled/total accounts and active sessions by reusing the 5-second `/health` poll (zero extra requests, capped at 63 chars).
- 积分包 T-2 天到期企微提醒与总览告警横幅（048）：复用本地余额与商汤台账缓存（零新增上游探测），在每日台账/启动预热后将 48 小时内到期的启用账号汇总为单条企业微信提醒并按北京时间按日去重；管理台总览页顶部新增条件渲染的告警横幅，发现临期积分、需重登/受限账号或熔断渠道时置顶提示并一键跳转账号池。 · T-2 day credit-expiry WeCom alert and Overview alert banner (048): reuses cached buddy balances and raccoon ledgers (no extra upstream probes) to send one deduplicated daily WeCom summary for enabled accounts expiring within 48 hours; adds a conditional alert banner above Overview KPIs surfacing expiring points, relogin/restricted accounts, or tripped channels with a one-click jump to Accounts.
- 用量分组表「缓存命中」列（048）：按模型 / 渠道 / 租户 / 按天分组时直接展示 `cacheHitTokens / promptTokens` 命中率（0 分母显示 `—`）。 · Usage grouped table cache-hit column (048): displays `cacheHitTokens / promptTokens` hit rate across model, provider, tenant, and day groupings (`—` when zero).

## [1.20.0] - 2027-01-02

### Added / 新增

- 管理台全新浅色极简界面与总览首页（047）：样式独立拆分、侧边栏重组为「监控 / 资源 / 系统」三组 8 项（兼容旧 hash）；新增默认总览页展示 KPI 指标条、渠道健康状态与活跃会话粘性表，支持一键解绑指定会话（`GET /admin/api/sessions`、`DELETE /admin/api/sessions/:key`）；「添加账号」与「选号规则」收入右侧抽屉。 · Redesigned light admin console and Overview dashboard (047): extracted external stylesheet, reorganized sidebar into Monitoring / Resources / System (preserving legacy hash routes); added default Overview with KPI bar, channel health strip, and live sticky-session table with one-click unbind (`GET /admin/api/sessions`, `DELETE /admin/api/sessions/:key`); moved account onboarding and routing guide into slide-over drawers.
- Windows 本机托盘守护与开机自启脚本（046）：新增零依赖 WinForms 系统托盘与无窗口启动脚本，支持健康探测与异常自动拉起。 · Zero-dependency Windows tray launcher and auto-start scripts (046): added WinForms system tray monitor with health probing and automatic restart.

### Fixed / 修复

- Windows 原子写入加固（046）：统一封装带退避重试与残留 `.tmp` 清理的原子写入，消除 Windows 杀软/索引锁文件导致的 `EPERM`/`EBUSY` 写入失败。 · Hardened atomic file writes on Windows (046): unified atomic write helper with exponential backoff retries and `.tmp` cleanup to prevent `EPERM`/`EBUSY` failures under file locks.
- 流式完结误记 `499 client_aborted`（046）：上游已输出 `[DONE]` 后客户端提前关闭连接不再被记为异常中断。 · False `499 client_aborted` after stream completion (046): client disconnect after receiving `[DONE]` is now recorded as a normal completion.
- Combo 兜底通道按最快过期优先排序（046）：兜底成员按可用账号的最早积分到期时间排序，优先消耗临期额度。 · Combo fallback ordering by earliest expiry (046): fallback members now prefer channels with the soonest-expiring quota.

## [1.19.0] - 2027-01-02

### Added / 新增

- 推理档位可见可调（045）：`/v1/models` 为各渠道与 Combo 输出推理档位——商汤小浣熊按模型 thinking 档位表推导 `efforts`（`canDisable` 含 `off`，`level_1..5` → `minimal/low/medium/high/max`），CodeBuddy 对支持推理的模型输出 `low/medium/high/max`（`/v3/config` 若下发档位字段则优先采用），SenseNova 按上游 `supports_reasoning` 或兜底规则标注并输出 `low/medium/high`，Combo 取启用主成员 `efforts` 交集（规范顺序，空交集退回三档，含不支持推理成员时不挂）。 · Reasoning efforts surfaced (045): `/v1/models` now reports `efforts` per channel and Combo — Raccoon derives them from the model's `thinking` table (`canDisable` adds `off`, `level_1..5` → `minimal/low/medium/high/max`), CodeBuddy reports `low/medium/high/max` for reasoning models (or the upstream-declared list when `/v3/config` provides one), SenseNova follows `supports_reasoning` or a fallback list with `low/medium/high`, and Combos take the intersection of enabled primary members' efforts (canonical order, empty intersection falls back to three tiers, none when a primary member doesn't reason).

### Fixed / 修复

- 极端档位归一与 Responses 回显（045）：CodeArts 将 `minimal` 归一为 `low` 再查档位表，CodeBuddy 下发前把 `minimal→low`、`xhigh→max`；`/v1/responses` 的 `response.reasoning.effort` 改为回显本次实际生效的对外标准档位名（商汤私有 `level_N` 折算标准名，`on`/未知值回显 `null`，模型不支持推理时不再硬填 `medium`），用量表 reasoning 列照旧记渠道真实值；CodeBuddy 关闭思考（`thinking: { type: 'disabled' }` / `enable_thinking: false`）恢复记 `off`。 · Extreme-effort normalization and Responses echo (045): CodeArts maps `minimal` to `low` before consulting its per-model table, CodeBuddy normalizes `minimal→low` and `xhigh→max` before sending upstream; `/v1/responses` now echoes the effective standard effort name in `response.reasoning.effort` (Raccoon's private `level_N` is mapped to the standard name, `on`/unknown become `null`, and `medium` is no longer forced when the model doesn't reason), while the usage table keeps the channel's real value; CodeBuddy's thinking-off forms (`thinking: { type: 'disabled' }` / `enable_thinking: false`) are recorded as `off` again.

## [1.18.0] - 2027-01-02

### Added / 新增

- 会话级粘性路由 + 活跃会话错峰占槽（044）：按 `x-session-id` → `prompt_cache_key` → 首条 `user` 文本哈希（键含租户与模型/组合名）记住会话的 `(provider, model, accountId)`，多轮优先粘回原账号；新会话按活跃会话占用数升序错峰到不同账号，只有一个活跃会话或活跃窗过期后仍退化为原来的最快到期优先。绑定账号触发 402/429/401/风控/停用/熔断时自动换号并改绑，满载/节流则排队不跳号；支持 `CBG_SESSION_ACTIVE_MS` / `CBG_SESSION_TTL_MS` / `CBG_SESSION_MAX_SPEND` / `CBG_SESSION_MAX_REQUESTS`，管理台「通道参数」页可在会话粘性分组热改，`/health` 返回 `sessions` 摘要（纯内存，重启清零）。Combo 增加 `(provider, model)` 粘性并尊重主备/权重；新会话同级主通道按「免费且有可用账号 → 渠道最快到期 → 活跃占用少 → 权重」排序，免费成员无号时才落到扣积分成员。 · Session-level sticky routing + active-session staggered slot occupancy (044): derive a session key from `x-session-id` → `prompt_cache_key` → first `user` text hash (scoped by tenant and model/combo name) and remember the session's `(provider, model, accountId)` so multi-turn requests stick to the same account; new sessions stagger onto accounts with fewer active sessions, falling back to the original earliest-expiry priority when only one session is active or the active window expires. Hard failures (402/429/401/restricted/disabled/tripped) rebind to a new account, while full/throttled slots queue instead of switching; configurable via `CBG_SESSION_ACTIVE_MS` / `CBG_SESSION_TTL_MS` / `CBG_SESSION_MAX_SPEND` / `CBG_SESSION_MAX_REQUESTS`, hot-editable in the admin channel-settings page's session-affinity group, and exposed as `sessions` in `/health` (in-memory, resets on restart). Combos add `(provider, model)` stickiness while respecting primary/fallback and weights; new-session primary members are ordered free-with-usable-accounts → earliest channel expiry → fewer active sessions → weights, so paid members are only reached when free members have no account.

- Responses API（043）：`POST /v1/responses` 把请求转换为 Chat Completions 复用现有渠道、组合路由、选号重试与用量记录，支持字符串/数组 `input`、`instructions`、文本与函数工具（`function_call` / `function_call_output` 往返）、流式 SSE 与非流式 JSON；`instructions` / `developer` 原文在 CodeBuddy 渠道前插到首条用户消息，系统槽位保持中性化。 · Responses API (043): `POST /v1/responses` translates requests to Chat Completions and reuses channels, combos, routing/retries and usage recording; supports string/array `input`, `instructions`, text and function tools (`function_call` / `function_call_output` roundtrips), streaming SSE and non-streaming JSON; `instructions` / `developer` text is prepended to the first user message on the CodeBuddy channel while the system slot remains neutral.

### Fixed / 修复

- CodeBuddy「掉线但能调」：`reportSuccess()` 成功后清掉 `needsRelogin` / `reloginUntil`；`#markRelogin()` 补写 30 分钟冷却时刻；续期被上游拒绝但旧 `access_token` 尚未过期时，只记 `refreshFailedAt` / `lastError` 并告警，不再立刻标记掉线（真正对话 401 或已过期才置位）。新增 `CBG_AUTO_REFRESH=0`（默认 `1`）关闭本实例的请求路径自动续期与定时巡检续期，手动续期仍可用，供多实例共用账号时只让主实例负责续期。 · CodeBuddy "marked offline while still serving": `reportSuccess()` now clears `needsRelogin` / `reloginUntil`; `#markRelogin()` records a 30-minute cooldown deadline; when a refresh is rejected but the old `access_token` has not expired yet, the account only records `refreshFailedAt` / `lastError` with a warning instead of being marked offline immediately (only a real chat 401 or an expired token marks it). Added `CBG_AUTO_REFRESH=0` (default `1`) to disable request-path and sweep auto-refresh on this instance while keeping manual refresh available, so only the primary instance refreshes shared accounts in multi-instance setups.

## [1.17.0] - 2027-01-02

### Added / 新增

- SenseNova 用量可见（040）：`sensenovaChat` 对上游强制 `stream: true` 并补 `stream_options.include_usage: true`（保留已有 stream_options 键），让上游在流式最后一帧返回 usage 并落入用量库；relay 不改：流式客户端照旧，非流式客户端仍由 SSE 聚合分支拿到普通 JSON。 · SenseNova usage visibility (040): `sensenovaChat` now forces `stream: true` upstream and adds `stream_options.include_usage: true` (preserving existing stream_options keys), so upstream returns usage in the final stream frame and the gateway records tokens; relay is unchanged — streaming clients see the same SSE, non-streaming clients still get an aggregated JSON response from relay's SSE branch.
- 用量接口与面板增加 tokens（040）：`GET /admin/api/usage`、`/usage/recent` 支持 `provider` 过滤；分组 summary 补 `promptTokens / completionTokens / cacheHitTokens`；用量页分组表新增 tokens 列，KPI 增加总 tokens 与缓存命中率（cacheHit / prompt）。 · Usage API and panel tokens (040): `GET /admin/api/usage` and `/usage/recent` accept a `provider` filter; grouped summaries include `promptTokens / completionTokens / cacheHitTokens`; the usage page adds a tokens column to the grouped table and total tokens plus cache-hit rate (cacheHit / prompt) KPIs.
- 「SenseNova 滚动窗口」面板（040）：范围内有 SenseNova 记录时出现，展示近 5 小时（官方固定边界、08:47 锚点）与近 7 天 prompt+completion 合计对照 120,000 / 1,200,000 上限的进度条，并按模型列出贡献；复用既有的 `/admin/api/usage?provider=sensenova&from=…&groupBy=model`，不新增接口，面板标注「token 数不是积分，仅作上限参考」。 · SenseNova rolling-window panel (040): shown when the range contains SenseNova records; progress bars for the current 5-hour window (official fixed boundaries anchored at 08:47) and trailing 7 days against the 120,000 / 1,200,000 caps, with per-model contribution; reuses the existing `/admin/api/usage?provider=sensenova&from=…&groupBy=model` endpoint (no new API) and notes that token counts are not credits.

### Fixed / 修复

- 软限流误熔渠道（041）：适配器已判定为滚动窗口的 429（SenseNova 的 rps/tpm/未识别 / `quota_exceeded_error` 文案）标 `softRate`，`chat.js` 不再走「429 无重置时间 → 渠道永久熔断」兜底，只做账号/模型组级冷却；实测 `resource pool tpm exhausted` 曾把整条 sensenova 渠道 `until=0` 永久熔断，需手动恢复。 · Soft rate limits no longer trip the channel permanently (041): 429s already classified as rolling-window limits (SenseNova rps/tpm/unknown, including `quota_exceeded_error` bodies) carry `softRate`, so `chat.js` skips the "429 without reset → permanent channel trip" fallback and only cools the account/model group; in practice `resource pool tpm exhausted` had permanently tripped the whole sensenova channel (`until=0`), requiring manual recovery.
- 熔断横幅时间更清楚：`GET /admin/api/channels` 补 `lastSeenAt`；重复触发时面板显示「最近触发 X（首次 Y）」，不再只显示首次 `triggeredAt` 让人误以为熔断发生在几天前。 · Channel trip banner now shows when the latest hit happened: `GET /admin/api/channels` includes `lastSeenAt`, and repeated trips render as "最近触发 X（首次 Y）" instead of only the first `triggeredAt`.

## [1.16.9] - 2026-12-29

### Added / 新增

- 新增 SenseNova（日日新 Token Plan）渠道（038）：`src/providers/sensenova.js` 走 `https://token.sensenova.cn/v1` 的 OpenAI 兼容接口（Bearer API Key、请求体直传）；`/models` 不可用时退回内置白名单；429 按文案分 rps（账号级 1s）/ tpm·rpm（账号+模型 5s 起）/ 额度墙（按结算时刻恢复）/ 未识别（30s），401/403 只罚当前 key。· New SenseNova (Token Plan) channel (038): OpenAI-compatible endpoint at `https://token.sensenova.cn/v1` with Bearer API keys and passthrough request bodies; falls back to a built-in model list when `/models` is unavailable; 429s are classified into rps (account-wide 1s), tpm/rpm (account+model, 5s+), quota wall (until settlement) and unknown (30s); 401/403 only penalizes the key itself.
- 账号 × key 多 key 轮换（038）：管理台导入支持 `{ provider: "sensenova", group, keys: [...] }`，同一账号的 key 共用 `groupId`；RPS/额度类 429 写到整组，模型级 429 只锁该模型。· Account × key rotation (038): the admin import accepts `{ provider: "sensenova", group, keys: [...] }` and shares a `groupId` across keys of one upstream account; RPS/quota 429s cool the whole group while model-level 429s only lock that model.
- 管理台「添加账号」页支持 SenseNova（039）：渠道卡片改为按已注册渠道渲染，选中 SenseNova 后显示「账号名 + 每行一把 key」表单，提交后调用导入接口（自动去空行、去重）。· The admin "add account" page now supports SenseNova (039): channel cards follow the registered channels, selecting SenseNova shows an "account name + one key per line" form that posts to the import endpoint (blank lines dropped, duplicates removed).

### Fixed / 修复

- 商汤签到状态探测的「今天」改由调用方传入的时间决定（`fetchRaccoonClaimStatus(credential, now)`，`runCheckin` 传入本轮 `now`）：原先内部取系统当天，跨日后测试误判、零点附近也可能算错业务日。· Raccoon claim-status probes now derive "today" from a caller-supplied time (`fetchRaccoonClaimStatus(credential, now)`, with `runCheckin` passing its `now`): the probe previously read the system date internally, which misjudged the business day after midnight and in cross-day tests.

## [1.16.8] - 2026-12-28

### Added / 新增

- 统一签到执行器（037）：定时任务与管理台「立即签到」共用 `src/checkin/runner.js`——自动路径只在 08:00（北京时间）后执行，早于时间窗静默跳过且不消耗当日次数；手动触发不受时间窗限制；账号间随机 3–8 秒延迟并可打乱顺序；停用/渠道熔断/账号受限/当日已有结果的账号直接跳过（标注原因）；失败按每日 3 次、两次间隔至少 1 小时限流，手动与 `force=1` 不受限；结果写入账号条目 `checkin`（date/kind/points/at/attempts/lastAttemptAt，按北京时间日切换）。`CheckinScheduler.runNow` 透传触发来源。 · Unified check-in runner (037): the scheduler and the admin "check in now" share `src/checkin/runner.js` — the automatic path only runs at/after 08:00 Beijing and skips silently before the window without consuming the daily quota; manual runs ignore the window; accounts are spaced by a random 3–8 s delay with optional shuffling; disabled, channel-tripped, restricted accounts and accounts already finished today are skipped with a reason; failures are capped at 3 attempts per day with a ≥1 h gap (manual and `force=1` bypass); the outcome lands in the account entry's `checkin` field (date/kind/points/at/attempts/lastAttemptAt, rotating on the Beijing day). `CheckinScheduler.runNow` now forwards the trigger.
- 商汤待领取闭环（037）：状态探测优先用 `setting_info.daily_point_claim`，但业务日 `business_date_timestamp` 必须是今天（缺失时只采信「已领」，可领交给 bills 兜底）；bills 兜底只认 `biz_type=daily_grant` 且 `points>0`、按 `created_at`（缺失回退 `grant_at`）归属北京时间今天。需要人机验证码的领取不自动化，`claimable` 记 `needs-manual` 交给管理台横幅、调度页与企微提醒。 · Raccoon pending-claim loop (037): status probing prefers `setting_info.daily_point_claim` but its business day must be today (when missing, only "claimed" is trusted and "claimable" falls back to bills); the bills fallback counts only `biz_type=daily_grant` with `points>0`, dated by `created_at` (falling back to `grant_at`) in Beijing time. Claims still requiring a human captcha are not automated — `claimable` becomes `needs-manual`, surfaced by the admin banner, the schedule page and WeCom alerts.
- 管理台账号页显示今日签到状态（037）：今日已领 / 积分待领 / 今日无资格 / 签到失败；跨日后旧状态不再显示为今天。 · Admin accounts page shows today's check-in state (037): claimed / pending / ineligible / failed; stale states no longer appear as today.

### Changed / 变更

- 自动签到统一 08:00（037）：`POST /schedule` 与启动时把早于 08:00 的配置夹到 08:00 并落盘，避免存一个永不执行的时刻；调度历史对时间窗未到/并发重入记「跳过」行，不再记成功。`POST /claims/run` 新增 `?force=1` 绕过「每日 3 次 / 间隔 1 小时」，并发调用返回 409。 · Automatic check-in standardized to 08:00 (037): `POST /schedule` and startup clamp earlier times to 08:00 and persist it, so a never-executing hour can't be stored; scheduler history records a "skipped" row (not success) before the window or on re-entry. `POST /claims/run` accepts `?force=1` to bypass the daily/interval limits; concurrent calls return 409.

### Fixed / 修复

- 商汤「今天已领」误判（037）：原 `todayGrantOf` 只看 `grant_at` 且不校验积分，0 积分状态行或跨日残留会被当成今天已发放；现按 `created_at` + `points>0` + 北京时间日归属判定。 · Raccoon "claimed today" false positive (037): `todayGrantOf` only looked at `grant_at` and ignored points, so zero-point status rows or cross-day residue counted as today's grant; now judged by `created_at` + `points>0` + Beijing-day attribution.
- 跳过类结果在调度页显示为红色失败（037）：新增中性「跳过」样式。 · Skipped results rendered as red failures on the schedule page (037): now neutral "skipped" styling.

## [1.16.7] - 2026-12-28

### Added / 新增

- 本地网关韧性（036）：客户端主动断流不再记成 502 `upstream_error`——`relay()` 接受 `opts.signal`，`readChunk` 在无超时（`ms<=0`）时也竞速 abort，命中断流返回 `{ok:true, clientAborted:true, errorKind:'client_aborted'}` 且不写 error 帧 / `[DONE]` / 不 `res.end()`；`chat.js`、`combo.js` 的 `track` 记 `ok=1`、`status=499`、`errorKind=errorCode='client_aborted'`（不改 `failed = n - SUM(ok)` 聚合）。combo 内的断流同样记账。 · Local gateway resilience (036): a client-side abort is no longer recorded as a 502 `upstream_error` — `relay()` accepts `opts.signal`, `readChunk` races the abort signal even when there is no timeout (`ms<=0`), and returns `{ok:true, clientAborted:true, errorKind:'client_aborted'}` without writing an error frame, `[DONE]`, or ending the response; `track` in `chat.js` / `combo.js` records `ok=1`, `status=499`, `errorKind=errorCode='client_aborted'` (the `failed = n - SUM(ok)` aggregate is unchanged). Combo paths record aborts the same way.
- 商汤 `200114` 视为账号级永久限制（036）：`classifyRaccoonError` 在 401/403 分类之前识别 `code 200114` → `kind:'restricted'`、`retryable:true`、`resetAtMs:null`；`breaker.ACCOUNT_RESTRICTED_CODES` 增加 `200114`。命中时 `pool.disableRestricted(id)` 停用该号（`enabled=false`、写 `restrictedErrorCode/restrictedReason`）+ `channelStore.trip(..., {errorCode:200114})`（不传 `until` → 0 = 永久）整条渠道永久熔断 + 企业微信告警，本次不换号，直接返回 429 `rate_limited` / `reason:'account_restricted'`（无 `reset_at`）；恢复需管理台手动启用该号并解除渠道熔断。商汤 `200109/200108` 与无 code 的 403 行为不变 · Raccoon `200114` is now treated as a permanent account-level restriction (036): `classifyRaccoonError` recognises `code 200114` before the 401/403 buckets → `kind:'restricted'`, `retryable:true`, `resetAtMs:null`; `breaker.ACCOUNT_RESTRICTED_CODES` gains `200114`. On a hit, `pool.disableRestricted(id)` disables that account (`enabled=false`, records `restrictedErrorCode/restrictedReason`), `channelStore.trip(..., {errorCode:200114})` (no `until` → 0 = permanent) permanently trips the whole channel, a WeCom alert is sent, no other account is tried, and the response is 429 `rate_limited` with `reason:'account_restricted'` (no `reset_at`); recovery requires manually re-enabling the account and clearing the channel trip in the admin console. Raccoon `200109/200108` and code-less 403 behave as before.

### Changed / 变更

- 管理台错误详情可展开（036）：用量页「最近调用」的失败结果列（含 `client_aborted` 用中性 info 标签）与账号页受限/停用标签改为 `<details class="err-detail">`，展开可看具体错误码与描述；`unavailableMessage` 在 `account_restricted` 且无 `resetAt` 时提示「需到管理台手动启用账号并解除渠道熔断后恢复」，并追加「（错误码 N）」。`src/ui.html` 说明文案同步 200114 规则 · Expandable error details in the admin UI (036): failed rows in the usage page's recent-calls table (`client_aborted` gets a neutral info tag) and the restricted/disabled tags on the accounts page are now `<details class="err-detail">` showing the concrete error code and message; `unavailableMessage` says to re-enable the account and clear the channel trip manually when `account_restricted` has no `resetAt`, and appends `（错误码 N）`. The `src/ui.html` guide text documents the 200114 rule.

## [1.16.6] - 2026-12-25

### Fixed / 修复

- buddy 到期口径计入周期包（035）：余额包「最早到期时刻」改为 `min(DeductionEndTime, CycleEndTime)`——体验版这类周期包的 `DeductionEndTime` 在 2035 年，但每月 500 的周期余额在 `CycleEndTime`（如 2026-12-31 23:59:59）就作废，上游按最早到期优先扣减。`src/upstream.js` 新增导出 `creditPackageExpireAt(pkg)`（裸 `YYYY-MM-DD HH:mm:ss` 按 +08 解析），`parseCreditPackage` 带 `expireAt`，`fetchCreditBalance` 的 expiring/permanent 分桶、选号 `pool.#expireKey`、管理台 `nextPackageExpireAt` 三处同口径；线上 2780 号的「最早到期」从 2027/1/1 10:19:53 改为 2026/12/31 23:59:59，expiring 从 900 变为 1311.41 · Buddy expiry now accounts for cycle packages (035): a package's earliest expiry is min(DeductionEndTime, CycleEndTime) — experience-tier packages have DeductionEndTime in 2035 but their monthly 500 cycle balance expires at CycleEndTime (e.g. 2026-12-31 23:59:59), and upstream drains earliest-expiring points first. New exported creditPackageExpireAt(pkg) in src/upstream.js (bare YYYY-MM-DD HH:mm:ss parsed as +08), parseCreditPackage carries expireAt, and fetchCreditBalance bucketing, pool.#expireKey selection and admin nextPackageExpireAt all share it; for production account 2780 the earliest expiry moves from 2027-01-01 10:19:53 to 2026-12-31 23:59:59 and expiring from 900 to 1311.41. Also, once a package's expiry has passed its balance counts as expired again (expiredTotal, not total/expiring/permanent) and is skipped by selection ordering, so a month-end cycle rollover cannot leave a stale past timestamp as the top sort key; and bare non-padded dates, date-only and numeric-string expiry values still parse (they did before 035)

## [1.16.5] - 2026-12-24

### Added / 新增

- 渠道错误防御（034）：14003 容量紧张不再锁号——`classifyError` 识别 `code 14003` → `kind capacity`，直连与 combo 都在同一账号原地等 1.5s、3s 重试（不占 `maxRetries`），用尽返回 429 `upstream_capacity` + `Retry-After: 10` · Channel error defense (034): 14003 capacity errors no longer lock accounts — classifyError maps code 14003 to kind capacity, both direct and combo paths retry the same account in place after 1.5s and 3s (not counted against maxRetries) and return 429 upstream_capacity with Retry-After: 10 when exhausted
- 疑似渠道级错误「最多再试 1 个号即自动暂停」：403 / 上游 5xx / 网络层失败 / 非暂停型渠道的受限（buddy 11140）同一请求里第 1 个号命中换 1 个号，第 2 个号同类 → 复用 ChannelStore 自动暂停整条渠道（10 分钟起步、连续触发翻倍、封顶 6 小时、上次暂停结束超 24h 重新计；永久熔断不覆盖）并推送企业微信「渠道自动暂停」，本次请求立刻 429 `channel_tripped` + reset_at，暂停期零上游请求。商汤 200109/200108 仍首个即暂停 30 分钟 · Suspected channel-wide errors (403 / upstream 5xx / transport failures / restricted on non-pausing channels like buddy 11140) get at most one more account in the same request; a second account hitting the same class auto-pauses the whole channel via ChannelStore (10 min base, doubling per repeat, capped at 6 h, reset after 24 h idle; permanent trips untouched) and pushes a WeCom alert; the request returns 429 channel_tripped + reset_at and the paused channel sees zero upstream calls. Raccoon 200109/200108 still pauses on the first hit for 30 min

### Changed / 变更

- 管理台「账号状态标记」说明文案补充 034 的自动暂停与 14003 规则；`test/beijing-time.test.js` 的「次日北京 0 点」断言改为按当天动态计算（原先写死 2026/12/24，跨天后会失效）· Admin status-marker docs updated for 034; the beijing-time test now computes the next Beijing midnight dynamically instead of hard-coding 2026/12/24 (it broke after the date rolled over)

## [1.16.4] - 2026-12-23

### Fixed / 修复

- 商汤台账计入已消耗（033）：`nextExpireAt` / `expiringPoints` 此前只按是否过期统计，已烧完的批次仍算「最早到期」并被当作选号第一排序键。现在读台账时用余额接口的 `daily_points`（`breakdown.daily`，= 每日发放积分剩余总额）按到期升序 FIFO 扣减已消耗，只统计还有剩余的批次；`ledgerSummary` 的 `lots` 改为还有剩余的批次数；拿不到余额（缓存缺失/非有限/负数）时退回原口径不扣减 · Raccoon ledger now accounts for consumed points (033): nextExpireAt / expiringPoints previously ignored consumption, so exhausted lots still counted as the earliest expiry and drove the first selection sort key. Ledger reads now FIFO-deduct consumed points from balance daily_points (breakdown.daily, the remaining total of daily grants) ordered by expiry, counting only lots with remaining points; ledgerSummary lots now counts active lots; when the balance is unavailable the old behaviour is kept

## [1.16.3] - 2026-12-23

### Fixed / 修复

- 账号页槽位进度保留两位小数：`15.129999999999999/100` → `15.13/100`（渠道头与行内两处共用 `fmtStepNumber`）· Slot progress now shows two decimals (15.129999999999999/100 → 15.13/100); both the channel header and row tag share fmtStepNumber
- 「额度耗尽」换号原因文案从「额度烧完」改为「额度耗尽」，与 031 口径一致 · The quota re-election reason label now reads 额度耗尽 instead of 额度烧完, matching 031 wording

### Changed / 变更

- 文档与管理台站点说明按现行版本重写：README（031 槽位+重评步长与五判据、失败处理表 402/11140/200108/200109/10605、10 个管理台视图、配置全集、管理接口全集、本地开发 455+ 条与四道门禁）；CONTRIBUTING 与 scripts/install.sh 要求 Node 22.13+ 并补 ui-lint/ui-smoke；DEPLOY.md 的按钮名与排障口径；ui.html 账号页同名口径、模型页促销说明、通道参数页五判据、通知页推送范围 · Docs and admin-site copy rewritten for the current version (README, CONTRIBUTING, DEPLOY, install.sh, ui.html)

## [1.16.2] - 2026-12-23

### Fixed / 修复

- 时间显示统一按北京时间（032）：容器 `TZ=UTC`，`toLocaleString('zh-CN')` 未带 `timeZone` 时按 UTC 输出，账号 `lastError`「限流将于 … 解禁」与对外 429 文案的时间比北京时间早 8 小时。现给 19 处 `toLocale*` 调用补上 `timeZone: 'Asia/Shanghai'`（`src/pool.js`、`src/chat/{errors,combo,chat}.js`、`src/ui/{usage,accounts,accounts-view}.js`）；ISO/epoch 机器字段（`reset_at`、CSV `ts`、日志行首 UTC ISO）保持不变 · All human-readable timestamps now use Beijing time (032): with container `TZ=UTC`, `toLocaleString('zh-CN')` without `timeZone` rendered UTC, so `lastError` "limit lifts at …" and 429 messages were 8 hours early. Added `timeZone: 'Asia/Shanghai'` to all 19 `toLocale*` call sites (`src/pool.js`, `src/chat/{errors,combo,chat}.js`, `src/ui/{usage,accounts,accounts-view}.js`); ISO/epoch machine fields (`reset_at`, CSV `ts`, UTC log prefix) are unchanged

## [1.16.1] - 2026-12-23

### Fixed / 修复

- 部署后管理台跑旧脚本导致新视图回退「流转」页：`/admin/assets/*.js` 缓存头从 `public, max-age=3600` 改为 `no-cache`（保留 ETag/304 校验）。文件名不带内容哈希，长缓存会让浏览器拿新 HTML 配旧 `core.js`，旧版 `VIEWS` 不认识 `settings`/`notify` 就回退到 `flow` · Stale admin scripts after deploy made new views fall back to the flow page: `/admin/assets/*.js` switched from `public, max-age=3600` to `no-cache` (ETag/304 kept). The filenames carry no content hash, so long caching left new HTML paired with an old `core.js` whose `VIEWS` did not know `settings`/`notify` and fell back to `flow`

### Added / 新增

- 账号页 buddy 也显示「最早 … 到期」：`/admin/api/accounts` 的 `balance.nextExpireAt` 取有效且仍有剩余积分包的最早 `deductionEndTime`（与选号 `#expireKey` 同口径），前端在状态列渲染与商汤台账同款标签 · Buddy accounts now show the earliest package expiry too: `balance.nextExpireAt` from `/admin/api/accounts` is the earliest `deductionEndTime` among active packages with remaining points (same rule as selection's `#expireKey`), rendered in the status column with the same tag as Raccoon's ledger

### Changed / 变更

- 测试夹具显式 `port: 0`（`channel-settings.test.js` / `repair-031.test.js`），避免并行跑 `node --test` 时抢默认端口 8327 报 `EADDRINUSE` · Test fixtures now set `port: 0` explicitly (`channel-settings.test.js` / `repair-031.test.js`) so parallel `node --test` runs no longer collide on the default port 8327

## [1.16.0] - 2026-12-23

### Added / 新增

- 管理台「通道参数」页与接口（031）：新增 `src/settings/channel-schema.js` 作为参数单一真源，`GET/POST /admin/api/settings/channels` 读写 11 个可在线调整的键（buddy 5 个：并发 / 排队超时 / 最小间隔 / 每小时上限 / 重评步长；商汤 6 个：并发 / 排队超时 / 最小间隔 / 每小时上限 / 重评步长 / 台账采集时刻），GET 标出每项来源（环境变量 > 配置文件 > 默认），POST 任一项不合法就整批不落盘、全通过才写 `config.json` 并立即生效 · Admin channel-settings page and API (031): `src/settings/channel-schema.js` is now the single source of truth; `GET/POST /admin/api/settings/channels` reads and writes 11 live-tunable keys (buddy: concurrency, queue timeout, min interval, hourly cap, spend step; Raccoon: the same five plus ledger time). GET reports each value's source (env > config file > default); POST rejects the whole batch if any value is invalid, and only writes `config.json` (taking effect immediately) when everything passes
- 管理台信息架构调整：企业微信通知从账号页拆成独立的「通知」视图（账号页不再混着全局配置），签到类按钮按渠道显示——没有 buddy 账号时不出现「每日签到」，没有商汤账号时不出现「领取商汤积分」 · Admin information architecture: the WeCom notification form moved out of the accounts view into its own "Notify" view (the accounts page no longer mixes in global config), and check-in buttons now follow the channels you actually have — no Buddy accounts means no "daily check-in", no Raccoon accounts means no "claim Raccoon credits"
- 前端门禁升级：`scripts/ui-lint.mjs` 新增「视图注册一致性」校验（导航按钮 ↔ `core.js` 的 `VIEWS` ↔ `#view-<id>` ↔ `VIEW_REFRESH` ↔ `<script>` 五处必须对齐，漏一处就报错），把「加了视图但忘了登记、页面静默失效」挡在提交前；新增 `scripts/ui-smoke.mjs`（`npm run ui:smoke`），用 node:http 打桩接口 + 本机 Chrome 走一遍全部视图与关键元素，找不到浏览器时打印跳过并退出 0 · Frontend gates: `scripts/ui-lint.mjs` now cross-checks view registration (nav button ↔ `VIEWS` ↔ `#view-<id>` ↔ `VIEW_REFRESH` ↔ `<script>` — all five must line up) so a forgotten registration fails before commit; new `scripts/ui-smoke.mjs` (`npm run ui:smoke`) drives every view against a stubbed API with a real local Chrome, and skips cleanly when no browser is found
- 账号页显示槽位进度：渠道头「槽位：昵称 · 本步 x/step」、行内「当前槽位（本步 x/step）」与「额度耗尽 · xx 恢复」，并用「上次重评」替代 030 的「上次换号」 · The accounts view now shows slot progress: the channel header reads "slot: nickname · this step x/step", rows carry "current slot (this step x/step)" and "quota exhausted · recovers at next 00:00", and "last re-election" replaces 030's "last handover"

### Changed / 变更

- 选号改为「槽位 + 消耗步长重评」（031，取代 030 的每日额度与 027 的 12 小时交班）：每个渠道一个粘性槽位账号，累计消耗满 `raccoonSpendStep` / `buddySpendStep`（默认 300 / 100 积分）或该号不可用才重新选号；重评候选是该渠道**全部**可用号（不再按额度剔除），排序为「402 软排后 → 积分包最快到期 → 余额分档 → 在途 → 最久未用」，重评结果可能就是原槽位号（计数归零继续用）。删除 `raccoonShiftMs` 与 `raccoonDailyQuota`（旧配置里的 `raccoonDailyQuota` 回填为 `raccoonSpendStep`），不再有每日重置与「全员超额」 · Selection is now "sticky slot + spend-step re-election" (031, replacing 030's daily quota and 027's 12-hour shift): each channel keeps one sticky slot account and re-elects only after it has consumed `raccoonSpendStep` / `buddySpendStep` points (defaults 300 / 100) or becomes unavailable; the candidate set is **every** usable account of that channel (no quota filtering), ordered by "402 demoted → earliest credit-package expiry → balance tier → in-flight → least recently used", and re-election may keep the same account (its counter resets). `raccoonShiftMs` and `raccoonDailyQuota` are removed (an old `raccoonDailyQuota` value backfills `raccoonSpendStep`); there is no daily reset and no "everyone over quota" case
- buddy 有自己的节流参数，不再借用商汤的并发与间隔：`buddyMaxConcurrency`（默认 5）、`buddyQueueTimeoutMs`、`buddyMinIntervalMs`（500ms）、`buddyHourlyLimit`（0 = 关闭）、`buddyRampUpMs` 与 `buddyRestrictedPauseMs`（2 小时，均不进参数页） · Buddy now has its own throttle settings instead of borrowing Raccoon's: `buddyMaxConcurrency` (default 5), `buddyQueueTimeoutMs`, `buddyMinIntervalMs` (500ms), `buddyHourlyLimit` (0 disables), plus `buddyRampUpMs` and `buddyRestrictedPauseMs` (2 hours; neither is exposed on the settings page)
 - 渠道能力集中到 `src/settings/channel-capabilities.js` 一张表（是否槽位 / 计数来源 / 恢复时刻 / 间隔语义 / 参数前缀 / 受限基准 / 受限是否连渠道暂停），取代选号路径上散落的 `provider === 'raccoon'` 判断；`chat.js` / `combo.js` 的受损失损分支与排队预算也改查这张表，不再写死商汤：新增 `Pool#queueTimeoutMsFor(providerId)`，buddy 成员（直连与组合内）的排队等待改读 `buddyQueueTimeoutMs`；新增 `test/channel-capabilities.test.js` 守住「参数页渠道必须登记能力、前缀一致、槽位渠道必须有计数来源」。组合的分发规则本身不需要改（权重/兜底/成员顺序与额度无关），行为不变 · Channel capabilities now live in one table (`src/settings/channel-capabilities.js`: slot, counter, recovery, throttle, config prefix, restricted base, and whether a restriction pauses the whole channel) instead of scattered `provider === 'raccoon'` checks; the restricted branch and queue budget in `chat.js` / `combo.js` now consult it too, and the new `Pool#queueTimeoutMsFor(providerId)` makes Buddy members (direct and inside combos) honour `buddyQueueTimeoutMs` instead of Raccoon's. Combo distribution rules themselves needed no change (weights, fallbacks and member order are independent of quota). No behaviour change

### Fixed / 修复

- 402 的恢复时刻改按渠道结算时间：商汤取下一次台账采集点（默认 08:00）、其它渠道取次日北京 0 点，不再沿用上游粗粒度的 +24 小时（否则 10:00 撞额度会白锁到次日 10:00） · 402 recovery now follows the channel settlement time: the next ledger run for Raccoon (08:00 by default) and the next Beijing midnight for the others, instead of the upstream coarse +24h (which used to lock an account that hit its quota at 10:00 until 10:00 the next day)
- buddy 的最小请求间隔改为排队等待而不是立即 429（否则 500ms 间隔会把 5 并发压成 1）；非槽位渠道（codearts）不再继承任何渠道的并发与节流参数 · Buddy minimum request interval now queues instead of returning 429 immediately (which had squeezed 5-way concurrency down to 1); non-slot channels (codearts) no longer inherit any channel concurrency or throttle settings
- 参数页拒绝空字符串与数字数组，不再把它们静默存成 0（0 并发 = 不限、0 间隔 = 关限速）；商汤的重评步长跨过北京 0 点不再被清零 · The channel-settings page now rejects empty strings and array values instead of silently storing 0 (0 concurrency = unlimited, 0 interval = throttle off); Raccoon spend step no longer resets at Beijing midnight
- 保存商汤台账采集时刻会立刻重配定时器（此前只在重启后生效）；402 清空槽位后，管理台「上次重评」仍显示「额度烧完」而不是「首次选定」 · Saving Raccoon ledger time now reconfigures the scheduler immediately (previously only after a restart); after a 402 clears the slot, the admin last-re-election reason still reads quota instead of initial
- buddy 的 402「积分不足」此前完全没接线：`classifyError` 不认 402，落成不可重试的普通错误后直接 break——不换号、不记标记，积分耗尽的号会被反复选中并一直返回 402。现在 402 分类为可重试的额度耗尽，写**账号级** `quotaExhaustedUntil`（按渠道结算时刻恢复：商汤取下一次台账采集点，buddy 取次日 0 点）并立即清空该渠道槽位，**不再**误写模型级 `limits[model]`（否则同一账号换模型继续 402）；11140「request illegal」分类为账号级风控受限，记受限后本次不换号、也不暂停整个渠道 · Buddy's 402 "insufficient credits" was never wired up: `classifyError` did not recognise 402, so it surfaced as a non-retryable request error and broke the loop — no failover, no marker, and an exhausted account kept being selected and kept returning 402. 402 is now classified as a retryable quota error: it writes an **account-level** `quotaExhaustedUntil` (recovering at the channel's next settlement — the next ledger run for Raccoon, the next Beijing midnight for Buddy), clears that channel's slot immediately, and no longer writes a model-level `limits[model]` entry (which let the same account keep failing on other models). 11140 "request illegal" is classified as an account-level restriction: no failover for that request, and no channel-wide pause

## [1.15.0] - 2026-12-22

### Added / 新增

- 商汤每日积分批次台账（030）：新增 `src/raccoon-ledger.js`，独立定时任务每天 08:00（`raccoonLedgerHour` / `raccoonLedgerMinute`）拉上游账单，把 `daily_grant` 批次按 `grantAt` 幂等记入 `data/raccoon-ledger.json`；错过的当天在启动时补跑，过期一天以上的批次裁掉 · Raccoon daily credit-lot ledger (030): new `src/raccoon-ledger.js` runs a separate daily job at 08:00 (`raccoonLedgerHour` / `raccoonLedgerMinute`) that reads the upstream bill and records `daily_grant` lots keyed by `grantAt` (idempotent) into `data/raccoon-ledger.json`; a missed run is caught up at startup, and lots expired for more than a day are pruned
- 管理台账号列表新增「最早 xx 到期」（title 里是在期积分与批次数）与「上次换号：额度烧完 / 频率限制 / 风控受限 / …」两个只读标记 · The admin accounts view gains a read-only "earliest expiry" tag (points and lot count in its title) and a "last handover: quota / rate limited / restricted / …" tag

### Changed / 变更

- 商汤轮值改为额度驱动（030）：值班排序改为「最早到期优先」（无台账记录的账号排最后，其次按余额分档、最后按 `lastUsedAt`），值班号当日积分达到 `raccoonDailyQuota`（默认 300，0 关闭）才交班；交班时允许原值班号续任；上游 402 与「本地账单超额」同等待遇，普通 429 只记「频率限制」不再被说成额度耗尽 · Raccoon rotation is now quota-driven (030): the shift order is "earliest expiry first" (accounts without ledger records last, then balance tier, then `lastUsedAt`), and the holder hands over once its daily spend reaches `raccoonDailyQuota` (default 300, 0 disables); re-election may keep the same holder; upstream 402 is treated the same as a locally observed overspend, while a plain 429 is recorded as rate limiting rather than quota exhaustion
- 商汤单账号并发上限默认从 2 提到 3（`src/config.js` / `src/pool.js` 默认值与管理台规则说明同步）；已显式配置 `raccoonMaxConcurrency` 或 `CBG_RACCOON_MAX_CONCURRENCY` 的部署不受影响 · The Raccoon per-account concurrency cap default goes from 2 to 3 (`src/config.js` / `src/pool.js` defaults and the admin routing guide updated together); deployments that explicitly set `raccoonMaxConcurrency` or `CBG_RACCOON_MAX_CONCURRENCY` are unaffected

### Fixed / 修复

- 额度交班与账单缓存日键修复（030 部署后）：`todaySpendOf` / `warmTodaySpend` 把 epoch 毫秒直接传给只接受 `Date` 的 `beijingDayKey`，日键恒为空串，导致缓存永不命中、选号侧永远认为「不知道今日消耗」而交班不生效；改为传 `new Date(now)`。`todaySpendFromBills` 对空/非法日键直接返回 0（此前 `Date.parse` 为 NaN，比较恒 false 会把全部历史负分算成今日消耗）。管理台 `billsPending` 的 5 秒重拉加上限（`BILLS_RECHECK_MAX = 5`），离开账号页时清理定时器并重置计数 · Day-key fix after the 030 deploy: `todaySpendOf` / `warmTodaySpend` passed epoch ms to `beijingDayKey`, which only accepts a `Date`, so the day key was always empty, the cache never hit, and selection never saw today's spend (quota handover did not happen); now they pass `new Date(now)`. `todaySpendFromBills` returns 0 for an empty/invalid day key (previously `Date.parse` yielded NaN and the all-false range checks summed all history). The admin `billsPending` 5s re-poll is capped (`BILLS_RECHECK_MAX = 5`), and the timer/counter are cleared when leaving the accounts view
- 商汤登录按钮报错修复：`src/providers/raccoon.js` 的 `anonHeaders()` 把含中文「商汤小浣熊」的 UA 直接写进 fetch 头，Node 的 fetch 因头值必须是 ByteString（0-255）而抛 `Cannot convert argument to a ByteString because the character at index 81 has a value of 21830 which is greater than 255.`，管理台 `POST /admin/api/login/start` 每次 502；改为按 UTF-8 → latin1 的线格式发送（`LOGIN_USER_AGENT_WIRE`），并新增 `test/raccoon-login.test.js` 守回归 · Raccoon sign-in button fix: `anonHeaders()` in `src/providers/raccoon.js` sent a User-Agent containing the Chinese product name as a raw header value, so Node's fetch threw a ByteString TypeError and `POST /admin/api/login/start` always returned 502; the UA is now sent in UTF-8-over-latin1 wire form (`LOGIN_USER_AGENT_WIRE`), guarded by `test/raccoon-login.test.js`

## [1.14.0] - 2026-12-19

### Added / 新增

- 失败请求可观测性：usage 库升级到 schema v6，新增 `error_code` / `error_message` 两列（可空，旧数据不回填）；502 与网关侧 429 出口把上游业务码（如 `200109`、`6004`）与错误消息写进这条记录，流中断与熔断出口同样落库；消息入库前压成单行、把手机号与 `Bearer`/JWT/长 base64url 串打码、截断 300 字符；`src/chat/chat.js` 在「不可重试错误直接 break」处补了一行包含 kind/code/status/message 的日志——此前这类失败在日志与用量里都是空的 · Failed-request observability: usage schema v6 adds `error_code` / `error_message` (nullable, not backfilled); the 502 and gateway-side 429 exits now store the upstream business code (e.g. `200109`, `6004`) and message, as do stream-interruption and channel-trip exits; before storage the message is flattened to one line, with phone numbers and `Bearer`/JWT/long base64url strings masked and truncated to 300 chars; `src/chat/chat.js` now logs kind/code/status/message at the point where a non-retryable error breaks the retry loop — previously such failures left both the log and the usage row empty
- 用量记录新增「思考强度」：usage 库升级到 schema v5（`reasoning` 列），每次成功请求记录真实发往上游的档位（普通请求取渠道路线映射后的值，CodeArts 取其 `reasoningOf`、商汤按 `extra_body.thinking.type` 归一为 `on`/`off`；调用方未指定时记网关注入的 `medium`）；管理台用量明细与 CSV 导出新增 `reasoning` 列 · Usage now records reasoning effort: usage schema v5 adds a `reasoning` column storing the level actually sent upstream (the channel-mapped value for regular requests; CodeArts via its `reasoningOf`, Raccoon normalized from `extra_body.thinking.type` to `on`/`off`; defaults to the gateway-injected `medium` when omitted); the admin usage table and CSV export gain a `reasoning` column
- CodeArts 推理档位按模型实测表声明（`src/providers/codearts/reasoning.js`，含 `xhigh` / `max`，kimi 无 `none`），出站请求体把该模型接受的 `reasoning_effort` 原样转发、表外档位丢弃（免得上游 400），`none`/`off`/`disabled` 改发 `thinking: { type: "disabled" }` · CodeArts reasoning efforts are now declared per model from the measured table (`src/providers/codearts/reasoning.js`, including `xhigh`/`max`; Kimi has no `none`); outgoing bodies forward a level the model accepts, drop levels it does not (avoiding upstream 400s), and send `thinking: { type: "disabled" }` for `none`/`off`/`disabled`
- 新增 CodeArts（华为云码道）渠道：对话走 `/api/v2/chat/completions`（SigV4 签名 + 临时安全令牌），登录是「浏览器授权 → 粘贴回调链接」，凭据用 STS `refresh_token` + DPoP 提前 30 分钟静默续期；支持模型清单、积分余额、每日签到（`/v1/ops/*` 三步：列表 → 领取 → 确认）· New CodeArts channel: chat via `/api/v2/chat/completions` (SigV4 signing with a temporary security token), paste-the-callback-link sign-in, silent renewal 30 minutes before expiry using the STS `refresh_token` + DPoP, plus model catalog, credit balance and daily check-in (`/v1/ops/*`: list → claim → confirm)
- `src/pool.js` 把渠道差异收敛成适配器钩子（`identityOf` / `expiresAtMs` / `needsRefresh` / `renewalWindowMs` / `refreshCredential`），渠道未注册时退回原有 Buddy 规则且不抛 · `src/pool.js` now delegates channel differences to adapter hooks (`identityOf` / `expiresAtMs` / `needsRefresh` / `renewalWindowMs` / `refreshCredential`), falling back to the original Buddy rules (never throwing) when a channel is unregistered
- 商汤（raccoon）时段独占轮值（027）：每个账号连续独占值班 12 小时（`raccoonShiftMs`，默认 43200000，0 关闭），到期或值班号不可用（受限 / 停用 / 需重登 / 小时上限）才交班给下一个可用账号，不按请求轮换；值班状态持久化到 `data/raccoon-shift.json`，重启不丢 · Raccoon time-slot exclusive rotation (027): one account holds a 12-hour shift (`raccoonShiftMs`, default 43200000, 0 disables) and hands over only when it expires or becomes unavailable (restricted / disabled / relogin / hourly limit), persisted to `data/raccoon-shift.json`

### Changed / 变更

- 商汤节流默认值回调（028）：`raccoonHourlyLimit` 默认 40 → 0（关闭），`raccoonMinIntervalMs` 默认 10s → 1000ms（保留 0–25% 账号抖动）；027 独占轮值下小时上限会把值班号卡在 40 次就交班，且 10s 间隔吞掉约 32% 请求，参考的两个生产 fork（5115 / 多账号版）均无小时上限、间隔取 800ms+0–400ms 量级 · Raccoon throttle defaults retuned (028): `raccoonHourlyLimit` default 40 → 0 (disabled) and `raccoonMinIntervalMs` default 10s → 1000ms (0–25% per-account jitter kept); under the 027 exclusive shift the hourly cap handed over after exactly 40 requests and the 10s interval rejected ~32% of requests, while both production reference forks have no hourly cap and pace at 800ms + 0–400ms
- 商汤风控受限止损（027）：首个 200109/200108 立即暂停整条商汤渠道 30 分钟（`raccoonRestrictedPauseMs`，默认 1800000，0 关闭）并推送企业微信告警，本次请求不再换号重试，返回 429 + `Retry-After` + `reset_at`；受限恢复时间另加按账号确定性错峰 0–30 分钟（不改 3h/12h 基准与翻倍封顶）；管理台账号列表只读显示值班 / 排队状态与值班至时间 · Raccoon restricted stop-loss (027): the first 200109/200108 pauses the whole channel for 30 minutes (`raccoonRestrictedPauseMs`, default 1800000, 0 disables), sends a WeCom alert, does not retry on another account, and returns 429 with `Retry-After` / `reset_at`; restricted recovery adds a deterministic 0–30 min per-account offset (3h/12h bases and doubling cap unchanged); the admin accounts view read-only shows on-duty / waiting state and shift end

- 商汤（raccoon）协议对齐官方客户端（反 429 / 200109 风控）：域名统一为 `www.xiaohuanxiong.com`；对话请求头去掉 `X-Org-Code` / `X-Client-Device-ID`，`Accept` 恒为 `application/json`，`X-Client-Version` 带 `v` 前缀，补齐 `X-Stainless-Async` / `x-stainless-retry-count` / `x-stainless-read-timeout` 且 Runtime 版本 3.12.13；会话头改为 `X-RACCOON-Call-Kind: session_turn` + 由「账号 + 首条用户消息」派生的 `X-RACCOON-Session-ID` / `X-RACCOON-Turn-ID`（不再每请求随机 UUID）；推理档位不再写 `extra_body.thinking`，改为按模型目录 `params.raccoon_thinking` 映射成 `raccoon_thinking_level`（level_1–level_5，并删除 `reasoning_effort`）；模型目录 / 余额 / 用户信息 / 账单 / 每日积分查询改用最小鉴权头（仅 `Accept` + `Authorization`）；刷新端点改为 `POST /api/web/auth/v1/refresh`（不带 Authorization） · Raccoon protocol now matches the official client (anti 429/200109 risk control): domain unified to `www.xiaohuanxiong.com`; chat headers drop `X-Org-Code` / `X-Client-Device-ID`, always send `Accept: application/json`, `X-Client-Version: v1.3.0`, and add `X-Stainless-Async` / `x-stainless-retry-count` / `x-stainless-read-timeout` with Runtime 3.12.13; session headers are now `X-RACCOON-Call-Kind: session_turn` with `X-RACCOON-Session-ID` / `X-RACCOON-Turn-ID` derived from account + first user message (no per-request random UUID); reasoning effort now maps to `raccoon_thinking_level` (level_1–level_5) from the catalog's `params.raccoon_thinking` instead of `extra_body.thinking` (and removes `reasoning_effort`); catalog / balance / user_info / bills / daily claim use minimal auth headers (`Accept` + `Authorization` only); refresh now posts to `/api/web/auth/v1/refresh` without Authorization
- 推理档位默认值改为中档：调用方未传 `reasoning_effort` / `thinking` / `enable_thinking` / `extra_body.thinking` 时，网关在入口（普通请求与组合成员请求）统一补 `reasoning_effort: "medium"`，各渠道适配器再按自己的协议翻译；显式传档位（含 `none`/`off`）一律以调用方为准，模型目录声明不支持推理的不注入；`/v1/models` 的 `reasoning.default` 由 `high` 改为 `medium` · Default reasoning effort is now medium: when a caller omits `reasoning_effort` / `thinking` / `enable_thinking` / `extra_body.thinking`, the gateway injects `reasoning_effort: "medium"` at the entry point (regular and combo member requests) and each channel adapter translates it; explicit levels (including none/off) are respected, models declared as not supporting reasoning are skipped, and `/v1/models` `reasoning.default` changes from `high` to `medium`

### Fixed / 修复

- `/admin/api/accounts/import` 引用了未定义的 `providerId`（带 provider 导入必崩），且忽略 `toAccountEntry` 的 `provider` 参数——任何导入的账号都会落到默认渠道 · `/admin/api/accounts/import` referenced an undefined `providerId` (any import carrying a provider crashed) and dropped `toAccountEntry`'s `provider` option, so every imported account landed on the default channel
- 登录轮询用 `identityOf` 直接算身份键，CodeArts 的 `user_id` 会与 Buddy 撞键；改为优先用渠道自己的 `identityOf` · The login poll computed the identity key with the Buddy helper, so CodeArts `user_id` values collided with Buddy ones; it now prefers each channel's own `identityOf`
- 登录会话的 TTL 固定 5 分钟，与渠道声明的有效期（CodeArts 为 10 分钟）不一致，改为按发起时的 `expiresInMs` 判定 · Login-session TTL was pinned to 5 minutes regardless of the TTL a channel declared (CodeArts needs 10); it now uses the `expiresInMs` recorded when the session starts
- `/accounts/refresh-all` 用 `isRefreshable`（只看 `refresh_token`）判断续期资格，把 AK/SK 渠道全部误判为「需要重新登录」· `/accounts/refresh-all` judged renewability with `isRefreshable` (a `refresh_token` check), marking every AK/SK channel as requiring a new login
- `scripts/check-redaction.sh` 扫描范围包含 `.gitignore` 里的 `.tmp/`/`data/` 等目录，本地调试产物会让门禁误报；改为按 git 的「将被提交的文件」集合扫描 · `scripts/check-redaction.sh` scanned ignored directories such as `.tmp/` and `data/`, so local scratch files failed the gate; it now scans the set of files git would commit

## [1.13.0] - 2026-12-15

### Changed / 变更

- 重构 P0：`src/server.js` 从 2689 行收敛为 213 行装配层，按域拆到 `src/chat/`、`src/admin/`、`src/shared/`、`src/billing.js`、`src/spend.js`；商汤账单缓存改为每实例独立（修复跨实例/测试串扰）；新增 `test/relay.test.js` 直测流式转发、排队、超时与帧内错误；行为与接口语义不变 · Refactor P0: `src/server.js` shrinks from 2689 lines to a 213-line assembly layer, split by domain into `src/chat/`, `src/admin/`, `src/shared/`, `src/billing.js` and `src/spend.js`; Raccoon bill spend caches become per-instance (fixing cross-instance/test leakage); new `test/relay.test.js` covers streaming relay, queueing, idle timeouts and in-band errors; behavior and API semantics unchanged
- 重构 P1：`src/ui.html` 从 3558 行收敛为 1181 行只留 HTML+CSS，管理台脚本按域拆到 `src/ui/*.js` 15 个文件，经 `/admin/assets/*.js` 走白名单 + ETag/304 加载；`scripts/ui-lint.mjs` 同步扫描拆出的脚本；新增 `/admin/assets` 路由的 304/400/404 测试；行为不变 · Refactor P1: `src/ui.html` shrinks from 3558 lines to 1181 lines of HTML+CSS, with admin scripts split by domain into 15 `src/ui/*.js` files served via `/admin/assets/*.js` (allowlist + ETag/304); `scripts/ui-lint.mjs` now also lints the split scripts; new tests cover `/admin/assets` 304/400/404; behavior unchanged
- 重构 P2（025）：`jwtPayload` / `maskPhone` / `phoneFromCredential` / `nicknameOf` 合并到 `src/shared/identity.js`，`upstream.js` 与 `providers/raccoon.js` 复用同一份（`upstream.js` 保留 re-export）；`src/claim.js` 按渠道拆为 `src/claim/buddy.js` 与 `src/claim/raccoon.js`，去掉 `claim → providers/raccoon` 反向依赖，`claim.js` 保留兼容 re-export；行为不变 · Refactor P2 (025): `jwtPayload` / `maskPhone` / `phoneFromCredential` / `nicknameOf` consolidated into `src/shared/identity.js` and reused by `upstream.js` and `providers/raccoon.js` (`upstream.js` keeps re-exports); `src/claim.js` split by channel into `src/claim/buddy.js` and `src/claim/raccoon.js`, removing the reverse `claim → providers/raccoon` dependency, with `claim.js` kept as a compatibility re-export; behavior unchanged

### Fixed / 修复

- 商汤风控加固（024）：无可用账号时统一返回 429 `rate_limit_error` + `Retry-After` + `reset_at` + `reason`（区分渠道熔断 `channel_tripped` / 账号受限 `account_restricted` / 模型限流 `rate_limited` / 节流 `throttled` / 需重新登录），usage 记真实 `provider` 与 `account`；模型目录按渠道缓存（`byProvider`），渠道暂不可用不再抹掉 `sn-*`，目录非空但模型不存在时按 `model_not_found` 处理；商汤每账号节流（默认最小间隔 10s + 0–25% 抖动、每号每小时 40 次、风控恢复后 30 分钟降速期间隔 ×2 上限减半，配置 `raccoonMinIntervalMs` / `raccoonHourlyLimit` / `raccoonRampUpMs` 均支持 0 关闭）；会话头改为每请求随机 `X-RACCOON-Session-ID`、每尝试随机 `X-RACCOON-Turn-ID`，不再发送 `X-RACCOON-Call-Kind` / `X-RACCOON-Title`

- Raccoon risk-control hardening (024): when no account is available, chat and combo now return 429 `rate_limit_error` with `Retry-After`, `reset_at` and a `reason` (`channel_tripped` / `account_restricted` / `rate_limited` / `throttled` / relogin), and usage records the real `provider` and `account`; the model catalog is cached per provider (`byProvider`) so a temporarily unavailable channel no longer wipes `sn-*` models, and an unknown model against a non-empty catalog is `model_not_found`; per-account Raccoon throttling (default min interval 10s with 0–25% jitter, 40 requests/hour per account, and a 30-minute ramp-up after risk-control recovery with doubled interval and halved hourly limit; configurable via `raccoonMinIntervalMs` / `raccoonHourlyLimit` / `raccoonRampUpMs`, 0 disables); session headers now use a random `X-RACCOON-Session-ID` per request and `X-RACCOON-Turn-ID` per attempt, and `X-RACCOON-Call-Kind` / `X-RACCOON-Title` are no longer sent

## [1.12.0] - 2026-12-15

### Added / 新增

- 商汤请求控制与可观测性：记录首字延迟 TTFT（usage schema v4 新列 `ttft_ms`，分位统计含 TTFT）；新增 `raccoonFirstTokenTimeoutMs` / `raccoonChunkTimeoutMs` 空闲超时（默认 120000ms，`CBG_*` 可覆盖，0 关闭）；`reasoning_effort` 映射为 `extra_body.thinking`；识别上游排队业务码 10605 / `isQueued` 并等待重试（最多 3 次）· Raccoon observability and control: TTFT is recorded (usage schema v4 column `ttft_ms`, percentile stats include TTFT); new `raccoonFirstTokenTimeoutMs` / `raccoonChunkTimeoutMs` idle timeouts (default 120000ms, overridable via `CBG_*`, 0 disables); `reasoning_effort` maps to `extra_body.thinking`; upstream queueing (business code 10605 / `isQueued`) is detected and retried with backoff (up to 3 times)

### Fixed / 修复

- 缓存命中统计兼容 OpenAI 嵌套字段 `prompt_tokens_details.cached_tokens`（商汤等上游），顶层 `prompt_cache_hit_tokens` 保留兜底 · Cache-hit accounting now reads OpenAI-nested `prompt_tokens_details.cached_tokens` (used by Raccoon and other OpenAI-compatible upstreams), keeping the top-level `prompt_cache_hit_tokens` fallback

### Changed / 变更

- 管理台加载全面异步化：登录后并行拉取各页面数据，切换视图时后台刷新；操作后的刷新不再阻塞按钮；`/accounts` 商汤账单查询超过预算（`raccoonBillsBudgetMs`，默认 4000ms）先返回并标 `billsPending`，前端 5 秒后自动重拉；`/claims/status` 加 30 秒缓存、在途去重与 `force=1`；`/admin/vendor/*.js` 加 `Cache-Control: public, max-age=3600` 与 ETag/304，`/admin` 返回 `no-cache`；流转组件销毁时释放 WebGL 上下文并清理定时器 · Admin console loads asynchronously: after sign-in every panel fetches in parallel and view switches refresh in the background; refreshes after actions no longer block buttons; `/accounts` returns early with `billsPending` when Raccoon billing exceeds its budget (`raccoonBillsBudgetMs`, default 4000ms) and the page re-polls after 5s; `/claims/status` is cached for 30s with in-flight dedupe and `force=1`; `/admin/vendor/*.js` send `Cache-Control: public, max-age=3600` with ETag/304 and `/admin` sends `no-cache`; the flow wall releases its WebGL context and timers on destroy
- 管理台定时签到日志默认只显示今天，更早记录收进可展开的折叠块（按上海自然日分组）；账号页与组合页的转发/分发规则说明同步补齐 018/019 机制：受限冷却与半开探测、商汤并发上限与 30 秒排队、429 模型级冷却、10605 上游排队，以及商汤账单消耗与推理强度映射 · The admin console shows only today's scheduled check-in log by default and folds earlier records into a collapsed section (grouped by Asia/Shanghai calendar day); the account/combo routing guide is updated for 018/019 mechanics: restricted cooldowns with half-open probing, Raccoon concurrency cap with 30s queueing, 429 per-model cooldown, 10605 upstream queueing, plus Raccoon bill-backed spend and reasoning-effort mapping
## [1.11.0] - 2026-12-15

### Added / 新增

- 流转大屏接入真实数据：首屏回填最近 40 条历史事件，随后按用量 id 游标增量，机组阵列显示真实模型名，时间改为上海时区 `HH:MM` · Flow wall now shows real data: latest 40 historical events on first paint, then incremental updates by usage cursor, real model names and Asia/Shanghai `HH:MM` timestamps
- 顶部遥测改为「今日成功 / 今日积分 / 今日请求」，全部取自用量汇总 · Top telemetry now reports today's successes, credits and requests from the usage summary
- 商汤（raccoon）单账号并发上限默认 2，满载时排队等待槽位，超时返回 429 并带 `Retry-After` · Raccoon accounts are capped at 2 concurrent requests; when all slots are busy the gateway queues briefly and then answers 429 with `Retry-After`
- 429 `user_model_rate_limited` 归类为账号×模型级限流，冷却默认 25 分钟 · Upstream `429 user_model_rate_limited` is treated as a per-account-per-model cooldown (25 minutes by default)
- 风控受限到期后半开探活：只放行该账号 1 个探测请求，成功即恢复 · After a risk-control cooldown expires the account gets a single half-open probe; a success restores it

### Changed / 变更

- 商汤 200108/200109 风控改为账号级受限冷却（200109 基准 3 小时、200108 基准 12 小时，连续命中翻倍封顶 24 小时，成功清零），不再因单个账号命中就整渠道永久熔断 · Raccoon risk-control hits now trigger per-account cooldowns (3h base for 200109, 12h for 200108, doubling up to 24h, cleared on success) instead of permanently tripping the whole channel
- 仅当渠道全部启用账号在 10 分钟内都被风控受限时，自动暂停渠道 1 小时并可到期自动恢复 · The channel is auto-paused for an hour only when every enabled account was restricted within 10 minutes, and resumes automatically
- 商汤客户端身份补稳定 `client_device_id` 与 `X-RACCOON-*` 会话头 · Raccoon requests now carry a stable `client_device_id` and `X-RACCOON-*` session headers
- 管理台账号行显示风控受限时间，渠道横幅显示自动暂停与到期恢复提示 · The admin console shows restriction expiry per account and auto-pause banners per channel
- 流转大屏不再自我轮询，只接受管理台单向推送，并移除示例数据占位文案 · The flow wall no longer polls itself; the admin console pushes data and placeholder text is gone
- 可配置项新增 `raccoonMaxConcurrency` / `raccoonQueueTimeoutMs` / `raccoonModelRateLimitMs`（均有 `CBG_*` 环境变量） · New settings `raccoonMaxConcurrency`, `raccoonQueueTimeoutMs` and `raccoonModelRateLimitMs` (each with a `CBG_*` environment variable)

### Fixed / 修复

- 商汤本地 Agent 指纹对齐官方 Electron/Box-Agent（`X-Client-*` 头），补齐 OpenAI SDK 默认头与流式 `stream_options.include_usage` · Raccoon fingerprint aligned with the official desktop agent, missing OpenAI SDK headers and streaming `stream_options.include_usage` added
- 列表模型接口取号后未释放槽位导致泄漏 · Listing models no longer leaks an account slot
# Changelog

本项目的重要变更记录在此。格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。

All notable changes are documented here. Format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), versioning follows
[Semantic Versioning](https://semver.org/).

## [1.10.0] - 2026-12-11

### Changed / 变更

- 商汤账号的今日消耗改从上游账单读取，并在管理台标注为「积分（账单）」
  · Raccoon daily spend now comes from upstream bills and is labeled as bill credits in the admin console
- 账单查询带 60 秒缓存和同账号在途去重，避免刷新管理台时反复请求上游
  · Bill queries are cached for 60 seconds and deduplicated per account to avoid repeated upstream requests

### Fixed / 修复

- 商汤账号即使本地没有 usage 记录，也能在账号页显示当天真实账单消耗
  · Raccoon accounts without local usage records now show real daily bill spend on the accounts page
- CodeBuddy 账号仍按原有 credit 展示消耗，不会被商汤账单逻辑覆盖
  · CodeBuddy accounts keep showing their original credit spend and are not overridden by Raccoon bill data

---

## [1.9.0] - 2026-12-11

管理台新增「流转」视图：在已有 admin key 鉴权下查看每个请求穿过调用端、闸门、调度、模型、账号与计量的过程。

### Added / 新增

- 管理台导航新增「流转」入口；展示全部账号（含停用账号）、动态模型通道与六阶段流转动画
  · Added a protected Flow view to the admin console: every account, live model channels, and a six-stage request animation
- 新增受 admin key 保护的 `/admin/api/flow/events`，以 usage id 游标增量返回有界事件页；支持 `cursor=latest` 首帧对齐，避免回放历史
  · Added `/admin/api/flow/events` behind the admin key, with bounded id-cursor pagination and `cursor=latest` bootstrap to avoid replaying history
- 流转计量直接取 usage summary/groups（含失败），并显示在线/降级/停滞状态
  · Flow meters read usage summary/groups (including failures) and show online/degraded/stale status
- 流转视图把业务失败请求与查询异常分开显示，阶段/账号/模型高亮支持多事件重叠
  · Flow view separates failed requests from query errors; stage/account/model highlights support overlapping events
- 今日请求数按渠道与账号区分，避免同名账号互相串数
  · Today's request count is keyed by provider and account so duplicate nicknames stay separate

---

## [1.8.0] - 2026-12-11

接入 DSH 时暴露的两个问题：推理强度选不了，以及带 developer 消息的请求被上游拦下。

### Added / 新增

- 模型接口声明推理档位（low / medium / high），客户端可选择推理强度
  · Models declare reasoning efforts so clients can offer a strength picker
- 组合路由同样声明推理档位（仅当全部主成员都支持推理时）
  · Combos declare reasoning efforts when all primary members support reasoning

### Fixed / 修复

- 修复 DSH 请求返回 502 `template_blocked`：上游按消息角色拦截，任何
  `developer` 消息都会被拒。现将 developer 消息转为 system
  · Fixed 502 template_blocked from DSH: the upstream rejects any `developer`
  message by role, so developer messages are converted to system
- 商汤余额正确区分即将过期的每日积分与长期奖励积分，账号页可见过期额度
  · Raccoon balances now separate expiring daily points from long-lived rewards,
  so the account page shows what is at risk

### Changed / 变更

- 账号列表列顺序调整为：账号、余额、今日消耗、状态、限流、有效期、续期、按钮
  · Account table reordered to account, balance, today's spend, status, limits,
  expiry, renewal, actions

---

## [1.7.0] - 2026-12-10

组合路由从「能用」做到「用对」，账号与模型的展示也补上了辨识信息。

### Added / 新增

- 账号按手机号显示，不再混用昵称与英文名；没有手机号的渠道退回昵称
  · Accounts are identified by phone number rather than nicknames
- 组合出现在模型列表里，以 `combo/名称` 形式给出，并写明成员顺序
  · Combos appear in the model list as `combo/<name>` with their member chain
- 模型列表标注渠道，并区分「同名」（同一模型多渠道）与「重名」（不同模型撞名）
  · The model list shows each model's channel and distinguishes a model offered
  by several channels from two different models sharing a display name
- 账号余额低于 1000 标红、达到 1000 标绿
  · Balances are red below 1000 and green at or above it
- 账号页说明默认选号规则，组合页说明分发规则
  · The accounts page documents the default selection order; the combo page
  documents how traffic is distributed
- 接入方式页并列说明「直接指定模型」与「组合路由」两种调用方式及取舍
  · The access page sets out both ways to call a model and when to pick which

### Fixed / 修复

- 组合把 `combo/名称` 原样发给上游，导致 CodeBuddy 成员全部报
  `service info not found`，请求实际只走商汤。现按成员改写模型字段
  · Combos forwarded `combo/<name>` upstream, so every CodeBuddy member failed
  with `service info not found` and traffic silently went to one channel only
- 组合在主渠道第一个账号失败时就切到下一个渠道，等于换了模型。现在先试完
  本渠道的账号
  · A combo switched channels as soon as one account failed, changing the model
  along with it; it now exhausts the channel's accounts first
- 组合在模型缓存命中时不出现，新建的组合要等缓存过期才可见
  · Newly created combos stayed invisible until the model cache expired
- 商汤的每日积分说明与交互仍停留在旧规则（自动发放），与实际的手动领取不符
  · Raccoon's wording still described the previous automatic-grant rules

### Changed / 变更

- 商汤的「补领」改为「领取」，并说明领取需在浏览器完成
  · Raccoon's top-up action is now described as claiming, done in a browser

---

## [1.6.0] - 2026-12-10

每日积分与通知的一轮补全：codebuddy 可定时自动领取，商汤因为上游改成手动
领取而改为如实报状态；企业微信通知在管理台就能配好。

### Added / 新增

- 每日签到：codebuddy 账号自动领取积分，可在管理台设定时任务每天定点执行
  · Daily check-in: codebuddy credits are claimed automatically, on a schedule
  you set in the console
- 企业微信通知：在管理台直接配置 webhook，接入步骤写在页面里，可发送测试消息
  · WeCom notifications configured from the console, with setup steps inline
  and a test button
- 商汤模型目录改读上游真实接口，可见模型由 4 个增至 8 个，并带出上下文窗口、
  输出上限与计费倍率 · Raccoon model catalogue is read from the upstream,
  growing the visible set from 4 to 8 with context windows and rates
- 商汤积分待领取时在账号页提示，并推送到企业微信
  · Pending Raccoon points are surfaced on the accounts page and pushed to WeCom

### Changed / 变更

- 商汤补领积分改为跳转官网完成，不再内嵌验证码
  · Raccoon top-up hands off to the official page instead of embedding the captcha
- 商汤设备 ID 改为读取客户端真实文件，并支持环境变量覆盖
  · Raccoon device id is read from the client's own files, with environment overrides

### Fixed / 修复

- 商汤改为手动领取后，定时任务不再假装签到，改为如实报告领取状态
  · After the upstream moved to manual claiming, the scheduler reports the real
  status instead of pretending to sign in
- 商汤账单里时间字段不合法时，签到流程不再整体崩溃
  · An unparseable timestamp in the Raccoon ledger no longer takes down the
  whole check-in

### Security / 安全

- 企业微信 webhook 地址只保存不回显，并在保存前校验域名，避免被用来向任意
  地址发起请求 · The WeCom webhook is stored but never echoed back, and is
  validated against the official domain before saving

### 升级说明 / Upgrade notes

商汤的每日积分已改为**手动领取**（上游 2026-12-09 公告）。本版本不再尝试
自动领取，而是检查状态并在未领时提醒——领取本身需要在浏览器里完成。

Raccoon daily points are now claimed manually (upstream notice, 2026-12-09).
This release no longer attempts to claim automatically; it reports status and
reminds you instead.

---

## [1.5.1] - 2026-12-10

商汤渠道的客户端指纹改为按真实抓包取值，并修复商汤模型被派到错误渠道。

Raccoon's client fingerprint now comes from a real capture, and raccoon
models no longer get routed to the wrong channel.

### Fixed / 修复

- 商汤请求头四处取值错误（全部按官方客户端实测纠正）· Four raccoon header values were wrong; all now taken from a live capture
  - `X-Client-Version`：`v1.3.0` → `1.3.0`
  - `X-Client-Name`：`@raccoonoffice-desktop` → `raccoon-work`
  - `Origin`：`https://xiaohuanxiong.com` → `raccoon-desktop://shell`
  - `User-Agent` 内核：`Chrome/126 Electron/31.2.1` → `Chrome/146.0.7680.72 Electron/41.0.1`
- 商汤模型经网关调用时被派到 CodeBuddy 账号，上游返回 `service info not found` · Raccoon models were routed to CodeBuddy accounts through the gateway
- UA 含中文导致 `fetch` 抛 `Cannot convert argument to a ByteString`，请求从未发出 · The UA contains a Chinese product name; fetch rejected it before the request left the process

### Changed / 变更

- 对话主路径改用 `pickForModel()`：先按模型目录确定渠道，再在渠道内选号 · The chat path now uses `pickForModel()`: resolve channels from the model catalogue, then rank accounts within them
- `X-Client-Device-ID` 按账号生成独立 UUID，避免多账号被关联 · Per-account device IDs so several upstream accounts are not correlated

### Notes / 说明

- 验证方式：用 mitmproxy 拦截官方客户端得到真实请求头，再以「网页登录 token + 客户端请求头」发一次请求，上游返回 200。登录方式不影响结果——上游校验的是请求头里的客户端标识。
- Verification: mitmproxy captured the official client's real headers; one request using a web-login token plus those headers returned 200. The login method does not matter - the upstream checks the client identity in the headers.

---

## [1.5.0] - 2026-12-10

从一个渠道变成一个网关。加入商汤渠道、组合路由、渠道级熔断，
界面全面按渠道重构。

From a single-channel proxy to a real gateway: multi-channel support,
combo routing, per-channel circuit breaking, and a UI that finally treats
"channel" as a first-class axis.

### Added / 新增

- 商汤（Raccoon）渠道：微信扫码登录 · Raccoon channel with WeChat scan login
- 组合路由 `combo/xxx`：同模型跨渠道分流，支持权重与兜底通道 · Combo routing for cross-channel distribution with weights and fallback members
- 渠道级熔断：高危错误停用整条渠道，人工解除 · Channel-level circuit breaker for high-risk upstream errors, manual recovery
- 全局续期与回填昵称 · Global token refresh and nickname backfill
- 按渠道分组的账号、模型、租户白名单视图 · Account, model and allowlist views grouped by channel
- 企业微信 webhook 告警（可配置，默认关闭）· WeCom webhook alerts, opt-in

### Changed / 变更

- 负载均衡改为两级：先按模型定渠道，再在渠道内选号 · Load balancing is now two-level: resolve channels by model, then rank accounts within the channel
- 商汤余额、昵称改为通过上游接口实时查询 · Raccoon balance and nickname now queried from upstream
- 租户白名单从扁平数组改为按渠道分组（旧格式读取仍兼容）· Tenant allowlists moved from a flat array to per-channel groups, read-compatible with the old shape
- 界面改为侧边栏布局，概览并入账号页 · Sidebar layout; overview merged into accounts
- 添加账号改为独立页面与分步流程 · Adding an account is its own view with a stepped flow

### Fixed / 修复

- 登录与对话请求硬编码走单一渠道，第二个渠道完全不可用 · Login and chat were hardcoded to one provider, making any second channel unusable
- 进入管理台时租户从不加载，面板永远显示「加载中」· Tenants never loaded on entering the console
- 白名单解析只认数组，分组格式被当成「不限」而静默放行一切模型 · Allowlist parsing only accepted arrays, so the grouped shape parsed as "unrestricted" and silently allowed everything
- 高危错误（风控/封禁）被归类为不可重试，一个号被封会让整个渠道报错 · High-risk errors were non-retryable, so one banned account broke the whole channel
- 同一上游用户扫码两次会产生两条账号记录 · Scanning twice created two accounts for one upstream user

### Security / 安全

- 新增 `AGENTS.md`：明确禁止对共享账号做批量探测（此前为查商汤协议对该账号
  连发约 40 次请求，触发风控封禁数小时）· New AGENTS.md rule forbidding batch
  probing against shared upstream accounts, after a ~40-request burst tripped
  Raccoon's risk control and banned the account for hours

### Notes / 说明

- 商汤手机号登录不可用：需要真实的阿里云滑块产物，服务端无法生成。只支持扫码。
- Phone-number login for Raccoon is not supported: it requires a genuine Aliyun
  slider token that cannot be produced server-side. Scan login only.

---

## [1.4.0] - 2026-12-10

显示每个账号的**真实积分余额**，并按到期紧迫度决定先烧哪个号。

Accounts now show their real credit balance, and selection burns the
soonest-expiring credits first.

### Added / 新增

- 账号余额：查询上游积分包，显示可用总量与即将过期部分 · Per-account balance from the upstream credit packages, showing total and the expiring portion
- 余额分级选号：15 天内到期的积分优先消耗，避免作废 · Expiry-aware selection: credits expiring within 15 days are burned first
- 账号今日消耗：credit 与 token 双口径，能看出免费模型在烧量而非花钱 · Per-account daily spend in both credit and token
- 上游额度快照入库（`quota_model` / `quota_percent` / `quota_reset_at`）· Upstream quota snapshots are recorded
- `usage` 表新增 `provider` 列，为多渠道铺路 · `usage` gains a `provider` column ahead of multi-channel support

### Changed / 变更

- 选号判据从「最久未用」升级为「余额分级 → 在途数 → 最久未用」· Selection now ranks by balance tier, then in-flight count, then last used

### Fixed / 修复

- 余额查询不得插在选号的关键路径上 —— 会破坏并发占位，实测 9 并发全落同一账号 · Balance lookups are kept out of the selection path; awaiting one there let 9 concurrent picks land on the same account

### Security / 安全

- 余额接口照官方客户端补齐请求头（`X-Product` / `X-Product-Code` / `X-User-Id` 等）· Balance requests mirror the official client headers

---

## [1.3.0] - 2026-12-08

配额支持按 token 计。免费模型的 credit 恒为 0，此前完全不受约束。

Quotas can now be measured in tokens. Free models report zero credits, so
they were previously unconstrained.

### Added / 新增

- 租户可分别设置日/月 token 配额，与 credit 配额并存；同时设置时任一超限即拒 · Per-tenant daily/monthly token quotas alongside credit quotas; either one tripping rejects the request
- 管理台的配额编辑改为四字段表单（日/月 × credit/token），不再连问四次 · Quota editing is a four-field form instead of four sequential prompts
- 模型白名单改为多选框，从 /v1/models 拉真实模型列表，带全选/清空/反选 · Model allowlist is a checkbox grid populated from the live catalog, with select-all/clear/invert
- 白名单里已从目录消失的模型仍会显示并标记，保存时不会静默丢弃 · Models no longer in the catalog stay visible and marked, so saving does not silently drop them
- 目录拉取失败时白名单退化为手动输入 · The allowlist falls back to manual entry when the catalog is unreachable

### Changed / 变更

- token 配额超限返回 **402**（额度用尽），credit 超限仍为 429（限流）· Token exhaustion returns 402; credit exhaustion stays 429
- 两者都超时优先报 credit —— 钱比量重要 · When both are exhausted, credit is reported first

### Fixed / 修复

- 免费模型的用量此前完全不纳入配额（实测一段时间的 191 条记录中 184 条 credit=0 但消耗 123 万 token）· Usage of free models was not counted against any quota at all
- 历史记录的 token 用量在升级时重算补齐，不留错误的零值 · Historical token usage is recomputed during upgrade rather than left at zero

### Security / 安全

- 配额字段拒绝负数与非数字，不再静默存成 NaN · Quota fields reject negative and non-numeric input instead of silently storing NaN

---
## [1.2.0] - 2026-12-08

管理台补齐租户管理与用量分析；修复三个实测发现的问题。

The console now covers tenants and usage; three measured defects fixed.

### Added / 新增

- 管理台「租户」页：创建、启停、改配额、改模型白名单、轮换 key、删除 · Tenant console: create, enable/disable, quotas, model allowlist, key rotation, delete
- 管理台「用量」页：按今天/7 天/30 天/全部筛选，按天/模型/租户/账号分组，成功率与 P95 延迟，最近 20 条明细 · Usage console with range filter, five grouping dimensions, success rate, p95 latency and recent calls
- 轮换后的 key 以模态框展示且必须手动关闭 —— 只显示一次，用 toast 会让人错过 · Rotated keys appear in a modal that must be dismissed, since they are unrecoverable

### Fixed / 修复

- 淘汰检查曾在**每个请求**上跑一次 COUNT(*)，500 万行实测 58.8ms 同步阻塞事件循环 · Pruning no longer runs on every request; the 58.8ms full-table COUNT is now checked once per 500 writes
- 删除租户未清理其用量，用同一 id 重建会继承旧额度（实测：重建后立刻显示已用 0.8/1）· Deleting a tenant now clears its usage, so recreating it does not inherit old spend
- CSV 导出曾静默截断 500 行，对账会丢数据 · CSV export pages through the full set and reports x-export-truncated when capped
- listRecent 未应用 rom/	o 过滤 · listRecent honours the time range

### Changed / 变更

- 删除租户的确认文案明确说明调用记录会一并删除 · The delete confirmation states that call history goes with it

---
## [1.1.0] - 2026-12-08

多租户与调用计量。每个调用方一把独立 key，可独立配额、独立模型白名单；
每次请求落一条可分析的记录。

Multi-tenancy and usage accounting. Each caller gets its own key with independent
quotas and model allowlists, and every request leaves an analysable record.

### Breaking Changes / 不兼容变更

- **Node 要求从 `>=20` 提到 `>=22.13`** · Node requirement raised from `>=20` to `>=22.13`

  用量统计依赖 `node:sqlite`，这个模块在 Node 20 不存在、22.13 之前需要 flag。
  Docker 镜像已改为 `node:22-alpine`。
  Usage accounting relies on `node:sqlite`, which does not exist in Node 20 and
  needed a flag before 22.13. The Docker image now uses `node:22-alpine`.

  **迁移**：不用 Docker 的话把 Node 升到 22.13+；用 Docker 的话重新构建即可。
  **Migration**: upgrade Node to 22.13+, or rebuild the Docker image.

### Added / 新增

- 多租户：每个租户独立 key、独立启停、独立日/月 credit 配额 · Multi-tenancy with per-tenant keys, enable/disable and daily/monthly credit quotas
- 模型白名单：可限制租户只能用哪些模型，`/v1/models` 也只列名单内的 · Per-tenant model allowlist; `/v1/models` only lists allowed models
- 调用记录：时间、请求 ID、租户、调用方、模型、账号、耗时、token、credit、错误类别 · Per-request records with timing, tokens, credit and error kind
- 用量查询 API：按租户/模型/账号/时间过滤，按天/模型/租户/账号分组聚合 · Usage query API with filtering and grouping
- 延迟分位（P50/P95/P99），只统计成功请求 · Latency percentiles over successful requests
- CSV 导出明细 · CSV export
- 可选 `X-Client-Name` 头，区分同一租户内的不同调用来源 · Optional `X-Client-Name` header
- 响应头 `X-Request-Id`，与记录里的 `rid` 对应，便于对账 · `X-Request-Id` response header matching the recorded `rid`
- 500 万条上限，超出按时间淘汰最旧的 · 5M row cap with oldest-first pruning

### Changed / 变更

- `accessKey` 改为「默认租户」的 key，旧调用方无需改动 · `accessKey` becomes the default tenant's key; existing callers keep working

### Security / 安全

- 租户 key 只存 sha256，不存明文；管理接口永不返回 key · Tenant keys are stored as sha256 only; admin responses never return them
- 轮换 key 后旧 key 立即失效 · Rotating a key invalidates the old one immediately


首个稳定版本。`/v1/*` 的接口形态在此版本冻结。

First stable release. The `/v1/*` interface shape is frozen as of this version.

### Added / 新增

- 多账号轮换，并发请求按在途数分摊 · Multi-account rotation with in-flight-aware distribution
- 限流记忆按「账号 × 模型」二维记录，精确到上游给出的 `resetAt` · Rate-limit memory is per account and per model, pinned to the upstream `resetAt`
- 单请求内自动换号重试（429 / 401 / 403 / 5xx）· In-request failover across accounts
- token 临期自动续期，失败进入冷却并在冷却到期后重试 · Automatic token refresh with cooldown-and-retry on failure
- Web 管理台：账号增删启停、浏览器内登录、模型倍率与促销、整体启停 · Web console for account management, in-browser login, model pricing and service toggle
- `/v1/models` 返回计费倍率与生效中的促销价 · `/v1/models` reports credit rates and active promotions
- Docker / systemd / 裸跑三条部署路径 · Three deployment paths: Docker, systemd, plain process

### Changed / 变更

- `reasoning_content` 与 `tool_calls` 全量透传，思考内容与工具调用不丢失 · `reasoning_content` and `tool_calls` pass through intact

### Fixed / 修复

- 客户端断开后上游仍在生成、继续计费 —— 判据改为监听响应而非请求 · Upstream generation stops when the caller disconnects (the signal now watches the response, not the request)
- 流式中途断连不再伪造 `[DONE]`，改发 error 帧 · Stream interruptions emit an error frame instead of a fabricated `[DONE]`
- 并发请求集中落到同一账号（在途占位改在 await 之前完成）· Concurrent requests no longer pile onto one account
- 403 不再让整池永久失效，与 401 分开处理并带冷却 · A 403 no longer permanently disables the pool; it is handled separately from 401 and expires on a cooldown
- 日志写入失败不再导致进程崩溃循环，且加入轮转 · Log write failures no longer crash-loop the process, and logs now rotate

### Security / 安全

- 上游凭据永不出现在任何 API 响应中 · Upstream credentials never appear in any API response
- 管理密钥与调用密钥分离，限制密钥泄露的爆炸半径 · Separate admin and caller keys to limit blast radius
