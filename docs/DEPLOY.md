# 部署指南

从一台空机器到可以调用的 HTTPS 网关。

程序本身**不依赖任何特定平台**——Node 22.13+ 就能跑，不需要数据库、不需要编译。
下面给五条路径，按你的环境选一条。

| 路径 | 适用 | 难度 |
|---|---|---|
| [A. Docker](#a-docker推荐跨平台) | 任何支持 Docker 的机器（**推荐**）| ★ |
| [B. systemd](#b-systemdlinux-服务器) | 有 systemd 的 Linux | ★★ |
| [C. 裸跑](#c-裸跑任意环境) | macOS / Windows / WSL / 临时调试 | ★ |
| [D. 平台托管](#d-平台托管) | 云厂商容器服务 | ★★ |
| [E. Windows 托盘](#e-windows-托盘零依赖开机自启) | Windows 日常本机常驻 | ★ |

三条通用要求：

1. **Node 22.13+**（或用 Docker，镜像里已带）
2. **数据目录要独立于代码**——账号池与日志会持续增长
3. **对外必须走 HTTPS**——它是个 API 网关，明文传输密钥不可接受

---

## A. Docker（推荐，跨平台）

不挑发行版、不挑云厂商，升级只换镜像。

```bash
git clone https://github.com/qingyiwss/token-gateway.git
cd token-gateway

# 数据落在 ./data（宿主机目录，便于备份）
# ⚠️ 必须先建目录并把属主设为 10001（镜像内的非 root 用户），
#    否则启动报 EACCES: permission denied, open '/app/data/config.json.*.tmp'
mkdir -p data
sudo chown -R 10001:10001 data

docker compose up -d

# 看日志
docker compose logs -f

# 取密钥
cat data/config.json
```

自带 `restart: unless-stopped`、健康检查、日志轮转、`read_only` 文件系统、
非 root 运行。

**端口**：默认绑 `127.0.0.1:8327`（只本机可达），对外由反向代理上 HTTPS。
若你已经在云上用了负载均衡 / 安全组，也可以改成 `8327:8327` 直接暴露——
但**那样没有 HTTPS，等于明文传密钥**，除非前面还有 TLS 终止层。

**换数据目录**：改 `docker-compose.yml` 的 `volumes` 左侧路径，例如
`- /data/token-gateway:/app/data`。

**关于容器内的监听地址**：`CBG_HOST` 必须是 `0.0.0.0`（Dockerfile 已设好）。
容器内监听 `127.0.0.1` 会导致宿主机端口映射连不上——这是 docker-proxy 的行为，
不是程序问题。对外暴露范围由 `ports` 控制。

---

## B. systemd（Linux 服务器）

适合直接装在 VPS / 物理机上。

```bash
# 1. 装 Node 22（若已有可跳过；node:sqlite 需要 22.13+）
#    Debian/Ubuntu:
curl -fsSL https://deb.nodesource.com/setup_22.x | bash - && apt-get install -y nodejs
#    RHEL/Rocky/Alma:
#      curl -fsSL https://rpm.nodesource.com/setup_22.x | bash - && dnf install -y nodejs
#    Arch: pacman -S nodejs npm
#    Alpine（无 systemd，改用 Docker）

node -v   # 确认 >= 22.13

# 2. 放代码
git clone https://github.com/qingyiwss/token-gateway.git /opt/token-gateway
#    或手工上传解压到 /opt/token-gateway

# 3. 安装
bash /opt/token-gateway/scripts/install.sh
```

脚本会：建数据目录（700）→ 检查是否与 `/` 同盘（同盘警告）→ 迁移旧数据 →
写 systemd unit → 启动并打印两把密钥。

自定义路径：

```bash
bash install.sh /opt/my-path /data/my-path
```

**没有 systemd 的 Linux**（Alpine、OpenRC、s6、容器内）：脚本会明确告知并退出，
改用 Docker 或 `scripts/run.sh` 自己托管。

---

## C. 裸跑（任意环境）

macOS、Windows Git Bash / WSL、CI、临时验证。

```bash
git clone https://github.com/qingyiwss/token-gateway.git
cd token-gateway

# 一条命令（默认数据目录 ./data，监听 127.0.0.1:8327）
bash scripts/run.sh

# 或直接
CBG_DATA_DIR=./data node src/index.js
```

Windows 下也可以直接：

```powershell
$env:CBG_DATA_DIR=".\data"; node src\index.js
```

这种方式**没有开机自启和崩溃重启**，只适合调试。要长期跑请用 A、B 或 E。

---

## D. 平台托管

任何能跑容器或给 Node 运行时的平台都可以，只要满足三件事：

1. 设置环境变量 `CBG_DATA_DIR` 指向持久卷
2. 设置 `CBG_HOST=0.0.0.0`（平台需要从外部探测端口）
3. 在平台层做 HTTPS

| 平台类型 | 要点 |
|---|---|
| 阿里云 / 华为云 容器服务 | 用本仓库 `Dockerfile`；数据挂 NAS 或云盘到 `/app/data` |
| Railway / Render / Fly.io | 用 `Dockerfile`；挂持久卷；**免费层通常无持久盘，重启会丢账号池** |
| Kubernetes | ConfigMap 放环境变量，PVC 挂 `/app/data`；注意 `readinessProbe` 打 `/health` |
| NAS（群晖等）| 用 Docker Compose，数据目录指向群晖共享文件夹 |
| 树莓派 / 软路由 | 直接 Node 或 Docker，配置同上 |

⚠️ **无持久存储的平台不要用**：账号池在内存之外只存一份 JSON，
容器重启即丢，等于每次都要重新登录所有账号。

---

## E. Windows 托盘（零依赖开机自启）

适合 Windows 日常本机常驻。`scripts/win/tray.ps1` 与 `scripts/win/start-tray.vbs`
仅依赖 Windows 内置的 PowerShell 5.1 WinForms（.NET Framework），**零外部依赖**——
不需要额外安装任何 npm 包或第三方工具，有 Node 22.13+ 即可。

功能亮点：

- **单实例互斥**：同一用户重复启动会静默退出，不会起两份托盘
- **无黑框拉起网关**：`start-tray.vbs` 以隐藏窗口方式启动托盘，再由托盘后台拉起 `node src/index.js`
- **日志轮转**：网关输出追加写入 `<数据目录>\logs\gateway.log`，超过 2 MB 自动截断并保留末尾 2000 行
- **探活与自动拉起**：每 5 秒检查子进程存活并 `GET /health`（超时 3 秒）；子进程异常退出且端口未监听时自动拉起，连续崩溃超过 5 次后改为 30 秒重试
- **动态托盘状态**：图标悬停与右键菜单实时显示在线账号数与当前活跃会话数（颜色：在线绿 / 启动中黄 / 离线红）
- **右键菜单**：打开管理台 / 打开数据目录 / 查看日志 / 重启服务 / 开机自启 / 退出
- **一键开机自启**：右键「开机自启」即可注册或注销当前用户登录计划任务 `TokenGateway-Tray`，无需手工配置

示例（数据目录与端口换成你自己的，下面均为示例路径）：

```powershell
# 隐藏窗口启动托盘（推荐日常使用）
wscript.exe //nologo scripts\win\start-tray.vbs -DataDir .\data -Port 8327

# 或直接指定脚本（会显示 PowerShell 控制台，便于排障）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\win\tray.ps1 -DataDir .\data -Port 8327

# 只注册 / 只注销开机自启计划任务后退出
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\win\tray.ps1 -DataDir C:\token-gateway-data -Port 8327 -RegisterAutostart
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\win\tray.ps1 -DataDir C:\token-gateway-data -Port 8327 -UnregisterAutostart
```

> 长期运行建议把数据目录放在代码目录之外（如上面的 `C:\token-gateway-data`），
> 升级代码时账号池与日志不受影响。托盘只监听回环地址，对外仍需按下一节配 HTTPS 反代。

---

## HTTPS 反向代理（A/B/C 都需要）

网关只监听回环，对外由反向代理终止 TLS。

### Caddy（推荐，自动证书）

```bash
# Debian/Ubuntu
apt-get install -y debian-keyring debian-archive-keyring apt-transport-https curl
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' \
  | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' \
  | tee /etc/apt/sources.list.d/caddy-stable.list
apt-get update && apt-get install -y caddy

# 用仓库模板，换成你的域名
mkdir -p /etc/caddy/Caddyfile.d
sed 's/gateway\.example\.com/你的域名/' \
  ./scripts/Caddyfile.example > /etc/caddy/Caddyfile.d/token-gateway.caddy

# 确认主 Caddyfile 有 import 这一行（没有就加）
grep -q 'import /etc/caddy/Caddyfile.d/\*.caddy' /etc/caddy/Caddyfile \
  || echo 'import /etc/caddy/Caddyfile.d/*.caddy' >> /etc/caddy/Caddyfile

# 日志目录权限（漏了会 reload 失败）
mkdir -p /var/log/caddy
touch /var/log/caddy/token-gateway-access.log
chown -R caddy:caddy /var/log/caddy

caddy validate --config /etc/caddy/Caddyfile
systemctl reload caddy
```

> **`flush_interval -1` 不能删。** 没有它 Caddy 会缓冲 SSE，
> 流式变成「全部生成完再一次吐出」——对 agent 场景是致命的。

### nginx（已有 nginx 时）

```nginx
# ⚠️ SSE 必须关缓冲，且 read timeout 要长
location ~ ^/v1/(chat/completions|responses)$ {
    proxy_pass http://127.0.0.1:8327;
    proxy_buffering off;
    proxy_cache off;
    proxy_read_timeout 600s;
    proxy_http_version 1.1;
    proxy_set_header Connection '';
    chunked_transfer_encoding on;
}

location / {
    proxy_pass http://127.0.0.1:8327;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
}
```

证书用 certbot 或你已有的方案。重点仍是 `proxy_buffering off`。

### 其它代理

任何支持「流式透传 + 不缓冲」的反向代理都行。
判断标准：请求 `/v1/chat/completions` 或 `/v1/responses` 且 `stream: true` 时，
内容应该**逐块到达**而不是最后一次性到。

---

## 加账号

浏览器打开 `https://你的域名/admin`，输入 `adminKey`。

点 **「添加账号」** → 选渠道（CodeBuddy 浏览器 OAuth / 商汤微信扫码 / CodeArts 粘贴回调链接）→ 你完成登录 → 账号自动入库。
**密码与验证码只在官方页面填写，本服务接触不到。**

也可以用 API 批量导入：

```bash
curl -X POST https://你的域名/admin/api/accounts/import \
  -H "x-admin-key: <adminKey>" -H "content-type: application/json" \
  -d '{"accounts":[{"credential":{"access_token":"...","refresh_token":"...","expires_at":"..."}}]}'
```

---

## 验证

```bash
DOMAIN=https://你的域名
KEY=<accessKey>

curl -s $DOMAIN/health
curl -s $DOMAIN/v1/models -H "Authorization: Bearer $KEY"

curl $DOMAIN/v1/chat/completions \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"model":"auto","messages":[{"role":"user","content":"你好"}]}'

# 流式：应逐行到达，不是一次性
curl -N $DOMAIN/v1/chat/completions \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"model":"auto","stream":true,"messages":[{"role":"user","content":"数到五"}]}'
```

---

## 运维

### Docker

```bash
docker compose logs -f
docker compose restart
docker compose pull && docker compose up -d   # 升级
```

### systemd

```bash
systemctl status token-gateway
systemctl restart token-gateway
journalctl -u token-gateway -f
```

### 备份

只需要这三个文件：

```bash
cp data/accounts.json     ~/cbg-accounts-$(date +%F).json
cp data/config.json       ~/cbg-config-$(date +%F).json    # 密钥
cp data/raccoon-ledger.json ~/cbg-ledger-$(date +%F).json  # 商汤批次台账（可丢，下次采集重建）
```

`gateway.log` 不必备份；`data/raccoon-ledger-job.json` 只是定时任务的上次/下次时间，丢了会重排一次。
台账丢了不影响选号正确性，只是排序退化成「按余额分档」。

---

## 排障

| 症状 | 原因 | 处置 |
|---|---|---|
| 502 / connection refused | 网关没起 或 端口不符 | `docker compose ps` / `systemctl status`；`ss -lntp \| grep 8327` |
| 启动即报 `EACCES ... config.json.*.tmp` | 挂载目录属主不是 10001 | `sudo chown -R 10001:10001 ./data` |
| Docker 起来了但宿主连不上 | 容器内监听了 127.0.0.1 | 设 `CBG_HOST=0.0.0.0`（见 A 节）|
| 证书申请失败 | DNS 未生效 或 80/443 被占 | `dig +short 域名`；`ss -lntp \| grep -E ':80\|:443'` |
| `caddy validate` permission denied | 日志目录未授权 | `chown -R caddy:caddy /var/log/caddy` |
| 流式变成一次性 | 反代缓冲了 SSE | Caddy 加 `flush_interval -1`；nginx 加 `proxy_buffering off` |
| 数据写到系统盘 | 数据目录没指定 | `systemctl show token-gateway -p Environment` 看 `CBG_DATA_DIR` |
| 重启后账号没了 | 没挂持久卷 | 容器必须挂载 `CBG_DATA_DIR` 到持久存储 |
| 所有模型都 429 | 账号都在限流/节流冷却/额度恢复窗口内 | 看响应里的 `reason` 与 `reset_at`：`rate_limited` 等模型限流解禁；`quota` 等额度恢复；`throttled` 等节流；或加账号 / 调「通道参数」|
| 管理台「续期」失败 | refresh_token 失效 | 重新在「添加账号」登录 |
| 上游 `400 / code 11128` | system 提示词被企鹅网关拦截 | 见 README「已知约束」第 1 条 |
| 上游 `11140` / `200108` / `200109` | 风控受限 | 账号进入冷却（商汤 200108/200109 还会暂停整条渠道 30 分钟），到期自动恢复；看管理台账号页的「风控受限至」|
| 账号页显示「额度耗尽 · … 恢复」 | 上游 402 积分不足 | 软排后，到点自动恢复；恢复时刻前该号仍会在重评时排最后 |

---

## 安全要点

- **不要**把 `CBG_HOST` 改成 `0.0.0.0` 后直接暴露公网（Docker 场景除外，
  那里由 `ports` 绑回环控制）
- `accessKey` 发给调用方，`adminKey` 只自己留着
- `config.json` / `accounts.json` 权限 `600`，root 属主
- 日志不记 prompt 正文与凭据，只记「哪个账号、哪个模型、成功与否」
- 容器镜像以非 root（uid 10001）运行，`read_only` 文件系统
