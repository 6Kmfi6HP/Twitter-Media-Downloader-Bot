import {
  claimNext,
  completeJob,
  rescheduleForRetry,
  failPermanently,
  countUnfinishedInGroup,
  claimGroupFinalization,
  backoffBaseMs,
  leaseMs,
  renewLease,
  deferJob,
  type JobRow,
  type GroupFinalizationClaim,
} from './store';
import { processDirectDownload } from '../telegram/handler';
import { deleteMessage, sendMessage } from '../telegram/messages';
import { failedCooldownMs } from '../dedup/store';
import { envInt } from '../utils';

// 进程内单例守卫(Symbol.for 跨 bundle 共享):Next 多 bundle 各持模块副本,
// 极端情况下可能起多个循环。可接受:claimNext 用事务原子领取,多循环
// 只是更快消费,最坏并发 = 循环数 × QUEUE_CONCURRENCY。默认串行部署下
// 由 /api/webhook 与 /api/download 的路由入口幂等启动 + 入队后兜底启动。
const WORKER_FLAG = Symbol.for('tmdb.queueWorker');

let pollTimer: NodeJS.Timeout | null = null;
let inFlight = 0;

/**
 * 组收尾:同一次 update 的最后一个任务完结时,清掉「正在处理」提示消息;
 * 若组内有失败任务,发一次错误提示。
 *
 * 收尾权由 store.claimGroupFinalization 的唯一主键夺取:跨连接/多进程
 * 或同一 job 被租约接管后重复执行时,只有一个赢家,错误提示只发一次。
 * 代价是「至多一次」:赢家在 claim 成功后、发消息前崩溃会残留提示消息。
 *
 * claim 可能因 BEGIN IMMEDIATE 锁等待超时抛 SQLITE_BUSY,必须在本函数内
 * 挡住:若异常冒泡到 runJob/failJob,已 done 的 job 会被重新 failJob 入队,
 * 造成重复下载(比重复提示严重得多)。
 */
async function finalizeGroupIfDone(job: JobRow): Promise<void> {
  const groupId = job.group_id;
  if (!groupId) return;

  let claim: GroupFinalizationClaim;
  try {
    // 事务外快速预检:组内明显还有在途任务时不必抢写锁(正确性仍由事务内二次检查保证)。
    if (countUnfinishedInGroup(groupId) > 0) return;
    claim = claimGroupFinalization(groupId, {
      chatId: job.chat_id,
      processingMsgId: job.processing_msg_id,
    });
  } catch (err) {
    console.warn(`[queue] group finalization claim failed for ${groupId}:`, err);
    return;
  }
  if (!claim.claimed) return;

  if (claim.processingMsgId !== null) {
    await deleteMessage(claim.chatId, claim.processingMsgId).catch((err) => {
      console.warn('[queue] failed to delete processing message:', err);
    });
  }
  if (claim.hasFailure) {
    await sendMessage(claim.chatId, '处理媒体内容时出错,请稍后重试。').catch((err) => {
      console.warn('[queue] failed to send group error message:', err);
    });
  }
}

async function runJob(job: JobRow): Promise<void> {
  const startedAt = Date.now();
  // 心跳续租:大视频的下载+上传可能超过默认租约。执行期间持续续租保持
  // 所有权,避免被「租约过期即可重新领取」的回收逻辑重复执行。
  // 注意 renewLease 带 fencing token:租约一旦被接管,这里的续租会返回
  // false,旧执行者随即放弃后续写终态(见下面的 wrote 判断)。
  let lostLease = false;
  const heartbeat = setInterval(() => {
    try {
      if (!renewLease(job)) lostLease = true;
    } catch (err) {
      console.warn(`[queue] job #${job.id} lease renewal failed:`, err);
    }
  }, Math.max(100, Math.floor(leaseMs() / 3)));
  heartbeat.unref?.();

  try {
    const result = await processDirectDownload(job.chat_id, job.url);
    if (result.success) {
      // dedup=processing 表示同一推文正由另一个任务下载,本次没有发送任何内容。
      // 标完成会让用户永远拿不到媒体,因此回队等待(不消耗尝试次数):
      // owner 完成后重试命中 dedup done,owner 失败则走正常失败/重试。
      if (result.dedup === 'processing') {
        const now = Date.now();
        deferJob(job, now + backoffBaseMs(), 'processing', now, null);
        console.log(`[queue] job #${job.id} deferred (duplicate download in progress): ${job.url}`);
        return;
      }
      const wrote = completeJob(job, result.dedup ?? null);
      if (!wrote || lostLease) {
        // 租约已被接管:媒体可能已发送,但终态由新 owner 负责,这里不再
        // 触发组收尾,避免与新 owner 重复删消息/发提示。
        console.warn(`[queue] job #${job.id} finished after losing lease; result discarded: ${job.url}`);
        return;
      }
      console.log(`[queue] job #${job.id} done in ${Date.now() - startedAt}ms: ${job.url}`);
      await finalizeGroupIfDone(job);
      return;
    }
    // dedup='failed' 表示同会话同推文刚真实失败、当前处于失败冷却期:
    // 本次调用只拿到一个拒绝信号,没有执行任何工作。若把它当作真实失败,
    // attempts 会被冷却空转吃掉(max_attempts 默认 3 时只剩 1 次真实重试;
    // 退避基数小于冷却时长时甚至 0 次)。改为推迟到冷却结束并退还本次
    // 领取计数,冷却后必然越过 `now < updated_at + cooldown` 真正重试。
    if (result.dedup === 'failed') {
      // 把冷却里记录的真实原因(例如 NOT_FOUND)写到 job 上:调用方返回 409
      // 时需要带上它,否则 409 只会是空错误。
      const now = Date.now();
      deferJob(job, now + failedCooldownMs(), 'failed', now, result.error ?? null);
      console.log(`[queue] job #${job.id} deferred (dedup cooldown): ${job.url}`);
      // 不调用 finalizeGroupIfDone:任务未完结,保留「正在处理」提示。
      return;
    }
    await failJob(job, result.error ?? 'unknown error', result.dedup ?? null);
  } catch (err) {
    await failJob(job, err instanceof Error ? err.message : String(err), null);
  } finally {
    clearInterval(heartbeat);
  }
}

const PERMANENT_ERRORS = new Set([
  'PRIVATE_TWEET',
  'NOT_FOUND',
  'Invalid tweet URL',
  'No media or text content found in tweet',
]);

async function failJob(job: JobRow, error: string, dedup: string | null): Promise<void> {
  const now = Date.now();
  // 这里只处理「真实执行失败」;dedup 冷却拒绝走上面的 deferJob 分支,
  // 不消耗 attempts。因此 attempts 即真实失败次数,退避 = 失败次数 × base,
  // 不再需要与 DEDUP_FAILED_COOLDOWN_MS 隐式对齐。
  if (!PERMANENT_ERRORS.has(error) && job.attempts < job.max_attempts) {
    const nextRunAt = now + job.attempts * backoffBaseMs();
    rescheduleForRetry(job, error, nextRunAt, now);
    console.warn(
      `[queue] job #${job.id} failed on execution ${job.attempts}/${job.max_attempts}, retry at +${nextRunAt - now}ms: ${error}`
    );
    return;
  }
  if (!failPermanently(job, error, dedup, now)) {
    console.warn(`[queue] job #${job.id} lost lease; failure not recorded`);
    return;
  }
  console.error(`[queue] job #${job.id} gave up after ${job.attempts} real execution(s): ${error}`);
  await finalizeGroupIfDone(job);
}

/**
 * 处理一轮:在并发上限内尽量领取任务并执行,await 本轮全部结束后返回
 * 启动的任务数。轮询定时器走 void 调用;测试 await 它即可确定性等到终态。
 */
export async function tickOnce(now: number = Date.now()): Promise<number> {
  const concurrency = envInt('QUEUE_CONCURRENCY', 1);
  const running: Promise<void>[] = [];
  while (inFlight < concurrency) {
    const job = claimNext(now);
    if (!job) break;
    inFlight += 1;
    running.push(
      runJob(job).finally(() => {
        inFlight -= 1;
      })
    );
  }
  await Promise.all(running);
  return running.length;
}

/**
 * 启动队列 worker:轮询领取下载任务。幂等,重复调用返回 false。
 *
 * 启动点:两个 API 路由(/api/webhook 的 POST/GET 与 /api/download 的 POST)
 * 在入口幂等调用,加上入队成功后的兜底调用,以及测试显式调用。
 * 为什么不放 instrumentation:root instrumentation 会同时打进 edge bundle,
 * 而 better-sqlite3 原生模块无法被 edge 编译。
 *
 * 残余限制:进程重启后,如果始终没有任何请求到达上述路由(例如只访问首页),
 * 遗留的 pending 任务不会被消费。彻底解决需要自定义 server 或外部 worker。
 */
export function startWorker(): boolean {
  const g = globalThis as Record<PropertyKey, unknown>;
  if (g[WORKER_FLAG]) return false;
  g[WORKER_FLAG] = true;

  pollTimer = setInterval(() => {
    void tickOnce().catch((err) => {
      console.error('[queue] worker tick failed:', err);
    });
  }, envInt('QUEUE_POLL_MS', 500));
  pollTimer.unref();
  console.log(`[queue] worker started (concurrency=${envInt('QUEUE_CONCURRENCY', 1)})`);
  return true;
}

/** 测试用:停掉轮询循环并清除进程级守卫(不等在途任务)。 */
export function stopWorkerForTests(): void {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  delete (globalThis as Record<PropertyKey, unknown>)[WORKER_FLAG];
  inFlight = 0;
}
