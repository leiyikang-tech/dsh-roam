#!/bin/sh
# 容器入口：先跑数据库迁移，再起服务。
#
# 为什么不在应用里自动建表：迁移是"一次、显式、可审计"的动作；
# 塞进进程启动会变成"每个副本都试一次"，多副本时容易互相打架。
set -eu

if [ "${ROAM_STORE:-memory}" = "pg" ]; then
  echo "→ 数据库迁移：${DATABASE_URL%%@*}@…"
  node db/migrate.mjs
  echo "→ 迁移完成"
else
  echo "→ ROAM_STORE≠pg，跳过迁移（内存库）"
fi

exec "$@"
