import { describe, it, expect, afterEach, vi } from 'vitest';
import { downloadTwitterMedia } from '../index';

const savedFetch = globalThis.fetch;
let savedTimeout: string | undefined;

afterEach(() => {
  globalThis.fetch = savedFetch;
  if (savedTimeout === undefined) delete process.env.TWITTER_API_TIMEOUT_MS;
  else process.env.TWITTER_API_TIMEOUT_MS = savedTimeout;
});

/** fetch 永不返回,但遵守 AbortSignal —— 用来验证调用方确实带了超时信号。 */
function hangingFetch(): typeof fetch {
  return vi.fn(
    (_input: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
      })
  ) as unknown as typeof fetch;
}

describe('Twitter API 网络超时', () => {
  it('API 挂起时按超时中止,不会永久挂住队列', async () => {
    savedTimeout = process.env.TWITTER_API_TIMEOUT_MS;
    process.env.TWITTER_API_TIMEOUT_MS = '50';
    globalThis.fetch = hangingFetch();

    await expect(
      downloadTwitterMedia('https://x.com/u/status/1')
    ).rejects.toThrow();
  }, 2000);
});
