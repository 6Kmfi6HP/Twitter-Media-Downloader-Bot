import type { TwitterTweet } from '../twitter/types';
import { timeoutSignal } from '../utils';

/**
 * Returns the highest-bitrate MP4 variant URL for a Twitter media item, or
 * the photo URL when the item is a photo. Returns `undefined` if no usable
 * URL is present.
 */
export function pickBestMediaUrl(item: {
  type: 'video' | 'photo';
  media_url_https?: string;
  variants?: Array<{ bitrate?: number; url?: string }>;
}): string | undefined {
  if (item.type === 'video' && item.variants && item.variants.length > 0) {
    const sorted = [...item.variants].sort(
      (a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0)
    );
    return sorted[0]?.url;
  }
  return item.media_url_https;
}

/**
 * Follows t.co short-links in a piece of text. If a link cannot be expanded
 * (network error, no redirect) the original token is left in place.
 */
export async function replaceShortLinks(text: string): Promise<string> {
  const tcoPattern = /https:\/\/t\.co\/[a-zA-Z0-9]+/g;
  const matches = text.match(tcoPattern);
  if (!matches) return text;

  const uniqueUrls = Array.from(new Set(matches));
  const expandedMap = new Map<string, string>();

  await Promise.all(
    uniqueUrls.map(async (shortUrl) => {
      try {
        const expanded = await followRedirect(shortUrl);
        expandedMap.set(shortUrl, expanded);
      } catch (err) {
        console.error(`[telegram] failed to expand ${shortUrl}:`, err);
      }
    })
  );

  if (expandedMap.size === 0) return text;
  return text.replace(tcoPattern, (shortUrl) => expandedMap.get(shortUrl) ?? shortUrl);
}

async function followRedirect(url: string): Promise<string> {
  // t.co 展开在下载主链路上:无超时会挂住整条任务,与媒体下载同等对待。
  const response = await fetch(url, {
    method: 'GET',
    redirect: 'manual',
    signal: timeoutSignal('MEDIA_HEAD_TIMEOUT_MS', 20_000),
  });
  try {
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) {
        throw new Error('No redirect location found in 3xx response');
      }
      return location;
    }
    return response.url || url;
  } finally {
    await response.body?.cancel().catch(() => undefined);
  }
}

/**
 * Returns just the tweet text with t.co short links expanded (plain text;
 * callers are responsible for HTML escaping exactly once for the target API).
 * Uses translated text if available.
 */
export async function formatTweetCaption_without_name(
  tweet: TwitterTweet
): Promise<string> {
  // 优先使用翻译后的文本
  const rawText = tweet.translated_text || tweet.text;
  return replaceShortLinks(rawText);
}


