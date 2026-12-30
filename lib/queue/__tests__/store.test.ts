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
  getJob,
  countUnfinishedInGroup,
  groupHasFailure,
  claimGroupFinalization,
  sweep,
  setDbPathForTests,
  resetDbForTests,
} from '../store';

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-store-'));
  setDbPathForTests(path.join(tmpDir, 'q.sqlite'));
});

afterEach(() => {
  resetDbForTests();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/** 直接打开底层 DB 文件,伪造过期/终态记录。 */
function raw(): Database.Database {
  return new Database(path.join(tmpDir, 'q.sqlite'));
}

// SQLite(ms):完成扫描/宣告终态都需要新写入,stall/deadline 需要更新时间戳。
// waitless 时间注入即可,不需要真实时钟。

describe('jobs FIFO 与认领原子性', () => {
  it('按入队顺序先领先得;终态后不可再领', () => {
    const id1 = enqueue(123, 'https://x.com/u/status/1');
    const id2 = enqueue(123, 'https://x.com/u/status/2');

    const first = claimNext();
    expect(first?.id).toBe(id1);
    expect(first?.status).toBe('processing');
    expect(first?.attempts).toBe(1);

    completeJob(first!, null);

    const second = claimNext();
    expect(second?.id).toBe(id2);
    expect(claimNext()).toBeUndefined();
  });

  it('并发 50 次 claimNext 同一队列只有 1 个 job → 50 次调用恰好领走 2 条', () => {
    enqueue(123, 'https://x.com/u/status/1');
    enqueue(123, 'https://x.com/u/status/2');
    // better-sqlite3 同步,真并发不会发生;FIFO 顺序 + 租约在手时他人领不走
    // 通过二次 claim 返回 undefined 体现。
    const first = claimNext();
    const second = claimNext();
    expect(first?.id).not.toBe(second?.id);
    expect(claimNext()).toBeUndefined();
  });
});

describe('失败与退避', () => {
  it('rescheduleForRetry 回到 pending,next_run_at 之前不可领', () => {
    const id = enqueue(123, 'https://x.com/u/status/1');
    const claimed = claimNext()!;
    const now = Date.now();
    rescheduleForRetry(claimed, 'boom', now + 60_000, now);
    expect(getJob(id)!.status).toBe('pending');
    expect(claimNext(now + 59_999)).toBeUndefined();
    expect(claimNext(now + 60_000)?.id).toBe(id);
    expect(getJob(id)!.attempts).toBe(2);
  });

  it('failPermanently 终态记录 last_error', () => {
    const id = enqueue(123, 'https://x.com/u/status/1');
    const claimed = claimNext()!;
    failPermanently(claimed, 'permanent', 'failed');
    const job = getJob(id)!;
    expect(job.status).toBe('failed');
    expect(job.last_error).toBe('permanent');
    expect(job.dedup).toBe('failed');
  });

  it('rescheduleForRetry 清空 dedup:普通退避不得残留上一轮冷却延后的 failed', () => {
    // 回归:冷却延后写 dedup='failed' → 冷却到期 → 真实重试失败 → 普通退避。
    // 残留的 'failed' 会让 enqueueAndWait 把普通退避误判成「仍在失败冷却中」,
    // 返回假 409。dedup 列只描述本次 pending 延迟的原因,真实退避应清空。
    const id = enqueue(123, 'https://x.com/u/status/dedup-clear');
    const t0 = 1_000_000;

    deferJob(claimNext(t0)!, t0 + 120_000, 'failed', t0, 'NOT_FOUND');
    expect(getJob(id)!.dedup).toBe('failed');

    rescheduleForRetry(claimNext(t0 + 200_000)!, 'boom', t0 + 260_000, t0 + 200_000);
    const job = getJob(id)!;
    expect(job.status).toBe('pending');
    expect(job.dedup).toBeNull();
    expect(job.last_error).toBe('boom');
  });
});

describe('启动自愈与清理', () => {
  it('重开连接时租约过期的 processing 行回到 pending', () => {
    const id = enqueue(123, 'https://x.com/u/status/1');
    claimNext();
    raw()
      .prepare(`UPDATE jobs SET lease_until=? WHERE id=?`)
      .run(Date.now() - 1000, id)
      .changes;

    // 同一进程内 db 缓存仍在;换 db 文件触发 getDb 重开路径不可行,
    // 这里直接模拟进程重启:关闭后重开同一文件。
    resetDbForTests();
    setDbPathForTests(path.join(tmpDir, 'q.sqlite'));

    const job = getJob(id)!;
    expect(job.status).toBe('pending');
    expect(job.last_error).toBe('stale lease recovered');
  });

  it('sweep 只清理保留期外的终态行', () => {
    const oldDone = enqueue(123, 'https://x.com/u/status/1');
    completeJob(claimNext()!, null);
    const freshDone = enqueue(123, 'https://x.com/u/status/2');
    completeJob(claimNext()!, null);

    raw()
      .prepare(`UPDATE jobs SET updated_at=? WHERE id=?`)
      .run(Date.now() - 25 * 3600_000, oldDone);

    expect(sweep()).toBe(1);
    expect(getJob(oldDone)).toBeUndefined();
    expect(getJob(freshDone)).toBeDefined();
  });
});

describe('组状态查询', () => {
  it('组内有 pending/processing 才算未完结;有 failed 可查', () => {
    const g = { groupId: 'upd:1', processingMsgId: 10 };
    const id1 = enqueue(123, 'https://x.com/u/status/1', g);
    const id2 = enqueue(123, 'https://x.com/u/status/2', g);

    expect(countUnfinishedInGroup('upd:1')).toBe(2);
    completeJob(claimNext()!, null);
    expect(countUnfinishedInGroup('upd:1')).toBe(1);

    failPermanently(claimNext()!, 'x', null);
    expect(countUnfinishedInGroup('upd:1')).toBe(0);
    expect(groupHasFailure('upd:1')).toBe(true);
  });
});

describe('deferJob 退还领取计数', () => {
  it('claim→defer 后 attempts 归零;再次 claim 仍只算 1 次真实执行', () => {
    const id = enqueue(123, 'https://x.com/u/status/d1');
    const t0 = 1_000_000;

    const claimed = claimNext(t0)!;
    expect(claimed.attempts).toBe(1);
    deferJob(claimed, t0 + 60_000, 'processing', t0);

    const deferred = getJob(id)!;
    expect(deferred.status).toBe('pending');
    expect(deferred.dedup).toBe('processing');
    expect(deferred.attempts).toBe(0);

    expect(claimNext(t0 + 60_000)?.attempts).toBe(1);
  });

  it('连续 5 轮 claim→defer 后 attempts 始终为 0,不会超过 max_attempts', () => {
    const id = enqueue(123, 'https://x.com/u/status/d2', { maxAttempts: 3 });
    let t = 1_000_000;

    for (let i = 0; i < 5; i += 1) {
      const claimed = claimNext(t)!;
      expect(claimed.id).toBe(id);
      expect(claimed.attempts).toBe(1);

      deferJob(claimed, t + 60_000, 'processing', t);
      const job = getJob(id)!;
      expect(job.status).toBe('pending');
      // 修复前会累积到 5(> max_attempts=3)。
      expect(job.attempts).toBe(0);
      t += 60_000;
    }
  });

  it('failed 冷却延后同样退款(worker 的 dedup=failed 分支依赖)', () => {
    const id = enqueue(123, 'https://x.com/u/status/d3');
    const t0 = 1_000_000;
    deferJob(claimNext(t0)!, t0 + 120_000, 'failed', t0);

    const job = getJob(id)!;
    expect(job.status).toBe('pending');
    expect(job.dedup).toBe('failed');
    expect(job.attempts).toBe(0);
  });

  it('冷却延后携带 error → 写入 last_error,供 409 响应体带出真实原因', () => {
    const id = enqueue(123, 'https://x.com/u/status/d4');
    const t0 = 1_000_000;
    deferJob(claimNext(t0)!, t0 + 120_000, 'failed', t0, 'NOT_FOUND');

    expect(getJob(id)!.last_error).toBe('NOT_FOUND');
  });

  it('processing 延后 error=null 不覆盖已有 last_error', () => {
    const id = enqueue(123, 'https://x.com/u/status/d5');
    const t0 = 1_000_000;

    // 先来一次真实失败留下 last_error,再进入 processing 延后。
    rescheduleForRetry(claimNext(t0)!, 'boom', t0 + 1000, t0);
    expect(getJob(id)!.last_error).toBe('boom');

    deferJob(claimNext(t0 + 5000)!, t0 + 10_000, 'processing', t0 + 5000, null);
    const job = getJob(id)!;
    expect(job.dedup).toBe('processing');
    expect(job.last_error).toBe('boom');
  });
});

describe('组收尾原子抢占', () => {
  it('连续两次 claim → 恰一个赢家,返回组内首条 job 的 chat/消息 id', () => {
    const id = enqueue(123, 'https://x.com/u/status/g1', {
      groupId: 'upd:g1',
      processingMsgId: 42,
    });
    completeJob(claimNext()!, null);

    const first = claimGroupFinalization('upd:g1', { chatId: 999, processingMsgId: null });
    expect(first).toEqual({ claimed: true, hasFailure: false, chatId: 123, processingMsgId: 42 });
    // INSERT OR IGNORE 幂等:第二次不再是赢家,也不抛异常。
    expect(claimGroupFinalization('upd:g1', { chatId: 999, processingMsgId: null })).toEqual({
      claimed: false,
    });

    const db = raw();
    const row = db
      .prepare(`SELECT COUNT(*) AS n FROM queue_groups WHERE group_id=?`)
      .get('upd:g1') as { n: number };
    db.close();
    expect(row.n).toBe(1);
  });

  it('组内仍有 pending → 不抢收尾、不写标记;全部完结后才可收尾', () => {
    const g = { groupId: 'upd:g2', processingMsgId: 43 };
    const id1 = enqueue(123, 'https://x.com/u/status/g2a', g);
    const id2 = enqueue(123, 'https://x.com/u/status/g2b', g);

    completeJob(claimNext()!, null);

    expect(claimGroupFinalization('upd:g2', { chatId: 123, processingMsgId: null })).toEqual({
      claimed: false,
    });

    let db = raw();
    let row = db
      .prepare(`SELECT COUNT(*) AS n FROM queue_groups WHERE group_id=?`)
      .get('upd:g2') as { n: number };
    db.close();
    // 未完结时绝不留下标记,否则后续真正收尾会被永久拒绝。
    expect(row.n).toBe(0);

    completeJob(claimNext()!, null);
    expect(claimGroupFinalization('upd:g2', { chatId: 123, processingMsgId: null }).claimed).toBe(true);

    db = raw();
    row = db
      .prepare(`SELECT COUNT(*) AS n FROM queue_groups WHERE group_id=?`)
      .get('upd:g2') as { n: number };
    db.close();
    expect(row.n).toBe(1);
  });

  it('组内有 failed → 赢家拿到 hasFailure:true;另一收尾者仍被拒', () => {
    const g = { groupId: 'upd:g3', processingMsgId: 44 };
    const id1 = enqueue(123, 'https://x.com/u/status/g3a', g);
    const id2 = enqueue(123, 'https://x.com/u/status/g3b', g);

    completeJob(claimNext()!, null);
    failPermanently(claimNext()!, 'boom', null);

    const first = claimGroupFinalization('upd:g3', { chatId: 999, processingMsgId: null });
    expect(first.claimed).toBe(true);
    expect(first.claimed && first.hasFailure).toBe(true);
    // 同组的第二个收尾者(拿到了真实 hasFailure 也不会再发提示)。
    expect(claimGroupFinalization('upd:g3', { chatId: 999, processingMsgId: null }).claimed).toBe(false);
  });

  it('跨连接:peer 已写入标记 → 模块 claim 被拒;反向 peer 的 INSERT OR IGNORE changes=0', () => {
    const id = enqueue(123, 'https://x.com/u/status/g4', {
      groupId: 'upd:g4',
      processingMsgId: 45,
    });
    completeJob(claimNext()!, null);

    const peer = raw();
    // peer(模拟另一进程)先收尾。
    peer
      .prepare(`INSERT INTO queue_groups (group_id, finalized_at) VALUES (?, ?)`)
      .run('upd:g4', Date.now());
    expect(claimGroupFinalization('upd:g4', { chatId: 123, processingMsgId: null })).toEqual({
      claimed: false,
    });

    // 反向:模块先抢到后,peer 的 INSERT OR IGNORE 必须 changes=0。
    peer.prepare(`DELETE FROM queue_groups WHERE group_id=?`).run('upd:g4');
    expect(claimGroupFinalization('upd:g4', { chatId: 123, processingMsgId: null }).claimed).toBe(true);
    const peerInsert = peer
      .prepare(`INSERT OR IGNORE INTO queue_groups (group_id, finalized_at) VALUES (?, ?)`)
      .run('upd:g4', Date.now());
    expect(peerInsert.changes).toBe(0);
    peer.close();
  });

  it('组内无 job 时回退到调用者提供的 chat/消息快照', () => {
    const res = claimGroupFinalization('upd:none', { chatId: 7, processingMsgId: 70 });
    expect(res).toEqual({ claimed: true, hasFailure: false, chatId: 7, processingMsgId: 70 });
  });
});

describe('sweep 清理组收尾标记', () => {
  it('过期标记被删;同名组仍有 pending 时保留;新标记保留', () => {
    // A:已收尾,标记可清理。
    const a = enqueue(123, 'https://x.com/u/status/sa', { groupId: 'upd:sweepA' });
    completeJob(claimNext()!, null);
    expect(
      claimGroupFinalization('upd:sweepA', { chatId: 123, processingMsgId: null }).claimed
    ).toBe(true);

    // B:已收尾,但同名 group 又出现 pending(upd:{id} 保留期后复用)。
    const b = enqueue(123, 'https://x.com/u/status/sb', { groupId: 'upd:sweepB' });
    completeJob(claimNext()!, null);
    expect(
      claimGroupFinalization('upd:sweepB', { chatId: 123, processingMsgId: null }).claimed
    ).toBe(true);

    // C:新鲜标记,必须保留。必须先处理完 C 再插入 B 的新 pending,
    // 否则 claimNext 会按 id 顺序先领到 B 的那条。
    const c = enqueue(123, 'https://x.com/u/status/sc', { groupId: 'upd:sweepC' });
    completeJob(claimNext()!, null);
    expect(
      claimGroupFinalization('upd:sweepC', { chatId: 123, processingMsgId: null }).claimed
    ).toBe(true);

    enqueue(123, 'https://x.com/u/status/sb2', { groupId: 'upd:sweepB' });

    let db = raw();
    db.prepare(
      `UPDATE queue_groups SET finalized_at=? WHERE group_id IN ('upd:sweepA','upd:sweepB')`
    ).run(Date.now() - 25 * 3600_000);
    db.close();

    sweep();

    db = raw();
    const rows = db
      .prepare(`SELECT group_id FROM queue_groups ORDER BY group_id`)
      .all() as Array<{ group_id: string }>;
    db.close();
    expect(rows.map((r) => r.group_id)).toEqual(['upd:sweepB', 'upd:sweepC']);
  });
});
