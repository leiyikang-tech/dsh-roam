# 安装命令怎么执行（逐条可复制）

> 一句话：**有 `dsh` 命令就直接装；没有就用 `npx`；桌面版只能选本地文件。**
> 每条命令都实测过，输出贴在对应小节里。

## 最新版本：`0.1.111`（2026-12-29 发布）

```
https://github.com/leiyikang-tech/dsh-roam/releases/download/v0.1.111/local-dsh-roam-0.1.111.tgz
```

SHA256：`4351E5A76BAF8E2A1AC13EFCD95BF530CAC41AEDB285694FAF5BFCB8B1300E1D`

最近几版在修什么（按时间倒序）：

| 版本 | 改了什么 |
|---|---|
| **0.1.111** | 认领带租约：300 秒没动静就自动退回待办（崩掉的认领不会卡死任务）；本地认领补 `claimedAt`；列表会提示「待认领 N 条」 |
| 0.1.17 | 内核改为事件优先（watch 软链/包目录/reload.request），装上就切，不再靠 2 秒轮询 |
| 0.1.16 | 诊断直接报版本漂移（装的是 X、跑的是 Y）；内核能识别包目录被换 |
| 0.1.15 | 离线补推（断网建的任务恢复后自己上板）、乐观锁冲突（`expectedVersion` 返回 409）、`roam_task_list` 读共享板 |
| 0.1.14 | 插件写操作改成 remote-first（与看板同一份事实）、任务认领（`roam_task_claim`）、`remote.json` 免重启开关 |
| 0.1.13 | 任务板页面 `GET /board`（七列看板，一个 URL 就能演示）+ REST 建任务/推进 |
| 0.1.10 | 工具输出全面中文化 |

公网实测（干净 `DSH_HOME`，2026-12-29 16:17）：

```
curl -sIL <上面的地址>            → 302 → 200，34598 字节
sha256 远端 = 7959C2FA…F620A      → 与本地一致 ✓

npx -y @deepseek-ai/dsh@latest plugin --profile demo15 add <上面的地址>
→ + @local/dsh-roam https://github.com/.../local-dsh-roam-0.1.111.tgz
→ Done in 1.9s
→ plugin list: └── @local/dsh-roam@0.1.111
→ 装出来的目录含 index.js / kernel / boot / impl / client.js / locale ✓
```

## 0. 先确认环境（10 秒）

```powershell
node --version          # 需要 >= 22.12（实测 v24.21.0）
npm --version
dsh --version           # 有则显示版本；没有就报"不是内部或外部命令"，走 B 路
```

## A 路：已有 `dsh` 命令（最省事）

```powershell
# 从 Release URL 装（其他机器推荐）
dsh plugin --profile default add https://github.com/leiyikang-tech/dsh-roam/releases/download/v0.1.111/local-dsh-roam-0.1.111.tgz

# 或从本机文件装
dsh plugin --profile default add .\local-dsh-roam-0.1.111.tgz

# 装完确认
dsh plugin --profile default list
```

`<profile名>` 不知道写什么就用 `default`；桌面版用户是 `desktop`。

## B 路：没有 `dsh` 命令，用 npx（不用先全局安装）

```powershell
npx -y @deepseek-ai/dsh@latest plugin --profile default add https://github.com/leiyikang-tech/dsh-roam/releases/download/v0.1.111/local-dsh-roam-0.1.111.tgz
```

核验：

```powershell
npx -y @deepseek-ai/dsh@latest plugin --profile default list
# └── @local/dsh-roam@0.1.111
```

**坑（踩过两个）**：
- 不要写 `npx ... -- plugin ...`：那个 `--` 会让子命令丢掉 `--profile`，报 `--profile <name> is required`。
- 本地路径用正斜杠 `C:/...`，反斜杠会被 npm 当成配置项，报 `Unknown cli config`。

## C 路：桌面版（DSH Desktop，就是当前这台）

桌面版插件管理器只认**本机文件**，不认 URL：

```powershell
# 1) 下到本机
curl.exe -L -o .\local-dsh-roam-0.1.111.tgz https://github.com/leiyikang-tech/dsh-roam/releases/download/v0.1.111/local-dsh-roam-0.1.111.tgz

# 2) 核对哈希（应为 7959C2FA…F620A）
Get-FileHash .\local-dsh-roam-0.1.111.tgz -Algorithm SHA256
```

3) 插件管理器 → **从本地 .tgz 安装** → 选这个文件 → **重启 Harness 一次**（代际安装的平台语义，绕不过）。

## D 路：用仓库脚本（下载+校验+安装+核验，一条命令）

```powershell
.\tools\install-plugin.ps1 `
  -Source https://github.com/leiyikang-tech/dsh-roam/releases/download/v0.1.111/local-dsh-roam-0.1.111.tgz `
  -Sha256 4351E5A76BAF8E2A1AC13EFCD95BF530CAC41AEDB285694FAF5BFCB8B1300E1D `
  -Profile default
```

桌面版用 `-Desktop`（只下载+校验并打印文件路径，不调 CLI）：

```powershell
.\tools\install-plugin.ps1 -Source https://github.com/leiyikang-tech/dsh-roam/releases/download/v0.1.111/local-dsh-roam-0.1.111.tgz -Desktop
```

## 装完自检（三步，缺一不可）

```
1) roam_diagnostics
   → 工具：9 个 ｜ 引导层：0.1.111 ｜ 实现：0.1.111（热更新生效中）
   → 若显示 8 个工具，说明装的是 0.1.13 以前的包

2) 任务板页面（控制面在跑时）
   http://127.0.0.1:7788/board

3) 想接共享板（可选，不用重启）
   $dir = Join-Path $env:DSH_HOME "roam-ledger"
   @{ url = "http://<控制面地址>:7788"; token = "<你的令牌>" } |
     ConvertTo-Json | Set-Content (Join-Path $dir "remote.json") -Encoding utf8
   然后再看 roam_diagnostics："任务板：共享（对端 …）"
```

## 重新发版（我这边用的命令）

```powershell
node tools/version-gate.mjs --set 0.1.111
npm test
cd plugins/dsh-roam; npm pack --pack-destination ..\..\dist; cd ..\..
node tools/publish-release.mjs --tag v0.1.111 --asset dist/local-dsh-roam-0.1.111.tgz
```

（用仓库已有的 git 凭证调 GitHub REST API，不需要 `gh auth login`；重复执行幂等）

## 常见报错对照

| 报错 | 原因 | 处理 |
|---|---|---|
| `dsh: 无法将"dsh"项识别为...` | 没装 CLI | 走 B 路用 `npx` |
| `--profile <name> is required` | 用了 `npx ... --` | 去掉 `--` |
| `Unknown cli config "..."` | 路径是反斜杠 | 改成正斜杠 |
| `refusing to ...` / `EPERM` | profile 被占（宿主在跑） | 关掉该 profile 的宿主，或换 profile |
| `incompatible with dsh X` | DSH 版本不在 `>=0.2.2-0 <2.0.0-0` | 升级 DSH |
| `The archive must declare a named, versioned workbench` | 装的是旧包（< 0.1.3） | 用 0.1.111 |
| 装完工具还是 8 个 | 装的是 0.1.13 以前的包 | 看 `plugin list` 的版本号 |
| `roam_diagnostics` 里"任务板：仅本机" | 没配 `remote.json` 或 `ROAM_API_URL` | 见上面自检第 3 步 |
