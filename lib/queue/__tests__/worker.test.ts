import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

vi.mock('../../telegram/handler', () => ({
  processDirectDownload: vi.fn(),
}));

vi.mock('../../telegram/messages', () => ({
  sendMessage: vi.fn(),
  deleteMessage: vi.fn(),
}));

import {
  enqueue,
  getJob,
  setDbPathForTests,
  resetDbForTests,
} from '../store';
import { tickOnce, stopWorkerForTests, startWorker } from '../worker';
import { processDirectDownload } from '../../telegram/handler';
import { deleteMessage, sendMessage } from '../../telegram/messages';

const mockedRun = processDirectDownload as unknown as Mock;
const mockedDeleteMessage = deleteMessage as unknown as Mock;
const mockedSendMessage = sendMessage as unknown as Mock;

let tmpDir: string;

beforeEach(() => {
  vi.clearAllMocks();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-worker-'));
  setDbPathForTests(path.join(tmpDir, 'q.sqlite'));
  mockedRun.mockResolvedValue({ success: true });
  mockedDeleteMessage.mockResolvedValue(true);
  mockedSendMessage.mockResolvedValue({ message_id: 1 });
});

afterEach(() => {
  stopWorkerForTests();
  resetDbForTests();
  fs.rmSync(tmpDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

/** 把 job 的重试时间窗拨到过去,绕过退避等待(确定性,不用假时钟)。 */
function makeDue(id: number): void {
  const raw = new Database(path.join(tmpDir, 'q.sqlite'));
  raw.prepare(`UPDATE jobs SET next_run_at=0, updated_at=? WHERE id=?`).run(Date.now(), id);
  raw.close();
}

describe('worker tickOnce 消费', () => {
  it('tick 后 job 被 worker 执行并标记 done', async () => {
    const id = enqueue(123, 'https://x.com/u/status/1');
    expect(await tickOnce()).toBe(1);
    const job = getJob(id)!;
    expect(job.status).toBe('done');
    expect(job.attempts).toBe(1);
    expect(mockedRun).toHaveBeenCalledWith(123, 'https://x.com/u/status/1');
  });

  it('执行失败 → 回到 pending 按退避重试;耗尽后 failed', async () => {
    mockedRun.mockResolvedValue({ success: false, error: 'boom' });
    const id = enqueue(123, 'https://x.com/u/status/2', { maxAttempts: 2 });

    // 第 1 次失败:attempts=1 < max → pending,next_run_at 在将来,不应被立刻重领。
    await tickOnce();
    let job = getJob(id)!;
    expect(job.status).toBe('pending');
    expect(job.attempts).toBe(1);
    expect(await tickOnce()).toBe(0);

    // 越过退避窗口再 tick:第 2 次失败耗尽 → failed 终态。
    makeDue(id);
    await tickOnce();
    job = getJob(id)!;
    expect(job.status).toBe('failed');
    expect(job.attempts).toBe(2);
    expect(job.last_error).toBe('boom');
  });

  it('组收尾:最后一个 job 完成时删除「正在处理」消息', async () => {
    const g = { groupId: 'upd:1', processingMsgId: 55 };
    const id1 = enqueue(123, 'https://x.com/u/status/1', g);
    const id2 = enqueue(123, 'https://x.com/u/status/2', g);

    // 串行(默认 QUEUE_CONCURRENCY=1):每轮 tick 消费一条。
    await tickOnce();
    expect(getJob(id1)!.status).toBe('done');
    expect(getJob(id2)!.status).toBe('pending');
    // 组未清空前不删「正在处理」。
    expect(mockedDeleteMessage).not.toHaveBeenCalled();

    await tickOnce();
    expect(getJob(id2)!.status).toBe('done');
    // 组清空时删一次处理中提示。
    expect(mockedDeleteMessage).toHaveBeenCalledWith(123, 55);
    expect(mockedDeleteMessage.mock.calls).toHaveLength(1);
    expect(mockedSendMessage).not.toHaveBeenCalled();
  });

  it('组内有失败 → 完结后发送一条错误提示', async () => {
    const g = { groupId: 'upd:2', processingMsgId: 56, maxAttempts: 1 };
    enqueue(123, 'https://x.com/u/status/1', g);
    enqueue(123, 'https://x.com/u/status/2', g);

    mockedRun
      .mockResolvedValueOnce({ success: true })
      .mockResolvedValueOnce({ success: false, error: 'boom' });

    await tickOnce();
    // 第一条成功,组内还剩第二条:尚未收尾。
    expect(mockedSendMessage).not.toHaveBeenCalled();

    await tickOnce();

    expect(mockedDeleteMessage).toHaveBeenCalledWith(123, 56);
    expect(mockedSendMessage).toHaveBeenCalledWith(123, '处理媒体内容时出错,请稍后重试。');
    // 组级错误提示只发一条。
    expect(mockedSendMessage.mock.calls).toHaveLength(1);
  });
});

describe('dedup 失败冷却延后不消耗尝试次数', () => {
  const ENV_KEYS = ['DEDUP_FAILED_COOLDOWN_MS', 'QUEUE_BACKOFF_BASE_MS', 'QUEUE_POLL_MS'] as const;
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    saved = {};
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  it('dedup=failed 且 maxAttempts=1 → 保持 pending、attempts=0、延后一个冷却期且不触发组收尾', async () => {
    mockedRun.mockResolvedValue({ success: false, dedup: 'failed', error: 'recently failed' });
    const before = Date.now();
    const id = enqueue(123, 'https://x.com/u/status/cd1', {
      groupId: 'upd:cd1',
      processingMsgId: 77,
      maxAttempts: 1,
    });

    await tickOnce();

    const job = getJob(id)!;
    expect(job.status).toBe('pending');
    // 冷却拒绝没有执行任何工作:claim 的 +1 已被 defer 退还。
    expect(job.attempts).toBe(0);
    expect(job.dedup).toBe('failed');
    expect(job.next_run_at).toBeGreaterThanOrEqual(before + 120_000);
    // 任务未完结:不删「正在处理」、不发组错误提示。
    expect(mockedDeleteMessage).not.toHaveBeenCalled();
    expect(mockedSendMessage).not.toHaveBeenCalled();
    // 冷却延后必须把真实原因写到 job 上:否则 enqueueAndWait 提前返回 409
    // 时响应体里没有原因(NOT_FOUND 之类的真实错误会丢失)。
    expect(job.last_error).toBe('recently failed');
  });

  it('冷却结束后真实执行:第二次 tick 成功 → done、attempts=1', async () => {
    process.env.DEDUP_FAILED_COOLDOWN_MS = '50';
    const before = Date.now();
    mockedRun
      .mockResolvedValueOnce({ success: false, dedup: 'failed', error: 'cooldown' })
      .mockResolvedValueOnce({ success: true });
    const id = enqueue(123, 'https://x.com/u/status/cd2', {
      groupId: 'upd:cd2',
      processingMsgId: 78,
    });

    await tickOnce();
    const deferred = getJob(id)!;
    expect(deferred.status).toBe('pending');
    // worker 读取的是 dedup store 导出的同一来源(自定义小值精确生效)。
    expect(deferred.next_run_at).toBeGreaterThanOrEqual(before + 50);
    expect(deferred.next_run_at).toBeLessThanOrEqual(Date.now() + 50);

    makeDue(id);
    await tickOnce();

    const done = getJob(id)!;
    expect(done.status).toBe('done');
    expect(done.attempts).toBe(1);
    expect(mockedRun).toHaveBeenCalledTimes(2);
    // 真正完成后才删除「正在处理」。
    expect(mockedDeleteMessage).toHaveBeenCalledWith(123, 78);
  });

  it('真实失败与冷却拒绝交替:attempts 只统计真实执行,第 3 次真实失败才永久失败', async () => {
    mockedRun
      .mockResolvedValueOnce({ success: false, error: 'boom' })
      .mockResolvedValueOnce({ success: false, dedup: 'failed', error: 'cooldown' })
      .mockResolvedValueOnce({ success: false, error: 'boom' })
      .mockResolvedValueOnce({ success: false, dedup: 'failed', error: 'cooldown' })
      .mockResolvedValueOnce({ success: false, error: 'boom' });

    const id = enqueue(123, 'https://x.com/u/status/cd3', { maxAttempts: 3 });

    await tickOnce(); // 真实失败 1
    expect(getJob(id)!.attempts).toBe(1);
    makeDue(id);
    await tickOnce(); // 冷却拒绝
    expect(getJob(id)!.status).toBe('pending');
    expect(getJob(id)!.attempts).toBe(1);
    makeDue(id);
    await tickOnce(); // 真实失败 2
    expect(getJob(id)!.status).toBe('pending');
    expect(getJob(id)!.attempts).toBe(2);
    makeDue(id);
    await tickOnce(); // 冷却拒绝
    expect(getJob(id)!.attempts).toBe(2);
    makeDue(id);
    await tickOnce(); // 真实失败 3 → 永久失败
    const job = getJob(id)!;
    expect(job.status).toBe('failed');
    expect(job.attempts).toBe(3);
    expect(mockedRun).toHaveBeenCalledTimes(5);
  });

  it('退避基数(30s)小于冷却(120s)时,冷却期内的前两次重试不会提前耗尽 maxAttempts', async () => {
    process.env.QUEUE_BACKOFF_BASE_MS = '30000';
    process.env.DEDUP_FAILED_COOLDOWN_MS = '120000';
    mockedRun
      .mockResolvedValueOnce({ success: false, error: 'boom' })
      .mockResolvedValueOnce({ success: false, dedup: 'failed', error: 'cooldown' })
      .mockResolvedValueOnce({ success: false, dedup: 'failed', error: 'cooldown' })
      .mockResolvedValueOnce({ success: true });

    const id = enqueue(123, 'https://x.com/u/status/cd4', { maxAttempts: 2 });
    const t0 = Date.now();

    await tickOnce(); // 真实失败 1
    expect(getJob(id)!.next_run_at).toBeGreaterThanOrEqual(t0 + 30_000);
    makeDue(id);
    await tickOnce(); // 冷却拒绝(:30s 仍 < 120s 冷却)
    expect(getJob(id)!.status).toBe('pending');
    expect(getJob(id)!.attempts).toBe(1);
    makeDue(id);
    await tickOnce(); // 再次冷却拒绝
    expect(getJob(id)!.status).toBe('pending');
    expect(getJob(id)!.attempts).toBe(1);
    makeDue(id);
    await tickOnce(); // 冷却结束后的真实执行
    expect(getJob(id)!.status).toBe('done');
    expect(getJob(id)!.attempts).toBe(2);
  });

  it('冷却延后 → 冷却到期 → 真实重试失败走普通退避:dedup 必须归 null,不残留 failed', async () => {
    // 回归:rescheduleForRetry 不清 dedup 时,这一行会带着 dedup='failed'
    // 进入普通退避,让 enqueueAndWait 把真实错误包装成假 409「去重冷却中」。
    process.env.DEDUP_FAILED_COOLDOWN_MS = '120000';
    process.env.QUEUE_BACKOFF_BASE_MS = '60000';
    mockedRun
      .mockResolvedValueOnce({ success: false, dedup: 'failed', error: 'NOT_FOUND' })
      .mockResolvedValueOnce({ success: false, error: 'boom' });

    const id = enqueue(123, 'https://x.com/u/status/cd5', { maxAttempts: 3 });

    await tickOnce(); // 冷却延后
    expect(getJob(id)!.dedup).toBe('failed');
    expect(getJob(id)!.attempts).toBe(0);

    makeDue(id); // 模拟冷却已到期(把重试窗口拨到过去)
    await tickOnce(); // 真实重试失败 → 普通退避

    const job = getJob(id)!;
    expect(job.status).toBe('pending');
    expect(job.attempts).toBe(1);
    expect(job.last_error).toBe('boom');
    // 普通退避的时间戳是「真实失败次数 × 退避基数」,与冷却无关。
    expect(job.dedup).toBeNull();
  });
});

describe('组收尾原子抢占(重复收尾防护)', () => {
  it('同一 job 被租约接管后重复执行 → 收尾副作用只发生一次', async () => {
    mockedRun.mockResolvedValue({ success: false, error: 'boom' });
    const id = enqueue(123, 'https://x.com/u/status/r1', {
      groupId: 'upd:race1',
      processingMsgId: 88,
      maxAttempts: 1,
    });

    await tickOnce();
    expect(getJob(id)!.status).toBe('failed');
    expect(mockedDeleteMessage).toHaveBeenCalledTimes(1);
    expect(mockedSendMessage).toHaveBeenCalledTimes(1);

    // 模拟租约接管/同一 job 被重复执行:直接把它拨回 pending。
    const db = new Database(path.join(tmpDir, 'q.sqlite'));
    db.prepare(`UPDATE jobs SET status='pending', next_run_at=0, updated_at=? WHERE id=?`).run(Date.now(), id);
    db.close();

    await tickOnce();
    expect(getJob(id)!.status).toBe('failed');
    // 修复前会再删一次消息、再发一条错误提示。
    expect(mockedDeleteMessage).toHaveBeenCalledTimes(1);
    expect(mockedSendMessage).toHaveBeenCalledTimes(1);
  });

  it('QUEUE_CONCURRENCY=2 同组两个 job 同时完成 → 只删一次消息、不发错误提示', async () => {
    process.env.QUEUE_CONCURRENCY = '2';
    try {
      const g = { groupId: 'upd:race2', processingMsgId: 99 };
      enqueue(123, 'https://x.com/u/status/r2', g);
      enqueue(123, 'https://x.com/u/status/r3', g);
      mockedRun.mockResolvedValue({ success: true });

      await tickOnce();

      expect(mockedDeleteMessage).toHaveBeenCalledTimes(1);
      expect(mockedDeleteMessage).toHaveBeenCalledWith(123, 99);
      expect(mockedSendMessage).not.toHaveBeenCalled();
    } finally {
      delete process.env.QUEUE_CONCURRENCY;
    }
  });
});

describe('startWorker 幂等守卫', () => {
  it('首次 true,再次 false;stop 后可再次启动', () => {
    process.env.QUEUE_POLL_MS = '3600000';
    try {
      expect(startWorker()).toBe(true);
      expect(startWorker()).toBe(false);
      stopWorkerForTests();
      expect(startWorker()).toBe(true);
    } finally {
      delete process.env.QUEUE_POLL_MS;
    }
  });
});

describe('永久性错误不重试', () => {
  it.each(['PRIVATE_TWEET', 'NOT_FOUND', 'Invalid tweet URL'])(
    '%s 在首次执行即标记 failed',
    async (errMsg) => {
      mockedRun.mockResolvedValue({ success: false, error: errMsg });
      const id = enqueue(123, 'https://x.com/u/status/perm', { maxAttempts: 3 });
      await tickOnce();
      const job = getJob(id)!;
      expect(job.status).toBe('failed');
      expect(job.attempts).toBe(1);
      expect(job.last_error).toBe(errMsg);
    }
  );
});
