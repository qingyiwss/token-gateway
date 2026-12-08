# Changelog

本项目的重要变更记录在此。格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。

All notable changes are documented here. Format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), versioning follows
[Semantic Versioning](https://semver.org/).

## [1.0.0] - 2026-12-08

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
