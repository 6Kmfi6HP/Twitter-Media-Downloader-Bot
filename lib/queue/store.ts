import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { envInt } from '../utils';

export type JobStatus = 'pending' | 'processing' | 'done' | 'failed';

export interface JobRow {
  id: number;
  chat_id: number;
  url: string;
  group_id: string | null;
  processing_msg_id: number | null;
  status: JobStatus;
  attempts: number;
  max_attempts: number;
  next_run_at: number;
  last_error: string | null;
  /** DownloadResult.dedup 的回写:'done' | 'processing' | 'failed' | null */
  dedup: string | null;
  lease_until: number | null;
  /**
   * 领取令牌(fencing token):每次 claimNext 写入新值,后续续租/终态写入
   * 必须带上同一令牌。租约被接管后旧执行者的令牌即失效,无法再续租或写
   * 终态,杜绝「双执行者都写成功」导致的重复发送。pending/done/failed 时为 null。
   */
  claim_token: number | null;
  created_at: number;
  updated_at: number;
}

export function backoffBaseMs(): number {
  return envInt('QUEUE_BACKOFF_BASE_MS', 60_000);
}
export function leaseMs(): number {
  return envInt('QUEUE_LEASE_MS', 20 * 60_000);
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL,
  url TEXT NOT NULL,
  group_id TEXT,
  processing_msg_id INTEGER,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  next_run_at INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  dedup TEXT,
  lease_until INTEGER,
  claim_token INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jobs_runnable ON jobs(status, next_run_at, id);
CREATE INDEX IF NOT EXISTS idx_jobs_group ON jobs(group_id, status);
CREATE TABLE IF NOT EXISTS queue_groups (
  group_id TEXT PRIMARY KEY,
  finalized_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS queue_seq (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  seq INTEGER NOT NULL
);
INSERT OR IGNORE INTO queue_seq (id, seq) VALUES (1, 0);
`;

let db: Database.Database | null = null;
let dbPathOverride: string | null = null;
let sweeper: NodeJS.Timeout | null = null;

function resolveDbPath(): string {
  if (dbPathOverride) return dbPathOverride;
  if (process.env.QUEUE_DB_PATH) return process.env.QUEUE_DB_PATH;
  // 与 dedup 同取舍:默认放系统临时目录。nextjs 非 root,/app 只读;
  // 容器无持久卷,重启即清空文件系统,跨部署持久化本就不可达。
  return path.join(os.tmpdir(), 'twitter-media-dl-queue.sqlite');
}

function getDb(): Database.Database {
  if (db) return db;
  const filePath = resolveDbPath();
  const conn = new Database(filePath, { timeout: 5000 });
  try {
    conn.pragma('journal_mode = WAL');
  } catch {
    // WAL 只是并发优化,失败退回默认 journal 模式(见 dedup store 同款注释)。
  }
  conn.exec(SCHEMA);
  // 轻量迁移:老库没有 claim_token( fencing token 是后加的)。
  // SQLite 的 ADD COLUMN 不能带非常量默认值,NULL 正是所需语义(未被领取)。
  const cols = conn.prepare(`PRAGMA table_info(jobs)`).all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === 'claim_token')) {
    conn.exec(`ALTER TABLE jobs ADD COLUMN claim_token INTEGER`);
  }
  // 启动自愈:仅回收租约已过期的 processing 行。多 bundle 冷启动下,
  // 本进程另一 bundle 正在跑的 job 租约未到期,不受影响。
  conn.prepare(
    `UPDATE jobs SET status='pending', next_run_at=?, last_error='stale lease recovered',
       lease_until=NULL, claim_token=NULL, updated_at=?
     WHERE status='processing' AND lease_until IS NOT NULL AND lease_until < ?`
  ).run(Date.now(), Date.now(), Date.now());
  db = conn;
  startSweeper();
  return conn;
}

function rowToJob(row: Record<string, unknown>): JobRow {
  return {
    id: row.id as number,
    chat_id: row.chat_id as number,
    url: row.url as string,
    group_id: (row.group_id as string | null) ?? null,
    processing_msg_id: (row.processing_msg_id as number | null) ?? null,
    status: row.status as JobStatus,
    attempts: row.attempts as number,
    max_attempts: row.max_attempts as number,
    next_run_at: row.next_run_at as number,
    last_error: (row.last_error as string | null) ?? null,
    dedup: (row.dedup as string | null) ?? null,
    lease_until: (row.lease_until as number | null) ?? null,
    claim_token: (row.claim_token as number | null) ?? null,
    created_at: row.created_at as number,
    updated_at: row.updated_at as number,
  };
}

export interface EnqueueOptions {
  groupId?: string;
  processingMsgId?: number;
  maxAttempts?: number;
}

/** 入队一个下载任务,返回 job id。FIFO 按 id 顺序消费。 */
export function enqueue(chatId: number, url: string, opts: EnqueueOptions = {}): number {
  const now = Date.now();
  const res = getDb()
    .prepare(
      `INSERT INTO jobs (chat_id, url, group_id, processing_msg_id, status, attempts, max_attempts, next_run_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'pending', 0, ?, 0, ?, ?)`
    )
    .run(chatId, url, opts.groupId ?? null, opts.processingMsgId ?? null, opts.maxAttempts ?? envInt('QUEUE_MAX_ATTEMPTS', 3), now, now);
  return Number(res.lastInsertRowid);
}

/**
 * 原子入队多条 URL:同一事务内全有或全无。
 * 供「一次 update 多 URL」使用。若逐条 enqueue,中途失败会留下半个组,
 * 调用方释放 upd 键后 Telegram 重投会再插一遍,产生重复 job 与多余的
 * 「正在处理」消息组;事务化后失败即零写入,重投安全。
 */
export function enqueueMany(chatId: number, urls: string[], opts: EnqueueOptions = {}): number[] {
  const conn = getDb();
  const now = Date.now();
  const maxAttempts = opts.maxAttempts ?? envInt('QUEUE_MAX_ATTEMPTS', 3);
  const stmt = conn.prepare(
    `INSERT INTO jobs (chat_id, url, group_id, processing_msg_id, status, attempts, max_attempts, next_run_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'pending', 0, ?, 0, ?, ?)`
  );
  const txn = conn.transaction((): number[] =>
    urls.map((url) =>
      Number(
        stmt.run(chatId, url, opts.groupId ?? null, opts.processingMsgId ?? null, maxAttempts, now, now)
          .lastInsertRowid
      )
    )
  );
  return txn();
}

/**
 * 原子地领取下一个可执行任务(BEGIN IMMEDIATE 单事务:多 worker loop
 * 并发时同一 job 只可能被一个领取)。设 attempts+1、挂租约。
 *
 * attempts 语义 = 真实执行次数:本次领取若被 deferJob 判定为「未执行任何
 * 工作」(dedup processing/failed 回队),deferJob 会退还这次 +1。
 *
 * 运行期回收:processing 且租约已过期的行视为执行者已失联,可被重新领取。
 * 执行中的任务由 worker 心跳持续续租,不会被误回收;因此不重启进程也能
 * 从崩溃/失联中恢复,不会因单条残留任务永久阻塞队列。
 */
export function claimNext(now: number = Date.now()): JobRow | undefined {
  const conn = getDb();
  const txn = conn.transaction((): JobRow | undefined => {
    const row = conn
      .prepare(
        `SELECT id, updated_at FROM jobs
         WHERE (status = 'pending' AND next_run_at <= ?)
            OR (status = 'processing' AND lease_until IS NOT NULL AND lease_until < ?)
         ORDER BY id LIMIT 1`
      )
      .get(now, now) as { id: number; updated_at: number } | undefined;
    if (!row) return undefined;

    // 令牌必须单调递增且全局唯一:自增计数器只增不减,保证同一毫秒内两次
    // 领取也拿到不同令牌(直接用 now 会重复, fencing 就失效了)。
    conn.prepare(`UPDATE queue_seq SET seq = seq + 1 WHERE id = 1`).run();
    const token = (
      conn.prepare(`SELECT seq AS n FROM queue_seq WHERE id = 1`).get() as { n: number }
    ).n;

    // CAS:updated_at 未变才接管,失败视为他人已领取。
    const taken = conn
      .prepare(
        `UPDATE jobs SET status='processing', attempts=attempts+1, lease_until=?,
           claim_token=?, updated_at=?
         WHERE id=? AND updated_at=?`
      )
      .run(now + leaseMs(), token, now, row.id, row.updated_at);
    if (taken.changes !== 1) return undefined;

    return rowToJob(
      conn.prepare(`SELECT * FROM jobs WHERE id=?`).get(row.id) as Record<string, unknown>
    );
  });
  return txn.immediate();
}

/**
 * 令牌守卫:所有「执行中」的写入都必须带 claim_token,只有当前租约持有者
 * 能改行。租约被接管后旧执行者的令牌失效,写入影响 0 行而静默失败。
 * 这是有意的:调用方不需要区分「被接管」与「已终态」,两种情况都意味着
 * 不该再产生任何副作用(尤其不能再发一次媒体)。
 */
const TOKEN_GUARD = `AND claim_token = ?`;

/** 为执行中的任务续租(worker 心跳调用)。返回 false 表示令牌已失效。 */
export function renewLease(job: JobRow, now: number = Date.now()): boolean {
  const res = getDb()
    .prepare(
      `UPDATE jobs SET lease_until=?, updated_at=?
        WHERE id=? AND status='processing' ${TOKEN_GUARD}`
    )
    .run(now + leaseMs(), now, job.id, job.claim_token);
  return res.changes === 1;
}

/**
 * 让任务回到 pending 并推迟到指定时间,不消耗尝试次数。
 * 用于「同一推文正由另一个任务处理」:本次没有发送任何内容,等 owner
 * 结束后重试即可命中 dedup done,不应算作一次失败。
 *
 * 不变量:attempts = 真实执行次数。claimNext 领取时已 +1,而 defer 表示
 * 本次没有执行任何工作(零副作用),必须把这次领取计数退还,否则反复延后
 * 会耗尽 max_attempts,让首次真实失败被直接判为永久失败。
 *
 * 带令牌 CAS:旧执行者(租约已被接管)无法把新 owner 的 processing 行
 * 改回 pending,否则会与新 owner 并发重复执行。
 *
 * error:延后的真实原因(例如 dedup 冷却里记录的 NOT_FOUND)。调用方
 * (/api/download 的 enqueueAndWait)会在「冷却结束时间已越过等待上限」时
 * 直接以 409 返回,响应体需要这个原因;null 表示不覆盖已有 last_error
 * (processing 延后并非失败,不该清掉上一次的真实错误)。
 * 放在 now 之后,既有位置调用 deferJob(job, ts, dedup, now) 不变。
 */
export function deferJob(
  job: JobRow,
  nextRunAt: number,
  dedup: string | null = null,
  now: number = Date.now(),
  error: string | null = null
): boolean {
  const res = getDb()
    .prepare(
      `UPDATE jobs SET status='pending', next_run_at=?, dedup=?,
         last_error=COALESCE(?, last_error),
         attempts=MAX(attempts - 1, 0), lease_until=NULL, claim_token=NULL, updated_at=?
        WHERE id=? ${TOKEN_GUARD}`
    )
    .run(nextRunAt, dedup, error?.slice(0, 1000) ?? null, now, job.id, job.claim_token);
  return res.changes === 1;
}

/** 标记完成。返回 false 表示令牌已失效(任务已被接管,本次结果作废)。 */
export function completeJob(job: JobRow, dedup: string | null, now: number = Date.now()): boolean {
  const res = getDb()
    .prepare(
      `UPDATE jobs SET status='done', dedup=?, last_error=NULL, lease_until=NULL,
         claim_token=NULL, updated_at=? WHERE id=? ${TOKEN_GUARD}`
    )
    .run(dedup, now, job.id, job.claim_token);
  return res.changes === 1;
}

/** 终态失败:写 last_error,供 GET 日志与 group 收尾判断。返回 false 表示令牌已失效。 */
export function failPermanently(
  job: JobRow,
  err: string,
  dedup: string | null,
  now: number = Date.now()
): boolean {
  const res = getDb()
    .prepare(
      `UPDATE jobs SET status='failed', last_error=?, dedup=?, lease_until=NULL,
         claim_token=NULL, updated_at=? WHERE id=? ${TOKEN_GUARD}`
    )
    .run(err.slice(0, 1000), dedup, now, job.id, job.claim_token);
  return res.changes === 1;
}

/**
 * 失败可重试:回到 pending,按退避时间排下次执行。返回 false 表示令牌已失效。
 *
 * dedup 必须清空:这一列只描述「当前这次 pending 延迟的原因」,而本函数
 * 处理的是真实执行失败 → 普通退避,与去重冷却无关。若残留上一轮
 * deferJob(..., 'failed') 写下的 'failed',调用方(enqueueAndWait)会把
 * 普通退避误读成「仍在失败冷却中」并发假 409:实测该行 next_run_at 才
 * +7709ms、dedup store 里冷却已过期(claim() 能拿到 owner),响应却是
 * 409 dedup:failed。真实冷却状态的唯一来源是 dedup store(见
 * lib/dedup/store.ts 的 claim),不是这一列。
 */
export function rescheduleForRetry(
  job: JobRow,
  err: string,
  nextRunAt: number,
  now: number = Date.now()
): boolean {
  const res = getDb()
    .prepare(
      `UPDATE jobs SET status='pending', last_error=?, next_run_at=?, dedup=NULL,
         lease_until=NULL, claim_token=NULL, updated_at=? WHERE id=? ${TOKEN_GUARD}`
    )
    .run(err.slice(0, 1000), nextRunAt, now, job.id, job.claim_token);
  return res.changes === 1;
}

export function getJob(id: number): JobRow | undefined {
  const row = getDb().prepare(`SELECT * FROM jobs WHERE id=?`).get(id) as Record<string, unknown> | undefined;
  return row ? rowToJob(row) : undefined;
}

/** 组内未完结任务数(同一次 update 的多 URL 共用 group_id)。 */
export function countUnfinishedInGroup(groupId: string): number {
  const row = getDb()
    .prepare(`SELECT COUNT(*) AS n FROM jobs WHERE group_id=? AND status IN ('pending','processing')`)
    .get(groupId) as { n: number };
  return row.n;
}

export function groupHasFailure(groupId: string): boolean {
  const row = getDb()
    .prepare(`SELECT COUNT(*) AS n FROM jobs WHERE group_id=? AND status='failed'`)
    .get(groupId) as { n: number };
  return row.n > 0;
}

export type GroupFinalizationClaim =
  | { claimed: false }
  | {
      claimed: true;
      hasFailure: boolean;
      chatId: number;
      processingMsgId: number | null;
    };

/**
 * 原子地抢占「本组收尾权」:只有一个调用者能拿到 claimed:true。
 *
 * 为什么必须在一个 BEGIN IMMEDIATE 事务里:job 终态提交、组内未完结计数、
 * 「本组已收尾」这三件事若分散在独立的 autocommit 语句里,两个收尾者
 * (多进程/多连接、或同一 job 被租约接管后重复执行)会同时读到未完结数 0,
 * 重复删除「正在处理」消息并发两条错误提示。queue_groups 的唯一主键
 * 是跨连接可见的「已收尾」标记,INSERT OR IGNORE 的 changes 决定唯一赢家。
 *
 * fallback 是当前完成 job 的快照:正常情况下以组内第一条 job 的
 * chat/processing_msg_id 为准,查不到行时才退回调用者传入的值。
 */
export function claimGroupFinalization(
  groupId: string,
  fallback: { chatId: number; processingMsgId: number | null },
  now: number = Date.now()
): GroupFinalizationClaim {
  const conn = getDb();
  const txn = conn.transaction((): GroupFinalizationClaim => {
    // 事务内二次检查:调用方在事务外的快速预检只用于少抢写锁,不承担正确性。
    if (countUnfinishedInGroup(groupId) > 0) return { claimed: false };

    const inserted = conn
      .prepare(`INSERT OR IGNORE INTO queue_groups (group_id, finalized_at) VALUES (?, ?)`)
      .run(groupId, now);
    // 已有标记 = 别的连接已收尾(或历史同名组),本次不再执行收尾副作用。
    if (inserted.changes !== 1) return { claimed: false };

    const hasFailure = groupHasFailure(groupId);
    const row = conn
      .prepare(`SELECT chat_id, processing_msg_id FROM jobs WHERE group_id=? ORDER BY id LIMIT 1`)
      .get(groupId) as { chat_id: number; processing_msg_id: number | null } | undefined;
    return {
      claimed: true,
      hasFailure,
      chatId: row?.chat_id ?? fallback.chatId,
      processingMsgId: row?.processing_msg_id ?? fallback.processingMsgId,
    };
  });
  return txn.immediate();
}

/**
 * 手动触发一次清理:删除已过保留期的终态行,以及可安全删除的组收尾标记。
 * 组标记带 NOT EXISTS 守卫:同名 group_id(upd:{update_id})在保留期后可能
 * 被新一代复用,只要还有 pending/processing 的同组任务就保留标记,避免
 * 迟到的旧执行者再次收尾。超过保留期的极端迟到执行仍可能重复一次,
 * 这是「至多一次」语义的已知取舍。
 */
export function sweep(now: number = Date.now()): number {
  const conn = getDb();
  const cutoff = now - envInt('QUEUE_RETENTION_MS', 24 * 3600_000);
  const res = conn
    .prepare(`DELETE FROM jobs WHERE status IN ('done','failed') AND updated_at < ?`)
    .run(cutoff);
  conn
    .prepare(
      `DELETE FROM queue_groups
        WHERE finalized_at < ?
          AND NOT EXISTS (
            SELECT 1 FROM jobs
             WHERE jobs.group_id = queue_groups.group_id
               AND jobs.status IN ('pending','processing')
          )`
    )
    .run(cutoff);
  return res.changes;
}

function startSweeper(): void {
  if (sweeper) return;
  sweeper = setInterval(() => {
    try {
      sweep();
    } catch (err) {
      console.error('[queue] sweep failed:', err);
    }
  }, 60 * 60_000);
  // 不阻止进程退出。
  sweeper.unref();
}

/** 关闭当前连接并挂起定时器(测试隔离用)。 */
export function closeDb(): void {
  if (sweeper) {
    clearInterval(sweeper);
    sweeper = null;
  }
  if (db) {
    db.close();
    db = null;
  }
}

/** 测试用:切换到独立临时 DB 路径(关闭现有连接、清除路径覆盖)。 */
export function setDbPathForTests(p: string): void {
  closeDb();
  dbPathOverride = p;
}

/** 测试用:重置到环境变量/默认路径,并清空路径覆盖。 */
export function resetDbForTests(): void {
  closeDb();
  dbPathOverride = null;
}
