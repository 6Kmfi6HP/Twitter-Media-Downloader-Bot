import { withTweetDedup } from '../dedup/guard';
import { downloadTwitterMedia } from '../twitter';
import type { TwitterResponse } from '../twitter/types';
import {
  CAPTION_LIMIT,
  sendMessage,
  sendPhoto,
  sendMediaGroup,
  sendLongCaption,
  type MediaItem,
} from './messages';
import { escapeHtml } from './caption';
import {
  formatTweetCaption_without_name,
  pickBestMediaUrl,
} from './formatter';
import { formatBytes, getMaxUploadBytes } from './limits';
import { isMtprotoConfigured, sendMediaGroupViaMtproto } from './mtproto';
import { redactErrorText, timeoutSignal } from '../utils';

export interface DownloadResult {
  success: boolean;
  error?: string;
  dedup?: 'done' | 'processing' | 'failed';
}

function redactSensitive(value: unknown): unknown {
  return typeof value === 'string' ? redactErrorText(value) : value;
}

function summarizeError(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) {
    return { error: redactSensitive(error) };
  }

  const maybeError = error as Error & {
    code?: unknown;
    type?: unknown;
    status?: unknown;
    statusText?: unknown;
    error?: unknown;
    cause?: unknown;
  };
  const nested = maybeError.error;
  const nestedError = nested instanceof Error
    ? {
        name: nested.name,
        message: redactSensitive(nested.message),
        code: (nested as Error & { code?: unknown }).code,
        type: (nested as Error & { type?: unknown }).type,
        cause: redactSensitive((nested as Error & { cause?: unknown }).cause),
      }
    : nested && typeof nested === 'object'
      ? {
          status: (nested as { status?: unknown }).status,
          statusText: (nested as { statusText?: unknown }).statusText,
          message: redactSensitive((nested as { message?: unknown }).message),
        }
      : redactSensitive(nested);

  return {
    name: error.name,
    message: redactSensitive(error.message),
    code: maybeError.code,
    type: maybeError.type,
    status: maybeError.status,
    statusText: maybeError.statusText,
    cause: redactSensitive(maybeError.cause),
    nestedError,
  };
}

async function getContentLength(url: string): Promise<number | undefined> {
  try {
    const response = await fetch(url, {
      method: 'HEAD',
      signal: timeoutSignal('MEDIA_HEAD_TIMEOUT_MS', 20_000),
    });
    const header = response.headers.get('content-length');
    if (!header) return undefined;
    const parsed = Number(header);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  } catch {
    return undefined;
  }
}

const MEDIA_GROUP_LIMIT = 10;

function chunkMedia<T>(items: T[], size = MEDIA_GROUP_LIMIT): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function resolveVideoFilename(tweetId: string): string {
  const prefix = process.env.VIDEO_FILENAME_PREFIX?.trim();
  return prefix ? `${prefix}_${tweetId}.mp4` : `${tweetId}.mp4`;
}

/**
 * Routes a tweet to either `sendPhoto` (single photo) or `sendMediaGroup`
 * (video or mixed). For articles with long captions, sends a short caption
 * with media group first, then the full text as a separate message.
 *
 * `plainCaption` is unescaped text; `sendPhoto`/`sendMediaGroup` escape once
 * internally while `sendMessage`/`sendLongCaption`/`sendMediaGroupViaMtproto`
 * receive `escapedCaption`.
 */
async function dispatchTweet(
  chatId: number | string,
  tweetData: TwitterResponse,
  plainCaption: string,
  tweetUrl?: string
): Promise<void> {
  const escapedCaption = escapeHtml(plainCaption);
  const isLongCaption = escapedCaption.length > CAPTION_LIMIT;
  // Article with multiple images: use short caption for media group
  const isArticle =
    Boolean(tweetData.tweet.is_article) ||
    (tweetData.media_items.length > 2 && isLongCaption);

  // Single photo: prefer `sendPhoto` for nicer UX.
  if (tweetData.media_items.length === 1 && tweetData.media_items[0].type === 'photo') {
    const photo = tweetData.media_items[0];
    const photoUrl = photo.media_url_https;
    if (!photoUrl) {
      await sendLongCaption(chatId, escapedCaption);
      return;
    }
    await sendPhoto(chatId, photoUrl, plainCaption);
    if (isLongCaption) {
      await sendLongCaption(chatId, escapedCaption);
    }
    return;
  }

  // Mixed / video: build a media group. Videos must be downloaded to a
  // Buffer first because Telegram's media group endpoint requires real
  // multipart data for video files.
  //
  // Two-pass build:
  //  1. First iterate and compute sizes (HEAD) for every video so we can
  //     decide whether the entire group must be routed over MTProto.
  //  2. Then either upload everything through mtcute (when any item exceeds
  //     the Bot API limit and MTProto is configured), or fall through to the
  //     existing Bot API path that skips oversized items individually.
  interface SizedItem {
    item: (typeof tweetData.media_items)[number];
    url: string | undefined;
    size: number | undefined;
  }
  const sized: SizedItem[] = [];
  const videoFilename = resolveVideoFilename(tweetData.tweet.id);

  for (const item of tweetData.media_items) {
    const url = pickBestMediaUrl(item);
    if (!url) continue;
    if (item.type === 'video') {
      sized.push({ item, url, size: await getContentLength(url) });
    } else {
      sized.push({ item, url, size: undefined });
    }
  }

  const maxBytes = getMaxUploadBytes();
  const hasOversizedVideo = sized.some(
    (entry) =>
      entry.item.type === 'video' &&
      entry.size !== undefined &&
      entry.size > maxBytes
  );
  // Cache non-oversized video buffers downloaded during the MTProto attempt so
  // a Bot API fallback does not re-download them; oversized buffers are dropped
  // before falling back.
  const reusableVideoBuffers = new Map<string, Buffer>();

  // MTProto path: only when the configuration is present *and* at least one
  // video exceeds the Bot API limit. Group always goes through MTProto as a
  // whole so Telegram renders one album for the tweet (chunked at 10 items).
  if (hasOversizedVideo && isMtprotoConfigured()) {
    const mediaForMtproto: MediaItem[] = [];
    for (const entry of sized) {
      try {
        if (entry.item.type === 'video') {
          const res = await fetch(entry.url!, {
            signal: timeoutSignal('MEDIA_DOWNLOAD_TIMEOUT_MS', 10 * 60_000),
          });
          if (!res.ok) continue;
          const buf = Buffer.from(await res.arrayBuffer());
          if (buf.byteLength <= maxBytes) {
            reusableVideoBuffers.set(entry.url!, buf);
          }
          mediaForMtproto.push({
            type: 'video',
            media: buf,
            filename: videoFilename,
          });
        } else {
          mediaForMtproto.push({ type: 'photo', media: entry.url! });
        }
      } catch (err) {
        console.warn('[telegram] failed to download media for mtproto', {
          url: entry.url,
          err,
        });
      }
    }

    if (mediaForMtproto.length > 0) {
      let sentAnyChunk = false;
      try {
        const chunks = chunkMedia(mediaForMtproto);
        for (let i = 0; i < chunks.length; i++) {
          await sendMediaGroupViaMtproto(
            chatId,
            chunks[i],
            i === 0 ? escapedCaption : ''
          );
          sentAnyChunk = true;
        }
        if (isLongCaption) {
          await sendLongCaption(chatId, escapedCaption);
        }
        return;
      } catch (err) {
        if (sentAnyChunk) {
          throw err;
        }
        console.error(
          '[telegram] mtproto sendMediaGroup failed, falling back to Bot API',
          err
        );
        // fall through to Bot API path
      }
    }
  }

  // Bot API path (existing behaviour): skip videos that exceed the limit,
  // send the rest via grammY (chunked at 10 items).
  const media: MediaItem[] = [];
  for (const entry of sized) {
    if (entry.item.type === 'video') {
      if (entry.size !== undefined && entry.size > maxBytes) {
        await sendMessage(
          chatId,
          `⚠️ 视频过大（${formatBytes(entry.size)}），暂不支持直接发送。${tweetUrl ? `请打开原推查看：${tweetUrl}` : '请稍后重试。'}`
        );
        continue;
      }

      const cached = reusableVideoBuffers.get(entry.url!);
      if (cached) {
        reusableVideoBuffers.delete(entry.url!);
        media.push({ type: 'video', media: cached, filename: videoFilename });
        continue;
      }

      const res = await fetch(entry.url!, {
        signal: timeoutSignal('MEDIA_DOWNLOAD_TIMEOUT_MS', 10 * 60_000),
      });
      if (!res.ok) {
        throw new Error(`Failed to download video: ${res.statusText}`);
      }
      const contentLengthHeader = res.headers.get('content-length');
      const contentLength = contentLengthHeader ? Number(contentLengthHeader) : undefined;
      if (
        contentLength !== undefined &&
        Number.isFinite(contentLength) &&
        contentLength > maxBytes
      ) {
        await res.body?.cancel().catch(() => undefined);
        await sendMessage(
          chatId,
          `⚠️ 视频过大（${formatBytes(contentLength)}），暂不支持直接发送。${tweetUrl ? `请打开原推查看：${tweetUrl}` : '请稍后重试。'}`
        );
        continue;
      }
      const buf = Buffer.from(await res.arrayBuffer());
      media.push({ type: 'video', media: buf, filename: videoFilename });
    } else {
      media.push({ type: 'photo', media: entry.url! });
    }
  }
  reusableVideoBuffers.clear();

  if (media.length === 0) {
    await sendLongCaption(chatId, escapedCaption);
    return;
  }

  const chunks = chunkMedia(media);
  // For articles with long captions, send short caption with media, then full text
  if (isArticle && isLongCaption) {
    const authorLine = plainCaption.split('\n')[0] || '';
    for (let i = 0; i < chunks.length; i++) {
      await sendMediaGroup(chatId, chunks[i], i === 0 ? authorLine : undefined);
    }
    await sendLongCaption(chatId, escapedCaption);
  } else {
    for (let i = 0; i < chunks.length; i++) {
      await sendMediaGroup(chatId, chunks[i], i === 0 ? plainCaption : undefined);
    }
    if (isLongCaption) {
      await sendLongCaption(chatId, escapedCaption);
    }
  }
}

/**
 * Downloads the media for a single Twitter URL and posts it to a chat.
 * Preserves the previous `{ success, error? }` return shape so existing
 * callers in `app/api/download/route.ts` keep working.
 */
export async function processDirectDownload(
  chatId: number | string,
  url: string
): Promise<DownloadResult> {
  const rawWait = Number(process.env.DEDUP_WAIT_MS);
  const waitMs = Number.isFinite(rawWait) && rawWait > 0 ? rawWait : 45_000;

  const dedup = await withTweetDedup(url, { chatId: typeof chatId === 'number' ? chatId : undefined, waitMs }, async (): Promise<DownloadResult> => {
    try {
      const tweetData = await downloadTwitterMedia(url);
      const caption = await formatTweetCaption_without_name(tweetData.tweet);

      if (tweetData.type === 'photo' && tweetData.media_items.length === 0) {
        if (!caption || caption.trim().length === 0) {
          return { success: false, error: 'No media or text content found in tweet' };
        }
        await sendLongCaption(chatId, escapeHtml(caption));
        return { success: true };
      }

      await dispatchTweet(chatId, tweetData, caption, url);
      return { success: true };
    } catch (error) {
      console.error('[telegram] processDirectDownload failed', {
        chatId,
        url,
        error: summarizeError(error),
      });
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error occurred',
      };
    }
  });

  switch (dedup.outcome) {
    case 'executed':
      // 原样返回（不带 dedup）。
      return dedup.result ?? { success: true };
    case 'reused-done':
      return { success: true, dedup: 'done' };
    case 'in-progress':
      return { success: true, dedup: 'processing' };
    case 'recently-failed':
      return {
        success: false,
        dedup: 'failed',
        error: dedup.error || 'Unknown error occurred',
      };
  }
}
