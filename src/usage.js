/**
 * 用量记录的存储层。
 *
 * 所有 SQLite 访问都收敛在这里。理由：`node:sqlite` 仍标记 experimental，
 * 未来 API 真变了，改这一个文件就够了。
 *
 * 设计取舍（依据见 docs 与 100 万条样本实测）：
 * - 用 SQLite 而非 JSONL：按租户聚合快 6.7 倍（148ms vs 995ms），单条按 ID 查快 18 倍
 * - `tenant_day` 预聚合表：配额判断发生在**每次请求前**，不能让它的开销随数据量增长
 * - key 只存 sha256：数据库泄露不等于 key 泄露
 */

import crypto from 'node:crypto'
import path from 'node:path'
import fs from 'node:fs'
import { createRequire } from 'node:module'

// 本项目是 ESM（package.json "type":"module"），但 node:sqlite 常见用法是 CJS。
// createRequire 让两者都能加载，且能在加载失败时给出可读提示。
const require = createRequire(import.meta.url)

/** 500 万条上限。超了按 ts 淘汰最旧的。 */
export const DEFAULT_MAX_ROWS = 5_000_000

/**
 * 上海时区的日期串。配额按「自然日」算，必须用业务时区而不是 UTC，
 * 否则一天会在北京时间早上 8 点切换。
 */
export function shanghaiDay(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date)
  const get = type => parts.find(p => p.type === type)?.value ?? '00'
  return `${get('year')}-${get('month')}-${get('day')}`
}

export function shanghaiMonth(date = new Date()) {
  return shanghaiDay(date).slice(0, 7)
}

/** 次日的零点时刻（毫秒）。用于配额重置时间。 */
export function nextDayStartMs(now = Date.now()) {
  // 用上海当天 23:59:59 之后再加一秒，避免手算时区偏移出错。
  const day = shanghaiDay(new Date(now))
  const base = Date.parse(`${day}T00:00:00+08:00`)
  return base + 24 * 3600 * 1000
}

/** 次月一日零点（毫秒）。 */
export function nextMonthStartMs(now = Date.now()) {
  const day = shanghaiDay(new Date(now))
  const [year, month] = day.split('-').map(Number)
  const nextYear = month === 12 ? year + 1 : year
  const nextMonth = month === 12 ? 1 : month + 1
  const padded = String(nextMonth).padStart(2, '0')
  return Date.parse(`${nextYear}-${padded}-01T00:00:00+08:00`)
}

export function hashKey(key) {
  return crypto.createHash('sha256').update(String(key)).digest('hex')
}

/** 生成与现有 accessKey 同形的 key：32 字节 base64url，43 字符。 */
export function generateKey() {
  return crypto.randomBytes(32).toString('base64url')
}

/**
 * 打开（或创建）用量库。
 *
 * 迁移策略：只有一个 `schema_version` 表做版本号，向前对齐。
 * 不引入迁移框架——这个项目只有单机一个库，多余的抽象只会增加出错面。
 */
export function openUsageDb(file) {
  const { DatabaseSync } = loadSqlite()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const db = new DatabaseSync(file)

  // WAL: 并发读不阻塞写。实测写入 2.3s/百万条，摊到单次请求是微秒级。
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA synchronous = NORMAL')
  db.exec('PRAGMA foreign_keys = ON')

  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `)

  const current = Number(
    db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value ?? 0,
  )
  if (current < 1) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS tenant (
        id             TEXT PRIMARY KEY,
        name           TEXT NOT NULL,
        key_hash       TEXT NOT NULL UNIQUE,
        enabled        INTEGER NOT NULL DEFAULT 1,
        daily_credit   REAL,
        monthly_credit REAL,
        allowed_models TEXT,
        created_at     INTEGER NOT NULL,
        last_used_at   INTEGER
      );

      CREATE TABLE IF NOT EXISTS usage (
        id                INTEGER PRIMARY KEY,
        ts                INTEGER NOT NULL,
        rid               TEXT NOT NULL,
        tenant_id         TEXT NOT NULL,
        client            TEXT NOT NULL DEFAULT 'unknown',
        model             TEXT NOT NULL,
        account           TEXT NOT NULL,
        stream            INTEGER NOT NULL,
        ok                INTEGER NOT NULL,
        status            INTEGER NOT NULL,
        ms                INTEGER NOT NULL,
        prompt_tokens     INTEGER NOT NULL DEFAULT 0,
        completion_tokens INTEGER NOT NULL DEFAULT 0,
        cache_hit_tokens  INTEGER NOT NULL DEFAULT 0,
        credit            REAL NOT NULL DEFAULT 0,
        error_kind        TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_usage_ts        ON usage(ts);
      CREATE INDEX IF NOT EXISTS idx_usage_tenant_ts ON usage(tenant_id, ts);
      CREATE INDEX IF NOT EXISTS idx_usage_model_ts  ON usage(model, ts);
      CREATE INDEX IF NOT EXISTS idx_usage_rid       ON usage(rid);

      CREATE TABLE IF NOT EXISTS tenant_day (
        tenant_id TEXT NOT NULL,
        day       TEXT NOT NULL,
        credit    REAL NOT NULL DEFAULT 0,
        requests  INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (tenant_id, day)
      );
    `)
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', '1')").run()
  }

  // v2：配额支持 token 口径。老库需要加列 + 重算聚合表。
  if (current < 2) {
    migrateToV2(db, file)
  }

  // v3：记录上游额度百分比与渠道维度。
  // 这一步**不回填**历史——usage 表从来没存过这两个字段，
  // 从日志文本反推不可靠。从升级时刻起开始记。
  if (current < 3) {
    migrateToV3(db)
  }

  // v4：记录首字延迟（TTFT）。旧数据无法回填，保持 NULL。
  if (current < 4) {
    migrateToV4(db)
  }

  // v5：记录真实发往上游的思考强度（reasoning）。旧数据无法回填，保持 NULL。
  if (current < 5) {
    migrateToV5(db)
  }

  // v6：记录失败请求的上游错误码与错误消息。旧数据无法回填，保持 NULL。
  if (current < 6) {
    migrateToV6(db)
  }

  return db
}

/**
 * v2 → v3：加 provider 与 quota 三列。
 *
 * 为什么现在加 provider：二期要接商汤/豆包，届时再改表就要再做一次迁移 + 索引调整。
 * 现在加一列几乎零成本（SQLite ADD COLUMN 是 O(1) 且可空）。
 *
 * 为什么不加索引：当前只有 buddy 一个值，索引没有选择性。等真有多渠道再加。
 *
 * quota 三列分开存而不是塞 JSON：percent 与 reset_at 可能要单独查询/排序。
 */
function migrateToV3(db) {
  const hasColumn = (table, column) => {
    const rows = db.prepare(`PRAGMA table_info(${table})`).all()
    return rows.some(row => String(row.name) === column)
  }

  db.exec('BEGIN')
  try {
    if (!hasColumn('usage', 'provider')) {
      db.exec("ALTER TABLE usage ADD COLUMN provider TEXT NOT NULL DEFAULT 'buddy'")
    }
    if (!hasColumn('usage', 'quota_model')) {
      db.exec('ALTER TABLE usage ADD COLUMN quota_model TEXT')
    }
    if (!hasColumn('usage', 'quota_percent')) {
      db.exec('ALTER TABLE usage ADD COLUMN quota_percent INTEGER')
    }
    if (!hasColumn('usage', 'quota_reset_at')) {
      db.exec('ALTER TABLE usage ADD COLUMN quota_reset_at INTEGER')
    }
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', '3')").run()
    db.exec('COMMIT')
  } catch (error) {
    try { db.exec('ROLLBACK') } catch { /* 已回滚 */ }
    throw new Error(`用量库升级到 v3 失败（已回滚）：${error?.message ?? error}`)
  }
}

/** v3 → v4：加 ttft_ms，可空，旧记录不回填。 */
function migrateToV4(db) {
  const hasColumn = (table, column) => {
    const rows = db.prepare(`PRAGMA table_info(${table})`).all()
    return rows.some(row => String(row.name) === column)
  }
  db.exec('BEGIN')
  try {
    if (!hasColumn('usage', 'ttft_ms')) {
      db.exec('ALTER TABLE usage ADD COLUMN ttft_ms INTEGER')
    }
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', '4')").run()
    db.exec('COMMIT')
  } catch (error) {
    try { db.exec('ROLLBACK') } catch { /* 已回滚 */ }
    throw new Error(`用量库升级到 v4 失败（已回滚）：${error?.message ?? error}`)
  }
}

/** v4 → v5：加 reasoning，可空，旧记录不回填。 */
function migrateToV5(db) {
  const hasColumn = (table, column) => {
    const rows = db.prepare(`PRAGMA table_info(${table})`).all()
    return rows.some(row => String(row.name) === column)
  }
  db.exec('BEGIN')
  try {
    if (!hasColumn('usage', 'reasoning')) {
      db.exec('ALTER TABLE usage ADD COLUMN reasoning TEXT')
    }
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', '5')").run()
    db.exec('COMMIT')
  } catch (error) {
    try { db.exec('ROLLBACK') } catch { /* 已回滚 */ }
    throw new Error(`用量库升级到 v5 失败（已回滚）：${error?.message ?? error}`)
  }
}

/**
 * v5 → v6：加 error_code / error_message，可空，旧记录不回填。
 *
 * 动机（028 之后）：502 只有 `error_kind=upstream_error`，无法回答「上游到底回了什么」。
 * 加这两列前，每次查失败都要靠日志文本反推，而日志里那条路径是空的。
 */
function migrateToV6(db) {
  const hasColumn = (table, column) => {
    const rows = db.prepare(`PRAGMA table_info(${table})`).all()
    return rows.some(row => String(row.name) === column)
  }
  db.exec('BEGIN')
  try {
    if (!hasColumn('usage', 'error_code')) {
      db.exec('ALTER TABLE usage ADD COLUMN error_code TEXT')
    }
    if (!hasColumn('usage', 'error_message')) {
      db.exec('ALTER TABLE usage ADD COLUMN error_message TEXT')
    }
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', '6')").run()
    db.exec('COMMIT')
  } catch (error) {
    try { db.exec('ROLLBACK') } catch { /* 已回滚 */ }
    throw new Error(`用量库升级到 v6 失败（已回滚）：${error?.message ?? error}`)
  }
}

/** 错误消息入库前的最长字符数。够定位即可，完整 body 不入库。 */
export const ERROR_MESSAGE_LIMIT = 300

/**
 * 失败消息入库前的清洗。
 *
 * 三件事，缺一不可：
 * - 压成单行：上游回显的 body 带换行，日志与 CSV 会被撑坏
 * - 打码：错误消息里可能回显手机号或 access_token 片段，库与日志都不该留原件
 * - 截断：只需要够定位，完整 body 没有价值且会撑大每一行
 */
export function sanitizeErrorMessage(value, limit = ERROR_MESSAGE_LIMIT) {
  if (value === null || value === undefined) return null
  const text = String(value)
    .replace(/\s+/g, ' ')
    .trim()
    // 手机号（未打码形态）→ 与展示层同一套打码口径
    .replace(/\b1[3-9]\d{9}\b/g, phone => `${phone.slice(0, 3)}****${phone.slice(-4)}`)
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]{8,}/gi, 'Bearer ***')
    // JWT（头部固定以 eyJ 开头）与任意 32 字符以上的 base64url 串
    .replace(/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}/g, '***')
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '***')
  if (text === '') return null
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

/** 错误码入库前的清洗：只留短标识，不接受空白与超长串。 */
export function sanitizeErrorCode(value) {
  if (value === null || value === undefined) return null
  const text = String(value).replace(/\s+/g, '').trim()
  if (text === '') return null
  return text.length > 64 ? text.slice(0, 64) : text
}

/**
 * v1 → v2：加 token 配额列，重算 tenant_day 的 tokens。
 *
 * 为什么重算而不是留 0：`usage` 表本来就有完整的 prompt/completion tokens，
 * 只是聚合表缺这一列。留 0 会让历史租户的 token 用量永远显示为 0，
 * 配额判断也跟着错。重算成本极低（线上 191 条，毫秒级）。
 *
 * 失败必须整体回滚 —— tenant_day 是配额判断的唯一数据源，改坏等于配额全错。
 */
function migrateToV2(db, file) {
  // 先备份：改聚合表风险高，留一份 v1 状态方便人工兜底。
  const backup = `${file}.bak-v1`
  try {
    if (fs.existsSync(file) && !fs.existsSync(backup)) {
      fs.copyFileSync(file, backup)
    }
  } catch {
    /* 备份失败不阻断迁移，但下面的事务仍保证原子性 */
  }

  const hasColumn = (table, column) => {
    const rows = db.prepare(`PRAGMA table_info(${table})`).all()
    return rows.some(row => String(row.name) === column)
  }

  db.exec('BEGIN')
  try {
    if (!hasColumn('tenant', 'daily_tokens')) {
      db.exec('ALTER TABLE tenant ADD COLUMN daily_tokens INTEGER')
    }
    if (!hasColumn('tenant', 'monthly_tokens')) {
      db.exec('ALTER TABLE tenant ADD COLUMN monthly_tokens INTEGER')
    }
    if (!hasColumn('tenant_day', 'tokens')) {
      db.exec('ALTER TABLE tenant_day ADD COLUMN tokens INTEGER NOT NULL DEFAULT 0')
    }

    // 重算聚合表。时区必须用 +8 hours，与 shanghaiDay() 保持一致，
    // 否则回填出来的「日」与运行时的「日」错位 8 小时。
    db.exec(`
      DELETE FROM tenant_day;
      INSERT INTO tenant_day (tenant_id, day, credit, tokens, requests)
      SELECT tenant_id,
             date(ts/1000, 'unixepoch', '+8 hours'),
             SUM(credit),
             SUM(prompt_tokens + completion_tokens),
             COUNT(*)
      FROM usage
      GROUP BY 1, 2;
    `)

    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', '2')").run()
    db.exec('COMMIT')
  } catch (error) {
    try { db.exec('ROLLBACK') } catch { /* 已回滚 */ }
    throw new Error(`用量库升级到 v2 失败（已回滚）：${error?.message ?? error}`)
  }
}

/**
 * 惰性加载 node:sqlite，失败时给一句能直接照做的提示。
 *
 * 不静默降级到 JSONL——两套存储实现会让每条查询都要分支，
 * 维护成本远大于收益（spec I1 的决策）。
 */
function loadSqlite() {
  try {
    return require('node:sqlite')
  } catch {
    const major = Number(process.versions.node.split('.')[0])
    const minor = Number(process.versions.node.split('.')[1])
    const ok = major > 22 || (major === 22 && minor >= 13)
    throw new Error(
      ok
        ? '无法加载 node:sqlite。可能是这个 Node 构建没带 SQLite 支持。'
        : `当前 Node ${process.versions.node} 不支持 node:sqlite（需要 >= 22.13）。` +
          '请升级 Node，或改用 Docker 部署（镜像已带 Node 22）。',
    )
  }
}

export function closeUsageDb(db) {
  try {
    db.close()
  } catch {
    /* 已关闭 */
  }
}

/**
 * 记一次调用。
 *
 * 写 usage 与累加 tenant_day 放在同一事务里：配额计数与明细必须一致，
 * 否则会出现「明细有、计数少」导致超额放行。
 */
export function recordUsage(db, row) {
  const {
    ts = Date.now(),
    rid,
    tenantId,
    client = 'unknown',
    provider = 'buddy',
    model,
    account,
    stream = false,
    ok,
    status,
    ms = 0,
    promptTokens = 0,
    completionTokens = 0,
    cacheHitTokens = 0,
    credit = 0,
    errorKind = null,
    // 上游下发的额度快照（只有免费模型会带）。语义未验证，先存不展示。
    quotaModel = null,
    quotaPercent = null,
    quotaResetAt = null,
    ttftMs = null,
    reasoning = null,
    // 失败请求的上游错误码与消息（成功时都为 null）。
    errorCode = null,
    errorMessage = null,
  } = row

  const day = shanghaiDay(new Date(ts))
  db.exec('BEGIN')
  try {
    db.prepare(`
      INSERT INTO usage
        (ts, rid, tenant_id, client, provider, model, account, stream, ok, status, ms,
         prompt_tokens, completion_tokens, cache_hit_tokens, credit, error_kind,
         quota_model, quota_percent, quota_reset_at, ttft_ms, reasoning,
         error_code, error_message)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      ts, String(rid), String(tenantId), String(client), String(provider),
      String(model), String(account),
      stream ? 1 : 0, ok ? 1 : 0, Number(status) || 0, Number(ms) || 0,
      Number(promptTokens) || 0, Number(completionTokens) || 0,
      Number(cacheHitTokens) || 0, Number(credit) || 0,
      errorKind === null ? null : String(errorKind),
      quotaModel === null ? null : String(quotaModel),
      quotaPercent === null || quotaPercent === undefined ? null : Math.round(Number(quotaPercent)),
      quotaResetAt === null || quotaResetAt === undefined ? null : Number(quotaResetAt),
      ttftMs === null || ttftMs === undefined ? null : Math.max(0, Math.round(Number(ttftMs))),
      reasoning === null || reasoning === undefined ? null : String(reasoning),
      sanitizeErrorCode(errorCode),
      sanitizeErrorMessage(errorMessage),
    )

    // 计入配额的量。
    // - requestCount 无论成败都加（便于发现「越权尝试」这类信号）
    // - credit / tokens 只在真正产生消耗时加，避免被拒的请求吃掉额度
    //
    // tokens 口径 = prompt + completion，**不含 cache_hit_tokens**：
    // 缓存命中的 token 已经算在 prompt_tokens 里，再加一次会重复计。
    const billableTokens = (Number(promptTokens) || 0) + (Number(completionTokens) || 0)
    const billableCredit = Number(credit) || 0
    const consumed = ok || billableCredit > 0

    if (consumed) {
      db.prepare(`
        INSERT INTO tenant_day (tenant_id, day, credit, tokens, requests) VALUES (?,?,?,?,1)
        ON CONFLICT(tenant_id, day) DO UPDATE SET
          credit = credit + excluded.credit,
          tokens = tokens + excluded.tokens,
          requests = requests + 1
      `).run(String(tenantId), day, billableCredit, billableTokens)
    } else {
      db.prepare(`
        INSERT INTO tenant_day (tenant_id, day, credit, tokens, requests) VALUES (?,?,0,0,1)
        ON CONFLICT(tenant_id, day) DO UPDATE SET requests = requests + 1
      `).run(String(tenantId), day)
    }

    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

/**
 * 查某租户当日/当月的已用量（credit 与 tokens 双口径）。
 *
 * 走 tenant_day 预聚合，单行查询——这是每请求都会调用的路径，
 * 不能让它扫明细表。
 */
export function getTenantSpend(db, tenantId, now = Date.now()) {
  const day = shanghaiDay(new Date(now))
  const month = shanghaiMonth(new Date(now))

  const todayRow = db
    .prepare('SELECT credit, tokens, requests FROM tenant_day WHERE tenant_id = ? AND day = ?')
    .get(tenantId, day)
  const monthRow = db
    .prepare('SELECT SUM(credit) c, SUM(tokens) t, SUM(requests) r FROM tenant_day WHERE tenant_id = ? AND day LIKE ?')
    .get(tenantId, `${month}-%`)

  return {
    day,
    todayCredit: Number(todayRow?.credit ?? 0),
    todayTokens: Number(todayRow?.tokens ?? 0),
    todayRequests: Number(todayRow?.requests ?? 0),
    monthCredit: Number(monthRow?.c ?? 0),
    monthTokens: Number(monthRow?.t ?? 0),
    monthRequests: Number(monthRow?.r ?? 0),
  }
}

/**
 * 按条件聚合查询。
 *
 * 分组字段走白名单映射，不接受调用方直接传列名——那是 SQL 注入的入口。
 */
const GROUP_COLUMNS = {
  day: "date(ts/1000, 'unixepoch', '+8 hours')",
  model: 'model',
  tenant: 'tenant_id',
  provider: 'provider',
  account: 'account',
  client: 'client',
}

export function queryUsage(db, filter = {}) {
  const where = []
  const params = []

  if (filter.tenantId) { where.push('tenant_id = ?'); params.push(String(filter.tenantId)) }
  if (filter.provider) { where.push('provider = ?'); params.push(String(filter.provider)) }
  if (filter.model) { where.push('model = ?'); params.push(String(filter.model)) }
  if (filter.account) { where.push('account = ?'); params.push(String(filter.account)) }
  if (filter.client) { where.push('client = ?'); params.push(String(filter.client)) }
  if (Number.isFinite(filter.from)) { where.push('ts >= ?'); params.push(Number(filter.from)) }
  if (Number.isFinite(filter.to)) { where.push('ts <= ?'); params.push(Number(filter.to)) }
  if (filter.okOnly === true) where.push('ok = 1')
  if (filter.failOnly === true) where.push('ok = 0')

  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''
  const groupKey = GROUP_COLUMNS[filter.groupBy] ?? null

  if (groupKey === null) {
    const summary = db.prepare(`
      SELECT COUNT(*) n,
             SUM(ok) ok_count,
             SUM(credit) credit,
             SUM(prompt_tokens) pt,
             SUM(completion_tokens) ct,
             SUM(cache_hit_tokens) hit
      FROM usage ${whereSql}
    `).get(...params)

    return {
      summary: {
        requests: Number(summary?.n ?? 0),
        ok: Number(summary?.ok_count ?? 0),
        failed: Number(summary?.n ?? 0) - Number(summary?.ok_count ?? 0),
        credit: Number(summary?.credit ?? 0),
        promptTokens: Number(summary?.pt ?? 0),
        completionTokens: Number(summary?.ct ?? 0),
        cacheHitTokens: Number(summary?.hit ?? 0),
      },
      groups: [],
    }
  }

  const rows = db.prepare(`
    SELECT ${groupKey} AS grp,
           COUNT(*) n,
           SUM(ok) ok_count,
           SUM(credit) credit,
           SUM(prompt_tokens) pt,
           SUM(completion_tokens) ct
    FROM usage ${whereSql}
    GROUP BY grp
    ORDER BY n DESC
  `).all(...params)

  const summary = db.prepare(`
    SELECT COUNT(*) n,
           SUM(ok) ok_count,
           SUM(credit) credit,
           SUM(prompt_tokens) pt,
           SUM(completion_tokens) ct,
           SUM(cache_hit_tokens) hit
    FROM usage ${whereSql}
  `).get(...params)

  return {
    summary: {
      requests: Number(summary?.n ?? 0),
      ok: Number(summary?.ok_count ?? 0),
      failed: Number(summary?.n ?? 0) - Number(summary?.ok_count ?? 0),
      credit: Number(summary?.credit ?? 0),
      promptTokens: Number(summary?.pt ?? 0),
      completionTokens: Number(summary?.ct ?? 0),
      cacheHitTokens: Number(summary?.hit ?? 0),
    },
    groups: rows.map(row => ({
      key: String(row.grp ?? ''),
      requests: Number(row.n ?? 0),
      ok: Number(row.ok_count ?? 0),
      failed: Number(row.n ?? 0) - Number(row.ok_count ?? 0),
      credit: Number(row.credit ?? 0),
      promptTokens: Number(row.pt ?? 0),
      completionTokens: Number(row.ct ?? 0),
    })),
  }
}

/**
 * 延迟分位。
 *
 * 单独一个函数是因为它必须取完整 ms 序列排序——SQLite 没有内置分位数。
 * 用 OFFSET 取第 N 个值，避免把整列拉到 JS 里。
 */
export function latencyPercentiles(db, filter = {}) {
  const where = []
  const params = []
  if (filter.tenantId) { where.push('tenant_id = ?'); params.push(String(filter.tenantId)) }
  if (filter.provider) { where.push('provider = ?'); params.push(String(filter.provider)) }
  if (Number.isFinite(filter.from)) { where.push('ts >= ?'); params.push(Number(filter.from)) }
  if (Number.isFinite(filter.to)) { where.push('ts <= ?'); params.push(Number(filter.to)) }
  if (filter.okOnly !== false) where.push('ok = 1')
  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''

  const count = Number(db.prepare(`SELECT COUNT(*) n FROM usage ${whereSql}`).get(...params)?.n ?? 0)
  // TTFT：只统计已记录 ttft_ms 的行（旧数据为 NULL）。
  const ttftWhereSql = whereSql === '' ? 'WHERE ttft_ms IS NOT NULL' : `${whereSql} AND ttft_ms IS NOT NULL`
  const ttftCount = Number(db.prepare(`SELECT COUNT(*) n FROM usage ${ttftWhereSql}`).get(...params)?.n ?? 0)
  const ttftAt = fraction => {
    const offset = Math.min(ttftCount - 1, Math.floor(ttftCount * fraction))
    return Number(db.prepare(`SELECT ttft_ms FROM usage ${ttftWhereSql} ORDER BY ttft_ms LIMIT 1 OFFSET ?`)
      .get(...params, offset)?.ttft_ms ?? 0)
  }
  const ttft = ttftCount === 0
    ? { count: 0, p50: null, p95: null, p99: null }
    : { count: ttftCount, p50: ttftAt(0.5), p95: ttftAt(0.95), p99: ttftAt(0.99) }
  if (count === 0) return { count: 0, p50: null, p95: null, p99: null, ttft }

  const at = fraction => {
    const offset = Math.min(count - 1, Math.floor(count * fraction))
    return Number(db.prepare(`SELECT ms FROM usage ${whereSql} ORDER BY ms LIMIT 1 OFFSET ?`)
      .get(...params, offset)?.ms ?? 0)
  }

  return { count, p50: at(0.5), p95: at(0.95), p99: at(0.99), ttft }
}

/** 最近明细，按 ts 倒序。用 id 游标分页（ts 可能重复）。 */
export function listRecent(db, { limit = 50, beforeId = null, filter = {} } = {}) {
  const where = []
  const params = []
  if (beforeId !== null && Number.isFinite(beforeId)) { where.push('id < ?'); params.push(Number(beforeId)) }
  if (filter.tenantId) { where.push('tenant_id = ?'); params.push(String(filter.tenantId)) }
  if (filter.provider) { where.push('provider = ?'); params.push(String(filter.provider)) }
  if (filter.model) { where.push('model = ?'); params.push(String(filter.model)) }
  if (filter.account) { where.push('account = ?'); params.push(String(filter.account)) }
  if (Number.isFinite(filter.from)) { where.push('ts >= ?'); params.push(Number(filter.from)) }
  if (Number.isFinite(filter.to)) { where.push('ts <= ?'); params.push(Number(filter.to)) }
  if (filter.failOnly === true) where.push('ok = 0')
  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''

  const rows = db.prepare(`
    SELECT id, ts, rid, tenant_id, client, provider, model, account, stream, ok, status, ms,
           prompt_tokens, completion_tokens, cache_hit_tokens, credit, error_kind,
           quota_model, quota_percent, quota_reset_at, ttft_ms, reasoning,
           error_code, error_message
    FROM usage ${whereSql} ORDER BY id DESC LIMIT ?
  `)
    .all(...params, Math.min(Math.max(Number(limit) || 50, 1), 500))

  return rows.map(row => ({
    id: Number(row.id),
    ts: Number(row.ts),
    rid: String(row.rid),
    tenantId: String(row.tenant_id),
    client: String(row.client),
    model: String(row.model),
    account: String(row.account),
    stream: Number(row.stream) === 1,
    ok: Number(row.ok) === 1,
    status: Number(row.status),
    ms: Number(row.ms),
    promptTokens: Number(row.prompt_tokens),
    completionTokens: Number(row.completion_tokens),
    cacheHitTokens: Number(row.cache_hit_tokens),
    credit: Number(row.credit),
    errorKind: row.error_kind === null ? null : String(row.error_kind),
    provider: row.provider === undefined || row.provider === null ? 'buddy' : String(row.provider),
    quotaModel: row.quota_model === null || row.quota_model === undefined ? null : String(row.quota_model),
    quotaPercent: row.quota_percent === null || row.quota_percent === undefined ? null : Number(row.quota_percent),
    quotaResetAt: row.quota_reset_at === null || row.quota_reset_at === undefined ? null : Number(row.quota_reset_at),
    ttftMs: row.ttft_ms === null || row.ttft_ms === undefined ? null : Number(row.ttft_ms),
    reasoning: row.reasoning === null || row.reasoning === undefined ? null : String(row.reasoning),
    errorCode: row.error_code === null || row.error_code === undefined ? null : String(row.error_code),
    errorMessage: row.error_message === null || row.error_message === undefined ? null : String(row.error_message),
  }))
}

/**
 * 记录写入后的行数检查。
 *
 * ⚠️ 不要在每次请求里跑 `SELECT COUNT(*)`：实测 500 万行下平均 **58.8 ms**，
 * 而这个函数是同步的，等于每个请求白付 58.8ms 的事件循环阻塞。
 *
 * 改为「每 N 次写入才检查一次」，并记住上次已知行数避免重复 COUNT。
 * 代价是行数会短暂超过上限（最多 N 条），对保留策略无影响。
 */
const PRUNE_CHECK_EVERY = 500
let writesSinceCheck = 0

export function maybePrune(db, maxRows = DEFAULT_MAX_ROWS) {
  writesSinceCheck += 1
  if (writesSinceCheck < PRUNE_CHECK_EVERY) return { pruned: 0, skipped: true }
  writesSinceCheck = 0
  return pruneUsage(db, maxRows)
}

/**
 * 超过上限时淘汰最旧的记录。
 *
 * 这是**重操作**：实测删 50 万条约 154ms，期间阻塞事件循环。所以只能由
 * maybePrune 按频率触发，绝不能挂在每个请求的写路径上。
 *
 * 一次删到上限的 90%：每来一行就触发一次 DELETE 会让写路径带上索引维护开销。
 */
export function pruneUsage(db, maxRows = DEFAULT_MAX_ROWS) {
  const count = Number(db.prepare('SELECT COUNT(*) n FROM usage').get()?.n ?? 0)
  if (count <= maxRows) return { pruned: 0, remaining: count }

  const target = Math.floor(maxRows * 0.9)
  const toDelete = count - target
  db.prepare('DELETE FROM usage WHERE id IN (SELECT id FROM usage ORDER BY id ASC LIMIT ?)').run(toDelete)
  const remaining = Number(db.prepare('SELECT COUNT(*) n FROM usage').get()?.n ?? 0)
  return { pruned: toDelete, remaining }
}

/**
 * 每个账号今天的消耗（按 shanghaiDay 口径）。
 *
 * 用途：管理台账号列表显示「今日消耗」，让人一眼看出哪个号在烧钱。
 * 走 usage 明细表而不是 tenant_day —— 后者只有租户维度，没有账号维度。
 *
 * 数据量考虑：只查当天，有 idx_usage_ts 索引，实测毫秒级。
 */
export function todayCreditsByAccount(db, now = Date.now()) {
  const day = shanghaiDay(new Date(now))
  const startMs = Date.parse(`${day}T00:00:00+08:00`)
  const endMs = startMs + 24 * 3600 * 1000

  const rows = db.prepare(`
    SELECT provider, account,
           SUM(credit) credit,
           SUM(prompt_tokens + completion_tokens) tokens,
           COUNT(*) requests,
           SUM(1 - ok) failures
    FROM usage
    WHERE ts >= ? AND ts < ?
    GROUP BY provider, account
  `).all(startMs, endMs)

  const map = new Map()
  for (const row of rows) {
    map.set(todayAccountKey(row.provider, row.account), {
      credit: Number(row.credit ?? 0),
      tokens: Number(row.tokens ?? 0),
      requests: Number(row.requests ?? 0),
      failures: Number(row.failures ?? 0),
    })
  }
  return { day, byAccount: map }
}

/** 今日按账号聚合的复合键：同昵称不同渠道必须分开。 */
export function todayAccountKey(provider, account) {
  return `${String(provider || 'buddy')}\u0000${String(account ?? '')}`
}

/**
 * 某账号最新的额度快照。
 *
 * ⚠️ 只返回数据，**不决定是否展示**：`quota.percent` 的语义（已用还是剩余）
 * 尚未验证，当前前端不显示它（spec A1，用户决定先观察）。
 */
export function latestQuotaSnapshot(db, accountId) {
  const row = db.prepare(`
    SELECT quota_model, quota_percent, quota_reset_at, ts
    FROM usage
    WHERE account = ? AND quota_percent IS NOT NULL
    ORDER BY id DESC LIMIT 1
  `).get(String(accountId))
  if (row === undefined) return null
  return {
    model: String(row.quota_model ?? ''),
    percent: Number(row.quota_percent),
    resetAt: row.quota_reset_at === null ? null : Number(row.quota_reset_at),
    seenAt: Number(row.ts),
  }
}

/**
 * 流转大屏的实时事件页：id 游标向前增量，不复用 listRecent 的「beforeId 向后翻页」语义。
 *
 * 每行 camelCase 形状与 listRecent 保持一致，前端只认一种事件结构。
 * `lagMs` 以服务端时钟为准，前端不依赖本机时间差。
 * `failedCount` 取本次返回行里的业务失败数（429/401/5xx 等 usage 行），
 * 不额外扫全表。`errorCount` 固定为 0：成功响应里没有查询错误；查询异常由
 * 前端 catch 分支自行累计，避免把业务失败误报成服务端故障。
 * `cursor='latest'` 用于 bootstrap：只取游标不返回历史行。
 */
export function flowEvents(db, { cursor = 0, limit = 50, now = Date.now() } = {}) {
  const requested = Number(limit)
  const size = Math.min(Math.max(Number.isFinite(requested) ? Math.trunc(requested) : 50, 1), 200)
  const tail = db.prepare('SELECT MAX(id) id, MAX(ts) ts FROM usage').get()
  const latestId = Number(tail?.id ?? 0)
  const newestAt = tail?.ts === null || tail?.ts === undefined ? null : Number(tail.ts)
  const fromId = cursor === 'latest' ? latestId : Math.max(0, Number(cursor) || 0)

  const fetched = db.prepare(`
    SELECT id, ts, rid, tenant_id, client, provider, model, account, stream, ok, status, ms,
           prompt_tokens, completion_tokens, cache_hit_tokens, credit, error_kind,
           quota_model, quota_percent, quota_reset_at, reasoning, error_code, error_message
    FROM usage WHERE id > ? ORDER BY id ASC LIMIT ?
  `).all(fromId, size + 1)

  const truncated = fetched.length > size
  const rows = fetched.slice(0, size)

  const mapped = rows.map(row => ({
    id: Number(row.id),
    ts: Number(row.ts),
    rid: String(row.rid),
    tenantId: String(row.tenant_id),
    client: String(row.client),
    model: String(row.model),
    account: String(row.account),
    stream: Number(row.stream) === 1,
    ok: Number(row.ok) === 1,
    status: Number(row.status),
    ms: Number(row.ms),
    promptTokens: Number(row.prompt_tokens),
    completionTokens: Number(row.completion_tokens),
    cacheHitTokens: Number(row.cache_hit_tokens),
    credit: Number(row.credit),
    errorKind: row.error_kind === null ? null : String(row.error_kind),
    provider: row.provider === undefined || row.provider === null ? 'buddy' : String(row.provider),
    quotaModel: row.quota_model === null || row.quota_model === undefined ? null : String(row.quota_model),
    quotaPercent: row.quota_percent === null || row.quota_percent === undefined ? null : Number(row.quota_percent),
    quotaResetAt: row.quota_reset_at === null || row.quota_reset_at === undefined ? null : Number(row.quota_reset_at),
    reasoning: row.reasoning === null || row.reasoning === undefined ? null : String(row.reasoning),
    errorCode: row.error_code === null || row.error_code === undefined ? null : String(row.error_code),
    errorMessage: row.error_message === null || row.error_message === undefined ? null : String(row.error_message),
  }))

  return {
    rows: mapped,
    nextCursor: mapped.length > 0 ? mapped[mapped.length - 1].id : fromId,
    latestId,
    truncated,
    failedCount: mapped.reduce((n, r) => n + (r.ok ? 0 : 1), 0),
    errorCount: 0,
    lastSuccessAt: new Date(now).toISOString(),
    lagMs: newestAt === null ? null : Math.max(0, Number(now) - newestAt),
  }
}

/** 当前总行数，给 /health 与设置页用。 */
export function usageStats(db) {
  const n = Number(db.prepare('SELECT COUNT(*) n FROM usage').get()?.n ?? 0)
  const oldest = db.prepare('SELECT MIN(ts) t FROM usage').get()?.t
  const newest = db.prepare('SELECT MAX(ts) t FROM usage').get()?.t
  return {
    rows: n,
    oldestAt: oldest === null || oldest === undefined ? null : Number(oldest),
    newestAt: newest === null || newest === undefined ? null : Number(newest),
  }
}
