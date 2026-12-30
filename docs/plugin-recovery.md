# 插件装不上 / 工具全消失时怎么恢复

> 触发场景：手工删除 `.generations/live` 里的旧代际后，安装新版本失败并**整包回滚**，
> profile 里的 roam 条目被清空，11 个工具全部 `unknown tool`。**账本数据不会丢**，丢的只是挂载。

## 一、为什么会这样（根因，不美化）

1. 桌面版把每个版本装进 `profiles/.generations/live/local+dsh-roam+<版本>+<哈希>/`
2. profile 的 `node_modules/@local/dsh-roam` 是一个 junction，指向**其中一个**代际
3. 运行中的宿主进程**已经把那一代加载进内存**，它记着自己的路径
4. 你手工删掉那一代的目录 → 进程下次挂载还要按老路径扫 `…/kernel` → `ENOENT`
5. 宿主把"某个 entry 激活失败"当作**整包安装失败** → 回滚，profile 条目被清空

所以：**代际目录不是缓存，是运行态的一部分。** 清理只能交给插件管理器。

## 二、恢复步骤（三步，数据不动）

1. **重启 DSH Desktop**：把内存里指向已删目录的模块清掉
2. 用插件管理器安装最新 tgz（`install_bundle`），确保 `application: applied`
3. 验证：
   ```
   node tools/plugin-doctor.mjs      # 看 locator / profile / 代际三处是否一致
   ```
   再问一句 `roam 诊断`，11 个工具、版本号对得上即可

账本（`<DSH_HOME>/roam-ledger/tasks.json`）与 `remote.json` 全程不动，不需要备份也能恢复。

## 三、先体检再动手：`tools/plugin-doctor.mjs`

```powershell
node tools/plugin-doctor.mjs          # 只体检：locator、profile 入口、代际清单、一致性
node tools/plugin-doctor.mjs --fix    # locator 指错了就改回最新可用代际
```

它检查四件事：

| 检查 | 说明 |
|---|---|
| locator.json | 指向的目录还在不在 |
| profile 入口 | `node_modules/@local/dsh-roam` 是否断链、解析到哪个版本 |
| 代际清单 | `local+dsh-roam+*` 各代是否完好 |
| 一致性 | locator 与最新代际是否对得上（故意固定某代际会提示，不算错） |

`--fix` 只改 locator，**不直接改 profile 入口**——那是插件管理器的职责，绕过它容易装出半截状态。

## 四、0.1.45 起的内核兜底

内核解析包目录时多了一层兜底：**当前目录不存在就退到 `.generations/live` 里最新的完好代际**，
并在日志里说明。这样"旧代际被删"不会再让整个插件挂掉，最多是版本提示与实际不一致（会写进诊断）。

边界（如实说）：

- 兜底只在**内核已经跑起来之后**生效
- 如果宿主在**激活阶段**就要 `import` 已经消失的路径，内核还没机会跑，仍然会失败——这一段属于平台行为，插件侧改不了
- 因此"别手删代际"依然是硬规矩，兜底只是减少损失
