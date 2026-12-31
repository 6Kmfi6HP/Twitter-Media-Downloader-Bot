import { NextResponse } from 'next/server';
import { enqueueAndWait, startWorker } from '@/lib/queue';
import { normalizeTwitterUrl, safeEqual } from '@/lib/utils';


/** chatId 字符串形态只认十进制整数(可带负号)。 */
const CHAT_ID_STRING_RE = /^-?\d+$/;

/**
 * 严格解析 chatId:
 * - 允许负数(Telegram 群/超级群 id 为负),拒绝 0;
 * - 必须是安全整数,拒绝 NaN / Infinity / 小数 / 非数字字符串。
 * 非数字字符串若直接 Number() 会得到 NaN,绑进 SQLite 变 NULL 撞 NOT NULL → 500。
 * 字符串形态先过 /^-?\d+$/ 再转 Number:否则 '0x10' → 16、'1e3' → 1000
 * 会被静默接受并投递到另一个会话。
 */
function parseChatId(raw: unknown): number | null {
  let n: number;
  if (typeof raw === 'number') {
    n = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!CHAT_ID_STRING_RE.test(trimmed)) return null;
    n = Number(trimmed);
  } else {
    return null;
  }
  return Number.isSafeInteger(n) && n !== 0 ? n : null;
}


let warnedMissingApiKey = false;

function extractRequestApiKey(req: Request): string | null {
  const headerKey = req.headers.get('x-api-key')?.trim();
  if (headerKey) return headerKey;
  const auth = req.headers.get('authorization');
  if (auth) {
    const match = auth.match(/^Bearer\s+(.+)$/i);
    if (match?.[1]) return match[1].trim();
  }
  return null;
}

export async function POST(req: Request) {
  try {
    // 路由入口幂等启动 worker:恢复进程重启后遗留的 pending 任务。
    // 放在参数校验之前是安全的:它只能消费此前早已合法入队的任务,
    // 且本身无副作用、不构成权限绕过。
    startWorker();
    const configuredApiKey = process.env.DOWNLOAD_API_KEY?.trim();
    if (configuredApiKey) {
      const provided = extractRequestApiKey(req);
      if (provided === null || !safeEqual(provided, configuredApiKey)) {
        console.warn('[download] rejected: missing or invalid API key');
        return NextResponse.json(
          { ok: false, error: 'Unauthorized' },
          { status: 401 }
        );
      }
    } else if (process.env.NODE_ENV === 'production' && !warnedMissingApiKey) {
      warnedMissingApiKey = true;
      console.warn('[download] DOWNLOAD_API_KEY is not set; endpoint is unauthenticated');
    }
    console.log('Starting download process...');

    // 主动接口:坏 body 是调用方的错,返回 400(webhook 那边才返回 200 防重投)。
    let payload: unknown;
    try {
      payload = await req.json();
    } catch (parseError) {
      console.log('Invalid JSON body rejected:', (parseError as Error)?.message);
      return NextResponse.json(
        { ok: false, error: 'Invalid JSON body' },
        { status: 400 }
      );
    }

    const { chatId: rawChatId, url: rawUrl } =
      (payload ?? {}) as { chatId?: unknown; url?: unknown };
    if (rawChatId === undefined || rawChatId === null || rawUrl === undefined || rawUrl === null || rawUrl === '') {
      console.log('Missing required parameters');
      return NextResponse.json(
        { ok: false, error: 'Missing required parameters' },
        { status: 400 }
      );
    }

    const chatId = parseChatId(rawChatId);
    if (chatId === null) {
      console.log('Invalid chatId rejected');
      return NextResponse.json(
        { ok: false, error: 'Invalid chatId' },
        { status: 400 }
      );
    }

    const url = normalizeTwitterUrl(rawUrl);
    if (url === null) {
      console.log('Invalid URL rejected');
      return NextResponse.json(
        { ok: false, error: 'Invalid Twitter URL' },
        { status: 400 }
      );
    }

    console.log('Enqueuing download job');
    // 队列模式:先进队列由 worker 消费,同步等待终态以保持对外契约不变。
    // 超时(默认 8 分钟)返回 202,任务继续在后台执行。
    const outcome = await enqueueAndWait(chatId, url);

    if (outcome.status === 'queued') {
      console.log('Job still running past wait timeout, returning 202');
      return NextResponse.json(
        { ok: true, dedup: 'processing', queued: true },
        { status: 202 }
      );
    }

    if (outcome.status === 'failed') {
      if (outcome.dedup === 'failed') {
        console.log('Download recently failed (dedup):', outcome.error);
        return NextResponse.json(
          { ok: false, dedup: 'failed', error: outcome.error || 'Download failed' },
          { status: 409 }
        );
      }
      console.log('Download process failed:', outcome.error);
      return NextResponse.json(
        { ok: false, error: outcome.error || 'Download failed' },
        { status: 400 }
      );
    }

    if (outcome.dedup === 'done') {
      console.log('Download already processed recently (dedup: done)');
      return NextResponse.json(
        { ok: true, dedup: 'done', message: 'already processed recently' },
        { status: 200 }
      );
    }

    if (outcome.dedup === 'processing') {
      console.log('Download already in progress (dedup: processing)');
      return NextResponse.json(
        { ok: true, dedup: 'processing' },
        { status: 202 }
      );
    }

    console.log('Download process completed successfully');
    return NextResponse.json({ ok: true, message: 'Download success.' });
  } catch (error) {
    console.error('Download webhook error:', error);
    return NextResponse.json(
      { ok: false, error: 'Internal server error' },
      { status: 500 }
    );
  }
}
