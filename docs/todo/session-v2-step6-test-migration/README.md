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
