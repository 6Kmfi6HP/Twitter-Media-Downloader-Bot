import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import {
  enqueue,
  claimNext,
  completeJob,
  failPermanently,
  rescheduleForRetry,
  deferJob,
  renewLease,
  getJob,
  setDbPathForTests,
  resetDbForTests,
} from '../store';

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-fencing-'));
  setDbPathForTests(path.join(tmpDir, 'q.sqlite'));
});

afterEach(() => {
  resetDbForTests();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function raw(): Database.Database {
  return new Database(path.join(tmpDir, 'q.sqlite'));
}

/** 把租约拨到过去,模拟执行者失联后任务被他人重新领取。 */
function expireLease(id: number): void {
  const db = raw();
  db.prepare(`UPDATE jobs SET lease_until=? WHERE id=?`).run(Date.now() - 1000, id);
  db.close();
}

describe('fencing token:租约被接管后旧执行者不得写终态', () => {
  it('被接管后 completeJob 返回 false,新 owner 的终态不被覆盖', () => {
    const id = enqueue(123, 'https://x.com/u/status/f1');
    const stale = claimNext()!;

    expireLease(id);
    const fresh = claimNext()!;
    expect(fresh.claim_token).not.toBe(stale.claim_token);

    // 修复前:旧执行者的 completeJob 只按 id 更新,会把新 owner 的
    // processing 行改成 done,造成「双执行者都成功」。
    expect(completeJob(stale, null)).toBe(false);
    expect(getJob(id)!.status).toBe('processing');

    expect(completeJob(fresh, null)).toBe(true);
    expect(getJob(id)!.status).toBe('done');
  });

  it('旧执行者的 renewLease 返回 false,不会抢占新 owner 的租约', () => {
    const id = enqueue(123, 'https://x.com/u/status/f2');
    const stale = claimNext()!;
    expireLease(id);
    const fresh = claimNext()!;

    expect(renewLease(stale)).toBe(false);
    expect(renewLease(fresh)).toBe(true);
  });

  it('旧执行者的 deferJob 返回 false,不会把新 owner 的 processing 改回 pending', () => {
    const id = enqueue(123, 'https://x.com/u/status/f3');
    const stale = claimNext()!;
    expireLease(id);
    const fresh = claimNext()!;

    expect(deferJob(stale, Date.now() + 60_000, 'processing')).toBe(false);
    const job = getJob(id)!;
    expect(job.status).toBe('processing');
    // 新 owner 的领取计数不被旧执行者退还。
    expect(job.attempts).toBe(2);

    expect(deferJob(fresh, Date.now() + 60_000, 'processing')).toBe(true);
    expect(getJob(id)!.status).toBe('pending');
  });

  it('旧执行者的 failPermanently / rescheduleForRetry 均被拒绝', () => {
    const id = enqueue(123, 'https://x.com/u/status/f4');
    const stale = claimNext()!;
    expireLease(id);
    claimNext();

    expect(failPermanently(stale, 'boom', null)).toBe(false);
    expect(rescheduleForRetry(stale, 'boom', Date.now(), Date.now())).toBe(false);
    expect(getJob(id)!.status).toBe('processing');
  });

  it('终态写入后 claim_token 清空;再次领取换发新令牌', () => {
    const id = enqueue(123, 'https://x.com/u/status/f5');
    const first = claimNext()!;
    expect(first.claim_token).not.toBeNull();
    completeJob(first, null);
    expect(getJob(id)!.claim_token).toBeNull();
  });

  it('令牌单调递增:同一毫秒内连续两次领取不会得到相同令牌', () => {
    // 固定时钟:用 now 当令牌会重复,必须靠自增序列区分。
    const t = 5_000_000;
    enqueue(123, 'https://x.com/u/status/f6a');
    const first = claimNext(t)!;

    const db = raw();
    db.prepare(`UPDATE jobs SET lease_until=? WHERE id=?`).run(t - 1, first.id);
    db.close();

    const second = claimNext(t)!;
    expect(second.id).toBe(first.id);
    expect(second.claim_token).not.toBe(first.claim_token);
    expect(second.claim_token!).toBeGreaterThan(first.claim_token!);
  });
});

describe('老库迁移', () => {
  it('缺少 claim_token 列的旧库会自动补列,已有数据不丢', () => {
    // 先用当前 schema 建库,再手工重建一张没有 claim_token 的旧表。
    enqueue(123, 'https://x.com/u/status/m1');
    resetDbForTests();

    const db = raw();
    db.exec(`DROP TABLE jobs`);
    db.exec(`
      CREATE TABLE jobs (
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
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`);
    db.prepare(
      `INSERT INTO jobs (chat_id,url,status,attempts,max_attempts,next_run_at,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?)`
    ).run(123, 'https://x.com/u/status/legacy', 'pending', 0, 3, 0, 1, 1);
    db.close();

    setDbPathForTests(path.join(tmpDir, 'q.sqlite'));
    const claimed = claimNext();
    expect(claimed?.url).toBe('https://x.com/u/status/legacy');
    expect(claimed?.claim_token).not.toBeNull();
  });
});
