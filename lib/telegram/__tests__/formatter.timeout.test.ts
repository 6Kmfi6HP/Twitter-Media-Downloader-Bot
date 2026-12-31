import { describe, it, expect, afterEach, vi } from 'vitest';
import { formatTweetCaption_without_name } from '../formatter';

const savedFetch = globalThis.fetch;
const ENV = 'MEDIA_HEAD_TIMEOUT_MS';
let savedEnv: string | undefined;

afterEach(() => {
  globalThis.fetch = savedFetch;
  if (savedEnv === undefined) delete process.env[ENV];
  else process.env[ENV] = savedEnv;
  vi.restoreAllMocks();
});

/** fetch 永不返回,但遵守 AbortSignal —— 验证调用方确实带了超时信号。 */
function hangingFetch(): typeof fetch {
  return vi.fn(
    (_input: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
      })
  ) as unknown as typeof fetch;
}

function tweet(text: string) {
  return {
    id: '1',
    text,
    created_at: '',
    user: { name: 'n', screen_name: 's' },
    reply_count: 0,
    retweet_count: 0,
    quote_count: 0,
    favorite_count: 0,
  };
}

describe('t.co 短链展开超时', () => {
  it('展开请求挂起时按超时放弃,标题仍能生成', async () => {
    savedEnv = process.env[ENV];
    process.env[ENV] = '30';
    globalThis.fetch = hangingFetch();
    vi.spyOn(console, 'error').mockImplementation(() => {});

    // 挂了也必须返回(展开失败只记日志,不阻塞整条任务)。
    const caption = await formatTweetCaption_without_name(
      tweet('see https://t.co/abc123') as never
    );
    expect(caption).toContain('t.co/abc123');
  }, 2000);
});

describe('formatTweetCaption_without_name behavior', () => {
  it('returns plain unescaped text so callers do not double-escape', async () => {
    const caption = await formatTweetCaption_without_name(
      tweet('Tom & <Jerry>') as never
    );
    expect(caption).toBe('Tom & <Jerry>');
  });

  it('expands 307/308 redirects, deduplicates repeated t.co links, and cancels response body', async () => {
    const cancel = vi.fn(async () => undefined);
    const fetchMock = vi.fn(async () => {
      const res = new Response(null, {
        status: 308,
        headers: { location: 'https://example.com/a?x=1&y=2' },
      });
      Object.defineProperty(res, 'body', { value: { cancel } });
      return res;
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const caption = await formatTweetCaption_without_name(
      tweet('one https://t.co/same two https://t.co/same') as never
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(caption).toBe(
      'one https://example.com/a?x=1&y=2 two https://example.com/a?x=1&y=2'
    );
  });
});
