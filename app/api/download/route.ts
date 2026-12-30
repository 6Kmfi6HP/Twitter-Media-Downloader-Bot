import { NextResponse } from 'next/server';
import { enqueueAndWait, startWorker } from '@/lib/queue';

/**
 * 允许的 Twitter/X 主机名(含 www. / mobile. / m. 前缀)。
 *
 * 镜像站(fxtwitter / vxtwitter / fixupx / fixvx)也在这里:worker 只从 URL 里
 * 取 tweet id(TWEET_STATUS_URL_RE),从不请求调用方给的主机;而 webhook 入口
 * (lib/queue/index.ts 的子串过滤)一直接受这些写法,两处必须保持同一口径,
 * 否则同一输入在两条路径上得到不同结果。
 */
const TWITTER_HOSTS = new Set([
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
 * 推文状态页路径,锚定 pathname 开头,覆盖 user/status、i/status、i/web/status。
 * 刻意比 lib/utils.ts 的 TWEET_STATUS_URL_RE(无锚点的子串匹配)更严:
 * 凡这里放行的 URL,下游 extractTweetInfo 必然能取出 tweet id。
 */
const TWEET_STATUS_PATH_RE = /^\/(?:i\/(?:web\/)?|[\w-]+\/)status\/\d+(?:\/|$)/i;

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

/**
 * 校验并归一化推文 URL:合法返回可入队的规范串,否则返回 null。
 *
 * 入队用的必须是归一化后的串。下游 downloadTwitterMedia 把 TWEET_STATUS_URL_RE
 * 作用在原始字符串上,而 new URL() 会把 `x.com.`、全角点、`:8080` 等写法消化成
 * 普通的 x.com;若原样入队,这类输入会通过校验却在 worker 里抛 'Invalid tweet URL',
 * 白白烧掉 3 次重试。这里以「归一化 + 路径锚定校验」保证路由与 worker 口径一致。
 */
function normalizeTwitterUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // 无 scheme(如 x.com/u/status/1)按 https 补齐:webhook 路径一直接受这种写法。
  const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) ? trimmed : `https://${trimmed}`;

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  // 只接受 http/https:ftp://、javascript: 之类在协议这一步就拒掉。
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;

  // 去掉 FQDN 结尾的点;全角/IDN 点已由 new URL() 归一化。
  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (!TWITTER_HOSTS.has(hostname)) return null;

  // 非推文状态页(x.com/jack、x.com/search?q=... 等)在门口拒掉,不让它进队列重试。
  if (!TWEET_STATUS_PATH_RE.test(parsed.pathname)) return null;

  // 只保留 protocol + hostname + pathname + search:丢掉 userinfo 与端口,
  // 保证下游正则能对上(端口会让 `x.com/` 变成 `x.com:8080/`)。
  return `${parsed.protocol}//${hostname}${parsed.pathname}${parsed.search}`;
}

export async function POST(req: Request) {
  try {
    // 路由入口幂等启动 worker:恢复进程重启后遗留的 pending 任务。
    // 放在参数校验之前是安全的:它只能消费此前早已合法入队的任务,
    // 且本身无副作用、不构成权限绕过。
    startWorker();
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
    console.log('Received parameters:', { chatId: rawChatId, url: rawUrl });

    if (rawChatId === undefined || rawChatId === null || rawUrl === undefined || rawUrl === null || rawUrl === '') {
      console.log('Missing required parameters:', { chatId: rawChatId, url: rawUrl });
      return NextResponse.json(
        { ok: false, error: 'Missing required parameters' },
        { status: 400 }
      );
    }

    const chatId = parseChatId(rawChatId);
    if (chatId === null) {
      console.log('Invalid chatId rejected:', { chatId: rawChatId });
      return NextResponse.json(
        { ok: false, error: 'Invalid chatId' },
        { status: 400 }
      );
    }

    const url = normalizeTwitterUrl(rawUrl);
    if (url === null) {
      console.log('Invalid URL received:', rawUrl);
      return NextResponse.json(
        { ok: false, error: 'Invalid Twitter URL' },
        { status: 400 }
      );
    }

    console.log('Enqueuing download job for:', { chatId, url });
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
