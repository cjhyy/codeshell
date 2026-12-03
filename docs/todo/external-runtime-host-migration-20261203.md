# 外部运行时整体迁入 Desktop Host（3.1.3 路线 A）

2026-12-03 定稿方向：外部会话（Codex / Claude Code）的事件处理整体迁入 Desktop Host。主进程只保留审批 UI、窗口、需要 Electron 的工具和 Mimi 动作，经 RPC 调用。

## HO-4 实现

Host 持有前台 CLI、会话记录器、Goal 和后台任务。输出在 Host 的写入队列提交后分发。主进程通过私有端口提供窗口、交互工具和审批。后台子任务可在发起轮结束后向原窗口请求审批，权限在任务结束、用户取消或 Host 退出时收回。

## 迁移前的输出路径

1. Host 内的 CLI 提供者 `host/composition/external-provider.ts` 把帧批量 `peer.call("frames")` 发给主进程。
2. 主进程 `native-external-provider.ts` → `ExternalRuntimeService.forwardEvent` → `processEvent` → `recorder.onEvent`（同步写 journal/transcript）→ `emitSafely` → `AgentBridge.ingestOwnedExternalEvent` → `submitOutput`。
3. 主进程经 worker 端口 `mutateOutput` 回到 Host 的 `HostOutput.mutate` → 存储线程 `StoredDesktopOutput.publish`。
4. Host 通知窗口，再 `worker.publish(frames)` 回主进程 `observeHostedOutput`（手机镜像、Mimi 提醒、外部会话监听）。

## 依赖归属

| 依赖                                                                            | 归属                                  |
| ------------------------------------------------------------------------------- | ------------------------------------- |
| featureFlags、项目绑定、writeBinding、用量、Goal、操作台账、launch、memory 推理 | Host 直接用（memory 改为进程内调用）  |
| 项目信任缓存                                                                    | Host 持有，主进程撤销信任时推送       |
| register/release session（会话预留、浏览器分桶、面板 owner）                    | RPC 到主进程                          |
| emit                                                                            | Host 内直接 `HostOutput.mutate`       |
| 审批 request/cancel                                                             | 留在主进程（`webContents.send`），RPC |
| userTurnStarted/Interrupted、run-stop 通知                                      | 留在主进程；代理在转发中断前先通知    |
| 面板/浏览器/凭据注入/电脑操控工具                                               | 留在主进程，工具执行委托回主进程      |
| Mimi 工具、提醒                                                                 | RPC 到主进程                          |
| 输出历史写入 fence（`session-output-history-lease.ts`）                         | 改为 Host 持有，原生入口也走它        |
| `ownerWindow: BrowserWindow`                                                    | 改为可序列化的 `ownerWebContentsId`   |

## 为什么不能只搬 recorder

`processEvent` 读写会话内状态：`lifecycle.turnActive/goalRunActive`、`profileControl.replyCommitted`、`toolTurnAbort`、`operations.current`、Goal 的运行/暂停/中断。只搬 recorder 会让状态归属分裂成两半。所以先做准备 PR，再一次切换。

## PR 序列

1. **控制接口**：新增异步 `ExternalRuntimeControl`，主进程约 22 个调用方改走它（带会话状态镜像：running、owner、`queuedAtTerminal`、Goal 摘要）。启动请求可序列化。行为不变。
2. **依赖拆分**：`ExternalRuntimeServiceDeps` 拆出可序列化的 `ExternalRuntimeMainAuthority`；工具注册分两层（Host 可执行 / 委托主进程 `tool/execute`，流式回调回传）。同时把 service 拆到 2500 行以内。
3. **端口**：新增 `external-runtime-port`（照 `mimi-dispatch-port` 用 `PrivateHostPeer`），主进程 authority server 与 Host client，用内存端口对测试。
4. **fence 与信任**：输出历史 fence、项目信任缓存迁到 Host。
5. **切换**：Host composition 构造 service（开关保护），主进程换代理，provider 端口删除。
   桌面默认由 Host 启动前台 CLI、写会话记录并管理后台任务。排查回归时可用 `CODESHELL_EXTERNAL_RUNTIME_HOST=0` 重启，让旧版主进程 service 在本进程启动 CLI。此回退只用于阶段 5 的对照。阶段 6 会移除该入口。
6. **收尾**：Goal RPC 与渲染层外部运行时方法改为 Host server 方法，删除主进程实现与开关。

## 风险与约束

- 精确 owner 窗口：Host 只有授权（grant）概念，owner 认领在主进程，需要镜像 owner id。
- 审批顺序：审批 RPC 前先 `HostOutput.drain()`；窗口关闭时主进程先同步 `cancelWindow` 再 RPC `stopOwnedBy`。
- `queuedAtTerminal` 要随 `turn_complete` 的发布一起到主进程镜像。
- Host 崩溃：迁移后主进程要自行把会话标死、取消审批、通知渲染层。
- 计算机操控相关文件导入 Electron，不能进入 Host 的导入图。
- 测试迁移面：`main/external-runtime-*.test.ts`、pet/mobile-remote/task-inbox 相关测试、`desktop-host/{native-external-provider,host-output,main}.test.ts`、`__fixtures__/external-runtime-stream-restart.mjs`。

## 主进程调用面盘点（2026-12-03）

87 处调用，20 个文件。按跨进程难度分四类：

1. **同步读状态（约 30 处，需主进程镜像）**
   - 会话存在：`hasSession` ×7、`get` 当真值用 ×9。
   - 运行中：`isSessionRunning` ×6（index 操作批次门、IM 提交、Mimi 提醒对账、任务行、提醒动作）。
   - provider 运行打开：`isRunActive`（手机队列）、`captureActiveRun`（手机取消）。
   - `noticeProbe`（queuedAtTerminal）、`ownedSessionIds`（窗口重载）、`getCwd` ×2、`isEnabled`。
   - 隐式 owner 检查会同步抛错：`getCwd`、`canResumeGoal`、`getGoal`、`isCompatible`、`yieldGoal`。
   - Goal 同步读：`pet-notice-action-controls` 的 `getGoal`、`deleteGoal(...).cleared`。
   - `assertOutputRecoveryIdle` 同步抛错（读 lifecycle tail、后台唤醒、后台工作）。
2. **对象身份（需换成可序列化的代次）**
   - service 对象身份当"服务换代"栅栏：约 12 处 → 换成 `control.epoch`。
   - `ExternalRuntimeSession` 对象身份：手机命令 426/436/545，`captureActiveRun` 返回的 session 回传给 `interrupt` → 换成 `runtimeEpoch`（每次启动递增）。
   - `ensure` 返回值上调 `session.listTools()`（ipc 121）→ 结果里直接带工具清单。
3. **跨边界传函数（需改协议）**
   - `ownerWindow: BrowserWindow` → `ownerWebContentsId`。
   - `assertStartAuthority` / `refreshStartAuthority` ×6 → 启动前主进程自查 + Host 回调 `start/authorize` RPC。
   - `send` 钩子 `beforeInput`、`assertInputOwner`（必须在输入进 provider 前同步执行）、`accepted` → Host 在提交点发 `input/authorize` RPC 并等结果；`accepted` 改为通知。
   - `toolProfile.services()/visibility()`（Mimi 回复模型、Mimi 聊天运行时）→ 可序列化的 profile 描述，服务实现留在 Host。
   - `withWorkspaceMutation(mutate(beforePersist))` → 拆成 `workspace/beginMutation` + `endMutation` 两步。
4. **纯异步（直接 RPC）**：`ensure`、`ensureContinuation`、`send`、`stop`、`interrupt`、`releaseIdle`、`updateGoal`、`revokeProjectTrust`、`quiesceForOutputRecovery`、`stopOwnedBy`、`stopAll`。

## PR 1 细分

- **1a 镜像 + 代次**（PR #492）：`ExternalRuntimeControl`（异步方法）+ `ExternalRuntimeMirror`（每会话 exists/running/runActive/owner/cwd/queuedAtTerminal/goal 摘要/runtimeEpoch，service 事件驱动），第 1、2 类调用方改读镜像与代次。仍是进程内实现，行为不变。
- **1b 启动请求可序列化**（PR #493）：`ownerWebContentsId` + `deps.ownerAlive`；`authorize` 只留在主进程的 control 请求上，`ExternalRuntimeStartAuthorities` 先查一次再按 token 登记，service 经 `deps.authorizeStart(token)` 回调，启动结束 token 失效；toolProfile 改为 `ExternalRuntimeToolPreset`（pet-notice-reply / pet-manager），运行服务与结果在运行时一侧，`send` 返回 `profileResult`。
- **1c 提交钩子与工作区互斥**：`send` 钩子与 `withWorkspaceMutation` 改两步协议。
