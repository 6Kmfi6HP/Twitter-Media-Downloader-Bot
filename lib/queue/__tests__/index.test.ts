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

import { enqueueUpdateJobs, enqueueAndWait } from '../index';
import { enqueue, claimNext, completeJob, getJob, setDbPathForTests, resetDbForTests } from '../store';
import {
  claim as dedupClaim,
  fail as dedupFail,
  get as dedupGet,
  setDbPathForTests as setDedupDbForTests,
  resetDbForTests as resetDedupDbForTests,
} from '../../dedup/store';
import { stopWorkerForTests, tickOnce } from '../worker';
import { processDirectDownload } from '../../telegram/handler';
import { sendMessage } from '../../telegram/messages';
import { normalizeTweetKey } from '../../utils';

const mockedSendMessage = sendMessage as unknown as Mock;
const mockedRun = processDirectDownload as unknown as Mock;

let tmpDir: string;

beforeEach(() => {
  vi.clearAllMocks();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-index-'));
  setDbPathForTests(path.join(tmpDir, 'q.sqlite'));
  setDedupDbForTests(path.join(tmpDir, 'd.sqlite'));
  // 防止真启动的 worker 轮询消费掉刚入队的 job(本套用例只验入队语义,
  // 消费语义在 worker.test.ts)。把轮询间隔拉到测试永远等不到的长度。
  process.env.QUEUE_POLL_MS = '3600000';
  mockedSendMessage.mockResolvedValue({ message_id: 1001 });
  mockedRun.mockResolvedValue({ success: true });
});

afterEach(() => {
  delete process.env.QUEUE_POLL_MS;
  delete process.env.DEDUP_FAILED_COOLDOWN_MS;
  delete process.env.QUEUE_BACKOFF_BASE_MS;
  delete process.env.QUEUE_SETTLE_MS;
  stopWorkerForTests();
  resetDbForTests();
  resetDedupDbForTests();
  fs.rmSync(tmpDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

/**
 * 在 dedup store 里造一条真实的失败冷却记录。
 * 本文件的 handler 被 mock,走不到真实 fail() 落库;而 enqueueAndWait 的
 * 「真的在冷却」判据以 dedup store 为准,必须把这条记录补上。
 */
function seedFailedCooldown(url: string): void {
  const key = `123:${normalizeTweetKey(url)}`;
  const claimed = dedupClaim(key, 'tweet', 123);
  if (claimed.role === 'owner') dedupFail(key, 'NOT_FOUND', claimed.token);
}

describe('enqueueUpdateJobs', () => {
  it('无文本 update → 不入队不发消息', async () => {
    const res = await enqueueUpdateJobs({ update_id: 1 });
    expect(res).toEqual({ enqueued: 0 });
    expect(mockedSendMessage).not.toHaveBeenCalled();
  });

  it('文本无 Twitter 链接 → 提示并不入队', async () => {
    const res = await enqueueUpdateJobs({
      update_id: 2,
      message: { message_id: 1, chat: { id: 123 }, text: 'hello' },
    });
    expect(res.enqueued).toBe(0);
    expect(mockedSendMessage).toHaveBeenCalledWith(123, '请发送Twitter/X链接以下载媒体内容。');
  });

  it('多条链接 → 各入一 job,同组共享处理中消息', async () => {
    const res = await enqueueUpdateJobs({
      update_id: 3,
      message: {
        message_id: 1,
        chat: { id: 123 },
        text: 'https://x.com/u/status/1 and https://twitter.com/u/status/2',
      },
    });
    expect(res.enqueued).toBe(2);
    const jobs = [getJob(1)!, getJob(2)!];
    expect(jobs.map((j) => j.url)).toEqual([
      'https://x.com/u/status/1',
      'https://twitter.com/u/status/2',
    ]);
    expect(jobs.every((j) => j.group_id === 'upd:3' && j.processing_msg_id === 1001)).toBe(true);
  });

  it('无 update_id 时组键包含 chatId:不同会话同一 message_id 不会撞组', async () => {
    await enqueueUpdateJobs({
      message: { message_id: 1, chat: { id: 111 }, text: 'https://x.com/u/status/11' },
    });
    await enqueueUpdateJobs({
      message: { message_id: 1, chat: { id: 222 }, text: 'https://x.com/u/status/22' },
    });

    // queue_groups 以 group_id 为主键:message_id 只在会话内唯一,必须带 chatId。
    expect(getJob(1)!.group_id).toBe('msg:111:1001');
    expect(getJob(2)!.group_id).toBe('msg:222:1001');
  });

  it('相同 update_id 重放 → dedup,不重复入队、不重复发消息(自 processUpdate 迁移)', async () => {
    const update = {
      update_id: 42,
      message: { message_id: 1, chat: { id: 123 }, text: 'https://x.com/user/status/123' },
    };
    const first = await enqueueUpdateJobs(update);
    expect(first).toEqual({ enqueued: 1 });

    const sendsBefore = mockedSendMessage.mock.calls.length;
    const second = await enqueueUpdateJobs(update);
    expect(second).toEqual({ enqueued: 0, dedup: true });
    expect(mockedSendMessage.mock.calls.length).toBe(sendsBefore);
    // 只入队过第一条(本测试独立 DB,id 从 1 起)。
    expect(getJob(1)!.url).toBe('https://x.com/user/status/123');
    expect(getJob(2)).toBeUndefined();
  });

  it('过滤非 status 链接与子串伪造链接，不入队', async () => {
    const res = await enqueueUpdateJobs({
      update_id: 99,
      message: {
        message_id: 1,
        chat: { id: 123 },
        text: 'https://evil.com/?q=x.com https://x.com/jack',
      },
    });
    expect(res.enqueued).toBe(0);
    expect(mockedSendMessage).toHaveBeenCalledWith(123, '请发送Twitter/X链接以下载媒体内容。');
    expect(getJob(1)).toBeUndefined();
  });
});

describe('upd 去重键在失败后释放(否则 update 被静默丢弃 24h)', () => {
  it('「正在处理」提示发送失败 → 抛错、释放 upd 键、零 job;重投能再次入队', async () => {
    const update = {
      update_id: 51,
      message: { message_id: 1, chat: { id: 123 }, text: 'https://x.com/user/status/51' },
    };
    mockedSendMessage.mockRejectedValueOnce(new Error('TELEGRAM_BOT_TOKEN is not set'));

    await expect(enqueueUpdateJobs(update)).rejects.toThrow('TELEGRAM_BOT_TOKEN is not set');
    // 键已释放,后续重投不是 duplicate。
    expect(dedupGet('upd:51')).toBeUndefined();
    expect(getJob(1)).toBeUndefined();
    expect(getJob(2)).toBeUndefined();

    const retry = await enqueueUpdateJobs(update);
    expect(retry).toEqual({ enqueued: 1 });
    expect(getJob(1)!.url).toBe('https://x.com/user/status/51');
    expect(getJob(2)).toBeUndefined();
  });

  it('无 Twitter 链接时提示发送失败 → 抛错、释放键;重投会再次尝试提示', async () => {
    const update = {
      update_id: 52,
      message: { message_id: 1, chat: { id: 123 }, text: 'hello' },
    };
    mockedSendMessage.mockRejectedValueOnce(new Error('network down'));

    await expect(enqueueUpdateJobs(update)).rejects.toThrow('network down');
    expect(dedupGet('upd:52')).toBeUndefined();

    const sendsBefore = mockedSendMessage.mock.calls.length;
    const retry = await enqueueUpdateJobs(update);
    expect(retry).toEqual({ enqueued: 0 });
    // 第二次不再被 dedup 吞掉,会重新提示一次。
    expect(mockedSendMessage.mock.calls.length).toBe(sendsBefore + 1);
  });

  it('入队写入失败 → 抛错、释放键、jobs 为 0;恢复后重投成功且只插 1 条', async () => {
    const update = {
      update_id: 53,
      message: { message_id: 1, chat: { id: 123 }, text: 'https://x.com/user/status/53' },
    };
    // 指向不存在的目录:getDb 打开失败 → enqueueMany 抛错。
    setDbPathForTests(path.join(tmpDir, 'missing-dir', 'q.sqlite'));

    await expect(enqueueUpdateJobs(update)).rejects.toThrow();
    expect(dedupGet('upd:53')).toBeUndefined();

    setDbPathForTests(path.join(tmpDir, 'q.sqlite'));
    const retry = await enqueueUpdateJobs(update);
    expect(retry).toEqual({ enqueued: 1 });
    expect(getJob(1)!.url).toBe('https://x.com/user/status/53');
    expect(getJob(2)).toBeUndefined();
  });
});

describe('enqueueAndWait', () => {
  it('job 完成 → 返回 done 与 dedup 值', async () => {
    mockedSendMessage.mockResolvedValue({ message_id: 1 });
    const waiting = enqueueAndWait(123, 'https://x.com/u/status/9', 5000);
    // 任务同步 insert,jobId=1;直接标记完成让等待循环命中。
    completeJob(claimNext()!, 'done');
    const res = await waiting;
    expect(res).toEqual({ status: 'done', dedup: 'done' });
  });

  it('超时未终态 → 返回 queued', async () => {
    // 600ms 真实等待:enqueueAndWait 按 500ms 轮询一次,超时路径只能靠
    // 平台时钟驱动,属集成语义,故保留一次真实计时。
    // 关闭收敛窗口(QUEUE_SETTLE_MS=0):本用例只验轮询超时语义。
    process.env.QUEUE_SETTLE_MS = '0';
    const res = await enqueueAndWait(123, 'https://x.com/u/status/10', 600);
    expect(res).toEqual({ status: 'queued' });
    expect(getJob(1)!.status).toBe('pending');
  }, 10000);

  it('收敛窗口可配:默认 3000ms 会在 deadline 后多等,QUEUE_SETTLE_MS=0 立即返回', async () => {
    // 未配置 → 默认 3000ms 收敛窗口(为了在 deadline 刚过时抓住「马上要报
    // 的失败」)。这条钉住默认值本身,避免被无意改小成 0 而丢掉该行为。
    const startedAt = Date.now();
    const res = await enqueueAndWait(123, 'https://x.com/u/status/14', 300);
    expect(res).toEqual({ status: 'queued' });
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(300 + 2800);
  }, 10000);
});

describe('enqueueAndWait:失败冷却延后不再白等满整个窗口', () => {
  it('冷却延后且 next_run_at 越过 deadline → 立即返回 failed/dedup failed 与真实错误', async () => {
    // 冷却远长于等待上限:worker 会把 job 判为「冷却延后」,本次调用不可能
    // 等到终态。修复前会轮询到 3000ms 才返回 queued(→ 202 假成功)。
    process.env.DEDUP_FAILED_COOLDOWN_MS = '600000';
    mockedRun.mockResolvedValue({ success: false, dedup: 'failed', error: 'NOT_FOUND' });

    const url = 'https://x.com/Twitter/status/862098695357046784';
    seedFailedCooldown(url); // 真实冷却以 dedup store 为准
    const startedAt = Date.now();
    const waiting = enqueueAndWait(123, url, 3000);
    // enqueue 在首个 await 之前同步完成,jobId=1 已存在。
    expect(getJob(1)!.status).toBe('pending');

    await tickOnce(); // worker 命中失败冷却 → deferJob(..., 'failed', error)
    const deferred = getJob(1)!;
    expect(deferred.status).toBe('pending');
    expect(deferred.dedup).toBe('failed');
    expect(deferred.last_error).toBe('NOT_FOUND');
    // 冷却结束时间已超过本次等待上限。
    expect(deferred.next_run_at).toBeGreaterThan(startedAt + 3000);

    const res = await waiting;
    expect(res).toEqual({ status: 'failed', dedup: 'failed', error: 'NOT_FOUND' });
    // 关键:没有等满 timeoutMs(轮询间隔 500ms,一两个周期内就该返回)。
    expect(Date.now() - startedAt).toBeLessThan(2800);
  }, 10000);

  it('冷却延后但 next_run_at 仍在 deadline 内 → 继续等到终态,不提前判失败', async () => {
    // 冷却很短(50ms),等待窗口 3000ms:任务仍有机会在本次调用内跑完,
    // 必须继续轮询并返回 done,而不是被提前映射成 409。
    process.env.DEDUP_FAILED_COOLDOWN_MS = '50';
    mockedRun
      .mockResolvedValueOnce({ success: false, dedup: 'failed', error: 'cooldown' })
      .mockResolvedValueOnce({ success: true });

    const waiting = enqueueAndWait(123, 'https://x.com/u/status/11', 3000);
    await tickOnce(); // 第一次:冷却延后(50ms 后到期)
    expect(getJob(1)!.dedup).toBe('failed');

    // 冷却到期后 worker 再执行一次:命中 successful 的第二次 mock。
    await new Promise((resolve) => setTimeout(resolve, 200));
    await tickOnce();

    await expect(waiting).resolves.toEqual({ status: 'done', dedup: null });
  }, 10000);

  it('dedup=processing 的延后仍走 202:即使 next_run_at 越过 deadline 也不提前返回 failed', async () => {
    process.env.QUEUE_BACKOFF_BASE_MS = '600000';
    mockedRun.mockResolvedValue({ success: true, dedup: 'processing' });

    const startedAt = Date.now();
    const waiting = enqueueAndWait(123, 'https://x.com/u/status/12', 800);
    await tickOnce();

    const deferred = getJob(1)!;
    expect(deferred.status).toBe('pending');
    expect(deferred.dedup).toBe('processing');
    expect(deferred.next_run_at).toBeGreaterThan(startedAt + 800);

    // processing 延后不是失败:只有 deadline 超时这一条路 → queued(202)。
    await expect(waiting).resolves.toEqual({ status: 'queued' });
  }, 10000);

  it('真实长任务(job 一直 processing)在 timeoutMs 到达时仍返回 queued', async () => {
    let resolveRun!: (v: { success: boolean }) => void;
    mockedRun.mockImplementation(
      () => new Promise<{ success: boolean }>((resolve) => (resolveRun = resolve))
    );

    const startedAt = Date.now();
    const waiting = enqueueAndWait(123, 'https://x.com/u/status/13', 800);
    const tick = tickOnce(); // 领取后卡在 processDirectDownload 里

    const res = await waiting;
    expect(res).toEqual({ status: 'queued' });
    // deadline(800)+ 默认收敛窗口(3000)之后才返回。
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(800 + 2800);
    expect(getJob(1)!.status).toBe('processing');

    // 收尾:放行长任务,避免留下挂起的 heartbeat / 事务。
    resolveRun({ success: true });
    await tick;
    expect(getJob(1)!.status).toBe('done');
  }, 10000);
});

describe('回归:冷却延后→真实重试失败→普通退避时不得误报 409', () => {
  it('jobs.dedup 残留 failed 但 dedup store 已不在冷却 → 走 202 而不是 409', async () => {
    // 场景:冷却延后写入 dedup='failed';冷却到期后任务真实重试失败,转入
    // 普通退避(此处用 QUEUE_BACKOFF_BASE_MS 把它排到 deadline 之后)。
    // 修复前:`dedup==='failed' && next_run_at>=deadline` → 假 409「去重命中:
    // 近期失败冷却中」,而 dedup store 里冷却早就过期(claim() 能拿到 owner)。
    process.env.DEDUP_FAILED_COOLDOWN_MS = '300'; // 冷却很短,早就过期
    process.env.QUEUE_BACKOFF_BASE_MS = '600000'; // 普通退避远过 deadline
    process.env.QUEUE_SETTLE_MS = '0';
    mockedRun
      .mockResolvedValueOnce({ success: false, dedup: 'failed', error: 'NOT_FOUND' })
      .mockResolvedValue({ success: false, error: 'boom' });

    const url = 'https://x.com/u/status/862098695357046900';
    const waiting = enqueueAndWait(123, url, 1200);
    const id = 1;

    // 第 1 步:伪造「上一轮冷却延后」留下的状态 —— dedup='failed' 残留,
    // 且 dedup store 里确实有一条失败记录(但会在 300ms 内过期)。
    seedFailedCooldown(url);
    await tickOnce(); // 命中冷却 → deferJob(..., 'failed'),next_run_at = now + 300

    const deferred = getJob(id)!;
    expect(deferred.status).toBe('pending');
    expect(deferred.dedup).toBe('failed');

    // 第 2 步:等冷却真正过期,再让任务真实执行并失败 → 普通退避。
    await new Promise((resolve) => setTimeout(resolve, 400));
    const db = new Database(path.join(tmpDir, 'q.sqlite'));
    db.prepare(`UPDATE jobs SET next_run_at=0, updated_at=? WHERE id=?`).run(Date.now(), id);
    db.close();
    await tickOnce();

    const retried = getJob(id)!;
    expect(retried.status).toBe('pending');
    // 修复点 1:rescheduleForRetry 清空 dedup,不再把普通退避伪装成冷却。
    expect(retried.dedup).toBeNull();
    expect(retried.last_error).toBe('boom');
    expect(retried.next_run_at).toBeGreaterThan(Date.now() + 60_000);

    // 修复点 3:dedup 字段反映真实来源 → 不是 'failed',路由按 400 处理。
    await expect(waiting).resolves.toEqual({ status: 'queued' });
  }, 15000);

  it('旧库仍有 dedup=failed 残留行时,只要 dedup store 不在冷却就不误报 409', async () => {
    // 兼容修复前写入的行:直接构造「jobs.dedup='failed' + 普通退避 + 冷却已过期」。
    // 此时 rescheduleForRetry 的清空逻辑帮不上忙,必须靠判据查 dedup store。
    process.env.DEDUP_FAILED_COOLDOWN_MS = '100';
    process.env.QUEUE_SETTLE_MS = '0';

    const url = 'https://x.com/u/status/862098695357046901';
    const waiting = enqueueAndWait(123, url, 800);
    const id = enqueue(123, 'https://x.com/u/status/862098695357046902');
    expect(id).toBe(2);

    // 先把记录写成「冷却早已过期」的失败行。
    seedFailedCooldown(url);
    await new Promise((resolve) => setTimeout(resolve, 250));

    const db = new Database(path.join(tmpDir, 'q.sqlite'));
    db.prepare(
      `UPDATE jobs SET status='pending', dedup='failed', attempts=1, last_error='boom',
         next_run_at=? WHERE id=1`
    ).run(Date.now() + 60_000);
    db.close();

    await expect(waiting).resolves.toEqual({ status: 'queued' });
  }, 15000);
});

describe('收敛窗口:deadline 刚过时任务转入失败冷却 → 409', () => {
  it('deadline 到期瞬间仍在执行,随后转入冷却 → 收敛窗口内判为 409 而不是 202', async () => {
    // SETTLE_MS 的唯一承重场景:deadline 那一刻执行还在途,读完状态才失败并
    // 转入冷却。没有收敛窗口就会把「已经确定的失败」谎报成 202 还在跑。
    process.env.DEDUP_FAILED_COOLDOWN_MS = '600000';
    const url = 'https://x.com/u/status/862098695357046903';
    let finishRun!: () => void;
    const runDone = new Promise<void>((resolve) => (finishRun = resolve));
    mockedRun.mockImplementation(async () => {
      // 故意拖过 deadline(600ms)再回冷却拒绝。
      await runDone;
      return { success: false, dedup: 'failed', error: 'NOT_FOUND' };
    });

    const startedAt = Date.now();
    const waiting = enqueueAndWait(123, url, 600);
    const tick = tickOnce(); // 领取 → 卡在 mock 里

    // deadline 已过,任务仍 processing:此时 enqueueAndWait 进入收敛窗口。
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(getJob(1)!.status).toBe('processing');

    // 执行落地:冷却拒绝 → deferJob('failed'),dedup store 里也已写入失败。
    seedFailedCooldown(url);
    finishRun();
    await tick;

    const res = await waiting;
    expect(res).toEqual({ status: 'failed', dedup: 'failed', error: 'NOT_FOUND' });
    // 没有白等满整个收敛窗口(默认 3000ms)就拿到真实终态。
    expect(Date.now() - startedAt).toBeLessThan(600 + 2800);
  }, 15000);
});
