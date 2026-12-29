# 安装命令怎么执行（逐条可复制）

> 一句话：**有 `dsh` 命令就直接装；没有就用 `npx`；桌面版只能选本地文件。**
> 三条路都实测过，输出贴在每节末尾。

## 正式下载地址（GitHub Release，已上线）

**当前最新版本：`0.1.10`**（2026-12-29 发布）

- 0.1.6：修 `roam_a2a_delegate` 失败分支返回嵌套信封 → 每次失败都报 "oneOf matched 0"
- 0.1.7：修「改版本号就重复注册路由」→ 每次发版都把 HTTP 面判死
- 0.1.8 / 0.1.10：**工具输出全面中文化**（卡片标题、结果摘要、错误信息）；修全局路由寄主的形状迁移

```
https://github.com/leiyikang-tech/dsh-roam/releases/download/v0.1.10/local-dsh-roam-0.1.10.tgz
```

公网实测（干净 `DSH_HOME`）：

```
curl -sL -o x.tgz <上面的地址>          → HTTP 200，28369 字节
sha256 = 9FEAF3615B327E82126F13DF4FEA474BC1F3160117F5C200950C18E1ECDA6D8B   ✓

npx -y @deepseek-ai/dsh@latest plugin --profile rel add <上面的地址>
→ + @local/dsh-roam https://github.com/.../local-dsh-roam-0.1.10.tgz
→ Done in 1.1s ｜ exit=0
→ plugin list: └── @local/dsh-roam@0.1.10
```

重新发版（示例：下一版假设是 0.1.10）：
`node tools/publish-release.mjs --tag v0.1.10 --asset dist/local-dsh-roam-0.1.10.tgz`
（用仓库已有的 git 凭证调 GitHub REST API，不需要 `gh auth login`；重复执行幂等）

## 0. 先确认环境（10 秒）

```powershell
node --version          # 需要 >= 22.12（实测 v24.21.0）
npm --version
dsh --version           # 有则显示版本；没有就报"不是内部或外部命令"，走下面 B 路
```

## A 路：已有 `dsh` 命令（最省事）

```powershell
# 从 URL 装（远端机器推荐）
dsh plugin --profile <profile名> add http://<文件服务器>/local-dsh-roam-0.1.10.tgz

# 从本地文件装
dsh plugin --profile <profile名> add .\local-dsh-roam-0.1.10.tgz

# 装完确认
dsh plugin --profile <profile名> list
```

`<profile名>` 不知道写什么就用 `default`；桌面版用户是 `desktop`。

## B 路：没有 `dsh` 命令，用 npx（不用先全局安装）

```powershell
npx -y @deepseek-ai/dsh@latest plugin --profile default add http://<文件服务器>/local-dsh-roam-0.1.10.tgz
```

实测输出：

```
dsh: initialized profile demo7 at C:\Users\...\profiles\demo7
+ @local/dsh-roam file:C:/Users/.../local-dsh-roam-0.1.10.tgz
Done in 489ms using pnpm v10.34.5
```

核验：

```powershell
npx -y @deepseek-ai/dsh@latest plugin --profile default list
# └── @local/dsh-roam@0.1.10
```

**坑（我踩了两个）**：
- 不要写 `npx ... -- plugin ...`：那个 `--` 会让子命令丢掉 `--profile`，报 `--profile <name> is required`。
- 路径用正斜杠 `C:/...` 或 `D:/...`，反斜杠会被 npm 当成配置项，报 `Unknown cli config`。

## C 路：桌面版（DSH Desktop）

桌面版插件管理器只认**本机文件**，不认 URL。两步：

```powershell
# 1) 下到本机（如果包在远端）
curl.exe -o .\local-dsh-roam-0.1.10.tgz http://<文件服务器>/local-dsh-roam-0.1.10.tgz
Get-FileHash .\local-dsh-roam-0.1.10.tgz -Algorithm SHA256   # 应为 2A3D41F0…
```

2) 插件管理器 → **从本地 .tgz 安装** → 选这个文件 → **重启 Harness 一次**（代际安装的平台语义，绕不过）。

## D 路：用我写的脚本（下载+校验+安装+核验，一条命令）

```powershell
.\tools\install-plugin.ps1 -Source http://<文件服务器>/local-dsh-roam-0.1.10.tgz `
    -Sha256 2A3D41F07031AB945E94E259416F0853A5A37CF2E555E74B850953797C713FDC `
    -Profile default
```

实测输出（干净 DSH_HOME）：

```
-> download http://172.28.14.18:7801/local-dsh-roam-0.1.10.tgz
-> sha256 2A3D41F07031AB945E94E259416F0853A5A37CF2E555E74B850953797C713FDC
-> sha256 verified
-> dsh not on PATH, using npx @deepseek-ai/dsh@latest
-> install into profile 'demo7'
+ @local/dsh-roam file:C:/Users/.../local-dsh-roam-0.1.10.tgz
-> installed:
   └── @local/dsh-roam@0.1.10
exit=0
```

桌面版用 `-Desktop`，它只下载+校验并打印文件路径，不调 CLI：

```powershell
.\tools\install-plugin.ps1 -Source http://<文件服务器>/local-dsh-roam-0.1.10.tgz -Desktop
```

## 装完自检

```
roam_diagnostics
→ bundle.bootstrap.bootstrap = "0.1.10"、tools = 8、live = true
```

## 常见报错对照

| 报错 | 原因 | 处理 |
|---|---|---|
| `dsh: 无法将"dsh"项识别为...` | 没装 CLI | 走 B 路用 `npx` |
| `--profile <name> is required` | 用了 `npx ... --` | 去掉 `--` |
| `Unknown cli config "..."` | 路径是反斜杠 | 改成正斜杠 |
| `refusing to ...` / `EPERM` | profile 被占（宿主在跑） | 关掉该 profile 的宿主，或换 profile |
| `incompatible with dsh X` | DSH 版本不在 `>=0.2.2-0 <2.0.0-0` | 升级 DSH，或换 0.2.2 以上版本 |
| `The archive must declare a named, versioned workbench` | 装的是旧包（< 0.1.3） | 用 0.1.10 |
