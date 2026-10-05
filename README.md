# Twitter Media Downloader Bot

Telegram 机器人:用户发送 Twitter/X 推文链接,自动下载媒体(图片/视频)并发送到会话。大媒体经 mtcute 走 MTProto 上传,突破 Bot API 50MB 限制(最高 2GB)。

## 两个入口,一个队列

所有下载任务都进同一个 SQLite 作业队列(`lib/queue`),由进程内 worker 串行消费:

| 入口 | 用途 | 响应模式 |
|---|---|---|
| `POST /api/webhook` | Telegram 官方回调入口。用户在 Telegram 里发消息,Telegram 服务器推送 update 过来 | 入队后立即 200,异步处理 |
| `POST /api/download` | **主动下载接口**。由外部调用方(脚本、定时任务、其他服务)直接发起,不依赖 Telegram 消息触发 | 同步等待终态(默认 8 分钟),超时返回 202 |

## POST /api/download — 主动下载发送推文

用途:绕过 Telegram 消息触发,由服务端/脚本主动指定「哪个会话 + 哪条推文」,完成下载并发送。

请求:

```json
POST /api/download
Content-Type: application/json

{ "chatId": 123456789, "url": "https://x.com/user/status/1234567890" }
```

- `chatId`(必填):目标 Telegram 会话 ID,媒体发送到这里
- `url`(必填):推文链接,必须包含 `twitter.com` 或 `x.com`

响应矩阵(与 `lib/__tests__/download-route.test.ts` 一致):

| 状态码 | 场景 | 响应体 |
|---|---|---|
| 200 | 下载发送成功 | `{ ok: true, message: "Download success." }` |
| 200 | 去重命中:近期已完成 | `{ ok: true, dedup: "done", message: "already processed recently" }` |
| 202 | 去重命中:同推文正在处理 | `{ ok: true, dedup: "processing" }` |
| 202 | 等待超时(默认 8 分钟)仍在跑,任务继续后台执行 | `{ ok: true, dedup: "processing", queued: true }` |
| 400 | 缺 `chatId`/`url`,或 URL 非 twitter/x 域 | `{ ok: false, error: "..." }` |
| 400 | 下载失败(非去重原因) | `{ ok: false, error: "..." }` |
| 409 | 去重命中:近期失败冷却中 | `{ ok: false, dedup: "failed", error: "..." }` |
| 500 | 内部错误 | `{ ok: false, error: "Internal server error" }` |

超时与去重参数见 `.env.example`(`QUEUE_WAIT_TIMEOUT_MS`、`DEDUP_*`)。

## 环境变量

见 `.env.example`,含 Telegram token、webhook 注册、MTProto、去重、队列全部配置项说明。

## 开发

```bash
npm install
npm run dev     # 本地开发,无需配置 webhook
npm test        # vitest
```
