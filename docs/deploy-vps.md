# 部署到自建 VPS（接公司 OIDC）

目标形态：**一台 VPS + 一个域名 + 公司 IdP**。VPS 上只有 Caddy 对外开 80/443，控制面和 PG 都在内网。

```
浏览器 / DSH 插件
      │ HTTPS
      ▼
   Caddy（自动证书、反代）
      │ http://api:7788
      ▼
   控制面（Fastify + 审计链） ──► PostgreSQL
      │
      └── OIDC：授权码 + PKCE，验签走公司 JWKS
```

## 一、VPS 准备

- 1 vCPU / 2 GB 起步（控制面很轻，PG 吃内存）
- 域名 A 记录指到 VPS 公网 IP（Caddy 要能拿到证书，80/443 要通）
- 装 Docker + compose 插件
- 防火墙：只开 22 / 80 / 443。**7788 和 5432 不要对外**

```bash
sudo ufw allow 22,80,443/tcp && sudo ufw enable
```

## 二、公司 IdP 侧（找 IT/安全批）

建一个 OIDC 应用，通常叫 Client / App / Relying Party：

| 配置项 | 值 |
|---|---|
| 应用类型 | Web（confidential，有 client secret） |
| Redirect URI | `https://<你的域名>/auth/callback` |
| Post logout | `https://<你的域名>/board` |
| Scopes | `openid profile email` |
| 需要的 claim | `sub`、`name`、租户（如 `tenant` 或 `groups`）、角色（如 `roles`） |

拿到四样东西：`issuer`、`client_id`、`client_secret`、确认好的 claim 名字。

> 如果公司用的是 Azure AD / Entra ID：`ROAM_OIDC_ISSUER=https://login.microsoftonline.com/<tenant-id>/v2.0`，
> 租户 claim 用 `tid`，角色用 `roles`（需要在应用里配置 App Role 并勾选 "ID tokens"）。
>
> 如果用的是 Keycloak：`https://<host>/realms/<realm>`，角色 claim 常配成 `realm_access.roles` ——
> 这种嵌套结构目前不支持，需要在 IdP 侧加一个 mapper 把角色摊平到顶层 `roles`。

## 三、部署

```bash
git clone <本仓库> /opt/dsh-roam && cd /opt/dsh-roam
cp deploy/.env.example deploy/.env
$EDITOR deploy/.env          # 填域名、PG 密码、OIDC 四项、会话密钥
docker compose -f deploy/docker-compose.yml --env-file deploy/.env up -d --build
docker compose -f deploy/docker-compose.yml ps
```

看到 `api` 是 `healthy` 就对了。第一次启动会跑迁移（见 `db/migrate.mjs`）。

## 四、验证（照必测清单跑）

```bash
# 1) 服务活着且存储通（去 Caddy 后面看）
curl -fsS https://<你的域名>/healthz

# 2) 未登录访问看板 → 应 302 到 /auth/login
curl -sI https://<你的域名>/board | head -3

# 3) 没凭证调 API → 应 401
curl -s -o /dev/null -w '%{http_code}\n' https://<你的域名>/api/roam/v1/tasks

# 4) 用服务账号令牌调 API → 应 200
curl -s -o /dev/null -w '%{http_code}\n' \
  -H "authorization: Bearer <ROAM_TOKENS 里的令牌>" \
  https://<你的域名>/api/roam/v1/tasks?limit=1

# 5) 浏览器打开 https://<你的域名>/board → 跳公司登录 → 回来后能看到板子和自己的名字
```

再用仓库里的必测清单跑一遍（把 base 换成云端地址、令牌换成服务账号令牌）：

```bash
node tools/checklist-run.mjs --base https://<你的域名> \
  --token "Bearer <服务账号令牌>" --board-token "Bearer <服务账号令牌>"
```

OIDC 相关的几条（1.4 / 登录跳转 / 会话过期）目前是 MANUAL，按上面第 2、5 步人工确认。

## 五、日常运维

```bash
# 日志
docker compose -f deploy/docker-compose.yml logs -f --tail=200 api

# 升级（拉新代码重建，数据在 volume 里不丢）
git pull && docker compose -f deploy/docker-compose.yml up -d --build

# 备份（数据库 + 审计归档，两个都要）
docker compose -f deploy/docker-compose.yml exec -T postgres \
  pg_dump -U "$POSTGRES_USER" "$POSTGRES_DB" | gzip > backup-$(date +%F).sql.gz
docker run --rm -v dsh-roam_roam_audit:/data -v "$PWD":/out alpine \
  tar czf /out/audit-$(date +%F).tgz -C /data .
```

建议加一条 cron 每天备份到对象存储，保留 30 天。

## 六、上线前必须确认的四件事

1. **`ROAM_TOKENS` 里的默认令牌改掉**（`.env.example` 里是占位串，不改等于没有鉴权）
2. **`ROAM_SESSION_SECRET` 是随机 32 字节**，不要用示例值
3. **PG 只在内网**：`docker compose ps` 里 postgres 不应有 `0.0.0.0:5432->` 映射
4. **审计归档目录在 volume 上**（`roam_audit`），否则重建容器就丢审计

## 七、已知限制（说清楚，别以为都解决了）

| 限制 | 影响 | 现状 |
|---|---|---|
| 没有用户/权限管理界面 | 加人要去 IdP 加，角色靠 claim | 设计如此：身份归 IdP |
| 没有速率限制 | 恶意刷接口只能靠 Caddy/云防火墙 | 未做（清单 9.6） |
| CORS 未开 | 只支持同源调用（看板同源，插件走服务端，够用） | 未做（清单 9.1） |
| 租户映射是单值 | 一个人只能落一个租户 | 够用；多租户切换需扩展 claim |
| 嵌套角色 claim 不支持 | Keycloak 默认结构要加 mapper 摊平 | 见上文 |
| 没有多副本 | 单机部署；要 HA 得把 DB 换托管 + 会话改 Redis | 未做 |
