# 贡献指南

## 环境

只需要 **Node 22.13+**（`package.json` 的 `engines`）——用到内置 `node:sqlite`，22.13 起免 flag，Node 20 不可用。项目零运行时依赖，不需要 `npm install`。

```bash
node -v            # 确认 >= 22.13
npm test           # 跑全部测试（455+ 条，全部离线）
```

---

## 提 PR 前必做

四项都要过，CI 也会检查同样的事：

```bash
# 1. 测试
npm test

# 2. 语法
for f in src/*.js; do node --check "$f" || exit 1; done

# 3. UI 规范（web 可判定项 + src/ui/*.js 语法）
node scripts/ui-lint.mjs src/ui.html

# 4. 脱敏
bash scripts/check-redaction.sh
```

改动 UI 时还要跑一次真浏览器冒烟（本机 Chrome；找不到会打印「跳过」）：

```bash
node scripts/ui-smoke.mjs
```

第 4 项尤其重要：**这是公开仓库**，误提交真实域名、IP、凭据或厂商标识
会把私有部署暴露出去。脚本会拦住，但别依赖它兜底。

---

## Commit message

用 Conventional Commits 前缀，一句话说清做了什么：

```
feat: 增加按模型查询剩余额度
fix: 并发选号时在途占位未生效
refactor: 抽出限流记忆到独立模块
docs: 补充 Docker 权限说明
test: 覆盖促销时间窗跨零点
chore: 升级 node 版本矩阵
```

正文可选。涉及非显然的设计取舍时，写清**为什么**而不是重复改了什么——
半年后回来看到的是理由，diff 自己会说话。

---

## 测试要求

| 改了什么 | 至少要有什么 |
|---|---|
| 选号 / 限流 / 续期逻辑 | 一个能**在改动前失败**的用例 |
| 新增上游错误分类 | 构造该错误体，断言 `kind` 与 `retryable` |
| 改动 HTTP 路由 | 用 `fetch` 打通该路由 |
| 纯文档 | 不需要 |

测试全部离线：**不碰网络、不需要真实账号**。断言逻辑，不依赖线上。

写测试时注意这个仓库踩过的两个坑：

1. **别硬编码日期**。曾有用例写死 `2026-12-08`，到期后自己失效了。
   需要"未来时刻"就用 `Date.now() + N`。
2. **别假设同步**。`pick()` 里有 `await`，并发测试要能制造真正的交错，
   否则会通过但线上仍出问题（见 `test/core.test.js` 的"真实交错"用例）。

---

## 代码约定

- **零依赖**。需要什么先用 Node 标准库，加依赖要说明理由。
- **注释写为什么**，不写是什么。`// 跳过已停用的账号` 是废话；
  `// 403 多是风控而 token 是好的，判死会让整池停摆` 才有用。
- **显式失败优于静默降级**。上游挂了就报错，不要回一个空结果显得一切正常。
- **单文件职责单一**。`upstream.js` 只放协议，`pool.js` 只放调度。

### ⚠️ 不要动的地方

`src/upstream.js` 里的协议常量是**逐字节**实测出来的：

```js
ENDPOINT, API_DOMAIN, USER_AGENT        // 上游地址与身份
'X-Product-Code': 'codebuddy'           // 协议头
'X-IDE-Name': 'CodeBuddy'               // 协议头
'X-Product': 'CodeBuddy'                // 协议头
Origin / Referer / Sec-Fetch-*           // 渠道校验
NEUTRAL_SYSTEM                           // 越过 system 模板检测
```

改任何一个，上游会直接拒绝（`400`、`403` 或 `code 11128`）。这些不是风格问题。

同理，`/v1/models` 的 `isInternalModel` 过滤列表（`codewise-*`、`nes-*`、`wb-lite`）
是实测出来"调对话会失败"的别名，不要放宽。

---

## 报告问题

带上这些能让定位快很多：

- `node -v` 与操作系统
- 部署方式（Docker / systemd / 裸跑）
- `/health` 的输出
- 上游返回的错误码与 body（**脱敏后再贴**，别贴 token）

如果出现 `code 11128`，说明上游的 system 模板检测规则变了，
需要重新定位 `NEUTRAL_SYSTEM`（见 README「已知约束」第 1 条）。

---

## 提交许可

提交 PR 即表示你同意以本仓库的 [MIT 许可证](LICENSE) 授权你的贡献。
