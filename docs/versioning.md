# 版本号规则

## 硬规则

1. **成熟之前永远是 `0.x.y`**，不出现 `0.1.0`。这是对外的诚实标记：这不是成熟应用。
2. **没有用户明确指示，只升补丁号**（`0.1.0 → 0.1.1`），不升 minor。
3. 升 minor（`0.1.x → 0.2.0`）必须用户点头；一次只升一个补丁号，不跳号。
4. 所有 `package.json` 与代码里的内部版本常量必须是**同一个号**。

## 怎么升

```powershell
node tools/version-gate.mjs              # 检查（不一致/出现 1.x 就失败）
node tools/version-gate.mjs --set 0.1.1  # 升一个补丁号（唯一允许的升法）
```

门禁会拦住：升 minor、跳号、出现 `1.x`、各包版本不一致、内部常量与 package.json 不一致。

内部版本常量共 4 处，跟着一起改：

| 文件 | 常量 |
|---|---|
| `plugins/dsh-roam/index.js` | `KERNEL_ENTRY` |
| `plugins/dsh-roam/kernel/k1.js` | `KERNEL_VERSION` |
| `plugins/dsh-roam/boot/v1.js` | `BOOTSTRAP_VERSION` |
| `plugins/dsh-roam/impl/v1.js` | `IMPL_VERSION` |

## 历史版本号的处理

之前用过 `0.1.0 / 0.1.0 / 0.1.0 / 0.1.0 / 0.1.0` 这些号，属于当时的误判（把结构性重构当成大版本）。
现在统一归到 `0.1.0`，文档里的历史记录不再引用那些号，改成描述改动本身；已发布的
`dist/local-dsh-roam-0.1.0.tgz`、`0.1.0.tgz`、`0.1.0.tgz` 属于历史产物，不再使用，下次打包统一为 `local-dsh-roam-0.1.0.tgz`。

## 什么时候才算 0.1.0

由用户判断，不由开发方判断。触发条件至少包括：核心链路在真实宿主上稳定运行、有自动化测试覆盖关键路径、
文档齐备、并且用户明确说"可以发 1.0"。
