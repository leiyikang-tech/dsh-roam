# DSH 版本适配矩阵（实测）

> 由 `node tools/dsh-matrix.mjs --write` 生成，别手改。每次改 `engines.dsh` 或宿主契约都要重跑。

插件：`@local/dsh-roam@0.1.2`，声明范围 `>=0.2.2-0 <2.0.0-0`

| DSH 版本 | 运行时自报 | 装 CLI | 装插件 | 组合配置 | 清单被识别 | 结论 |
|---|---|---|---|---|---|---|
| 0.2.2-rc.5 | 0.2.2-rc.5 | ✅ | ✅ | ✅ | ✅ | 可用 |
| 0.3.0-rc.5 | 0.3.0-rc.5 | ✅ | ✅ | ✅ | ✅ | 可用 |
| 0.4.0-rc.1 | 0.4.0-rc.1 | ✅ | ✅ | ✅ | ✅ | 可用 |

## 阴性对照

用一个 `engines.dsh` 写窄成 `>=1.2.41 <2.0.0-0` 的探针包去装 DSH 0.4.0-rc.1：**被拒**，说明这道门是真的会拦。

```
installation rejected: Plugin @local/dsh-roam-narrow@0.0.0 is incompatible with dsh 0.4.0-rc.1: requirements {"engines.dsh":">=1.2.41 <2.0.0-0"}. Running it may cause crashes or data loss. Update the plugin or install a plugin version compa
```

## 逐步证据

### 0.2.2-rc.5

- ✔ **安装 CLI**：复用已有安装
- ✔ **读取运行时版本**：0.2.2-rc.5
- ✔ **安装插件**：pnpm 安装完成
- ✔ **组合配置（dump-config）**：插件层已进入组合树
- ✔ **宿主认得这个清单**：schema 里有该包的条目

```
# == @local/dsh-roam
- id: dsh-roam
  name: '@local/dsh-roam'
```

### 0.3.0-rc.5

- ✔ **安装 CLI**：复用已有安装
- ✔ **读取运行时版本**：0.3.0-rc.5
- ✔ **安装插件**：pnpm 安装完成
- ✔ **组合配置（dump-config）**：插件层已进入组合树
- ✔ **宿主认得这个清单**：schema 里有该包的条目（退出码 1，仅无关警告）

```
# == @local/dsh-roam
- id: dsh-roam
  name: '@local/dsh-roam'
```

### 0.4.0-rc.1

- ✔ **安装 CLI**：复用已有安装
- ✔ **读取运行时版本**：0.4.0-rc.1
- ✔ **安装插件**：pnpm 安装完成
- ✔ **组合配置（dump-config）**：插件层已进入组合树
- ✔ **宿主认得这个清单**：schema 里有该包的条目（退出码 1，仅无关警告）

```
# == @local/dsh-roam
- id: dsh-roam
  name: '@local/dsh-roam'
```
