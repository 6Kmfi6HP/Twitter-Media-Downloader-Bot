import { NextResponse } from 'next/server';
import { enqueueUpdateJobs, startWorker } from '@/lib/queue';
import { safeEqual } from '@/lib/utils';
import type { TelegramUpdate } from '@/lib/telegram/types';

// GET 默认在构建期被静态求值,运行时不执行 handler,startWorker 会失效,
// 还会在构建进程里误启一次轮询。必须显式声明动态渲染。
export const dynamic = 'force-dynamic';

export async function POST(request: Request): Promise<Response> {
  // 路由入口幂等启动 worker:进程重启后遗留的 pending/租约过期任务没有
  // 其它事件源驱动,必须由首个到达的请求唤醒。放在 secret 校验之前是
  // 有意的:未认证请求只能消费此前已合法入队的任务,不能入队或读取数据。
  startWorker();

  // 配置了 TELEGRAM_WEBHOOK_SECRET 时强制校验 Telegram 附带的 secret 头,
  // 防止回调地址泄露后被伪造 update 注入。webhook 通过 instrumentation
  // hook 注册时会自动带上同一 secret。
  const secret = process.env.TELEGRAM_WEBHOOK_SECRET?.trim();
  const providedSecret = request.headers.get('x-telegram-bot-api-secret-token');
  if (secret && (providedSecret === null || !safeEqual(providedSecret, secret))) {
    console.warn('[webhook] rejected: missing or invalid secret token');
    return NextResponse.json({ ok: false }, { status: 401 });
  }

  let update: TelegramUpdate;
  try {
    update = await request.json();
  } catch (err) {
    // payload 本身坏掉时重试也不会变好,保留 200 避免 Telegram 无意义重投。
    console.error('[webhook] invalid JSON payload:', err);
    return NextResponse.json({ ok: false }, { status: 200 });
  }

  try {
    // 队列模式:入队后立即确认。下载/发送由进程内 worker 异步消费,
    // webhook 不再被几十秒的媒体传输阻塞,Telegram 也不会因超时重投。
    const summary = await enqueueUpdateJobs(update);
    return NextResponse.json({ ok: true, queued: summary.enqueued, dedup: summary.dedup === true });
  } catch (err) {
    console.error('[webhook] enqueue failed:', err);
    // 必须返回 5xx 让 Telegram 重投:入队失败时 enqueueUpdateJobs 已释放
    // upd 去重键,重投能真正重试;返回 200 会让该 update 永久消失。
    return NextResponse.json({ ok: false }, { status: 500 });
  }
}

export async function GET(): Promise<Response> {
  // 探活请求也顺手恢复重启后的遗留任务。该路由已 force-dynamic,
  // 运行时 handler 必然执行。
  startWorker();
  return NextResponse.json({ status: 'Telegram webhook endpoint is running' });
}
