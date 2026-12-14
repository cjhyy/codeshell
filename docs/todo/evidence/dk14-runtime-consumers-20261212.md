# DK-14 外部运行时消费方复审

基线为 `801a992e2b765df8af9c6682336b2aa304381992`。本地分支为 `codex/desktop/dk14-runtime-consumers`。设置键提交为 `72be3148b3fb726aa8f5cdaf241bdf21cf065a5b`。既有 CR-6 的目录审核、启动授权、工具合同与终态证据见 [上轮回执](cr6-dk14-20261211.md)。

| 生产入口 | 基线中的剩余行为 | DK-14 接线与复验 |
| --- | --- | --- |
| 普通工作台模型选择、设置 → 配置 → 新会话默认模型 | 两个入口读取同一个只投影内置身份的模型目录。静态模型表和标签在 Desktop 共用代码中 | 两个入口经 preload、Host 工作台读端口进入同一个 `ExternalRuntimeDirectory`。模型来源、显示名、静态模型和权限模式由描述和适配器证据投影。界面夹具用两个内置入口、两个同协议不同名的已批准条目及一条待批条目对照。缺图像证据的 row 无图标，缺 plan 的请求在启动前拒绝 |
| 工作台发送、Host 启动和恢复 | Desktop 启动和用量判断持有两家分支。合成条目此前只可走私有授权入口 | model key 明确携带本机运行时身份。Main 校验窗口和工作区，Host 再确认描述、批准代次和协议。启动、模型探测、用量分别用对应适配器策略。缺能力时走现有拒绝或降级合同 |
| 工具轮、无工具隐藏问答 | lifecycle 同时拼装工具说明、审批和冷回执。隐藏问答也收到通用工具说明和 Claude 权限提示工具 | lifecycle 接回 launch、continuation、approval、instructions 和 submission 模块。录制器仍由 Host 这一条生产链持有。受控 Claude 样本从普通输入区执行 `Read`，Focus 从原入口把摘要片段送入 tool-free 轮次，验证工具目录、完成回执和冷启动恢复 |
| 回执和历史重放 | 原有效的接纳摘要、终态与 journal 约束已经落地。Core fork 依赖旧 provider 字面量识别外部工具记录 | 冷回执查找复用同一份持久输入和输出证据。Core 从 transcript 的外部输入标记识别重叠工具轮，旧格式识别集中在旧记录读取边界 |
| CLI 房间读取与设置 | 旧 native IPC 为两家各注册三条通道。Mimi 可见性使用两个字段，Claude 房间目录授权读取旧键 | 房间各操作共用一组 IPC，参数保留来源身份和读接口参数。可见性使用 `pet.externalSessions.visible.<runtimeId>`，项目继承用 `capabilityOverrides.pet["externalSessions.visible.<runtimeId>"]`。Claude 房间授权从 `externalAgents["claude-code"]` 读取，旧设置键不映射 |
| 状态与协议 | 通用状态文本根据供应商字面量产生品牌标签 | 使用 Host 投影的显示名，没收到标签时显示中立文本。内置描述持有模型和启动细节，Coding 方言负责 Claude stream-json、Codex app-server 及其原生审批和终态。旧房间、额度、CLI 历史、协议夹具继续使用各自来源格式 |

## 复跑

从提交后的隔离工作树运行。依赖按 `CODESHELL.md` 用 Bun 安装。Electron 脚本使用隔离 HOME、受控 shell 和 PATH，两个 CLI 可执行文件由夹具写入。原生工作台样本的模型端点是本机回环 HTTP。

```sh
bun run typecheck
bun run --cwd packages/desktop build
node scripts/run-bun-test-shard.mjs --timeout 30000 tests/architecture-budgets.test.ts tests/package-boundaries.test.ts packages/core/src/session/session-manager.context-transfer.test.ts
node scripts/run-bun-test-shard.mjs --timeout 30000 packages/coding/src/external-runtimes
node scripts/run-bun-test-shard.mjs --timeout 30000 packages/desktop/src/host/composition/external-runtime-directory.test.ts packages/desktop/src/main/external-runtime-model-service.test.ts packages/desktop/src/main/external-runtime-launch.test.ts packages/desktop/src/shared/external-runtime-models.test.ts
node scripts/run-bun-test-shard.mjs --timeout 30000 packages/desktop/src/main/external-runtime-service.test.ts
node scripts/run-bun-test-shard.mjs --timeout 30000 packages/desktop/src/main/pet/pet-notice-external-stream.test.ts
node scripts/run-isolated-node-smoke.mjs packages/desktop/scripts/e2e-dk14-runtime-consumers.mjs
node scripts/run-isolated-node-smoke.mjs packages/desktop/scripts/e2e-focus-organize.mjs --external
node scripts/run-external-output-journal-smoke.mjs
bun run lint:engine-bypass
bun run lint:test-shards
git diff --check 801a992e2b765df8af9c6682336b2aa304381992 HEAD
```

工具指纹由 `session-factory.test.ts` 对真实 Native 装配和两种协议的工具定义断言。候选的具体 SHA、构建入口散列、命令日志和收据存于隔离工作树的 `out/dk14/final/`。

## 待验

- 使用真实供应商账户的运行、ACP 包装器对比、真实供应商版本上的审批、提问、图片、Goal、后台任务和恢复语义。
- 构建主机为 macOS。真机、其它操作系统、全量远端 CI 和发布验收由对应流程独立完成。
- 合成目录条目仅经过已批准的本机 Desktop 工作区。其他渠道使用基线提供方的现有入口。移动端、房间驱动、附件和桌面输入恢复不在此批的实施范围。
