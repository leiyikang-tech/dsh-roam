# npm 发布手册（@dsh-roam/comm）

> 前提：我没有你的 npm 账号，也无法自己去注册/登录。npm 的 token 必须在**已登录的浏览器会话**里
> 生成（要过邮箱验证 + 2FA），这一步只能你做。做完把 token 交给本机，我就能执行发布。

## 0. 先解决 scope 归属（必做，否则发布必失败）

包名是 `@dsh-roam/comm`，`@dsh-roam` 这个 scope **必须归你所有**。三选一：

| 方案 | 操作 | 结果 |
|---|---|---|
| A（推荐） | npmjs.com → Organizations → Create organization → 名称 `dsh-roam`（公开包免费） | 可发 `@dsh-roam/comm` |
| B | 改成个人 scope `@leiyikang-tech/comm` | 不用建组织，但包名带个人名 |
| C | 改成非 scope 包名 `dsh-roam-comm` | 最简单，无 scope 限制 |

## 1. 生成 token（网页，推荐 Granular）

1. 打开 https://www.npmjs.com/settings/~/tokens
2. **Generate New Token → Granular Access Token**
3. 填写：
   - Name：`dsh-roam-ci`
   - Expiration：90 天
   - Permissions：**Read and write**
   - Packages and scopes：选 `@dsh-roam`（或 All packages）
   - **勾选 "Bypass 2FA"**（否则每次发布都要输 6 位动态码）
4. 生成后**只显示一次**，立刻复制。

> 若坚持用 `npm login` 交互登录：`npm login --registry=https://registry.npmjs.org`，
> 输入用户名/密码/邮箱 OTP；适合本机长期使用，不适合 CI。

## 2. 把 token 交给本机（不要贴进聊天）

写进用户级 `.npmrc`：

```powershell
# 注意：你现有的 .npmrc 指向 npmmirror（镜像站不能发布），下面这行指向官方源
Add-Content "$env:USERPROFILE\.npmrc" "//registry.npmjs.org/:_authToken=npm_你的token"
```

或写入独立文件（我在命令里用 `--userconfig` 指过去，不污染全局）：

```powershell
Set-Content D:\work\.npmrc "//registry.npmjs.org/:_authToken=npm_你的token"
```

验证（不打印 token 本体）：

```powershell
npm whoami --registry=https://registry.npmjs.org --userconfig=D:\work\.npmrc
```

## 3. 发布（我来执行）

```powershell
cd D:\work\dsh-roam\packages\comm
npm publish --access public --registry=https://registry.npmjs.org --userconfig=D:\work\.npmrc
```

`prepack` 会自动 `tsc` 出 `dist`；包内容 18 个文件、16.5 kB（`dist` + `src` + README + LICENSE）。

发布后核对：

```powershell
npm view @dsh-roam/comm version dist.tarball --registry=https://registry.npmjs.org
npm i @dsh-roam/comm --registry=https://registry.npmjs.org   # 在空目录里装一次
node -e "import('@dsh-roam/comm').then(m=>console.log(Object.keys(m).length))"
```

## 4. 之后每次发版

```powershell
cd D:\work\dsh-roam\packages\comm
npm version patch          # 或 minor / major
git push --follow-tags
npm publish --access public --registry=https://registry.npmjs.org --userconfig=D:\work\.npmrc
```

## 5. 可选：CI 自动发布（GitHub Actions）

在仓库 Settings → Secrets 加 `NPM_TOKEN`，workflow 用：

```yaml
- run: npm publish --access public --provenance
  env:
    NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}
```

`--provenance` 会把构建来源写进包，供应链可查（需要仓库公开）。

## 6. 发布到 dsh market

npm 上有包之后，market（`dshmarket` 插件读 `awesome-dsh-plugin.com` 注册表）才可能收录：

1. `package.json` 有 `dsh.bundle.patch` + `keywords: ["dsh","dsh-plugin"]`（comm 已有）；
2. 仓库公开可访问（已满足）；
3. 按 market 站点当前说明提交 —— **提交入口我还没核实**，需要你在 dsh market 页面确认一次。

## 7. 当前状态

| 项 | 状态 |
|---|---|
| GitHub 仓库 | ✅ https://github.com/leiyikang-tech/dsh-roam （`main` 已推送，匿名可访问） |
| 包可构建、可打包 | ✅ `npm pack` 16.5 kB / 18 文件 |
| scope `@dsh-roam` | ⬜ 需要你建 npm 组织（或改用方案 B/C） |
| npm token | ⬜ 需要你生成 |
| 发布执行 | ⬜ token 到位后我一条命令完成 |
| dsh market 收录 | ⬜ 需确认提交入口 |
