import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';

vi.mock('@/lib/queue', () => ({
  enqueueAndWait: vi.fn(),
  startWorker: vi.fn(),
}));

import { enqueueAndWait, startWorker } from '@/lib/queue';
import { TWEET_STATUS_URL_RE } from '@/lib/utils';
import { POST } from '@/app/api/download/route';

const mockedEnqueue = enqueueAndWait as unknown as Mock;
const mockedStartWorker = startWorker as unknown as Mock;

function req(body: unknown): Request {
  return new Request('http://localhost/api/download', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function rawReq(body: string): Request {
  return new Request('http://localhost/api/download', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('app/api/download 响应矩阵', () => {
  const params = { chatId: 123, url: 'https://x.com/u/status/1' };

  it('done 无 dedup → 200 {ok:true, message}', async () => {
    mockedEnqueue.mockResolvedValue({ status: 'done', dedup: null });
    const res = await POST(req(params));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, message: 'Download success.' });
  });

  it('done + dedup:done → 200 {ok:true, dedup:done, message}', async () => {
    mockedEnqueue.mockResolvedValue({ status: 'done', dedup: 'done' });
    const res = await POST(req(params));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      dedup: 'done',
      message: 'already processed recently',
    });
  });

  it('done + dedup:processing → 202', async () => {
    mockedEnqueue.mockResolvedValue({ status: 'done', dedup: 'processing' });
    const res = await POST(req(params));
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ ok: true, dedup: 'processing' });
  });

  it('等待超时仍在跑 → 202 {ok:true, dedup:processing, queued:true}', async () => {
    mockedEnqueue.mockResolvedValue({ status: 'queued' });
    const res = await POST(req(params));
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ ok: true, dedup: 'processing', queued: true });
  });

  it('failed + dedup:failed → 409', async () => {
    mockedEnqueue.mockResolvedValue({ status: 'failed', dedup: 'failed', error: 'recently failed' });
    const res = await POST(req(params));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ ok: false, dedup: 'failed', error: 'recently failed' });
  });

  it('failed 无 dedup → 400', async () => {
    mockedEnqueue.mockResolvedValue({ status: 'failed', error: 'boom' });
    const res = await POST(req(params));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ ok: false, error: 'boom' });
  });

  it('缺参数 → 400 且不入队', async () => {
    const res = await POST(req({ chatId: 123 }));
    expect(res.status).toBe(400);
    expect(mockedEnqueue).not.toHaveBeenCalled();
  });

  it('非 twitter/x 链接 → 400 且不入队', async () => {
    const res = await POST(req({ chatId: 123, url: 'https://example.com/x' }));
    expect(res.status).toBe(400);
    expect(mockedEnqueue).not.toHaveBeenCalled();
  });

  it('入队抛错 → 500', async () => {
    mockedEnqueue.mockRejectedValue(new Error('db down'));
    const res = await POST(req(params));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ ok: false, error: 'Internal server error' });
  });

  it('参数校验失败也先幂等启动 worker(恢复重启遗留任务)', async () => {
    const res = await POST(req({ chatId: 123 }));
    expect(res.status).toBe(400);
    expect(mockedStartWorker).toHaveBeenCalled();
  });
});

describe('app/api/download 入参校验(坏输入一律 400,不落库)', () => {
  it('chatId 为 "abc" → 400 Invalid chatId 且不入队(不再 500 NOT NULL 约束)', async () => {
    const res = await POST(req({ chatId: 'abc', url: 'https://x.com/jack/status/20' }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ ok: false, error: 'Invalid chatId' });
    expect(mockedEnqueue).not.toHaveBeenCalled();
  });

  it('chatId 为 "0x10" / "1e3" / "1.5" → 400,不做隐式进制/指数转换', async () => {
    for (const chatId of ['0x10', '1e3', '1.5', '  ', '12abc']) {
      const res = await POST(req({ chatId, url: 'https://x.com/u/status/1' }));
      expect(res.status, `chatId=${chatId}`).toBe(400);
      expect(await res.json()).toEqual({ ok: false, error: 'Invalid chatId' });
    }
    expect(mockedEnqueue).not.toHaveBeenCalled();
  });

  it('chatId 为 0 / NaN / Infinity → 400 且不入队', async () => {
    for (const chatId of [0, Number.NaN, Number.POSITIVE_INFINITY, 0.5]) {
      const res = await POST(req({ chatId, url: 'https://x.com/u/status/1' }));
      expect(res.status, `chatId=${chatId}`).toBe(400);
    }
    expect(mockedEnqueue).not.toHaveBeenCalled();
  });

  it('十进制字符串 chatId 正常入队(负数亦然)', async () => {
    mockedEnqueue.mockResolvedValue({ status: 'done', dedup: null });
    const res = await POST(req({ chatId: ' -1001234567890 ', url: 'https://x.com/u/status/1' }));
    expect(res.status).toBe(200);
    expect(mockedEnqueue).toHaveBeenCalledWith(-1001234567890, 'https://x.com/u/status/1');
  });

  it('空 body → 400 Invalid JSON body(不是 500)', async () => {
    const res = await POST(rawReq(''));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ ok: false, error: 'Invalid JSON body' });
    expect(mockedEnqueue).not.toHaveBeenCalled();
  });

  it('body 为 "not-json" → 400 Invalid JSON body(不是 500)', async () => {
    const res = await POST(rawReq('not-json'));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ ok: false, error: 'Invalid JSON body' });
    expect(mockedEnqueue).not.toHaveBeenCalled();
  });

  it('ftp:// 链接 → 400 且不入队(协议不在白名单)', async () => {
    const res = await POST(req({ chatId: 123, url: 'ftp://x.com/u/status/1' }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ ok: false, error: 'Invalid Twitter URL' });
    expect(mockedEnqueue).not.toHaveBeenCalled();
  });

  it('子串绕过(host 为 evil.com) → 400 且不入队', async () => {
    const res = await POST(req({ chatId: 123, url: 'https://evil.com/?x.com/u/status/1' }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ ok: false, error: 'Invalid Twitter URL' });
    expect(mockedEnqueue).not.toHaveBeenCalled();
  });

  it('负数 chatId(群/超群) + 合法 url → 正常入队', async () => {
    mockedEnqueue.mockResolvedValue({ status: 'done', dedup: null });
    const res = await POST(req({ chatId: -1001234567890, url: 'https://x.com/u/status/1' }));
    expect(res.status).toBe(200);
    expect(mockedEnqueue).toHaveBeenCalledWith(-1001234567890, 'https://x.com/u/status/1');
  });
});

describe('app/api/download URL 契约(路由与 worker 必须同口径)', () => {
  const chatId = 123;

  // 这些写法 webhook 入口(子串过滤)一直接受,且下游只取 tweet id,不请求调用方主机,
  // 所以主动接口不能比兄弟入口更窄:vxtwitter / fixvx / m.* 都是「以前能用」的形态。
  it.each([
    ['https://x.com/u/status/1?s=20&t=abc', 'https://x.com/u/status/1?s=20&t=abc'],
    ['https://twitter.com/u/status/1', 'https://twitter.com/u/status/1'],
    ['https://www.x.com/u/status/1', 'https://www.x.com/u/status/1'],
    ['https://mobile.twitter.com/u/status/1', 'https://mobile.twitter.com/u/status/1'],
    ['https://m.twitter.com/u/status/1', 'https://m.twitter.com/u/status/1'],
    ['https://m.x.com/u/status/1', 'https://m.x.com/u/status/1'],
    ['https://fxtwitter.com/u/status/1', 'https://fxtwitter.com/u/status/1'],
    ['https://vxtwitter.com/u/status/1', 'https://vxtwitter.com/u/status/1'],
    ['https://fixupx.com/u/status/1', 'https://fixupx.com/u/status/1'],
    ['https://fixvx.com/u/status/1', 'https://fixvx.com/u/status/1'],
    ['https://x.com/i/web/status/123', 'https://x.com/i/web/status/123'],
    ['https://x.com/i/status/123', 'https://x.com/i/status/123'],
    ['https://x.com/u/status/1/photo/1', 'https://x.com/u/status/1/photo/1'],
    // 无 scheme:按 https 补齐后入队
    ['x.com/u/status/1', 'https://x.com/u/status/1'],
    // new URL() 会消化掉尾点 / 全角点 / 端口,入队必须是归一化后的串,
    // 否则 TWEET_STATUS_URL_RE 作用在原始串上会失配,worker 抛 Invalid tweet URL。
    ['https://x.com./jack/status/20', 'https://x.com/jack/status/20'],
    ['https://x。com/u/status/1', 'https://x.com/u/status/1'],
    ['https://x.com:8080/u/status/1', 'https://x.com/u/status/1'],
  ])('%s → 入队为 %s', async (input, expected) => {
    mockedEnqueue.mockResolvedValue({ status: 'done', dedup: null });
    const res = await POST(req({ chatId, url: input }));
    expect(res.status).toBe(200);
    expect(mockedEnqueue).toHaveBeenCalledWith(chatId, expected);
    // 关键不变量:入队的串必须被下游(worker 的 extractInfo)解析出 tweet id,
    // 否则会走 'Invalid tweet URL' → 3 次重试。这条断言直接盯真实正则,
    // 而不是我们自己的路径校验副本。
    expect(expected).toMatch(TWEET_STATUS_URL_RE);
  });

  // 下游 extractTweetInfo 对非状态页会返回 tweetId=null → 抛 'Invalid tweet URL' → 烧 3 次重试。
  it.each([
    'https://x.com/jack',
    'https://x.com/search?q=x.com/status/1',
    'https://x.com/u',
    'https://x.com/',
    'https://x.com/u/status/abc',
    'https://evilx.com/u/status/1',
    'https://x.com@evil.com/u/status/1',
    'javascript:alert(1)//x.com/u/status/1',
    // IDN 同形字:new URL() 归一化成 xn--u1a.com,不在白名单。
    'https://х.com/u/status/1', // 西里尔字母 х
    'https://x.com.evil.com/u/status/1',
    'https://sub.x.com/u/status/1',
  ])('非推文状态页 %s → 400 且不入队', async (input) => {
    const res = await POST(req({ chatId, url: input }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ ok: false, error: 'Invalid Twitter URL' });
    expect(mockedEnqueue).not.toHaveBeenCalled();
  });

  // 不变量(单向):凡是路由放行并入队的 URL,worker 的 extractTweetInfo 都必须能取出
  // tweet id。反向不成立——TWEET_STATUS_URL_RE 是子串匹配,evilx.com/u/status/1 也「能匹配」,
  // 所以只需要保证「放行的都对」这一半,这正是在修的下游口径漂移。
  it('放行的 URL 全部能被下游 TWEET_STATUS_URL_RE 解析', async () => {
    const accepted = [
      'https://x.com/u/status/1',
      'https://twitter.com/u/status/1',
      'https://x.com/i/web/status/123',
      'https://x.com/i/status/123',
      'https://x.com/u/status/1/photo/1',
      'https://fxtwitter.com/u/status/1',
      'https://vxtwitter.com/u/status/1',
      'https://fixupx.com/u/status/1',
      'https://m.twitter.com/u/status/1',
      'https://x.com./u/status/1',
      'https://x.com:8080/u/status/1',
      'x.com/u/status/1',
    ];
    mockedEnqueue.mockResolvedValue({ status: 'done', dedup: null });
    for (const input of accepted) {
      mockedEnqueue.mockClear();
      const res = await POST(req({ chatId, url: input }));
      expect(res.status, `accepted ${input}`).toBe(200);
      const enqueuedUrl = mockedEnqueue.mock.calls[0][1] as string;
      expect(enqueuedUrl, `downstream must parse ${input}`).toMatch(TWEET_STATUS_URL_RE);
    }
  });
});

describe('app/api/download API key 鉴权', () => {
  const params = { chatId: 123, url: 'https://x.com/u/status/1' };
  const savedKey = process.env.DOWNLOAD_API_KEY;

  afterEach(() => {
    if (savedKey === undefined) delete process.env.DOWNLOAD_API_KEY;
    else process.env.DOWNLOAD_API_KEY = savedKey;
  });

  it('配置 DOWNLOAD_API_KEY 后拒绝缺失或错误密钥，放行 x-api-key 与 Bearer', async () => {
    process.env.DOWNLOAD_API_KEY = 'top-secret-key';
    mockedEnqueue.mockResolvedValue({ status: 'done', dedup: null });

    expect((await POST(req(params))).status).toBe(401);
    expect(
      (
        await POST(
          new Request('http://localhost/api/download', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-api-key': 'wrong' },
            body: JSON.stringify(params),
          })
        )
      ).status
    ).toBe(401);
    expect(mockedEnqueue).not.toHaveBeenCalled();

    expect(
      (
        await POST(
          new Request('http://localhost/api/download', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-api-key': 'top-secret-key' },
            body: JSON.stringify(params),
          })
        )
      ).status
    ).toBe(200);
    expect(
      (
        await POST(
          new Request('http://localhost/api/download', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: 'Bearer top-secret-key',
            },
            body: JSON.stringify(params),
          })
        )
      ).status
    ).toBe(200);
  });
});
