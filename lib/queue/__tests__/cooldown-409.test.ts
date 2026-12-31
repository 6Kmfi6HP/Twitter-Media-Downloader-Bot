import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

// 只 mock 最底层:推文接口与 Telegram 发送。handler / dedup guard / queue
// 全部走真实实现,验证「真实失败 → 冷却 → 冷却延后 → enqueueAndWait 提前
// 返回 failed」整条链路,而不是靠 worker 层的 mock 拼出中间状态。
vi.mock('../../twitter', () => ({
  downloadTwitterMedia: vi.fn(),
}));

vi.mock('../../telegram/messages', () => ({
  CAPTION_LIMIT: 1024,
  sendMessage: vi.fn(),
  sendPhoto: vi.fn(),
  sendMediaGroup: vi.fn(),
  sendLongCaption: vi.fn(),
}));

import { enqueueAndWait } from '../index';
import { getJob, setDbPathForTests as setQueueDbForTests, resetDbForTests as resetQueueDb } from '../store';
import { tickOnce, stopWorkerForTests } from '../worker';
import { setDbPathForTests as setDedupDbForTests, resetDbForTests as resetDedupDb } from '../../dedup/store';
import { resetInflightForTests } from '../../dedup/guard';
import { downloadTwitterMedia } from '../../twitter';

const mockedDownload = downloadTwitterMedia as unknown as Mock;

const ENV_KEYS = ['DEDUP_FAILED_COOLDOWN_MS', 'QUEUE_BACKOFF_BASE_MS', 'QUEUE_POLL_MS'] as const;
let saved: Record<string, string | undefined>;
let tmpDir: string;

function makeDue(id: number): void {
  const db = new Database(path.join(tmpDir, 'q.sqlite'));
  db.prepare(`UPDATE jobs SET next_run_at=0, updated_at=? WHERE id=?`).run(Date.now(), id);
  db.close();
}

beforeEach(() => {
  vi.clearAllMocks();
  saved = {};
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-cooldown409-'));
  setQueueDbForTests(path.join(tmpDir, 'q.sqlite'));
  setDedupDbForTests(path.join(tmpDir, 'd.sqlite'));
  resetInflightForTests();
  // 只由用例显式 tick,不让后台轮询介入(否则与 makeDue 的时序不可控)。
  process.env.QUEUE_POLL_MS = '3600000';
  mockedDownload.mockRejectedValue(new Error('Failed to fetch tweet data: Bad Gateway'));
});

afterEach(() => {
  stopWorkerForTests();
  resetQueueDb();
  resetDedupDb();
  resetInflightForTests();
  fs.rmSync(tmpDir, { recursive: true, force: true });
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  vi.restoreAllMocks();
});

describe('真实链路:确定失败的推文返回 failed 而不是等满窗口后 202', () => {
  it('首次真实失败 → 冷却期内的重试被延后 → enqueueAndWait 立即给出真实错误', async () => {
    process.env.DEDUP_FAILED_COOLDOWN_MS = '600000'; // 冷却远长于等待上限

    const startedAt = Date.now();
    const waiting = enqueueAndWait(123, 'https://x.com/Twitter/status/862098695357046784', 3000);

    // 第 1 次执行:真实失败(handler 内部 dedup 落 failed 并开始冷却),
    // worker 按退避重试排到 60s 后。
    await tickOnce();
    const afterFirst = getJob(1)!;
    expect(afterFirst.status).toBe('pending');
    expect(afterFirst.attempts).toBe(1);
    expect(afterFirst.dedup).toBeNull();
    expect(mockedDownload).toHaveBeenCalledTimes(1);

    // 第 2 次执行:命中同一推文的失败冷却,只拿到拒绝信号 → 冷却延后。
    makeDue(1);
    await tickOnce();
    const deferred = getJob(1)!;
    expect(deferred.status).toBe('pending');
    expect(deferred.dedup).toBe('failed');
    expect(deferred.attempts).toBe(1); // 冷却拒绝不算一次真实执行
    expect(deferred.last_error).toBe('Failed to fetch tweet data: Bad Gateway');
    expect(deferred.next_run_at).toBeGreaterThan(startedAt + 3000);

    // 调用方立刻拿到真实原因(路由据此映射成 409),而不是等满 3000ms 后 202。
    await expect(waiting).resolves.toEqual({
      status: 'failed',
      dedup: 'failed',
      error: 'Failed to fetch tweet data: Bad Gateway',
    });
    expect(Date.now() - startedAt).toBeLessThan(2800);
  }, 15000);

  it('冷却结束后重试成功 → enqueueAndWait 正常返回 done(未被 409 语义误伤)', async () => {
    process.env.DEDUP_FAILED_COOLDOWN_MS = '100';

    const waiting = enqueueAndWait(123, 'https://x.com/u/status/862098695357046785', 8000);

    await tickOnce(); // 真实失败,进入 100ms 冷却
    expect(getJob(1)!.dedup).toBeNull();

    await new Promise((resolve) => setTimeout(resolve, 250)); // 冷却结束
    // photo 且无媒体:handler 直接发文本 → success,是最省依赖的成功路径。
    mockedDownload.mockResolvedValue({
      type: 'photo',
      media_items: [],
      tweet: {
        id: '862098695357046785',
        text: 'hello',
        created_at: '2017-05-06T00:00:00Z',
        user: {
          name: 'u',
          screen_name: 'u',
          profile_image_url: '',
          is_blue_verified: false,
          description: '',
          followers_count: 0,
          following_count: 0,
        },
        reply_count: 0,
        retweet_count: 0,
        quote_count: 0,
        favorite_count: 0,
      },
    });

    makeDue(1);
    await tickOnce();

    await expect(waiting).resolves.toMatchObject({ status: 'done' });
  }, 15000);
});
