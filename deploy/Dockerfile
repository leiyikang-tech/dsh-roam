# 共享看板控制面镜像（自建 VPS 部署用）
#
# 为什么直接用 node 跑 .ts：这个仓库依赖 `node --experimental-strip-types`，
# 没有编译产物要拷贝；多一层构建只会多一处"线上和测试不是同一份代码"。
FROM node:24-slim AS runtime

ENV NODE_ENV=production \
    NODE_OPTIONS=--experimental-strip-types \
    PORT=7788

# tini 负责转发信号：容器里 node 收不到 SIGTERM 会硬杀，审计缓冲可能来不及落盘
RUN apt-get update \
 && apt-get install -y --no-install-recommends tini curl ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# 这是个 npm workspaces 仓库（packages/* + apps/* + tools/*）：
# 只拷根 package.json 再 npm install 会因为找不到工作区目录而失败，
# 所以整份代码一次拷进来。牺牲层缓存，换"构建不会莫名其妙挂"。
COPY tsconfig.json package.json ./
COPY packages ./packages
COPY apps ./apps
COPY db ./db
COPY tools ./tools
RUN npm install --omit=dev --no-audit --no-fund

# 非 root 运行：容器里 root 被打穿，等于整台机器交出去
RUN useradd --system --uid 10001 --create-home roam \
 && mkdir -p /var/lib/roam/audit \
 && chown -R roam:roam /app /var/lib/roam
USER roam

EXPOSE 7788

# 探针必须打到存储上（/healthz 会真的 list 一次），"进程活着"不等于"服务可用"
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -fsS http://127.0.0.1:7788/healthz || exit 1

COPY deploy/entrypoint.sh /usr/local/bin/roam-entrypoint
RUN chmod +x /usr/local/bin/roam-entrypoint

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/roam-entrypoint"]
CMD ["node", "apps/roam-api/src/index.ts"]
