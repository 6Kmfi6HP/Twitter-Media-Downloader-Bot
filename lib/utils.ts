import { createHash, timingSafeEqual } from 'node:crypto';

/** 读取环境变量整数配置；缺失/空/非法/非正数时回退默认值。 */
export function envInt(name: string, defaultValue: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return defaultValue;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : defaultValue;
}

/**
 * 带超时的 AbortSignal:所有出站 fetch 都必须带上,否则一条挂死请求
 * 会永久占住队列执行槽位。env 名与默认值留在调用点,便于区分场景。
 */
export function timeoutSignal(envName: string, defaultMs: number): AbortSignal {
  return AbortSignal.timeout(envInt(envName, defaultMs));
}
/**
 * Constant-time string comparison via SHA-256 digests so neither content nor
 * length is leaked through timing side-channels.
 */
export function safeEqual(a: string, b: string): boolean {
  const digestA = createHash('sha256').update(a).digest();
  const digestB = createHash('sha256').update(b).digest();
  return timingSafeEqual(digestA, digestB);
}


export function extractUrls(text: string): string[] {
  const urlRegex = /(https?:\/\/[^\s]+)/g;
  return text.match(urlRegex) || [];
}

/**
 * Allowed Twitter/X hostnames (including www. / mobile. / m. and mirror hosts).
 * Shared by webhook and /api/download so both entry points enforce one contract.
 */
export const TWITTER_HOSTS = new Set([
  'x.com',
  'www.x.com',
  'mobile.x.com',
  'm.x.com',
  'twitter.com',
  'www.twitter.com',
  'mobile.twitter.com',
  'm.twitter.com',
  'fxtwitter.com',
  'www.fxtwitter.com',
  'vxtwitter.com',
  'www.vxtwitter.com',
  'fixupx.com',
  'www.fixupx.com',
  'fixvx.com',
  'www.fixvx.com',
]);

/**
 * Anchored tweet status pathname matching user/status, i/status, i/web/status.
 */
export const TWEET_STATUS_PATH_RE = /^\/(?:i\/(?:web\/)?|[\w-]+\/)status\/\d+(?:\/|$)/i;

/**
 * 推文 URL 提取正则，normalizeTweetKey 与 twitter/api.ts 共用，避免两处漂移。
 * 捕获组：1 = screenName（user/status 形态时；i/web、i 形态时为 undefined），2 = tweetId。
 * 锚定开头与主机边界，防止 notx.com、evil.com/?x.com/status/1、javascript://x.com/ 等误匹配。
 */
export const TWEET_STATUS_URL_RE =
  /^(?:https?:\/\/)?(?:(?:www|mobile|m)\.)?(?:(?:fx|vx)?twitter|(?:fixup|fixv)?x)\.com\/(?:i\/(?:web\/)?|([\w-]+)\/)status\/(\d+)(?=$|[/?#])/i;

/**
 * 校验并归一化推文 URL:合法返回可入队的规范串,否则返回 null。
 * 丢掉 userinfo 与端口,保证下游 TWEET_STATUS_URL_RE 必然能解析出 tweet id。
 */
export function normalizeTwitterUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) ? trimmed : `https://${trimmed}`;

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;

  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (!TWITTER_HOSTS.has(hostname)) return null;

  if (!TWEET_STATUS_PATH_RE.test(parsed.pathname)) return null;

  return `${parsed.protocol}//${hostname}${parsed.pathname}${parsed.search}`;
}


/** 去 query/hash、小写 host、去尾斜杠，得到不包含推文 ID 的 URL 的稳定形式。 */
function normalizeNonStatusUrl(url: string): string {
  let cleaned = url.trim();

  // 去 query / hash
  const cutIndex = cleaned.search(/[?#]/);
  if (cutIndex >= 0) cleaned = cleaned.slice(0, cutIndex);

  let result = cleaned;
  try {
    const parsed = new URL(cleaned);
    parsed.hostname = parsed.hostname.toLowerCase();
    result = parsed.toString();
  } catch {
    // 非绝对 URL：仅将 scheme://host 部分小写
    result = cleaned.replace(
      /^([a-zA-Z][a-zA-Z0-9+.\-]*:\/\/[^/]+)/,
      (m) => m.toLowerCase()
    );
  }

  // 去尾斜杠
  return result.replace(/\/+$/, '');
}

/**
 * 归一化一条 Twitter/X 推文 URL 为去重键。
 * 命中 tweetId 返回 `tweet:{id}`；否则返回 `tweet:url:{归一化串}`。
 */
export function normalizeTweetKey(url: string): string {
  const statusMatch = url.trim().match(TWEET_STATUS_URL_RE);
  if (statusMatch) {
    return `tweet:${statusMatch[2]}`;
  }
  return `tweet:url:${normalizeNonStatusUrl(url)}`;
}

/**
 * 清洗可能含敏感信息的错误文案：剥掉 TELEGRAM_BOT_TOKEN 字面量及 /bot[0-9]+:[^/\s]+/ 形态。
 * handler.ts 的 redactSensitive 对字符串统一委托到这里，勿再另建副本。
 */
export function redactErrorText(text: string): string {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  let redacted = token ? text.replaceAll(token, '<telegram-token>') : text;
  redacted = redacted.replace(/bot[0-9]+:[^/\s]+/g, 'bot<telegram-token>');
  return redacted;
}
