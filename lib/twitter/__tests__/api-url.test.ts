import { describe, it, expect, afterEach, vi } from 'vitest';
import { downloadTwitterMedia } from '../index';

const savedFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = savedFetch;
});

/** 一份最小可用的 fxtwitter 响应；lang 为 zh 以免触发额外的翻译请求。 */
function fixTweetPayload(id: string, screenName: string): unknown {
  return {
    code: 200,
    message: 'OK',
    tweet: {
      id,
      url: `https://x.com/${screenName}/status/${id}`,
      text: 'hello',
      created_at: 'Mon Jan 01 00:00:00 +0000 2024',
      created_timestamp: 1704067200,
      lang: 'zh',
      author: { name: 'User', screen_name: screenName },
      replies: 0,
      retweets: 0,
      likes: 0,
      media: {
        photos: [
          { type: 'photo', url: 'https://pbs.twimg.com/media/pic.jpg', width: 10, height: 10 },
        ],
      },
    },
  };
}

/** 记录所有请求 URL 的 fetch 替身。 */
function recordingFetch(makeResponse: (url: string) => Response) {
  const calls: string[] = [];
  const mock = vi.fn((input: unknown) => {
    const url = String(input);
    calls.push(url);
    return Promise.resolve(makeResponse(url));
  });
  globalThis.fetch = mock as unknown as typeof fetch;
  return calls;
}

describe('Twitter API 请求 URL 拼接', () => {
  it('x.com/i/status/<id> 分享链接请求 status/<id>，不插入 status 占位段', async () => {
    const calls = recordingFetch(() =>
      new Response(JSON.stringify(fixTweetPayload('123', 'someuser')), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    );

    await downloadTwitterMedia('https://x.com/i/status/123');

    expect(calls).toHaveLength(1);
    expect(calls[0]).toBe('https://api.fxtwitter.com/status/123');
  });

  it('x.com/i/web/status/<id> 分享链接同样请求 status/<id>', async () => {
    const calls = recordingFetch(() =>
      new Response(JSON.stringify(fixTweetPayload('123', 'someuser')), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    );

    await downloadTwitterMedia('https://x.com/i/web/status/123');

    expect(calls).toHaveLength(1);
    expect(calls[0]).toBe('https://api.fxtwitter.com/status/123');
  });

  it('x.com/<screenName>/status/<id> 请求 <screenName>/status/<id>', async () => {
    const calls = recordingFetch(() =>
      new Response(JSON.stringify(fixTweetPayload('123', 'someuser')), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    );

    await downloadTwitterMedia('https://x.com/someuser/status/123');

    expect(calls).toHaveLength(1);
    expect(calls[0]).toBe('https://api.fxtwitter.com/someuser/status/123');
  });
});

describe('Twitter API 非 JSON 响应', () => {
  it('上游返回 HTML 时抛出含状态码与 content-type 的可诊断错误，而不是裸 SyntaxError', async () => {
    recordingFetch(
      () =>
        new Response('<!DOCTYPE html><html><body>oops</body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        })
    );

    const error = await downloadTwitterMedia('https://x.com/i/status/123').then(
      () => {
        throw new Error('expected downloadTwitterMedia to reject');
      },
      (err: unknown) => err as Error
    );

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain('200');
    expect(error.message).toContain('text/html');
    // 错误信息需要能定位到出问题的请求，并带上响应体片段
    expect(error.message).toContain('https://api.fxtwitter.com/status/123');
    expect(error.message).toContain('<!DOCTYPE html>');
    // 不应只剩 JSON.parse 的原始文案
    expect(error.message).not.toBe("Unexpected token '<', \"<!DOCTYPE \"... is not valid JSON");
  });

  it('非 200/401/404 仍然走 Failed to fetch tweet data 分支', async () => {
    recordingFetch(() => new Response('boom', { status: 500, statusText: 'Internal Server Error' }));

    await expect(downloadTwitterMedia('https://x.com/someuser/status/123')).rejects.toThrow(
      'Failed to fetch tweet data: Internal Server Error'
    );
  });

  it('401 → PRIVATE_TWEET、404 → NOT_FOUND 语义保持不变', async () => {
    recordingFetch(() => new Response('{}', { status: 401 }));
    await expect(downloadTwitterMedia('https://x.com/i/status/123')).rejects.toThrow('PRIVATE_TWEET');

    recordingFetch(() => new Response('{}', { status: 404 }));
    await expect(downloadTwitterMedia('https://x.com/i/status/123')).rejects.toThrow('NOT_FOUND');
  });
});
