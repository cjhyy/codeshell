# Session v2 第 9 步删除清单复核

> 本文是第 6 步合并前的快照。第 9 步以 `f8a04ec18` 重新核对，删除结果、保留理由和测试对照见[方案 §14](session-v2-unified-items-20261216.md#14-修订记录)。第 6 步已经删除旧转录缓存的备份路径。显式恢复保持旧文件不动，只备份当前日志及归档。

按[统一条目方案](session-v2-unified-items-20261216.md) §7、§13.6 核对。基线为桌面 `4e17f57a7` 合并集成分支 `08388f471`，以下行号以 `2b5b1ac72` 为准。**当时清单尚未清零**。工作会话与 CLI 房间的读取进度不同，手机的工作会话已经使用 v3，房间仍读取旧消息。

用 `rg --files` 核对路径，按标识符、协议字面量、定义、导入及调用点分别检索生产代码和测试。范围包括 Core、Host、Server、Coding、Web、RN、桌面 Main、桌面 Host 和共享协议。桌面 renderer 与 preload 只读核对。表中 `core/`、`host/`、`server/`、`coding/`、`desktop/`、`web/` 分别从 `packages/<包名>/src/` 起算，`web/app/` 从 `packages/web/app/` 起算，`mobile/` 从 `apps/mobile/src/` 起算。行号指可复查的生产入口或测试断言。同名的其他用途单列。

## §7 各端

| 删除项 | 状态 | 依据或剩余用途 |
|---|---|---|
| 桌面 `messages-reducer/` | 仍有生产引用 | `desktop/renderer/messageTypes.ts:4`、`desktop/renderer/types.ts:18,29,35,42,49,50,56,59,89,96`。由桌面并行任务处理。 |
| `renderer/types.ts` 的 `applyStreamEvent` | 仍有生产引用 | `desktop/renderer/types.ts:149`、`desktop/renderer/transcripts.ts:27,51`。 |
| `streamCoalescer.ts` | 已删 | 桌面无文件和调用。 |
| 桌面 `outputJournalRecovery.ts` | 已删 | Web 同名模块仍供独立 serve 使用，见 `web/app/chat.ts:25`、`web/app/useHubController.tsx:31,516`、`web/lib/outputCoverage.ts:1`、`web/index.ts:34`。 |
| `useTranscriptBuckets.ts` 三段式加载 | 仅测试引用 | 文件和加载器已删。旧场景名在 `desktop/renderer/messages/session/migrated/useTranscriptBuckets.items.test.tsx:1,6`、同目录 `transcriptHydration.items.test.tsx:38` 等处。 |
| `transcript-cache/` | 仍有生产引用，仅恢复时备份 | 普通读写已删。`desktop/main/session-output-history-evidence.ts:23,24` 枚举旧文件，`desktop/main/session-output-history-recovery.ts:215,246` 在显式恢复时保全原件。删除会漏备份，见 `desktop/main/session-output-history-recovery.test.ts:278,295`。 |
| `sessions:outputJournal` | 已删 | 无 IPC 注册和调用。 |
| `sessions:transcriptPage` | 已删 | 无 IPC 注册和调用。主进程内部的 `getSessionTranscriptPage` 属于另一个入口，见交接表。 |
| localStorage 会话索引 | 仍有生产引用 | `desktop/renderer/transcripts.ts:279,445,472,497,517,555`、`desktop/renderer/App.tsx:379,530`。§13.7 的 `session-catalog.json` 见 `desktop/main/session-catalog-store.ts:78`、`desktop/renderer/sessionPersistence.ts:299`。 |
| localStorage 权限覆盖 | 仍有生产引用 | `desktop/renderer/app/useBucketOverrides.ts:93`、`desktop/renderer/transcripts.ts:232,243,272`。 |
| localStorage 模型覆盖 | 仍有生产引用 | `desktop/renderer/app/useBucketOverrides.ts:97`、`desktop/renderer/transcripts.ts:232,243,272`。 |
| Hub 主聊天 `readManagedSessions` | 已删 | 仅独立会话管理页 `web/app/HubSessions.tsx:108,293,329` 使用，主聊天由 `web/app/useHubController.tsx:86` 建立共享连接。 |
| `serve/sessionOutputPage` | 仅测试引用 | 旧请求拒绝及禁止回退断言在 `server/serve/hub-session-input.test.ts:62`、`server/serve/hub-server.test.ts:386,648,807,1723`、`web/app/useHubController.test.tsx:1505,1667`。 |
| `hub-output.ts` 的 `reduceStream` | 已删 | 文件已删除。Hub 在 `web/app/useHubController.tsx:845` 提前返回。同文件 `:885` 的旧流分支只在没有 Hub 连接对象的独立 serve 上运行。云端和手机房间也仍用通用 reducer。 |
| Hub 未登记会话回退 | 已删 | `web/app/useHubController.tsx:478–503` 在共享客户端打开后直接返回，失败也不再请求旧详情。`web/app/hub-session/link.ts:202,224` 处理打开和拒绝。旧协议路由另列。 |
| `mobileSessionReads.ts` 自建轮询和追帧 | 已删 | 保留同名的 v3 入口，见 `web/hooks/mobileSessionReads.ts:125,222–225,588,689,702`、`web/session/mobileSession.ts:268`。重连与对账交给共享客户端。 |
| `mobileOutputClient.ts` | 已删 | 无文件和调用。额外发现、删除了仅测试使用的 `buildSessionHistory` 和包导出。 |
| `session.history` | 仅测试引用 | `server/mobile-remote/mobile-client-event-validator.test.ts:458` 拒绝旧请求。 |
| `session.historyView` | 仅测试引用 | 同文件 `:463`。 |
| `session.historyDetail` | 仅测试引用 | 同文件 `:464`。没有其他 `session.history*` 协议名。 |
| `session.outputJournal` | 仅测试引用 | 同文件 `:461`。 |
| `session.stream` | 已删 | 无旧信封。账户设备执行仍走独立的 `agent/streamEvent`。 |
| `MobileHistoryItem` | 已删 | 无类型和调用。 |
| 桌面 `CCConversationView` 的 `roomMsgToEvent` | 已删 | `desktop/renderer/cc-room/CCConversationView.tsx:434` 已画 `SessionMessages`。Web、手机仍用同名转换，见下表。 |
| 桌面 `CCConversationView` 的 `ccHistoryToEvents` | 已删 | 同上。该视图仍订阅文件跟踪。 |

## §13.6 CLI 房间

| 删除项 | 状态 | 生产调用与删除前提 |
|---|---|---|
| `ccRoom.subscribeTranscript` | 仍有生产引用 | `web/hooks/useRemoteApp.ts:915,1734`、`core/protocol/mobile-remote-types.ts:432`、`server/mobile-remote/mobile-client-event-validator.ts:375`、`desktop/host/rooms/phone-cc-events.ts:193,198,271`、`desktop/main/desktop-host/rooms-client.ts:156,168`。桌面观察也用 `desktop/renderer/cc-room/CCConversationView.tsx:200`。 |
| `ccRoom.unsubscribeTranscript` | 仍有生产引用 | `web/hooks/useRemoteApp.ts:892,2122,2354,2496`、`web/hooks/roomQueueControl.ts:73`、`core/protocol/mobile-remote-types.ts:439`、`server/mobile-remote/mobile-client-event-validator.ts:383`、`desktop/host/rooms/phone-cc-events.ts:215`、`desktop/main/desktop-host/rooms-client.ts:162`、`desktop/main/mobile-remote/handle-client-event.ts:355`、`desktop/renderer/cc-room/CCConversationView.tsx:214`。 |
| `TranscriptSubscriptionManager` 面向界面的订阅 | 仍有生产引用 | `desktop/main/cc-room/transcript-subscriptions.ts:47–59,163,176`、`desktop/host/rooms/lifecycle.ts:15`、`desktop/host/rooms/workbench-methods.ts:165,183`。目前订阅负责启动和停止观察，去掉会使外部文件追加中断。先独立管理跟踪生命周期，保留 `coding/cc-orchestrator/transcript-stream-events.ts:41` 的文件转流和检查点。 |
| `sessionRoomOutput` | 仍有生产引用 | `desktop/host/rooms/claude-session-agent.ts:192`、`codex-session-agent.ts:115` 调用同目录 `session-room-shared.ts:68–136`。还负责标题、状态和轮结束。删除前须把队列和标题所需的边界与旧消息展示拆开。 |
| 房间事件降级及 `room.message` | 仍有生产引用 | `host/services/external-rooms/room-manager.ts:904,1754,2076`、`desktop/host/rooms/runtime.ts:193`、`service.ts:107`、`phone.ts:495`、`desktop/main/desktop-host/rooms-client.ts:407`、`desktop/main/mobile-remote-orchestrator.ts:776–777`、`core/protocol/mobile-remote-types.ts:777`、`web/hooks/useRemoteApp.ts:1256`、`web/hooks/useRoomBrowser.ts:489`。配对设备和队列还消费消息。 |
| `room.history` | 仍有生产引用 | `web/hooks/useRemoteApp.ts:593,1294,1314`、`web/hooks/useRoomBrowser.ts:476,774,799`、`core/protocol/mobile-remote-types.ts:383,779`、`server/mobile-remote/mobile-client-event-validator.ts:312`、`desktop/main/desktop-host/rooms-client.ts:60`、`desktop/host/rooms/phone-events.ts:144,154,163,178`。浏览和补页尚需迁到 v3。 |
| `room.itemDetail` | 仍有生产引用 | `mobile/PhoneConversation.tsx:138`、`mobile/ChatItemView.tsx:115`、`web/lib/roomItemDetail.ts:115,152,164`、`core/protocol/mobile-remote-types.ts:393,787`、`server/mobile-remote/mobile-client-event-validator.ts:325`、`desktop/host/rooms/phone-events.ts:140`、`phone-item-detail.ts:32`、`desktop/main/desktop-host/rooms-client.ts:61`。迁移前仍需提供工具全文及逐文件 diff。 |
| 桌面 `room:message` 推送 | 已删 | `ea60b5432` 删除 Main 发送分支。preload 仍有空监听 `desktop/preload/index.ts:1910,1911,1934,1935`，并行任务可移除。配对手机的 `room.message` 继续转发。 |
| `messageMappers.ts` 旧房间转换 | 仍有生产引用 | `web/lib/messageMappers.ts:20,112,123,139` 对应 `roomMsgToEvent`、`roomHistoryToEvents`、`ccHistoryToEvents`。调用在 `web/hooks/useRemoteApp.ts:1291,1329,1343,1582` 和 `web/hooks/roomHistoryPaging.ts:84,151`。 |
| `ccRoom.readHistory` 旧文件补页 | 仍有生产引用 | `web/hooks/roomHistoryPaging.ts:101`、`web/hooks/useRemoteApp.ts:1571`、`core/protocol/mobile-remote-types.ts:441,865`、`server/mobile-remote/mobile-client-event-validator.ts:386`、`desktop/host/rooms/phone-cc-events.ts:222,231`。 |
| 白名单 `room_tool_result` | 已删 | `e6279a84b` 同时清除 Core 落盘、Web 覆盖判定。旧房间展示仍用 `web/lib/messageMappers.ts:69,86`、`web/lib/streamReducer.ts:575`。 |
| 白名单 `user_message` | 已删 | 同上。`fa444fdd7` 也移除外部运行时输入分类的旧值。仍有房间、云端与旧文本展示用法，见 `web/lib/messageMappers.ts:32,149`、`web/lib/streamReducer.ts:951`、`web/app/CloudChat.tsx:587,593`、`web/lib/transcriptReplay.ts:136`。 |
| 白名单 `assistant_text` | 已删 | 同上。仍有房间展示 `web/lib/messageMappers.ts:42,45,152,157,159`、`web/lib/streamReducer.ts:1034`，以及独立子代理显示记录 `core/tool-system/builtin/agent-transcript-translator.ts:112`。 |
| 旧 `messages.jsonl` 的展示历史 | 仍有生产引用 | `host/services/external-rooms/room-history-reader.ts:249,262`、`room-history.ts:387,433`、`room-manager.ts:495,736,769`。房间读者和输入回执仍依赖旧文件。没有把旧展示消息导入新日志，也没有删除用户文件。`room.json` 按方案保留，见 `room-manager.ts:195,840`。 |

房间迁移还有两个前提。方案末尾记录的 `sessions/openLinked` 只有协议定义（`core/protocol/session-v3.ts:497`），手机不能只换一个方法名就打开已有外部会话。文件跟踪由界面订阅控制，且 `ingestTranscriptMessages` 决定是否写入日志。应先迁移观察入口、跟踪生命周期、房间详情和队列消费方，再删除旧协议与消息落盘。

## 需要桌面侧一起下线的入口

以下入口保留。前三项是 §13.1 冻结的 v2 读口，当前仓库里的 `SessionV2Reader` 实例在桌面 preload。Web Hub 主聊天和手机工作会话没有再调用这三项。方法名共有的 `session-v2/` 前缀也用于版本 3，不能据前缀整批删除。

| 读口 | 宿主与剩余调用 |
|---|---|
| `session-v2/resolve` | `desktop/main/desktop-host/session-v2-methods.ts:543,648,650`、`desktop/main/shell/mobile-gateway.ts:194`。旧输入路径 `desktop/preload/desktop-host-client.ts:908,913` 经 `web/session-v2.ts:173,209` 调用。 |
| `session-v2/sessions/readOutput` | `desktop/main/desktop-host/session-v2-methods.ts:397`、`desktop/main/desktop-host/server.ts:967`、`desktop/main/shell/mobile-gateway.ts:268`、`host/services/session-v2-directory.ts:1185`。preload 仍暴露 `desktop/preload/index.ts:701,703` 和 `web/session-v2.ts:278,350`。 |
| `session-v2/sessions/readItem` | `desktop/main/desktop-host/session-v2-methods.ts:412`、`host/services/session-v2-directory.ts:1340`。preload 仍暴露 `desktop/preload/index.ts:702` 和 `web/session-v2.ts:266,267`。 |
| `sessions/listDisk`、`sessions:listDisk` | `desktop/main/desktop-host/server.ts:176`、`desktop/main/session-transcript-ipc.ts:15`、`desktop/preload/desktop-host-client.ts:632`。仍有 `desktop/renderer/app/useSessionModelReconcile.ts:220`、`app/useAutomationSessionImport.ts:127`、`subagents/SubagentSessionDetail.tsx:98`、`task-inbox/useTaskInboxFeature.ts:66`、`app/useSessionNavigation.ts:543` 等。 |
| `sessions/history` | `desktop/main/desktop-host/utility.ts:1204`、`desktop/preload/configuration-reads.ts:22`。标题与扩展面板仍在 `desktop/renderer/activity/useModelTraceSessionTitles.ts:9`、`desktop/renderer/extensions/PanelsTab.tsx:512` 调用。 |
| `sessions:rawEvents` | `desktop/main/session-transcript-ipc.ts:18`、`desktop/preload/session-transcript-api.ts:57`、`desktop/renderer/MessageStream.tsx:312`。 |
| `sessions:transcript` | `desktop/main/session-transcript-ipc.ts:31` → `desktop/main/transcript-reader.ts:929,955`。仍有 `desktop/preload/session-transcript-api.ts:50`、`desktop/renderer/subagents/SubagentSessionDetail.tsx:203`。 |
| `rooms/messages`、`rooms/historyPage` | 桌面路由在 `desktop/host/rooms/workbench-methods.ts:85,90`，preload 在 `desktop/preload/workbench-rooms.ts:70,139–143`，仅剩桌面测试读取该桥。底下的业务方法仍供手机使用，见 `desktop/main/mobile-remote/native-rooms.ts:72,78`、`desktop/main/desktop-host/utility.ts:798,799`、`desktop/host/rooms/service.ts:121,127`。 |
| `rooms/subscribeTranscript`、`rooms/unsubscribeTranscript` | `desktop/host/rooms/workbench-methods.ts:165,183`、`desktop/preload/workbench-rooms.ts:31,118–132`，由桌面观察视图启动。先解决文件跟踪生命周期。 |

最终取消版本 2 协商时，还需同步处理独立 Hub 服务端的旧版本分派。入口在 `server/serve/hub-session-input.ts:36–39,289,312,335,348` 和 `server/serve/headless-server.ts:1346`，现有 v2 测试在 `server/serve/hub-server.test.ts:331,627`。这次保留共享旧读口及协商契约，未给 v3 客户端添加任何回退。

## 旧测试与新断言对照

| 原检查 | 去向和验证方式 | 提交 |
|---|---|---|
| 旧手机会话、子代理控制 E2E 依赖已退出的手机事件协议 | 合并时采用集成分支已迁移的 `tests/session-v3-phone-acceptance.test.ts:59,145`，检查断线后两端条目、摘要与控制项。子代理身份和控制另见原方案末尾第 7 步对照。 | `8f3fbadc3` |
| 主输出独立落盘和覆盖测试用旧展示名模拟正常帧 | `tests/fixtures/main-output-worker.mjs:13` 改用 `assistant_message`，`server/hub/stream-coverage.test.ts:45` 用 `session_user_message`。另在 `tests/main-output-durability.integration.test.ts:22` 逐一验证旧名不会写入和产生覆盖缺口。 | `e6279a84b` |
| `server/mobile-remote/mobile-history.test.ts` 图片封装、附件摘要和后一条回复 | `web/lib/transcriptReplay.test.ts:121` 核对显示正文、图片名、大小、类型、隐藏路径提示和后续回复。 | `66b82026c` |
| 同文件的用户自写标签文本 | `core/session/item-fold/history-attachments.test.ts:135` 核对条目原文以及摘要一致性。 | `66b82026c` |
| `desktop/main/transcript-reader.test.ts` 通过旧手机拼装器验证上下文隐私、Goal 准入 | `desktop/main/transcript-reader.test.ts:1314,1361` 直接核对投影、消息和预览。移除旧拼装器、导出和旧测试前先运行迁入的断言。 | `66b82026c` |
| `packages/desktop/scripts/e2e-workbench-rooms.mjs` 通过 `onRoomMessage` 等待重启期间新增回复 | 同脚本 `:220,234–259` 在真实 Host 重启后用 v3 `items/list` 验证唯一回复的 CLI 标识及终答。删除窗口推送前后均通过。`desktop/main/mobile-remote/native-rooms.test.ts:3` 单独验证手机继续接收、桌面继续收到房间状态。 | `ea60b5432` |

## 手动试跑和验证边界

构建后运行 `node scripts/smoke-session-v3-live.mjs --check` 检查原生引擎选模、CLI 登录状态和隔离 Host。获得付费授权后用 `--live` 跑四种会话，每种只发一轮，不自动重发。两种模式都可在末尾追加 `native`、`codex`、`claude-code` 或 `room` 限定单项。可用 `CODESHELL_SMOKE_CONNECTION` 选择本机已有文本连接。

每种会话独立创建系统临时 HOME，请求读取随机内容的 `sample.txt`，随后以版本 3 请求 `sessions/open` 和 `items/list`。检查输入、输出是否同属唯一且正常结束的轮次，工具是否成功，以及 `finalAgentItemId` 指向的非空终答是否包含文件内容。入口和执行代码见 `scripts/smoke-session-v3-live.mjs` 与 `scripts/fixtures/session-v3-live.ts`，不接 CI。日志留在工作树忽略的临时目录。

- 外部运行时在开始事件之前写用户输入，事件缺少已准入的 `runId`。修复在 `desktop/main/external-runtime-state.ts:515`，Codex 和 Claude Code 各有连续两轮回归，见同目录 `external-runtime-state.test.ts:197`。
- CLI 房间结束事件缺终答标记。修复在 `desktop/host/rooms/room-journal.ts:88,262`，仅在正常结束时附上最后的顶层回复块，保留已写入的完整增量。`room-journal.test.ts:161,234,251` 和 `room-transcript-journal.test.ts:136,158` 覆盖驱动、文件观察、长文本、工具解说和中断。
- 原生会话只留下用户输入和错误通知时，先核对模型请求。隔离引擎不加载磁盘连接，旧逻辑会按密钥前缀猜测服务商，再用默认模型覆盖传入的端点、模型和协议。`core/engine/engine.ts:913` 在隔离模式下保留显式配置。`engine.isolated-model.test.ts` 用合成凭据核对带工具的 Chat 和 Responses 请求。
- `scripts/fixtures/session-v3-smoke-transport.ts` 在发送前核对 SDK 请求地址、协议和模型，禁止重定向。仅报告 HTTP 状态和白名单错误类型、错误码，错误通知与引擎事件在内存中比较。`tests/session-v3-smoke-transport.test.ts` 离线验证拦截和脱敏。仅凭轮结束无法证明实际请求了指定模型，离线对照也不能替代真实复验。
- 另有桌面 preload 的既有文件行数超限。起点和当前 `desktop/preload/index.ts` 均为 2,001 行，上限 2,000。未改预算。完整仓库测试和 §13.10 的实机基线尚待联调验收。
