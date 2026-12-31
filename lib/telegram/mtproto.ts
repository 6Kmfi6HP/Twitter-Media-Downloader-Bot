import os from 'node:os';
import path from 'node:path';
import type { TelegramClient } from '@mtcute/node';
import type { Message } from '@mtcute/core';
import type { PhotoMediaItem, VideoMediaItem } from './messages';
import { timeoutSignal } from '../utils';
import { CAPTION_LIMIT, truncateForCaption } from './caption';

export type MtprotoMediaItem = PhotoMediaItem | VideoMediaItem;

interface MtprotoConfig {
  apiId: number;
  apiHash: string;
  botToken: string;
  session: string | undefined;
}

function readConfig(): MtprotoConfig | undefined {
  const apiIdRaw = process.env.TELEGRAM_API_ID?.trim();
  const apiHash = process.env.TELEGRAM_API_HASH?.trim();
  const botToken = process.env.TELEGRAM_BOT_TOKEN?.trim();

  if (!apiIdRaw || !apiHash || !botToken) return undefined;

  const apiId = Number(apiIdRaw);
  if (!Number.isInteger(apiId) || apiId <= 0) return undefined;

  return {
    apiId,
    apiHash,
    botToken,
    session: process.env.TELEGRAM_MT_PROTO_SESSION?.trim() || undefined,
  };
}

export function isMtprotoConfigured(): boolean {
  return readConfig() !== undefined;
}

const INIT_RETRY_BASE_MS = 30_000;
const INIT_RETRY_MAX_MS = 5 * 60_000;

interface ClientState {
  promise: Promise<TelegramClient> | undefined;
  failureCount: number;
  nextRetryAt: number;
}

const state: ClientState = {
  promise: undefined,
  failureCount: 0,
  nextRetryAt: 0,
};

function resolveSessionPath(): string {
  return (
    process.env.MTPROTO_SESSION_PATH?.trim() ||
    path.join(os.tmpdir(), 'twitter-media-dl-mtproto.sqlite')
  );
}

async function createClient(config: MtprotoConfig): Promise<TelegramClient> {
  const { TelegramClient } = await import('@mtcute/node');

  const client = new TelegramClient({
    apiId: config.apiId,
    apiHash: config.apiHash,
    storage: resolveSessionPath(),
    disableUpdates: true,
    logLevel: 2,
  });

  if (config.session) {
    await client.importSession(config.session, true);
    await client.connect();
    return client;
  }

  await client.start({ botToken: config.botToken });
  return client;
}

/**
 * Returns the singleton mtcute client. Lazily initialises on first call and
 * caches the Promise so concurrent callers share the same connection attempt.
 * Transient initialisation failures back off with cooldown instead of locking
 * out MTProto for the lifetime of the process.
 */
export function getMtprotoClient(): Promise<TelegramClient> {
  if (!state.promise) {
    const config = readConfig();
    if (!config) {
      return Promise.reject(
        new Error(
          'MTProto credentials not configured. Set TELEGRAM_API_ID / TELEGRAM_API_HASH / TELEGRAM_BOT_TOKEN.'
        )
      );
    }
    const waitMs = state.nextRetryAt - Date.now();
    if (waitMs > 0) {
      return Promise.reject(
        new Error(`MTProto client init cooling down; retry in ${Math.ceil(waitMs / 1000)}s`)
      );
    }
    state.promise = createClient(config)
      .then((client) => {
        state.failureCount = 0;
        state.nextRetryAt = 0;
        return client;
      })
      .catch((err) => {
        state.failureCount += 1;
        const backoff = Math.min(
          INIT_RETRY_BASE_MS * 2 ** (state.failureCount - 1),
          INIT_RETRY_MAX_MS
        );
        state.nextRetryAt = Date.now() + backoff;
        state.promise = undefined;
        throw err;
      });
  }
  return state.promise;
}

async function downloadToBuffer(url: string): Promise<Buffer> {
  const res = await fetch(url, {
    signal: timeoutSignal('MEDIA_DOWNLOAD_TIMEOUT_MS', 10 * 60_000),
  });
  if (!res.ok) {
    throw new Error(`failed to download ${url}: ${res.status} ${res.statusText}`);
  }
  return Buffer.from(await res.arrayBuffer());
}

type AnyInputMedia = ReturnType<
  (typeof import('@mtcute/node'))['InputMedia']['photo']
> | ReturnType<(typeof import('@mtcute/node'))['InputMedia']['video']>;

async function uploadOne(
  item: MtprotoMediaItem,
  index: number,
  captionHtmlForFirst: string
): Promise<AnyInputMedia> {
  const { InputMedia, html } = await import('@mtcute/node');

  const file =
    item.type === 'video'
      ? item.media
      : typeof item.media === 'string'
      ? await downloadToBuffer(item.media)
      : item.media;

  const safeCaptionHtml =
    index === 0 && captionHtmlForFirst.length > 0
      ? truncateForCaption(captionHtmlForFirst, CAPTION_LIMIT)
      : '';
  const caption = safeCaptionHtml.length > 0 ? html(safeCaptionHtml) : undefined;

  if (item.type === 'video') {
    return InputMedia.video(file as never, {
      fileName: item.filename ?? `video_${index}.mp4`,
      caption,
      supportsStreaming: true,
    });
  }

  return InputMedia.photo(file as never, {
    fileName: `photo_${index}.jpg`,
    caption,
  });
}

/**
 * Sends a media group through MTProto. Used when any item exceeds the Bot
 * API 50 MB upload limit.
 *
 * `captionHtml` is already HTML-escaped upstream by `formatTweetCaption`;
 * we re-parse it into mtcute's TextWithEntities via the bundled `html`
 * helper so it renders exactly the same as on the Bot API side.
 */
export async function sendMediaGroupViaMtproto(
  chatId: number | string,
  media: MtprotoMediaItem[],
  captionHtml: string
): Promise<Message[]> {
  if (media.length === 0) {
    throw new Error('sendMediaGroupViaMtproto: media must be non-empty');
  }
  if (media.length > 10) {
    throw new Error(
      `sendMediaGroupViaMtproto: media.length=${media.length} exceeds Telegram media group limit of 10`
    );
  }

  const client = await getMtprotoClient();

  const inputMedias = [];
  for (let i = 0; i < media.length; i++) {
    inputMedias.push(await uploadOne(media[i], i, captionHtml));
  }

  const sent = await client.sendMediaGroup(chatId, inputMedias as never);
  return Array.isArray(sent) ? (sent as Message[]) : ([sent] as unknown as Message[]);
}

