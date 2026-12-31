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
  pickBestMediaUrl: vi.fn(
    (item: { variants?: Array<{ url?: string }>; media_url_https?: string }) =>
      item.variants?.[0]?.url ?? item.media_url_https ?? ''
  ),
}));

vi.mock('../../twitter', () => ({
  downloadTwitterMedia: vi.fn(),
}));

import { processDirectDownload } from '../handler';
import { downloadTwitterMedia } from '../../twitter';
import { setDbPathForTests, resetDbForTests } from '../../dedup/store';
import { resetInflightForTests } from '../../dedup/guard';

const mockedDownload = downloadTwitterMedia as unknown as Mock;
const savedFetch = globalThis.fetch;

let tmpDir: string;
const ENV_KEYS = ['MEDIA_HEAD_TIMEOUT_MS', 'MEDIA_DOWNLOAD_TIMEOUT_MS'] as const;
const savedEnv: Record<string, string | undefined> = {};

function videoTweet() {
  return {
    type: 'video',
    media_items: [{
      type: 'video',
      variants: [{ url: 'https://video.example/x.mp4', content_type: 'video/mp4' }],
    }],
    tweet: {
      id: '1',
      text: 'hi',
      created_at: '',
      user: { name: 'n', screen_name: 's' },
      reply_count: 0,
      retweet_count: 0,
      quote_count: 0,
      favorite_count: 0,
    },
  };
}

/** fetch 永不返回,但遵守 AbortSignal —— 验证调用方确实带了超时信号。 */
function hangingFetch(): typeof fetch {
  return vi.fn(
    (_input: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
      })
  ) as unknown as typeof fetch;
}

beforeEach(() => {
  vi.clearAllMocks();
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handler-timeout-'));
  setDbPathForTests(path.join(tmpDir, 'h.sqlite'));
  resetInflightForTests();
  mockedDownload.mockResolvedValue(videoTweet());
});

afterEach(() => {
  globalThis.fetch = savedFetch;
  resetInflightForTests();
  resetDbForTests();
  fs.rmSync(tmpDir, { recursive: true, force: true });
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  vi.restoreAllMocks();
});

describe('媒体下载网络超时', () => {
  it('媒体请求挂起时按超时失败,不会永久占用队列', async () => {
    process.env.MEDIA_HEAD_TIMEOUT_MS = '50';
    process.env.MEDIA_DOWNLOAD_TIMEOUT_MS = '50';
    globalThis.fetch = hangingFetch();

    const res = await processDirectDownload(1, 'https://x.com/u/status/2');

    expect(res.success).toBe(false);
  }, 2500);
});
