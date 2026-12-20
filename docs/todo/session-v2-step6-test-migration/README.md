# 第 6 步旧场景测试搬迁对照表

每个旧测试文件一张表：旧用例 → 新的夹具到界面测试（`packages/desktop/src/renderer/messages/session/migrated/`），
或标为「已由其他测试覆盖」「机制已删除」「新路径不同（DIFFERS）」并写明原因。
新测试从 `packages/desktop/scripts/session-items-fixture.ts` 的真实折叠和真实 SessionClient 出发，到 SessionMessages 渲染结果为止。

| 旧文件 | 对照表 | 新测试 |
|---|---|---|
| renderer/types.test.ts | types.test.md | migrated/types.items.test.tsx |
| renderer/types.turn-diff.test.ts | types.turn-diff.test.md | migrated/turn-diff.items.test.tsx |
| renderer/streamRunOwnership.test.ts | streamRunOwnership.test.md | migrated/streamRunOwnership.items.test.tsx |
| renderer/diff/composeFileEdits.containment.test.ts | composeFileEdits.containment.test.md | migrated/composeFileEdits.items.test.tsx |
| renderer/messages/streamGroups.test.ts | streamGroups.test.md | migrated/streamGroups.items.test.tsx |
| renderer/messages/externalFileTargets.test.tsx | externalFileTargets.test.md | migrated/externalFileTargets.items.test.tsx |
| renderer/messages/turnTiming.test.ts | turnTiming.test.md | migrated/turnTiming.items.test.tsx |
| renderer/automation/hydrateOrder.test.ts | hydrateOrder.test.md | migrated/hydrateOrder.items.test.tsx |
| renderer/app/useTranscriptBuckets.test.tsx | useTranscriptBuckets.test.md | migrated/useTranscriptBuckets.items.test.tsx |
| renderer/app/useTranscriptBuckets.goal-null.test.tsx | useTranscriptBuckets.goal-null.test.md | migrated/goal-null.items.test.tsx |
| renderer/app/useWorkbenchFeed.goal.test.tsx | useWorkbenchFeed.goal.test.md | migrated/workbenchGoal.items.test.tsx |
| main/pet/pet-notice-external-stream.test.ts | pet-notice-external-stream.test.md | migrated/petNoticeExternal.items.test.tsx（渲染层部分；其余 31 条留在主进程） |
| renderer/MessageStream.context-tail-selection.test.tsx (+ fixture) | MessageStream.context-tail-selection.test.md | migrated/contextTailSelection.items.test.tsx |
| renderer/app/mergeHistoryWindows.test.ts | mergeHistoryWindows.test.md | migrated/mergeHistoryWindows.items.test.tsx |
| renderer/app/useIdleTranscriptEviction.test.tsx | useIdleTranscriptEviction.test.md | migrated/useIdleTranscriptEviction.items.test.tsx |
| renderer/app/useTranscriptBuckets.pending-page.test.tsx | useTranscriptBuckets.pending-page.test.md | —（机制已删除，引用既有测试） |
| renderer/automation/hydrateOrder.steer.test.ts | hydrateOrder.steer.test.md | migrated/hydrateOrder.steer.items.test.tsx |
| renderer/automation/hydration-turn-timing.test.ts | hydration-turn-timing.test.md | migrated/hydrationTurnTiming.items.test.tsx |
| renderer/automation/mergeTranscripts.test.ts | mergeTranscripts.test.md | migrated/mergeTranscripts.items.test.tsx |
| renderer/transcriptHydration.test.ts | transcriptHydration.test.md | —（均为已覆盖或机制已删除） |
| renderer/transcriptHydration.prefix.test.ts | transcriptHydration.prefix.test.md | migrated/transcriptHydration.items.test.tsx |
| renderer/contextSelection.test.ts（删去的 3 条） | contextSelection.test.md | migrated/contextSelection.items.test.tsx |
| renderer/pendingApprovalRecovery.test.ts（删去的 6 条） | pendingApprovalRecovery.test.md | — |
| renderer/snapshotReplay.test.ts（删去的 5 条） | snapshotReplay.test.md | — |
| renderer/transcriptsReducer.test.ts（删去的 6 条） | transcriptsReducer.test.md | — |
| renderer/app/useHostSubscriptions.test.tsx（删去的用例与断言） | useHostSubscriptions.test.md | migrated/useHostSubscriptions.items.test.tsx |
| renderer/app/useRunController.delivery.test.tsx（删去的用例与断言） | useRunController.delivery.test.md | migrated/useRunController.delivery.items.test.tsx |
| renderer/app/useRunController.externalGoal.test.tsx（删去的用例与断言） | useRunController.externalGoal.test.md | — |
| renderer/app/useRunController.launch.test.tsx（改动的断言） | useRunController.launch.test.md | — |
| renderer/app/useRunController.recovery.test.tsx（改动的断言） | useRunController.recovery.test.md | — |
| renderer/shell/CommandPalette.availability.test.ts（删去的断言） | CommandPalette.availability.test.md | — |

`migrated/v3Host.fixture.tsx` 是上述新测试共用的 v3 Host 替身（从 `useTranscriptBuckets.items.test.tsx` 复制：真实折叠、公开 v3 校验、多会话、分页、changes/reset、items/read、按订阅编号的通知、重连）。

以下文件本次只改了测试搭建（`transcript.state` 换成 `mainChat`/`mainChatRef`/`dispatchMain`，或 `evict` 换成 `forget`），用例和断言含义不变，没有删去用例，不单列对照表：`useRunController.approvals.test.tsx`、`useRunController.profileRoute.test.tsx`、`useRunController.queue.test.tsx`、`useSessionHistorySync.test.tsx`（会话删除时先 `discard` 再 `forget`，原为 `evict`）、`useWorkbenchFeed.goal.test.tsx`（种子从旧折叠投影换成只含 Goal 的本地状态，见 useWorkbenchFeed.goal.test.md）。
| renderer/runtime/CloudProjectRuntime.test.ts | CloudProjectRuntime.test.md | runtime/CloudProjectRuntime.test.ts（重写） |
| renderer/runtime/cloudHistory.recovery.test.ts | cloudHistory.recovery.test.md | —（机制已删除） |
| 本地转录缓存（main/session-transcript-cache-worker.test.ts、scripts/session-transcript-cache.test.mjs、renderer/sessionPersistence.test.ts、transcripts.test.ts、transcripts.quota.test.ts 等） | transcript-cache.test.md | —（机制已删除） |
| App 级测试的主聊天旧断言（AppQuickChat、AppCodexSession、AppPet、transcriptsReducer.system-notice，6b46eb88b 漏搬） | App-main-chat.test.md | migrated/workbenchGoal.items.test.tsx（新增打开时按 Host 轮状态设 busy 两条） |
| 快聊旧折叠（AppQuickChat 四条、external-runtime-question-consistency、useHostSubscriptions/useSessionHistorySync/useRunController.launch 的事件合并器断言） | quick-chat.test.md | migrated/quickChatFeed.items.test.tsx |
| renderer/transcriptsReducer.test.ts（整个文件删除） | transcriptsReducer.test.md（第二张表） | — |
| 历史读口 IPC `sessions:outputJournal` / `sessions:transcriptPage`（tests/visible-output-coverage、tests/independent-output、main/output-journal-recovery 等测试，冒烟与 e2e 脚本） | history-ipc-routes.test.md | —（桌面入口改用 Host v3 读口 `hostItems`；渲染层 `outputJournalRecovery.ts` 已删） |
| renderer/streamCoalescer.test.ts（整个文件删除） | streamCoalescer.test.md | — |
| CLI 房间视图旧折叠（CCConversationView.test 的房间消息/快照/序号补读用例、`MessageRow` 用例，SubagentSessionDetail.test 的 CC 子代理按钮） | cc-room.test.md | migrated/ccRoomFeed.items.test.tsx |
| 桌面窗口的房间历史读口（`rooms.history`、`ccRoom.roomHistory`/`roomHistoryPage`/`onRoomMessage`/`readHistory`、转录恢复通知；server.test、linked-session-ipc.test、desktop-host-client.test、external-runtime-routing.test，冒烟与 e2e-workbench-rooms 脚本） | room-window-reads.test.md | host/composition/cc-room-reads.test.ts（e2e 改读房间会话 `room-<roomId>`；手机路径不变） |
