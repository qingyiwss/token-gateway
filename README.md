# Token Gateway

把多个账号的池子，包装成一个 **OpenAI 兼容的反向代理**。

一个进程，多个账号，对外只暴露标准 `/v1/chat/completions`。任何支持 OpenAI 协议的
客户端、agent 框架、SDK 都能直接接进来，不需要知道背后有几个账号、哪个被限流了。

```
你的 agent / 应用  →  gateway.example.com/v1  →  这个网关  →  上游账号池
   （OpenAI 协议）                            （选号/换号/限流记忆）   （多个账号轮换）
```

---

## 它解决什么问题

单个免费账号有每日额度，且**额度是按「账号 × 模型」分开算的**——A 模型用完了，
B 模型还能用；换个账号，A 模型又能用。

手工维护这件事很痛苦：哪个账号还能用？什么时候解禁？token 过期了怎么续？
本项目把这些自动化：

- **多账号轮换**——优先用最久没被用过的账号，并发时按在途数分摊
- **限流记忆**——上游返回「将于 X 时刻重置」，就精确记住到 X，期间跳过该账号的该模型
- **自动换号重试**——单个请求内遇到限流/鉴权/5xx 自动切下一个账号，调用方无感
- **自动续期**——token 临期前用 `refresh_token` 静默续期
- **Web 管理台**——账号增删启停、浏览器内登录、看模型倍率与促销

---

## 快速开始

```bash
# 1. 部署（详见 docs/DEPLOY.md）
git clone https://github.com/qingyiwss/token-gateway.git /opt/token-gateway
bash /opt/token-gateway/scripts/install.sh
# → 打印 accessKey 与 adminKey，存好

# 2. 配 HTTPS 反代（Caddy，模板见 scripts/Caddyfile.example）

# 3. 打开 https://你的域名/admin，用 adminKey 登录，点「登录新账号」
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
| `reasoning_content` | 思考内容透传，不丢 |
| 推理档位 | 请求未指定 `reasoning_effort` 时默认按中档 `medium` 下发（显式指定以调用方为准）；`/v1/models` 声明各模型可用档位 |
| `tool_calls` | 工具调用透传，含增量分片聚合 |
| 多账号负载均衡 | 见下文 |
| Web 管理台 | 账号管理、浏览器登录、模型清单、服务开关 |

---

## 渠道

一个网关可以同时挂多个渠道，每个账号记得自己属于哪个渠道；选号、模型目录、
签到都按渠道分别处理，`/v1/models` 是**所有渠道的并集**。

| 渠道 id | 名称 | 登录方式 | 每日签到 |
|---|---|---|---|
| `buddy` | CodeBuddy（企鹅） | 浏览器 OAuth，网关轮询收号 | 自动 |
| `raccoon` | Raccoon（商汤） | 微信扫码 | 需人工（有滑块） |
| `codearts` | CodeArts（华为云码道） | 浏览器授权后**粘贴回调链接** | 自动 |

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

`时间 / 请求 ID / 租户 / 调用方 / 模型 / 账号 / 是否流式 / 成败 / 状态码 / 耗时 / prompt tokens / completion tokens / 缓存命中 / credit / 错误类别`

**不记录** prompt 正文与响应正文。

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

# 导出 CSV
GET /admin/api/usage/export
```

返回里包含成功率、失败分布、P50/P95/P99 延迟。

**容量**：上限 500 万条（每条约 145 字节，≈720 MB），超出按时间淘汰最旧的。
实测 100 万条下按租户聚合 148 ms、单条按 ID 查 55 ms。

---

## 负载均衡怎么做的

选一个账号的流程：

```
① 过滤  排除：已停用 / 在「需重新登录」冷却期 / 本请求已试过 / 对该模型已限流
   ↓
② 分组  token 剩 >10 分钟的优先；都没有才用临期的
   ↓
③ 排序  在途请求数少的优先 → lastUsedAt 早的优先
   ↓
④ 占位  立即 inflight +1（必须在任何 await 之前，否则并发会选出同一个）
   ↓
⑤ 失败  还回占位，试下一个账号
```

**不是严格轮询**——没有游标，靠「谁最久没用谁先上」形成近似轮转。

### 限流是「账号 × 模型」二维的

```js
limits: { "some-model-id": 1796700539000 }   // 该账号对该模型的解禁时刻
```

账号 A 对某个模型限流，**不影响**它跑其它模型。

### 失败怎么处理

| 上游返回 | 处理 | 换号重试 |
|---|---|---|
| 429 + `resetAt` | 按精确时刻记忆限流 | ✅ |
| 401 | 累计鉴权失败（10 分钟内 3 次 → 冷却 30 分钟）| ✅ |
| 403 | 视为风控，不判死账号 | ✅ |
| 5xx / 网络错误 | 直接换 | ✅ |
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

能做的事：看账号列表与状态、单账号启停/删除、**登录新账号**、**手动续期**、
重置失败状态、看模型倍率与促销、整体启停服务。

**登录流程**：点「登录新账号」→ 弹出企鹅官方登录页 → 你在那里完成登录 →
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

---

## 接口一览

| 路由 | 鉴权 | 说明 |
|---|---|---|
| `GET /health` | 无 | 服务状态 + 账号健康摘要 |
| `GET /v1/models` | accessKey | 可对话模型（已滤掉内部别名）|
| `POST /v1/chat/completions` | accessKey | 对话，流式/非流式 |
| `GET /admin` | — | 管理台页面 |
| `GET /admin/api/accounts` | adminKey | 账号列表（脱敏，不含凭据）|
| `POST /admin/api/accounts/import` | adminKey | 批量导入凭据 |
| `POST /admin/api/accounts/:id/enabled` | adminKey | 启停单账号 |
| `POST /admin/api/accounts/:id/refresh` | adminKey | 立即续期 |
| `POST /admin/api/accounts/:id/reset-auth` | adminKey | 清除失败状态 |
| `DELETE /admin/api/accounts/:id` | adminKey | 删除账号 |
| `POST /admin/api/login/start` | adminKey | 发起登录，返回 authUrl |
| `GET /admin/api/login/poll?state=` | adminKey | 轮询登录结果 |
| `POST /admin/api/service/enabled` | adminKey | 整体启停 |
| `GET /admin/api/models` | adminKey | 模型清单（含倍率与促销）|
| `POST /admin/api/models/refresh` | adminKey | 刷新模型缓存 |
| `GET /admin/api/tenants` | adminKey | 租户列表（不含 key）|
| `POST /admin/api/tenants` | adminKey | 创建租户（响应含明文 key 一次）|
| `GET/PATCH/DELETE /admin/api/tenants/:id` | adminKey | 详情 / 改配额与白名单 / 删除 |
| `POST /admin/api/tenants/:id/rotate-key` | adminKey | 轮换 key（返回新明文一次）|
| `POST /admin/api/tenants/:id/enabled` | adminKey | 启停租户 |
| `GET /admin/api/usage` | adminKey | 用量查询与聚合 |
| `GET /admin/api/usage/recent` | adminKey | 最近明细（游标分页）|
| `GET /admin/api/usage/export` | adminKey | CSV 导出 |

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
# 跑测试（33 个，全部离线，不碰网络、不需要真实账号）
node --test test/core.test.js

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
