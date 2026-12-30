import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

vi.mock('@/lib/telegram/handler', () => ({
  processDirectDownload: vi.fn(),
}));

vi.mock('@/lib/telegram/messages', () => ({
  sendMessage: vi.fn(),
  deleteMessage: vi.fn(),
}));

import { POST as webhookPost, GET as webhookGet } from '@/app/api/webhook/route';
import { POST as downloadPost } from '@/app/api/download/route';
import { enqueue, getJob, setDbPathForTests, resetDbForTests } from '@/lib/queue/store';
import {
  setDbPathForTests as setDedupDbPathForTests,
  resetDbForTests as resetDedupDbForTests,
} from '@/lib/dedup/store';
import { stopWorkerForTests } from '@/lib/queue/worker';
import { processDirectDownload } from '@/lib/telegram/handler';
import { sendMessage } from '@/lib/telegram/messages';

const mockedRun = processDirectDownload as unknown as Mock;
const mockedSendMessage = sendMessage as unknown as Mock;

let tmpDir: string;

function jsonReq(url: string, body: unknown): Request {
  return new Request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const TWITTER_UPDATE = {
  update_id: 9,
  message: { message_id: 1, chat: { id: 123 }, text: 'https://x.com/u/status/9' },
};

/** 轮询等待 job 终态,避免依赖固定 sleep 造成 flaky。 */
async function waitForDone(id: number): Promise<void> {
  await vi.waitFor(
    () => {
      expect(getJob(id)!.status).toBe('done');
    },
    { timeout: 2000, interval: 20 }
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-bootstrap-'));
  setDbPathForTests(path.join(tmpDir, 'q.sqlite'));
  setDedupDbPathForTests(path.join(tmpDir, 'd.sqlite'));
  process.env.QUEUE_POLL_MS = '10';
  delete process.env.TELEGRAM_WEBHOOK_SECRET;
  mockedRun.mockResolvedValue({ success: true });
  mockedSendMessage.mockResolvedValue({ message_id: 1001 });
  stopWorkerForTests();
});

afterEach(() => {
  stopWorkerForTests();
  resetDbForTests();
  resetDedupDbForTests();
  delete process.env.QUEUE_POLL_MS;
  delete process.env.TELEGRAM_WEBHOOK_SECRET;
  fs.rmSync(tmpDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('路由入口恢复进程重启后遗留的任务', () => {
  it('GET /api/webhook 触发 worker,遗留 pending job 被消费为 done', async () => {
    const id = enqueue(123, 'https://x.com/u/status/boot1');
    expect(getJob(id)!.status).toBe('pending');

    const res = await webhookGet();
    expect(res.status).toBe(200);

    // 修复前不会有任何轮询定时器,这里必然超时。
    await waitForDone(id);
  });

  it('POST 非 Twitter 文本(入队早退路径)也会消费遗留任务', async () => {
    const id = enqueue(123, 'https://x.com/u/status/boot2');

    const res = await webhookPost(
      jsonReq('http://localhost/api/webhook', {
        update_id: 10,
        message: { message_id: 1, chat: { id: 123 }, text: 'hello' },
      })
    );
    expect(res.status).toBe(200);
    await waitForDone(id);
  });

  it('secret 校验失败(401)也会消费遗留任务', async () => {
    process.env.TELEGRAM_WEBHOOK_SECRET = 's3cret';
    const id = enqueue(123, 'https://x.com/u/status/boot3');

    const res = await webhookPost(jsonReq('http://localhost/api/webhook', TWITTER_UPDATE));
    expect(res.status).toBe(401);
    await waitForDone(id);
  });

  it('POST /api/download 参数非法(400)也会消费遗留任务', async () => {
    const id = enqueue(123, 'https://x.com/u/status/boot4');

    const res = await downloadPost(jsonReq('http://localhost/api/download', { chatId: 123 }));
    expect(res.status).toBe(400);
    await waitForDone(id);
  });

  it('instrumentation.ts 不得引入队列模块(否则 better-sqlite3 会进 edge bundle)', () => {
    const source = fs.readFileSync(path.join(process.cwd(), 'instrumentation.ts'), 'utf8');
    expect(source).not.toContain('lib/queue');
  });
});
