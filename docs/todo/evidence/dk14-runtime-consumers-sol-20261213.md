# DK-14 六项复审修复交接

开发分支为 `codex/desktop/dk14-runtime-consumers`。原候选为 `514fe5531a8e6436b9d1f2f16173a31a82b37e23`，集成基线为 `801a992e2b765df8af9c6682336b2aa304381992`。修复前核对了分支、父链、干净工作树，以及原构建的 Main、Host、preload、renderer 散列。原证据留在 `out/dk14/final/`，其中 `artifacts.sha256` 自身的 SHA-256 仍为 `fcd772e33fea812d0c2ee02ebfbbc7a003fabc02c71cc0a84639d7e149ab731c`。

| 项 | 旧版断言观察 | 修复与正向对照 |
| --- | --- | --- |
| 1 原生会话身份 | `514fe5531-native-connected.log` 和 `514fe5531-native-legacy.log` 中，两种状态都启动了 Orchard，并送入原生问答和新消息。单元测试也直接复现连接 ID 被模型名覆盖。 | `6ea064014` 共用持久化身份规则。回环原生续发保留问答。有连接 ID 时自动续发，旧记录缺身份时要求重选。两路都断言零外部投递。Orchard 对照独立重启并使用原业务会话及 CLI 线程。 |
| 2 工作台首发与交接 | `old-paper.log` 的普通首发被 instructions 拒绝。 `old-orchard.log` 和 `old-builtin.log` 各有一个 turn，正文各出现两次。 | `2aced1634` 按本次提交 ID 排除乐观回显及同 ID 重放，保留不同 ID 的同文历史、系统说明和转交摘要。冷重开等待历史投影汇合后才允许发送。Paper 首发成功，冷重开带真实历史的请求在 CLI 启动前被拒绝。普通工作台还断言 Claude 收到旧原生上下文及一次当前输入。原收据脚本断言同 ID 重发不会再次投递。 |
| 3 Mimi 与 Focus | `old-mimi.log` 显示可选 Orchard，Astra 的旧配置实写与发送结果见其 `probe.log`。 `514fe5531-focus-default.log` 中继承 Orchard 后返回 `invalid-model`，CLI 次数为零。 | `9b4b3b535` 在入口列表、Desktop 保存和继承路径应用 Mimi/Focus 的实际合同。仅工作台默认 Orchard 时，Focus 使用配置好的回环文本默认。直接保存不支持的 Mimi 或 Focus 设置被拒绝。既有显式不支持的值保留并提示重选。支持的 Claude 选择在 Mimi 实际回复，原 Focus 隐藏 Claude 场景继续覆盖零工具和冷启动。 |
| 4 冷启标签与能力 | `old-metadata.log` 在关闭菜单的重启路径记录原始 Orchard 键。Astra 的 `probe.log` 同时记录了错误出现的 Goal。 | `4494512cd` 读取已批准描述及模型展示信息。只缓存同批准代次的显示标签，能力由当前 Host 描述投影。冷开 Orchard 显示 `Orchard Workshop · Spark`，无 Goal，权限只有 plan/default，读取期间 CLI 记录完全相同。 |
| 5 规范设置键 | `514fe5531-settings.log` 的两个断言分别记录公开解析键不符及旧字面量仍进入 Core 解析结果。 | `4d8b00578` 让 Core、Coding 和 Desktop Rooms 一致读取 `claude-code`，保留合规动态 ID。复验时移除了额外的 Core 扩展导出，Core schema 和 Coding 目录各自执行同一 ID 规则。测试覆盖旧、新、并存、动态值和原始文件写回。运行命令仍是 `claude`；旧 binding 的 `kind: "claude"` 在原读取边界兼容。旧 CLI 历史、旧记录重放和 native/external 历史交接另跑相关分片。 |
| 6 信任等待 | Astra 的 `workbench-os.log`、`workbench-retry.log` 出现等待失效。开发树 `04-green-orchard-restart.log` 也在旧等待逻辑下留下尚未决策的启动工作区弹窗。 | `1c409fff2` 等待指定根目录的确认按钮或已持久信任，继续前断言 Host 读回 trusted 且该对话框已关闭。纯信任场景和原工作台全流程分别运行。当前输入次数由受控 CLI 对实际输入计数，避免日志预览截断影响判断。 |

## 复跑与日志

本树的 `out/dk14/sol/` 留存旧版失败、逐项验证和环境预检。最终命令、逐项退出码、产物散列与候选 SHA 在 `out/dk14/sol/final/`。本树的 `out/dk14/sol/verify` 记录了完整的分片目标，可从同一工作树复跑。

```sh
out/dk14/sol/verify build
out/dk14/sol/verify shards
out/dk14/sol/verify electron
```

构建阶段运行 `bun run typecheck` 和 `bun run --cwd packages/desktop build`。分片阶段包括架构预算、包边界、Coding 外部运行时、Host 目录与许可、运行时生命周期与恢复、Desktop 渲染、Mimi、Focus、设置和 CLI 历史，另运行 journal smoke、引擎边界与分片覆盖检查。电子场景可分别用仓内 `scripts/run-isolated-node-smoke.mjs` 启动 `packages/desktop/scripts/e2e-dk14-runtime-consumers.mjs` 和 `packages/desktop/scripts/e2e-focus-organize.mjs`。工作台附加场景为 `--case=native-connected`、`native-legacy`、`paper`、`orchard`、`builtin`、`orchard-restart`、`mimi`、`mimi-existing` 和 `trust`。Focus 参数为 `--external`、`--workbench-default` 和 `--unavailable-model`。

macOS 实测在隔离 HOME、mock keychain、回环端点和合成工作区中完成。 `out/dk14/sol/preflight.log` 记录了生产登录 PATH 和三个受控 CLI 的版本。Electron 包装器确认实际 CLI 路径并将网络限制在回环。由于 macOS 的系统沙箱与嵌套 Chromium 沙箱冲突，本轮保留系统网络沙箱，使用 `--no-sandbox --disable-background-networking`。默认 Chromium 沙箱、真实账号、真实 CLI、ACP、其他平台及远端 CI 仍待独立验证。

扩展 Coding 编排分片曾用树内 TMPDIR 运行。Git provenance 用例要求所谓 outside 样本在任何 Git 检出之外，树内目录直接运行时，Git 会找到开发树的上层元数据。旧失败见 `05-unit.log`，屏蔽开发工作树的 .git 指针后，合成 Git 仓库的 7 个 provenance 用例通过。另一个 Node 子进程夹具遇到仓库 ESM 作用域，专用临时目录指定 CommonJS 后复测通过，三个需要真实供应商的用例按原条件跳过。实际 CLI 命令和历史边界的目标分片单独照常运行。

## 独立跟踪

- Astra 报告同项目多会话改变 `Related CodeShell Sessions` 后，同 ID 冷重试返回 `-32603`。现有单会话同 ID 收据仍可恢复。多会话说明和验收摘要的持久化语义需要独立验收。
- Astra 报告个别首发会同时出现会话记录恢复提示。归属尚未确定。本批只在外部交接入口等待可用历史，不修改恢复提示或 journal 所有权。
