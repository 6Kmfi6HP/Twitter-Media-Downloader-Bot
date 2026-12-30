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
  claimNext,
  getJob,
  setDbPathForTests,
  resetDbForTests,
} from '../store';
import { tickOnce, stopWorkerForTests } from '../worker';
import { processDirectDownload } from '../../telegram/handler';

const mockedRun = processDirectDownload as unknown as Mock;

let tmpDir: string;
const ENV_KEYS = [
  'QUEUE_LEASE_MS',
  'QUEUE_CONCURRENCY',
  'QUEUE_BACKOFF_BASE_MS',
  'DEDUP_FAILED_COOLDOWN_MS',
] as const;
const savedEnv: Record<string, string | undefined> = {};

function setEnv(key: string, value: string): void {
  process.env[key] = value;
}

/** 把 job 的重试时间窗拨到过去,绕过退避等待(确定性,不用假时钟)。 */
function makeDue(id: number): void {
  const raw = new Database(path.join(tmpDir, 'q.sqlite'));
  raw.prepare(`UPDATE jobs SET next_run_at=0, updated_at=? WHERE id=?`).run(Date.now(), id);
  raw.close();
}

beforeEach(() => {
  vi.clearAllMocks();
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  for (const key of ENV_KEYS) delete process.env[key];
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-severe-'));
  setDbPathForTests(path.join(tmpDir, 'q.sqlite'));
});

afterEach(() => {
  stopWorkerForTests();
  resetDbForTests();
  fs.rmSync(tmpDir, { recursive: true, force: true });
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  vi.restoreAllMocks();
});

describe('严重问题 1:运行期租约回收与长任务心跳', () => {
  it('租约过期后,运行中的进程无需重启即可重新领取任务', () => {
    setEnv('QUEUE_LEASE_MS', '1000');
    const id = enqueue(123, 'https://x.com/u/status/1');
    const t0 = 1_000_000;

    expect(claimNext(t0)?.id).toBe(id);
    // 租约内不得被二次领取。
    expect(claimNext(t0 + 500)).toBeUndefined();
    // 租约过期:必须能被重新领取（当前实现只在 getDb() 首次建连时回收）。
    expect(claimNext(t0 + 2000)?.id).toBe(id);
  });

  it('长任务运行期间心跳续租,不会被重复领取', async () => {
    setEnv('QUEUE_LEASE_MS', '300');
    mockedRun.mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve({ success: true }), 900))
    );

    const id = enqueue(123, 'https://x.com/u/status/2');
    const tick = tickOnce();

    // 超过原始租约(300ms),心跳应已把 lease_until 推后。
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(claimNext()).toBeUndefined();

    await tick;
    expect(getJob(id)!.status).toBe('done');
  });
});

describe('严重问题 2:dedup processing 不能被当成任务完成', () => {
  it('owner 仍在处理同一推文时,等待方回队重试而不是标记 done', async () => {
    mockedRun.mockResolvedValue({ success: true, dedup: 'processing' });

    const id = enqueue(123, 'https://x.com/u/status/3');
    await tickOnce();

    const job = getJob(id)!;
    expect(job.status).toBe('pending');
    expect(job.dedup).toBe('processing');
    // 未发送任何内容,不能算一次失败尝试:claim 的 +1 已被 defer 退还。
    expect(job.attempts).toBe(0);
  });

  it('连续多次 processing defer 后仍然 pending 且 attempts 始终为 0', async () => {
    mockedRun.mockResolvedValue({ success: true, dedup: 'processing' });

    const id = enqueue(123, 'https://x.com/u/status/4', { maxAttempts: 3 });
    for (let i = 0; i < 3; i += 1) {
      makeDue(id);
      await tickOnce();
      const job = getJob(id)!;
      expect(job.status).toBe('pending');
      // 修复前每轮 +1,3 轮后 attempts 已到 3(= max_attempts)。
      expect(job.attempts).toBe(0);
    }
    expect(mockedRun).toHaveBeenCalledTimes(3);
  });
});
