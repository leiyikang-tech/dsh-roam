# 分支与发版约定

> 2026-12-29 起：**仓库只有一个分支 `main`，它就是默认分支。**
> 之前 `main` 与 `master` 长期是同一个提交（`eb86f6c`），每次推送要推两遍，
> 容易在两边写出分叉。已收敛。

## 1. 现状

| 项 | 值 |
|---|---|
| 默认分支 | `main` |
| 远端分支数 | 1（`main`） |
| 本地分支 | `main`（跟踪 `origin/main`） |
| 已删除 | `master`（删前与 `main` 同一提交，内容零丢失） |
| Release | `v0.1.5` 资产仍可下载（删除分支不影响 Release） |

## 2. 推送

```powershell
git push origin main        # 一条，不再推第二遍
```

## 3. 发版（一步到位）

```powershell
# 1) 升版本（会同时改 3 个 package.json 与 5 处内部常量）
node tools/version-gate.mjs --set 0.1.10

# 2) 跑门禁与测试
npm run gate
$env:DATABASE_URL = "postgres://roam:roam@127.0.0.1:55432/roam"
node --experimental-strip-types --test --test-force-exit

# 3) 打包
cd plugins/dsh-roam; npm pack --pack-destination ..\..\dist; cd ..\..

# 4) 提交推送
git push origin main

# 5) 发 Release（用仓库已有 git 凭证，不需要 gh 登录）
node tools/publish-release.mjs --tag v0.1.10 --asset dist/local-dsh-roam-0.1.10.tgz
```

## 4. 如果以后要再改默认分支

GitHub 的 `PATCH /repos/{owner}/{repo}` 支持 `default_branch`，实测可行：

```powershell
$body = '{"default_branch":"main"}'
Invoke-RestMethod -Uri "https://api.github.com/repos/leiyikang-tech/dsh-roam" `
  -Method Patch -Headers $h -Body $body -ContentType 'application/json'
```

**顺序很重要**：先把默认分支切走，再删旧分支。反过来会撞上
`refusing to delete the current branch`（默认分支不能被删）。
