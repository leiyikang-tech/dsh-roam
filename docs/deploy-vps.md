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

## 二点五、公司 IDaaS 的真实形状（照 DSH 桌面端的登录插件抄的）

公司这套是**钉钉 SSO 背后的 IDaaS**（`https://oauth2.jasolar.com`），DSH 桌面端自带一个
`dsh-idass-login` 插件在用它。要点是——它**不是标准 OIDC**，照标准写会登录必失败：

| 项目 | 公司这套的实际行为 | 我们怎么适配 |
|---|---|---|
| scope | 只支持 `openid`，传别的直接拒 | `ROAM_OIDC_SCOPES` 留空 → **不传 scope** |
| client 类型 | 公共客户端 + PKCE（S256），不要 secret | `ROAM_OIDC_CLIENT_SECRET` 留空 |
| token 响应 | 只给 `access_token`（JWT），**没有 id_token** | 两个都认，验签规则一样 |
| `sub` | 工号（如 `JA093188`） | 直接当 principal |
| `aud` | 可能不带 | `ROAM_OIDC_REQUIRE_AUD=0`（带了才校验） |
| userinfo | 有，`/userinfo`，是当前事实 | `ROAM_OIDC_USERINFO=1`，以它为准 |
| 发现文档 | 有 `/.well-known/openid-configuration`，含 jwks_uri | 走标准发现 + JWKS 验签 |

### 代码依据（一行行对过）

| 事实 | 出处 |
|---|---|
| 公司登录插件由企业补丁层插入 | `resources/ja-enterprise.patch.yml:8-10` → `file:///__DSH_RES_DIR__/dsh-idass-login/lib/index.js` |
| authorize 参数：`response_type=code & client_id & redirect_uri & state & code_challenge & code_challenge_method=S256`，**不带 scope** | `dsh-idass-login/lib/index.js:261-267` |
| token 交换：`grant_type=authorization_code & code & redirect_uri & client_id & code_verifier`，**不带 client_secret** | 同上 `:314-320` |
| token 响应只认 `access_token`（没有 id_token） | 同上 `:335` |
| 只**解码** claims，不验签；`sub` 当工号 | 同上 `:74-83`、`:338` |
| 不调 userinfo / jwks / introspect | 同文件里没有这几个词 |
| TLS 校验被关掉 | 同上 `:95` `rejectUnauthorized: false` |
| IdP 真的提供 JWKS 与发现文档 | `GET https://oauth2.jasolar.com/.well-known/openid-configuration`（jwks_uri=/oauth2/jwks，scopes_supported=["openid"]，userinfo_endpoint=/userinfo） |

我们把参数形状**逐项对齐**了，所以对着公司 IdP 的线上协议不会因为"多传了一个 scope/nonce"被拒。

**我们比 DSH 那边多一道**：DSH 的插件只把 access_token 的 payload **解码**出来看 `sub`，
不验签（`lib/index.js` 里的 `decodeJwtClaims`）；我们走 JWKS 做 RS256 验签，签名不对一律 401。
「采用同样的机制」是同一套授权流程和同一个 client，不是同一套信任假设。

一个容易踩的点：DSH 插件里 `rejectUnauthorized: false`（跳过 TLS 证书校验）。
我们**不跳过**——如果公司网关是自签证书，请用 `NODE_EXTRA_CA_CERTS=/path/ca.pem` 把根证书加进来，
不要关校验。

配置样例（`deploy/.env` 里已经按这个填好了）：

```ini
ROAM_OIDC_ISSUER=https://oauth2.jasolar.com
ROAM_OIDC_CLIENT_ID=ef6ad559-2675-4036-a5f2-4765dd8d07c2
ROAM_OIDC_SCOPES=
ROAM_OIDC_REQUIRE_AUD=0
ROAM_OIDC_USERINFO=1
ROAM_OIDC_DEFAULT_TENANT=tenant-default
```

在 IdP 侧要登记的 Redirect URI：`https://<你的域名>/auth/callback`。
如果这个 client 是共用的（DSH 桌面端在用它回调 `http://127.0.0.1:18080/callback`），
需要 IT 把新地址加进白名单，别新建一个 client——那样工号体系可能对不上。

---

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
