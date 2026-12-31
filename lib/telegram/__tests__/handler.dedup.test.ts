import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

vi.mock('../messages', () => ({
  CAPTION_LIMIT: 1024,
  sendMessage: vi.fn(),
  sendPhoto: vi.fn(),
  sendMediaGroup: vi.fn(),
  sendLongCaption: vi.fn(),
  deleteMessage: vi.fn(),
}));

vi.mock('../formatter', () => ({
  formatTweetCaption_without_name: vi.fn(async () => 'caption'),
  pickBestMediaUrl: vi.fn((item: { variants?: Array<{ url?: string }>; media_url_https?: string }) => item.variants?.[0]?.url ?? item.media_url_https ?? ''),
}));

vi.mock('../../twitter', () => ({
  downloadTwitterMedia: vi.fn(),
}));

import { processDirectDownload } from '../handler';
import { sendMessage, sendPhoto } from '../messages';
import { downloadTwitterMedia } from '../../twitter';
import { setDbPathForTests, resetDbForTests } from '../../dedup/store';
import { resetInflightForTests } from '../../dedup/guard';

const mockedSendMessage = sendMessage as unknown as Mock;
const mockedSendPhoto = sendPhoto as unknown as Mock;
const mockedDownload = downloadTwitterMedia as unknown as Mock;

let tmpDir: string;

function photoTweet() {
  return {
    type: 'photo',
    media_items: [{
      type: 'photo',
      media_url_https: 'https://pbs.twimg.com/media/x.jpg',
    }],
    tweet: { id: '123', text: 'hi', created_at: '', user: { name: 'n', screen_name: 's' }, reply_count: 0, retweet_count: 0, quote_count: 0, favorite_count: 0 },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dedup-handler-'));
  setDbPathForTests(path.join(tmpDir, 'h.sqlite'));
  resetInflightForTests();
  mockedSendMessage.mockResolvedValue({ message_id: 1001 });
  mockedDownload.mockResolvedValue(photoTweet());
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  resetInflightForTests();
  resetDbForTests();
  fs.rmSync(tmpDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('processDirectDownload 去重', () => {
  it('并发 10 个 processDirectDownload 同 URL（真实临时 DB）→ 只下载 1 次，其余 dedup done', async () => {
    const url = 'https://x.com/user/status/999';
    const results = await Promise.all(
      Array.from({ length: 10 }, () => processDirectDownload(123, url))
    );

    expect(mockedDownload).toHaveBeenCalledTimes(1);
    const executed = results.filter((r) => r.success && !r.dedup);
    const done = results.filter((r) => r.success && r.dedup === 'done');
    expect(executed).toHaveLength(1);
    expect(done).toHaveLength(9);
  });

  it('首次下载失败（owner 失败）→ 返回 success:false 且不带 dedup 字段', async () => {
    mockedDownload.mockRejectedValue(new Error('PRIVATE_TWEET'));
    const res = await processDirectDownload(123, 'https://x.com/user/status/555');
    expect(res.success).toBe(false);
    expect(res.dedup).toBeUndefined();
    expect(res.error).toBe('PRIVATE_TWEET');
  });
});

describe('processDirectDownload 等待超时（真实定时器）', () => {
  it('等待超时仍 processing → 返回 { success:true, dedup:processing }，放行后 owner 完成', async () => {
    // 本文件 beforeEach 开了 fake timers，此用例需要真实定时器驱动 awaitWithTimeout 的 200ms 超时。
    vi.useRealTimers();

    const oldWait = process.env.DEDUP_WAIT_MS;
    process.env.DEDUP_WAIT_MS = '200';
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    mockedDownload.mockImplementation(async () => {
      await gate;
      return photoTweet();
    });

    try {
      const url = 'https://x.com/user/status/777';
      const owner = processDirectDownload(123, url);
      const waiter = processDirectDownload(123, url);

      const waiterResult = await waiter;
      expect(waiterResult.success).toBe(true);
      expect(waiterResult.dedup).toBe('processing');

      release();
      const ownerResult = await owner;
      expect(ownerResult.success).toBe(true);
      expect(ownerResult.dedup).toBeUndefined();
    } finally {
      if (oldWait === undefined) delete process.env.DEDUP_WAIT_MS;
      else process.env.DEDUP_WAIT_MS = oldWait;
    }
  });
});

describe('跨会话去重语义', () => {
  it('不同 chat 请求同一推文 → 各自下载并发送,不被其它会话的去重吞掉', async () => {
    const url = 'https://x.com/user/status/8888';

    const first = await processDirectDownload(111, url);
    const second = await processDirectDownload(222, url);

    expect(first.success).toBe(true);
    expect(first.dedup).toBeUndefined();
    expect(second.success).toBe(true);
    expect(second.dedup).toBeUndefined();
    expect(mockedDownload).toHaveBeenCalledTimes(2);
    expect(mockedSendPhoto).toHaveBeenCalledTimes(2);
  });
});

describe('失败冷却对队列的信号(dedup=failed)', () => {
  it('首次失败不带 dedup;冷却内同 chat 同 URL → dedup:failed;冷却外/不同 chat 正常执行', async () => {
    mockedDownload.mockRejectedValue(new Error('boom'));
    const url = 'https://x.com/user/status/4242';

    // owner 真实失败:不带 dedup,worker 会按真实失败计数。
    const first = await processDirectDownload(123, url);
    expect(first.success).toBe(false);
    expect(first.dedup).toBeUndefined();

    // 冷却内再次请求:纯拒绝信号,worker 据此延后而非计为失败。
    const second = await processDirectDownload(123, url);
    expect(second).toEqual({ success: false, dedup: 'failed', error: 'boom' });

    // 冷却外(拨快 3 分钟 > 默认 2 分钟冷却)→ 重新真实执行。
    vi.setSystemTime(Date.now() + 3 * 60_000);
    mockedDownload.mockResolvedValue(photoTweet());
    const third = await processDirectDownload(123, url);
    expect(third.success).toBe(true);
    expect(third.dedup).toBeUndefined();

    // 不同 chat 有各自独立的失败冷却,不受影响。
    const other = await processDirectDownload(999, url);
    expect(other.success).toBe(true);
    expect(other.dedup).toBeUndefined();
  });
});
