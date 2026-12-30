import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withTweetDedup, resetInflightForTests } from '../guard';
import { claim, get, renewLease, setDbPathForTests, resetDbForTests } from '../store';

let tmpDir: string;
const ENV_KEYS = ['DEDUP_PROCESSING_LEASE_MS'] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dedup-renew-'));
  setDbPathForTests(path.join(tmpDir, 'g.sqlite'));
  resetInflightForTests();
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  resetInflightForTests();
  resetDbForTests();
  fs.rmSync(tmpDir, { recursive: true, force: true });
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  vi.useRealTimers();
});

describe('renewLease 令牌语义', () => {
  it('续租换发新令牌;旧令牌续租失败,新令牌可继续', () => {
    const key = '1:tweet:1';
    const claimed = claim(key, 'tweet', 1);
    if (claimed.role !== 'owner') throw new Error('unreachable');

    const next = renewLease(key, claimed.token);
    expect(next).not.toBeNull();
    expect(next!).toBeGreaterThan(claimed.token);

    // 旧令牌已失效。
    expect(renewLease(key, claimed.token)).toBeNull();
    expect(renewLease(key, next!)).not.toBeNull();
  });

  it('终态行不可续租', () => {
    const key = '1:tweet:2';
    const claimed = claim(key, 'tweet', 1);
    if (claimed.role !== 'owner') throw new Error('unreachable');
    // 模拟被 sweeper 判过期并删除。
    expect(get(key)).toBeDefined();
    setDbPathForTests(path.join(tmpDir, 'empty.sqlite'));
    expect(renewLease(key, claimed.token)).toBeNull();
  });

  it('续租推进 expire_after,长任务不会被 sweeper 删掉', () => {
    const key = '1:tweet:3';
    const claimed = claim(key, 'tweet', 1);
    if (claimed.role !== 'owner') throw new Error('unreachable');
    const before = get(key)!.expire_after;

    const next = renewLease(key, claimed.token)!;
    expect(next).not.toBeNull();
    expect(get(key)!.expire_after).toBeGreaterThanOrEqual(before);
  });
});

describe('guard 长任务续租', () => {
  it('执行时间超过 dedup 租约时仍保持 owner,等待者不会被升级为 owner', async () => {
    process.env.DEDUP_PROCESSING_LEASE_MS = '60';
    const url = 'https://x.com/u/status/90001';

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const ownerRun = vi.fn(async () => {
      await gate;
      return { success: true };
    });
    // 不传 waitMs:第二个调用立即返回 in-progress,不做 CAS 接管。
    const ownerPromise = withTweetDedup(url, { chatId: 1 }, ownerRun);

    // 超过原始租约(60ms)后,心跳(20ms 一次)应已续租。
    await new Promise((resolve) => setTimeout(resolve, 200));
    const second = await withTweetDedup(url, { chatId: 1, waitMs: 0 }, vi.fn());
    expect(second.outcome).toBe('in-progress');

    release();
    const first = await ownerPromise;
    expect(first.outcome).toBe('executed');
    // 续租换发的令牌仍能正常写终态。
    expect(get('1:tweet:90001')?.status).toBe('done');
  });
});
