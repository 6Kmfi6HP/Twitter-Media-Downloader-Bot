import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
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
  formatTweetCaption: vi.fn(async () => 'caption'),
  formatTweetCaption_without_name: vi.fn(async () => 'caption'),
  pickBestMediaUrl: vi.fn(
    (item: {
      type?: 'photo' | 'video';
      media_url_https?: string;
      variants?: Array<{ url?: string }>;
    }) => item.variants?.[0]?.url ?? item.media_url_https ?? ''
  ),
}));

vi.mock('../../twitter', () => ({
  downloadTwitterMedia: vi.fn(),
}));

vi.mock('../mtproto', () => ({
  isMtprotoConfigured: vi.fn(),
  sendMediaGroupViaMtproto: vi.fn(),
}));

import { processDirectDownload } from '../handler';
import { sendMessage, sendMediaGroup } from '../messages';
import { downloadTwitterMedia } from '../../twitter';
import {
  isMtprotoConfigured,
  sendMediaGroupViaMtproto,
} from '../mtproto';
import { setDbPathForTests, resetDbForTests } from '../../dedup/store';
import { resetInflightForTests } from '../../dedup/guard';

const mockedSendMessage = sendMessage as unknown as ReturnType<typeof vi.fn>;
const mockedSendMediaGroup = sendMediaGroup as unknown as ReturnType<typeof vi.fn>;
const mockedDownload = downloadTwitterMedia as unknown as ReturnType<typeof vi.fn>;
const mockedIsConfigured = isMtprotoConfigured as unknown as ReturnType<typeof vi.fn>;
const mockedSendViaMtproto = sendMediaGroupViaMtproto as unknown as ReturnType<typeof vi.fn>;

let tmpDir: string;

const UNDER_LIMIT = 10 * 1024 * 1024;   // 10 MB
const OVER_LIMIT = 60 * 1024 * 1024;    // 60 MB (>50 MB Bot API cap)

function makeTweet(mediaItems: Array<Record<string, unknown>>) {
  return {
    type: 'video',
    media_items: mediaItems,
    tweet: {
      id: '123',
      text: '',
      created_at: '',
      user: {},
      reply_count: 0,
      retweet_count: 0,
      quote_count: 0,
      favorite_count: 0,
    },
  };
}

function videoItem(url: string) {
  return {
    type: 'video' as const,
    url,
    media_url_https: 'https://example.com/thumb.jpg',
    variants: [{ content_type: 'video/mp4', bitrate: 1000, url }],
  };
}

function photoItem(url: string) {
  return { type: 'photo' as const, media_url_https: url };
}

function stubFetchWithSizes(sizes: Record<string, number>) {
  return vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'HEAD') {
      const size = sizes[url];
      return new Response(null, {
        status: 200,
        headers: size !== undefined ? { 'content-length': String(size) } : {},
      });
    }
    return new Response(new Uint8Array([1, 2, 3]));
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.TELEGRAM_BOT_TOKEN = '123:test-token';
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dedup-mtproto-'));
  setDbPathForTests(path.join(tmpDir, 'mt.sqlite'));
  resetInflightForTests();
  mockedSendMessage.mockResolvedValue({ message_id: 1 });
  mockedSendMediaGroup.mockResolvedValue([]);
});

afterEach(() => {
  resetInflightForTests();
  resetDbForTests();
  fs.rmSync(tmpDir, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('dispatchTweet routing (Bot API vs MTProto)', () => {
  it('routes every video through Bot API when all sizes are under the limit', async () => {
    const video = videoItem('https://example.com/small.mp4');
    mockedDownload.mockResolvedValue(makeTweet([video]));
    vi.stubGlobal('fetch', stubFetchWithSizes({ 'https://example.com/small.mp4': UNDER_LIMIT }));
    mockedIsConfigured.mockReturnValue(true);   // even if configured, small videos stay on Bot API

    await processDirectDownload(123, 'https://x.com/user/status/123');

    expect(mockedSendViaMtproto).not.toHaveBeenCalled();
    expect(mockedSendMediaGroup).toHaveBeenCalledTimes(1);
  });

  it('routes the whole group via MTProto when one video exceeds the limit and MTProto is configured', async () => {
    const video = videoItem('https://example.com/big.mp4');
    const photo = photoItem('https://example.com/pic.jpg');
    mockedDownload.mockResolvedValue(makeTweet([video, photo]));
    vi.stubGlobal(
      'fetch',
      stubFetchWithSizes({ 'https://example.com/big.mp4': OVER_LIMIT })
    );
    mockedIsConfigured.mockReturnValue(true);
    mockedSendViaMtproto.mockResolvedValue([]);

    await processDirectDownload(123, 'https://x.com/user/status/123');

    expect(mockedSendViaMtproto).toHaveBeenCalledTimes(1);
    const [, items] = mockedSendViaMtproto.mock.calls[0];
    expect(items).toHaveLength(2);
    expect(items[0].type).toBe('video');
    expect(items[1].type).toBe('photo');
    // no per-item "video too large" notice
    expect(
      mockedSendMessage.mock.calls.some((c) => String(c[1]).includes('视频过大'))
    ).toBe(false);
    // Bot API sendMediaGroup must not be called
    expect(mockedSendMediaGroup).not.toHaveBeenCalled();
  });

  it('falls back to the Bot API path when MTProto throws', async () => {
    const video = videoItem('https://example.com/big.mp4');
    const photo = photoItem('https://example.com/pic.jpg');
    mockedDownload.mockResolvedValue(makeTweet([video, photo]));
    vi.stubGlobal(
      'fetch',
      stubFetchWithSizes({ 'https://example.com/big.mp4': OVER_LIMIT })
    );
    mockedIsConfigured.mockReturnValue(true);
    mockedSendViaMtproto.mockRejectedValue(new Error('mtproto exploded'));

    await processDirectDownload(123, 'https://x.com/user/status/123');

    expect(mockedSendViaMtproto).toHaveBeenCalledTimes(1);
    // falls back to Bot API: sends the "video too large" notice AND the rest of the group
    expect(
      mockedSendMessage.mock.calls.some((c) => String(c[1]).includes('视频过大'))
    ).toBe(true);
    expect(mockedSendMediaGroup).toHaveBeenCalledTimes(1);
    // the group sent via Bot API contains only the photo
    const [, items] = mockedSendMediaGroup.mock.calls[0];
    expect(items).toHaveLength(1);
    expect(items[0].type).toBe('photo');
  });

  it('skips oversized video with a notice when MTProto is not configured', async () => {
    const video = videoItem('https://example.com/big.mp4');
    const photo = photoItem('https://example.com/pic.jpg');
    mockedDownload.mockResolvedValue(makeTweet([video, photo]));
    vi.stubGlobal(
      'fetch',
      stubFetchWithSizes({ 'https://example.com/big.mp4': OVER_LIMIT })
    );
    mockedIsConfigured.mockReturnValue(false);

    await processDirectDownload(123, 'https://x.com/user/status/123');

    expect(mockedSendViaMtproto).not.toHaveBeenCalled();
    expect(
      mockedSendMessage.mock.calls.some((c) => String(c[1]).includes('视频过大'))
    ).toBe(true);
    expect(mockedSendMediaGroup).toHaveBeenCalledTimes(1);
    const [, items] = mockedSendMediaGroup.mock.calls[0];
    expect(items).toHaveLength(1);
    expect(items[0].type).toBe('photo');
  });

  it('chunks media groups larger than 10 items and attaches caption only to first chunk', async () => {
    const photos = Array.from({ length: 12 }, (_, i) =>
      photoItem(`https://example.com/p${i}.jpg`)
    );
    mockedDownload.mockResolvedValue(makeTweet(photos));
    vi.stubGlobal('fetch', stubFetchWithSizes({}));
    mockedIsConfigured.mockReturnValue(false);

    await processDirectDownload(123, 'https://x.com/user/status/123');

    expect(mockedSendMediaGroup).toHaveBeenCalledTimes(2);
    expect(mockedSendMediaGroup.mock.calls[0][1]).toHaveLength(10);
    expect(mockedSendMediaGroup.mock.calls[0][2]).toBe('caption');
    expect(mockedSendMediaGroup.mock.calls[1][1]).toHaveLength(2);
    expect(mockedSendMediaGroup.mock.calls[1][2]).toBeUndefined();
  });

  it('reuses non-oversized video buffer on MTProto fallback instead of downloading twice', async () => {
    const bigUrl = 'https://example.com/big.mp4';
    const smallUrl = 'https://example.com/small.mp4';
    mockedDownload.mockResolvedValue(makeTweet([videoItem(bigUrl), videoItem(smallUrl)]));
    const getCounts: Record<string, number> = {};
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === 'HEAD') {
          const size = url === bigUrl ? OVER_LIMIT : UNDER_LIMIT;
          return new Response(null, {
            status: 200,
            headers: { 'content-length': String(size) },
          });
        }
        getCounts[url] = (getCounts[url] ?? 0) + 1;
        return new Response(new Uint8Array([1, 2, 3]));
      })
    );
    mockedIsConfigured.mockReturnValue(true);
    mockedSendViaMtproto.mockRejectedValue(new Error('mtproto exploded'));

    await processDirectDownload(123, 'https://x.com/user/status/123');

    expect(getCounts[smallUrl]).toBe(1);
    expect(mockedSendMediaGroup).toHaveBeenCalledTimes(1);
    expect(mockedSendMediaGroup.mock.calls[0][1]).toHaveLength(1);
  });
});
