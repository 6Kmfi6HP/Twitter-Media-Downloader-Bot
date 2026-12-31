# syntax=docker/dockerfile:1

# ----- deps -----
FROM node:20-bookworm-slim AS deps
WORKDIR /app

# better-sqlite3 在 slim 镜像里找不到 prebuilt,需要 fallback 到 node-gyp,
# 因此提前安装 python3 / 编译工具链。runner 镜像不继承这一层,不会变大。
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*

# 只先拷贝依赖清单,利于 Docker layer cache。
COPY package.json package-lock.json ./

# 安装全部依赖。
# grammY 会带 node-fetch,但项目运行时已通过 client.fetch 使用 native fetch。
RUN npm ci

# ----- builder -----
FROM node:20-bookworm-slim AS builder
WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY . .

# 构建 Next.js。
# next.config.js 已配置 encoding fallback，解决 node-fetch optional dependency warning。
RUN npm run build

# ----- runner -----
FROM node:20-bookworm-slim AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV HOSTNAME=0.0.0.0
ENV PORT=3000
ENV MTPROTO_SESSION_PATH=/tmp/twitter-media-dl-mtproto.sqlite

# 非 root 用户运行，降低容器风险。
RUN addgroup --system --gid 1001 nodejs \
    && adduser --system --uid 1001 nextjs

# standalone 模式自带精简版 server.js 与运行时依赖（Next 15.5.31 已正常打入 next/dist/server/next.js、
# @mtcute/node 与 better_sqlite3.node）。项目当前没有 public/ 目录，主动创建空目录。
RUN mkdir -p ./public
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static

USER nextjs

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/webhook').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server.js"]
