# 一次安装（远端 / 新机器）

> 交付物只有一个文件：`local-dsh-roam-0.1.5.tgz`（约 25 KB，零依赖）。
> 目标是"一条命令装完"，不再出现"拷文件→找目录→装错版本"。

## 1. 交付物

| 项 | 值 |
|---|---|
| 文件 | `local-dsh-roam-0.1.5.tgz` |
| 包名 | `@local/dsh-roam` |
| 版本 | `0.1.5` |
| 大小 | 25 KB |
| 依赖 | 无（`dependencies` 为空） |
| SHA256 | `2A3D41F07031AB945E94E259416F0853A5A37CF2E555E74B850953797C713FDC` |
| 适配 | DSH `>=0.2.2-0 <2.0.0-0`（npm 线 0.2.2-rc.5 / 0.3.x / 0.4.x，桌面线 1.2.41） |

## 2. 一条命令装（远端机器）

**只要远端能拿到这个 URL**，就是一条命令：

```bash
dsh plugin --profile <profile名> add http://<文件服务器>/local-dsh-roam-0.1.5.tgz
```

实测（干净 `DSH_HOME`，DSH CLI 0.4.0-rc.1）：

```
dsh plugin --profile remote add http://172.28.14.18:7801/local-dsh-roam-0.1.5.tgz
→ + @local/dsh-roam http://172.28.14.18:7801/local-dsh-roam-0.1.5.tgz
→ Done in 295ms ｜ exit=0
```

URL 从哪来，三种都行：

| 方式 | 命令示例 | 说明 |
|---|---|---|
| 内网静态服务 | `http://10.x.x.x:7801/local-dsh-roam-0.1.5.tgz` | 临时用 `npx serve dist` 即可 |
| 对象存储 / 共享盘 | `https://.../local-dsh-roam-0.1.5.tgz` | 最稳，跨网可用 |
| 本仓库 Release | `https://github.com/leiyikang-tech/dsh-roam/releases/download/v0.1.5/local-dsh-roam-0.1.5.tgz` | **还没发布**：`gh` 未登录，需要 token 或你在网页上手动上传 |

## 3. 桌面版（DSH Desktop）

桌面版的"从本地 .tgz 安装"只认**本机文件路径**，不认 URL。所以要么先把文件落到本机，要么走第 2 节的 CLI 装到同一个 profile。

```powershell
# 落文件（任选其一）
curl.exe -o local-dsh-roam-0.1.5.tgz http://<文件服务器>/local-dsh-roam-0.1.5.tgz
# 然后在 插件管理器 → 从本地 .tgz 安装 → 选这个文件
```

装完状态是 `restart-required`（桌面版代际安装的平台语义），**这一步必须重启一次**。

## 4. 装完自检（不用问人，自己就能验）

```bash
# 1) 版本与工具面
dsh plugin list            # 期望看到 @local/dsh-roam 0.1.5

# 2) 会话里跑
roam_diagnostics           # 期望 bundle.bootstrap = 0.1.5、tools = 8
```

期望输出（本机实测）：

```json
{ "bundle": { "tools": 8, "bootstrap": { "bootstrap": "0.1.5", "implVersion": "0.1.5", "live": true } },
  "ledger": { "tasks": 3 }, "board": { "mode": "local" } }
```

## 5. 装完之后：改代码不再需要重装/重启

开发/联调阶段用工作树指针，改文件 2 秒生效：

```powershell
npm run plugin:dev     # 写 impl-dir.txt + boot-dir.txt
npm run plugin:prod    # 回到已安装版本
```

本机实测（同一次运行内，pid 不变）：

```
改前 bootstrap.hash = bede5f9e5c80b345
改后 bootstrap.hash = 0fbfc74df04dea89   ← 内核轮询到变化，重挂了实现
pid 76156 不变 ｜ tools 8 ｜ selfRequestStatus 200
```

## 6. 校验包完整性（可选但建议）

```powershell
Get-FileHash .\local-dsh-roam-0.1.5.tgz -Algorithm SHA256
# 期望 2A3D41F07031AB945E94E259416F0853A5A37CF2E555E74B850953797C713FDC
```

对不上就别装——包在传输中被改过或拿错了版本。
