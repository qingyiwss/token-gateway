# Token Gateway

把多个账号的池子，包装成一个 **OpenAI 兼容的反向代理**。

一个进程，多个账号，对外只暴露标准 `/v1/chat/completions` 与 `/v1/responses`。任何支持 OpenAI 协议的
客户端、agent 框架、SDK 都能直接接进来，不需要知道背后有几个账号、哪个被限流了。

```
你的 agent / 应用  →  gateway.example.com/v1  →  这个网关  →  上游账号池
   （OpenAI 协议）                            （选号/换号/限流记忆）   （多个账号轮换）
```

---

## 它解决什么问题

单个免费账号有额度上限，且**额度是按「账号 × 模型」分开算的**——A 模型用完了，
B 模型还能用；换个账号，A 模型又能用。

手工维护这件事很痛苦：哪个账号还能用？什么时候解禁？token 过期了怎么续？
本项目把这些自动化：

- **槽位 + 重评步长**——渠道内先粘住当前槽位账号，消耗攒满步长（CodeBuddy 默认 100 分、商汤 300 分）才重新评估：额度耗尽（402）软排后 → 积分包最快到期 → 余额档 → 在途数 → 最久未用
- **限流记忆**——上游返回「将于 X 时刻重置」，就精确记住到 X，期间跳过该账号的该模型；402 额度耗尽按恢复时刻软排后
- **自动换号重试**——单个请求内遇到限流/鉴权/5xx 自动切下一个账号，调用方无感；风控受限按渠道规则冷却账号或整渠道短暂暂停
- **会话粘性路由 + 活跃会话错峰占槽**——同一会话多轮优先粘回原账号以保住 Prompt Cache，多并发会话自动分散到不同账号
- **自动续期**——token 临期前用 `refresh_token` 静默续期；多实例共用账号时可用 `CBG_AUTO_REFRESH=0` 让从实例只手动续期
- **积分包 T-2 天到期企微提醒 & 渠道风控自动熔断告警**——积分包临近到期、渠道被风控熔断或自动暂停时主动推送企业微信
- **现代极简浅色 Web 管理台**——总览、实时流转、用量、账号池、组合路由、模型、租户与系统设置；支持 Docker / systemd / Windows 零依赖系统托盘运行

---

## 快速开始

```bash
# 1. 部署（详见 docs/DEPLOY.md）
git clone https://github.com/qingyiwss/token-gateway.git /opt/token-gateway
bash /opt/token-gateway/scripts/install.sh
# → 打印 accessKey 与 adminKey，存好

# 2. 配 HTTPS 反代（Caddy，模板见 scripts/Caddyfile.example）

# 3. 打开 https://你的域名/admin，用 adminKey 登录，点「添加账号」
```

然后就能用了：

```bash
curl https://你的域名/v1/chat/completions \
  -H "Authorization: Bearer <accessKey>" \
  -H "Content-Type: application/json" \
  -d '{"model":"auto","messages":[{"role":"user","content":"你好"}]}'
```

Python（官方 OpenAI SDK）：

```python
from openai import OpenAI

client = OpenAI(api_key="<accessKey>", base_url="https://你的域名/v1")
r = client.chat.completions.create(
    model="auto",
    messages=[{"role": "user", "content": "你好"}],
)
print(r.choices[0].message.content)
```

Node：

```js
import OpenAI from 'openai'

const client = new OpenAI({ apiKey: '<accessKey>', baseURL: 'https://你的域名/v1' })
const r = await client.chat.completions.create({
  model: 'auto',
  messages: [{ role: 'user', content: '你好' }],
})
```

---

## 支持的能力

| 能力 | 说明 |
|---|---|
| `GET /v1/models` | 列出可对话模型，含上下文窗口、计费倍率、促销价 |
| `POST /v1/chat/completions` | 流式 / 非流式 |
| `POST /v1/responses` | 流式 / 非流式；面向 Codex CLI（`wire_api = "responses"`）等 Responses 客户端，文本与函数工具可用 |
| `reasoning_content` | 思考内容透传，不丢 |
| 推理档位 | 请求未指定 `reasoning_effort` 时默认按中档 `medium` 下发（显式指定以调用方为准）；`/v1/models` 声明各模型可用档位 |
| `tool_calls` | 工具调用透传，含增量分片聚合 |
| 多账号负载均衡 | 见下文 |
| Web 管理台 | 流转总览、账号管理、添加账号、租户、组合路由、用量、模型清单、接入方式、通道参数、通知 |

Responses API 通过把请求转成 Chat Completions 复用现有账号池、组合路由、重试与用量记录；
目前不做服务端状态存储，`previous_response_id`、`store` 不生效，网络搜索、namespace 等内置工具忽略，只转换顶层 `function` 工具。
Codex 的 `instructions` / `developer` 原文会在 CodeBuddy 渠道前插到首条用户消息（系统槽位仍保持中性化），其他渠道按普通 system 消息下发。

---

## 渠道

一个网关可以同时挂多个渠道，每个账号记得自己属于哪个渠道；选号、模型目录、
签到都按渠道分别处理，`/v1/models` 是**所有渠道的并集**。

| 渠道 id | 名称 | 登录方式 | 每日签到 |
|---|---|---|---|
| `buddy` | CodeBuddy（企鹅） | 浏览器 OAuth，网关轮询收号 | 自动 |
| `raccoon` | Raccoon（商汤） | 微信扫码 | 需人工（有滑块） |
| `codearts` | CodeArts（华为云码道） | 浏览器授权后**粘贴回调链接** | 自动 |
| `sensenova` | SenseNova（日日新 Token Plan） | **API Key 导入**（支持一账号多 key） | 无需签到 |

SenseNova 的特殊之处：

- **文档化接口，不是逆向**——`https://token.sensenova.cn/v1`，`Authorization: Bearer <API Key>`，
  请求体按 OpenAI 格式直传；`/v1/models` 不可用时退回内置白名单，不会让模型目录变空。
- **账号 × key**——同一个上游账号可以导入多把 key：`POST /admin/api/accounts/import`
  传 `{ "provider": "sensenova", "group": "账号名", "keys": ["sk-1", "sk-2"] }`，
  同组 key 共享 RPS/额度冷却（429 按文案分 rps / tpm / 额度墙）。单条
  `{ "api_key": "sk-..." }` 也可直接导入（未写 provider 时按 sensenova 处理）。
  管理台里也有入口：**添加账号 → SenseNova → 填账号名（可选）+ 每行一把 key**。

CodeArts 的两点特殊之处：

- **登录要粘贴一次**——授权后浏览器会跳到一个本机没有监听的回调地址（打不开是正常的），
  把地址栏整段贴进管理台即可换票。不依赖自定义协议，也不用占用回调端口。
- **凭据是 AK/SK + 临时安全令牌**，走 SigV4 签名；AK/SK 每次续期都轮换，
  所以身份键取令牌里的用户标识而不是密钥本身。

## 多租户与计量

每个调用方一个独立租户，独立 key、独立配额、独立模型白名单。

### 租户

管理台「租户」页可以创建。创建后返回的 key **只显示一次**——之后只能轮换，不能查回。
数据库里只存它的 sha256。

| 能力 | 说明 |
|---|---|
| 独立 key | 每个租户一把，43 字符 |
| 启停 | 停用后该租户的所有请求返回 403 |
| 日/月配额 | 按 credit 计；超限返回 429 + 重置时刻 |
| 模型白名单 | 留空表示不限；`/v1/models` 也只列名单内的 |
| 轮换 key | 旧 key 立即失效 |

**兼容**：原有的 `accessKey` 自动成为「默认租户」的 key，现有调用方不用改任何东西。

### 准入顺序

```
key 无效           → 401（不记录，无法归属）
租户停用           → 403 tenant_disabled
模型不在白名单     → 403 model_not_allowed（不消耗配额）
配额用尽           → 429 quota_exceeded + reset_at
以上都过           → 选号 → 调上游
```

白名单先于配额：越权请求不该消耗额度，也不该让你误以为额度被用了。

### 调用记录

每次请求落一行到 `usage.db`，包含：

`时间 / 请求 ID / 租户 / 调用方 / 渠道 / 模型 / 账号 / 是否流式 / 成败 / 状态码 / 耗时 / prompt tokens / completion tokens / 缓存命中 / credit / 错误类别 / 首字耗时 / reasoning / 错误码与错误信息 / 配额模型与重置时刻`

**不记录** prompt 正文与响应正文。

SenseNova（日日新）渠道对上游强制流式并显式带 `stream_options.include_usage`：上游只在流式最后一帧给 usage，不这么做这条渠道的 token 数永远是 0。用量页因此多一块「SenseNova 滚动窗口」：5 小时窗口（官方按固定时刻切换，默认参考锚点 08:47，实际重置时刻因账号而异）对照 120,000 上限，近 7 天滚动对照 1,200,000 上限。**token 数不是积分**，块里只是上限参考。


调用方可以带 `X-Client-Name` 头标记来源（如同一租户下的不同 agent）；
响应头会返回 `X-Request-Id`，与记录里的 `rid` 对应。

### 分析

```bash
# 按模型聚合最近 7 天
GET /admin/api/usage?from=<ms>&groupBy=model

# 某个租户的用量与延迟分位
GET /admin/api/usage?tenant=agent-a

# 最近的失败请求
GET /admin/api/usage/recent?failOnly=1&limit=50

# 只看某个渠道（如 sensenova）的用量
GET /admin/api/usage?provider=sensenova&groupBy=model

# 导出 CSV
GET /admin/api/usage/export
```

返回里包含成功率、失败分布、P50/P95/P99 延迟。

**容量**：上限 500 万条（每条约 145 字节，≈720 MB），超出按时间淘汰最旧的。
实测 100 万条下按租户聚合 148 ms、单条按 ID 查 55 ms。

---

## 负载均衡怎么做的

每个请求先由模型 ID 确定渠道（跨渠道同 ID 的模型按渠道轮换），再在该渠道的账号里选一个号：

```
① 过滤  排除：已停用 / 需重新登录或重登冷却 / 被熔断的渠道 / 本请求已试过 /
         对该模型已限流 / 正在风控受限冷却（受限号不在候选里）
   ↓
② 粘性  命中会话且未超上限、首选账号未硬不可用 → 优先用原账号（满载/节流就排队）
   ↓
③ 槽位  该渠道启用槽位时，先看当前槽位账号是否可用且没攒满重评步长
         （CodeBuddy 默认 100 分、商汤 300 分）→ 没满且未被其它活跃会话占用就直接用它
   ↓
④ 重评  攒满、槽位失效或无粘性可用 → 该渠道全部可用号一起比，字典序：
         额度耗尽（402 软排后） → 超限规避号排后 → 活跃会话占用数升序
         → 积分包最快到期 → 余额档 → 在途数 → 最久未用
         （候选集永不因额度剔除，重评出来的可能还是原号、计数归零）
   ↓
⑤ 占位  立即 inflight +1（必须在任何 await 之前，否则并发会选出同一个）
   ↓
⑥ 失败  还回占位，试同渠道下一个账号；同渠道试完才换渠道（组合路由）
```

槽位是「粘住当前号直到消耗攒满步长」，不是定时轮班；额度是排序规则，不是资格过滤。

### 会话粘性（044）

同一个会话（`x-session-id` 请求头 → 请求体 `prompt_cache_key` → 首条 `user` 文本的 sha256 前 16 位，按此优先级；键还包含租户与原始模型/组合名）会记住上次成功用的 `(provider, model, accountId)`，多轮优先粘回原账号以保住 Prompt Cache 与商汤会话连续性。

- **活跃错峰**：最近 `CBG_SESSION_ACTIVE_MS`（默认 5 分钟）内有请求的会话算活跃占槽；新会话优先选活跃会话占用数最少的账号（例如 3 个会话 / 6 个号会自动分散且各锁各的）。
- **单会话归拢**：只有一个活跃会话（或旧会话已超 5 分钟活跃窗）时，占用数全为 0，自动退化回原来的「最快到期积分优先」单槽位行为。
- **故障换号**：绑定账号 402 / 429 / 401 / 风控 / 停用 / 熔断（或已排除）时立刻改绑；满载、节流这类暂时排队不换号。
- **上限换号**：`CBG_SESSION_MAX_SPEND` / `CBG_SESSION_MAX_REQUESTS`（默认 0 不限）达到上限后解绑并优先避开原号。
- **模型切换**：同一窗口把 `model` 从 `flash` 换成 `pro` 时，`routeTarget` 变化立刻启用新绑定，不被旧模型锁死。
- **组合路由**：在 `(provider, model)` 层再粘一层，尊重主备（`fallbackOnly`）与权重；新会话的同级主通道成员按「免费（`free === true`，含限时 0 倍率）且渠道有可用账号 → 最快到期 `earliestExpireAt` → 活跃占用少 → 权重」排序，备用通道不变。兜底通道（`fallbackOnly`）同样按「最快到期 → 活跃占用少 → 权重」排序（046）。老会话绑定失效先在本渠道换号，该渠道全不可用才按原计划降级到下一成员。
- **纯内存**：重启清零；容量上限 2000 条 LRU。`/health` 返回 `sessions: { activeSessions, stickySessions }`；参数可在管理台「通道参数」页或 `GET/POST /admin/api/settings/session` 热改。

### 限流是「账号 × 模型」二维的

```js
limits: { "some-model-id": 1796700539000 }   // 该账号对该模型的解禁时刻
```

账号 A 对某个模型限流，**不影响**它跑其它模型。

### 失败怎么处理

| 上游返回 | 处理 | 换号重试 |
|---|---|---|
| 429 + `resetAt` | 按精确时刻记忆限流（模型级）| ✅ |
| 402 / 文案「积分不足」| 账号级额度耗尽：软排后，到恢复时刻（CodeBuddy 次日北京 0 点；商汤按台账采集点）| ✅ |
| 401 | 累计鉴权失败（10 分钟内 3 次 → 冷却 30 分钟）| ✅ |
| 403 | 视为风控，不判死账号 | ✅ |
| 5xx / 网络错误 | 直接换 | ✅ |
| `code 11140` | CodeBuddy 账号级风控受限：冷却该账号，本次不换号 | ❌（本次） |
| `code 200108 / 200109` | 商汤风控受限：冷却该账号（首次 3/12 小时，连续命中翻倍、封顶 24 小时，另加 0–30 分钟错峰），并暂停整条渠道 30 分钟、本次不换号 | ❌（本次） |
| `code 10605` | 上游排队：等待后重试，不算失败 | — |
| 400 / `code 11128` | system 提示词被拦，换号无用 | ❌ |

最多重试 3 次（`CBG_MAX_RETRIES` 可配），全试完才报错。

### ⚠️ 模型绝不自动切换

调用方指定什么模型，上游就收到什么模型。某个模型全池限流时，服务只**换账号**，
不会偷偷换成别的模型顶上——那会让你以为在用 A 实际在用 B，破坏可复现性。

- 指定模型全限流 → `429 rate_limit_error` + `reset_at`
- 指定不存在的模型 → `404 model_not_found`
- `auto` 是上游自己的一个模型，不是本服务的兜底

这条约束由静态测试锁死（`test/core.test.js`）。

---

## 管理台

浏览器打开 `https://你的域名/admin`，输入 `adminKey`。

现代极简浅色控制台，左侧 **3 组 8 项**：

- **监控**：`总览`（KPI 条、临期/异常条件告警横幅、渠道健康条、活跃会话粘性表——显示「渠道 · 账号昵称」、请求/积分/token 消耗并支持一键解绑）、`实时流转`、`用量日志`（按模型/渠道/租户/天聚合，含「缓存命中」列、SenseNova 滚动窗口与 CSV 导出）；
- **资源**：`账号池`（默认主号迷你进度条、活跃会话徽章一键跳转、余额/今日消耗/受限详情展开；右侧抽屉承接「添加账号」与精简版「选号与风控规则说明」）、`组合路由`、`模型目录`；
- **系统**：`租户与接入`（顶部 Tab 切换租户管理与接入示例）、`系统设置`（通道参数与会话粘性热改、定时签到、企微通知与 T-2 天积分到期提醒）。

**登录流程**：在「添加账号」页选择渠道 → 企鹅官方登录页 / 微信扫码 / 粘贴回调链接 → 你在那里完成登录 →
本服务轮询拿到 token 后自动入库。**密码与验证码只在官方页面填写，本服务接触不到。**

每个账号行的按钮按状态出现：

| 按钮 | 出现条件 | 作用 |
|---|---|---|
| 启用 / 停用 | 总是 | 是否参与选号 |
| 续期 | 账号带 `refresh_token` | 立即续期，不等定时巡检 |
| 重置状态 | 被标记「需重新登录」 | 清掉冷却，立刻重试 |
| 删除 | 总是 | 从池里移除 |

---

## 密钥体系

| 钥 | 用途 | 给谁 |
|---|---|---|
| **租户 key** | 调 `/v1/*` | 每个调用方一把，管理台创建 |
| `accessKey`（配置里）| 首次启动时作为「默认租户」的 key | 兼容旧部署，可继续用 |
| `adminKey` | 管后台 `/admin/*` | 只自己留着 |

分层的理由是控制爆炸半径：把网关 key 交给一个 agent，不该顺带让它能删你的账号；
给不同调用方不同的 key，才能分别限配额、分别停用、分别查用量。

租户 key 只存 sha256，管理接口永不返回明文。忘了只能轮换。

后台密钥写在 `/data/token-gateway/config.json`（权限 `600`）。

---

## 配置

环境变量（优先级高于 `config.json`）：

| 变量 | 默认 | 说明 |
|---|---|---|
| `CBG_PORT` | `8327` | 监听端口 |
| `CBG_HOST` | `127.0.0.1` | 监听地址，**别改成 0.0.0.0** |
| `CBG_ACCESS_KEY` | 自动生成 | 调用方密钥 |
| `CBG_ADMIN_KEY` | 自动生成 | 管理密钥 |
| `CBG_DATA_DIR` | `./data` | 数据目录（账号池、配置、日志）|
| `CBG_LOG_FILE` | 空（仅 stdout）| 日志文件路径 |
| `CBG_MODELS_TTL_MS` | `300000` | 模型目录缓存时长 |
| `CBG_UPSTREAM_TIMEOUT_MS` | `300000` | 上游超时 |
| `CBG_MAX_RETRIES` | `3` | 换号重试上限 |
| `CBG_WECOM_WEBHOOK` | 空 | 企业微信机器人 webhook（通知与熔断推送）|
| `CBG_AUTO_REFRESH` | `1` | 设为 `0` 关闭本实例自动续期（请求路径临期续期 + 定时巡检）；多实例共用账号时只让主实例开启，手动续期仍可用 |
| `CBG_SESSION_ACTIVE_MS` | `300000` | 会话活跃占槽窗口（毫秒），5 分钟内活跃会话占用账号，供新会话错峰避开 |
| `CBG_SESSION_TTL_MS` | `1800000` | 会话粘性保留时长（毫秒），30 分钟内回来仍优先粘回原账号 |
| `CBG_SESSION_MAX_SPEND` | `0` | 单会话在当前绑定账号最大累计积分，`0` 不限；达到后解绑换号 |
| `CBG_SESSION_MAX_REQUESTS` | `0` | 单会话在当前绑定账号最大累计请求轮数，`0` 不限；达到后解绑换号 |
| `CBG_BUDDY_SPEND_STEP` | `100` | CodeBuddy 槽位重评步长（积分）|
| `CBG_RACCOON_SPEND_STEP` | `300` | 商汤槽位重评步长（积分）|
| `CBG_BUDDY_MAX_CONCURRENCY` / `CBG_RACCOON_MAX_CONCURRENCY` | `5` / `3` | 渠道并发上限 |
| `CBG_BUDDY_MIN_INTERVAL_MS` / `CBG_RACCOON_MIN_INTERVAL_MS` | `500` / `1000` | 渠道最小请求间隔 |
| `CBG_BUDDY_QUEUE_TIMEOUT_MS` / `CBG_RACCOON_QUEUE_TIMEOUT_MS` | `30000` | 满载排队上限 |
| `CBG_BUDDY_RESTRICTED_PAUSE_MS` / `CBG_RACCOON_RESTRICTED_PAUSE_MS` | `7200000` / `1800000` | 风控受限时暂停整条渠道的时长 |
| `CBG_RACCOON_LEDGER` | 默认开 | 商汤台账（批次到期与消耗差）|
| `CBG_RACCOON_LEDGER_HOUR` / `CBG_RACCOON_LEDGER_MINUTE` | `8` / `0` | 台账采集时刻（北京时间）|
| `CBG_RACCOON_MODEL_RATE_LIMIT_MS` | `1500000` | 商汤模型限流记忆时长 |
| `CBG_RACCOON_BILLS_BUDGET_MS` | `4000` | 商汤账单查询同步预算 |

完整变量（含各渠道并发/限流/节流）见管理台「通道参数」页，或 `src/config.js`。
`config.json` 中的通道参数（`buddy*/raccoon*` 键）可在「通道参数」页热改，环境变量优先。

---

## 接口一览

| 路由 | 鉴权 | 说明 |
|---|---|---|
| `GET /health` | 无 | 服务状态 + 账号健康摘要 + 会话粘性摘要（`sessions`）|
| `GET /v1/models` | accessKey | 可对话模型（已滤掉内部别名）|
| `POST /v1/chat/completions` | accessKey | 对话，流式/非流式 |
| `POST /v1/responses` | accessKey | Responses 协议（文本 / `function` 工具，流式/非流式）|
| `GET /admin` | — | 管理台页面 |
| `GET /admin/api/accounts` | adminKey | 账号列表（脱敏，不含凭据；含余额/今日消耗/槽位/受限状态）；余额查不到时 `balanceError` 给出上游原因（`{ status?, code?, message }`，仅作展示，不代表账号失效）|
| `POST /admin/api/accounts/import` | adminKey | 批量导入凭据 |
| `POST /admin/api/accounts/:id/enabled` | adminKey | 启停单账号 |
| `POST /admin/api/accounts/:id/refresh` | adminKey | 立即续期 |
| `POST /admin/api/accounts/:id/reset-auth` | adminKey | 清除失败状态 |
| `DELETE /admin/api/accounts/:id` | adminKey | 删除账号 |
| `POST /admin/api/login/start` | adminKey | 发起登录，返回 authUrl |
| `GET /admin/api/login/poll?state=` | adminKey | 轮询登录结果 |
| `POST /admin/api/service/enabled` | adminKey | 整体启停 |
| `GET /admin/api/service/state` | adminKey | 服务开关状态 |
| `GET /admin/api/models` | adminKey | 模型清单（含倍率与促销）|
| `POST /admin/api/models/refresh` | adminKey | 刷新模型缓存 |
| `GET /admin/api/tenants` | adminKey | 租户列表（不含 key）|
| `POST /admin/api/tenants` | adminKey | 创建租户（响应含明文 key 一次）|
| `GET/PATCH/DELETE /admin/api/tenants/:id` | adminKey | 详情 / 改配额与白名单 / 删除 |
| `POST /admin/api/tenants/:id/rotate-key` | adminKey | 轮换 key（返回新明文一次）|
| `POST /admin/api/tenants/:id/enabled` | adminKey | 启停租户 |
| `GET /admin/api/usage` | adminKey | 用量查询与聚合 |
| `GET /admin/api/usage/recent` | adminKey | 最近明细（游标分页）|
| `GET /admin/api/usage/export` | adminKey | CSV 导出（上限 10000 行，超出标 truncated）|
| `GET /admin/api/flow/events` | adminKey | 流转事件（选号/换号轨迹）|
| `GET /admin/api/claims/status` | adminKey | 每日签到状态（30 秒缓存）|
| `POST /admin/api/claims/run` | adminKey | 每日签到；商汤进待领取流程 |
| `POST /admin/api/claims/prepare/:id` | adminKey | 商汤待领取准备（仅 raccoon 账号）|
| `POST /admin/api/claims/raccoon` | adminKey | 提交商汤积分领取 |
| `GET/POST /admin/api/settings/notify` | adminKey | 通知（企业微信 webhook）配置 |
| `POST /admin/api/settings/notify/test` | adminKey | 发送测试通知 |
| `GET/POST /admin/api/settings/channels` | adminKey | 通道参数（节流/并发/步长，热生效）|
| `GET/POST /admin/api/settings/session` | adminKey | 会话粘性参数（活跃窗/保留时长/单会话积分与请求上限，热生效；`0` 表示不限上限）|
| `GET/POST /admin/api/schedule` | adminKey | 定时签到配置（北京时间）|
| `POST /admin/api/schedule/run` | adminKey | 立即执行一次签到 |
| `GET /admin/api/channels` | adminKey | 渠道熔断与槽位状态 |
| `GET /admin/api/sessions` | adminKey | 活跃与粘性会话列表（含账号、请求数、积分与累计 token）|
| `DELETE /admin/api/sessions/:key` | adminKey | 一键解绑指定会话 |
| `POST /admin/api/channels/:id/clear` | adminKey | 解除单渠道熔断 |
| `POST /admin/api/channels/clear-all` | adminKey | 解除全部熔断 |
| `POST /admin/api/accounts/refresh-all` | adminKey | 全局续期（串行，并发请求 409）|
| `POST /admin/api/accounts/fill-nicknames` | adminKey | 回填昵称 |
| `GET/POST /admin/api/combos` | adminKey | 组合路由列表 / 新建 |
| `GET/PUT/DELETE /admin/api/combos/:name` | adminKey | 组合详情 / 修改 / 删除 |

---

## 已知约束

**1. system 提示词会被替换**

上游网关对请求体做 system 模板检测。所以本服务会把 system 整段换成中性文案
（`NEUTRAL_SYSTEM`），history / tools 原样保留。这意味着**调用方自己写的 system
提示词不会下发给该上游**。上游若改检测规则，这里可能重新失效（症状：`400 / code 11128`）。

**2. `refresh_token` 跨地域续期未长期验证**

已验证在异地 IP 上能续期一次，但 31 天周期内的稳定性未验证。失效会以
「需重新登录」出现在管理台，重新点登录即可。

**3. 多账号集中在一个出口 IP**

存在被上游风控的可能。已实测可正常使用，长期未知。

**4. 凭据以明文 JSON 落盘**

文件权限 `600`、root 属主，不做加密。单机部署下的取舍。

---

## 本地开发

```bash
# 全部测试（640+ 条离线单测 + 70 项真浏览器冒烟，不碰网络、不需要真实账号）
npm test

# 四道门禁（CI 同款）
node scripts/ui-lint.mjs src/ui.html
node scripts/ui-smoke.mjs        # 真浏览器冒烟，找不到 Chrome 时打印「跳过」
bash scripts/check-redaction.sh

# 本地起一份
CBG_PORT=8327 CBG_DATA_DIR=./data node src/index.js
```

无账号时 `/health` 正常返回，`/v1/*` 会提示「没有任何启用中的账号」。

部署细节见 **[docs/DEPLOY.md](docs/DEPLOY.md)**。
贡献前请读 **[CONTRIBUTING.md](CONTRIBUTING.md)**（含不可改动的协议常量清单）。

---

## 免责声明

本项目仅供**学习与研究**用途，用于理解 OpenAI 协议的网关实现、多账号调度、
限流记忆与 token 生命周期管理等工程问题。

使用本项目连接任何第三方服务，即表示你理解并自行承担：

- 该服务的使用条款（ToS）合规性由你负责
- 账号被限制、封禁或产生的任何费用由你承担
- 本项目不提供、不代理、不转售任何账号或额度

作者不对上述任何后果承担责任。如果你需要稳定的商用推理服务，请购买官方 API。

---

## License

[MIT](LICENSE)
