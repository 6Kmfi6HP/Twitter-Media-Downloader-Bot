import { setTimeout as delay } from 'node:timers/promises';
import { envInt, extractUrls, normalizeTweetKey, normalizeTwitterUrl } from '../utils';
import { claim, release, failedCooldownMs, get as dedupGet } from '../dedup/store';
import { sendMessage } from '../telegram/messages';
import type { TelegramUpdate } from '../telegram/types';
import { enqueue, enqueueMany, getJob, type JobRow } from './store';
import { startWorker } from './worker';

// 路由入口(webhook GET/POST、download POST)用它在首个请求时恢复
// 进程重启后遗留的 pending/租约过期任务;幂等,重复调用无副作用。
export { startWorker };

export interface EnqueueSummary {
  enqueued: number;
  /** Telegram 重投同一个 update_id 时为 true(静默丢弃)。 */
  dedup?: boolean;
}

/**
 * 将一条 Telegram update 转换为队列任务:update 级去重 → 提取推文 URL →
 * 每条一个 job(同组,共享「正在处理」提示消息),webhook 可立即 200。
 *
 * worker 在首个入队时随路由启动(startWorker 幂等)。曾经挂在
 * instrumentation register() 上,但 edge bundle 无法解析 better-sqlite3
 * (其常量折叠在模块解析之前,tree-shake 救不了),而 register() 在
 * Next 13.5 下本就是首个请求才惰性执行,最终时序等价:有任务才有 worker。
 */
export async function enqueueUpdateJobs(update: TelegramUpdate): Promise<EnqueueSummary> {
  const message = update.message;
  if (!message?.text) return { enqueued: 0 };

  // upd 键:claim 一旦落库,duplicate 判定在 TTL(默认 24h)内不再看状态,
  // 所以 claim 之后、入队成功之前的任何失败都必须显式 release,否则该 update
  // 会被永久当作重复静默丢弃(webhook 的 200 兜底又让 Telegram 不再重投)。
  const updKey = update.update_id !== undefined ? `upd:${update.update_id}` : null;
  let updToken: number | null = null;
  if (updKey !== null) {
    const updClaim = claim(updKey, 'upd');
    if (updClaim.role === 'duplicate') return { enqueued: 0, dedup: true };
    updToken = updClaim.token;
  }

  try {
    const chatId = message.chat.id;
    const twitterUrls = extractUrls(message.text)
      .map((url) => normalizeTwitterUrl(url))
      .filter((url): url is string => url !== null);

    if (twitterUrls.length === 0) {
      await sendMessage(chatId, '请发送Twitter/X链接以下载媒体内容。');
      return { enqueued: 0 };
    }

    const processingMsg = await sendMessage(chatId, '正在处理您的请求...');
    // group_id 是 queue_groups 的主键,必须全局唯一:消息 id 只在会话内唯一,
    // 缺少 chatId 时不同会话的同一 message_id 会撞组,导致其中一组永不收尾。
    const groupId =
      update.update_id !== undefined
        ? `upd:${update.update_id}`
        : `msg:${chatId}:${processingMsg.message_id}`;
    startWorker(); // 幂等调用,保证消费循环已启动。
    // 事务化入队:全有或全无,失败时 release 后重投不会留下半个组。
    enqueueMany(chatId, twitterUrls, { groupId, processingMsgId: processingMsg.message_id });
    return { enqueued: twitterUrls.length };
  } catch (err) {
    // 入队前成功路径绝不释放;只有失败才回滚认领。
    // release 自身失败不能掩盖原始错误,内层吞掉并单独记日志。
    if (updKey !== null && updToken !== null) {
      try {
        release(updKey, updToken);
      } catch (releaseErr) {
        console.error('[queue] failed to release upd dedup key:', releaseErr);
      }
    }
    throw err;
  }
}

export interface QueueOutcome {
  status: 'done' | 'failed' | 'queued';
  error?: string;
  dedup?: string | null;
}

/**
 * job 是否「真的处于失败冷却中,且冷却晚于 deadline」。
 *
 * 不能只看 jobs.dedup:那一列只是「本次 pending 延迟的原因」快照,一旦
 * 冷却到期、任务真实重试失败后走普通退避,历史值可能残留(历史上
 * rescheduleForRetry 未清空 dedup 时就会 —— 现已修复,但旧库里仍有残留行)。
 * 判据以 dedup store 的真实冷却窗口为准:键存在、状态 failed、且
 * updated_at + 冷却 > deadline。dedup 列只作为来源说明随返回值带出。
 */
function inFailedCooldown(
  job: JobRow | undefined,
  chatId: number,
  url: string,
  deadline: number
): job is JobRow {
  if (!job || job.status !== 'pending' || job.dedup !== 'failed') return false;
  if (job.next_run_at < deadline) return false;
  const key = `${chatId}:${normalizeTweetKey(url)}`;
  const row = dedupGet(key);
  if (!row || row.status !== 'failed') return false;
  return row.updated_at + failedCooldownMs() > deadline;
}

/**
 * 读取允许为 0 的整数配置:envInt 会拒绝 0,而 QUEUE_SETTLE_MS=0 需要
 * 表示「关闭收敛窗口」,不能退回默认 3000。
 */
function envNonNegativeInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

/**
 * 入队并同步等待终态(供 /api/download 保持既有同步契约)。
 * 超时返回 { status:'queued' },任务继续在后台跑,调用方按 202 处理。
 *
 * 提前放弃:worker 可能把 job 判为「失败冷却延后」——status 回到 pending、
 * dedup 记成 'failed'、next_run_at 推迟到冷却结束。若冷却结束时间已越过
 * 本次调用的 deadline,本次调用无论如何都拿不到终态,继续轮询只会白等满
 * 整个窗口再返回 202(用户看到的假成功)。这种情况直接返回 failed +
 * dedup:'failed',由路由映射成 409 并带上真实原因。
 */
export async function enqueueAndWait(
  chatId: number,
  url: string,
  timeoutMs: number = envInt('QUEUE_WAIT_TIMEOUT_MS', 8 * 60_000)
): Promise<QueueOutcome> {
  const jobId = enqueue(chatId, url);
  startWorker(); // 兜底幂等,见 enqueueUpdateJobs。

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const job = getJob(jobId);
    if (job?.status === 'done') {
      return { status: 'done', dedup: job.dedup };
    }
    if (job?.status === 'failed') {
      return { status: 'failed', error: job.last_error ?? 'Download failed', dedup: job.dedup };
    }
    // 冷却延后且冷却结束晚于 deadline:本次调用不可能等到结果。
    // 只认 dedup==='failed' 且 dedup store 确认仍在冷却;pending 的长任务/
    // processing 延后仍应继续等到 deadline,走 202 语义。
    if (inFailedCooldown(job, chatId, url, deadline)) {
      console.log(
        `[queue] job #${jobId} in failed cooldown until +${job.next_run_at - Date.now()}ms, ` +
          `past wait deadline; returning 409 candidate`
      );
      return { status: 'failed', error: job.last_error ?? 'Download failed', dedup: 'failed' };
    }
    await delay(500);
  }

  // 终局检查:deadline 到期那一刻可能恰好有一次执行在途(它稍后才会失败并转入
  // 冷却),直接读到的还是 processing。给最多 settle 收敛窗口,让这次执行
  // 落地,再判断真实终态;否则会把「马上要报的失败」谎报成 202「还在跑」。
  //
  // 代价(必须知情):所有走到 deadline 的 202 路径都会多等 settle 才返回,
  // 默认 3000ms 相对 8 分钟的等待窗口可忽略;但若把 timeoutMs 配得很小
  // (测试/脚本),响应时间会额外多出 settle。设为 0 即关闭该窗口。
  // 另:若任务在这段窗口内彻底失败,原本的 202 会变成 400 —— 这是把
  // 「已知失败」如实报出的取舍,不是回归。
  const settleMs = envNonNegativeInt('QUEUE_SETTLE_MS', 3000);
  const settleUntil = Date.now() + settleMs;
  let last = getJob(jobId);
  while (true) {
    if (last?.status === 'done') {
      return { status: 'done', dedup: last.dedup };
    }
    if (last?.status === 'failed') {
      return { status: 'failed', error: last.last_error ?? 'Download failed', dedup: last.dedup };
    }
    // 已确认处于失败冷却、且冷却结束晚于本次等待上限:本次调用拿不到结果,
    // 如实返回 failed 交给路由映射成 409(带 last_error 里的真实原因)。
    // next_run_at 早于 deadline(或 dedup store 已不在冷却)说明马上会重试,
    // 继续按 202 处理。
    if (inFailedCooldown(last, chatId, url, deadline)) {
      console.log(
        `[queue] job #${jobId} ended wait window in failed cooldown until +${last.next_run_at - Date.now()}ms; returning 409 candidate`
      );
      return { status: 'failed', error: last.last_error ?? 'Download failed', dedup: 'failed' };
    }
    if (Date.now() >= settleUntil) break;
    await delay(250);
    last = getJob(jobId);
  }
  return { status: 'queued' };
}
