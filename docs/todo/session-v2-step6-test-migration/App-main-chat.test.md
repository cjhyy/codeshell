# App 级集成测试里主聊天的旧折叠断言（6b46eb88b 漏搬，本批补上）

6b46eb88b 之后主聊天的 `ChatView.messages` 只剩提问卡片（mainChatLocal），历史、运行状态来自共享客户端。
下列断言在 6b46eb88b 上单独运行就失败，整文件运行时靠前序用例残留的状态偶然通过；desktop 分片 36/37/41 在验证工作树里暴露了它们。

## AppQuickChat.test.tsx

| 旧用例 | 结论 | 说明 / 现行覆盖 |
|---|---|---|
| marks an existing session as awaiting hydration after it is selected from draft | 机制已删除 | 三段式加载已删；打开中的占位见 migrated/useTranscriptBuckets.items（AwaitingRecoveryStatus） |
| restores busy when the remount snapshot contains an unfinished turn | 机制已删除 | busy 来自 session/status；见 migrated/useTranscriptBuckets.items、useHostSubscriptions.items |
| hydrates a persisted paused goal before rendering the top-bar projection | 机制已删除 | 读的是 localStorage 转录里的 activeGoal；Host 读口恢复暂停 Goal 见 migrated/workbenchGoal.items 11.2 |
| restores busy from a session_started-only snapshot | 机制已删除 | 同「restores busy…」 |
| restores busy from the authoritative marker after the start event was evicted | 机制已删除 | 同上 |
| keeps idle when the authoritative marker overrides an unterminated start | 机制已删除 | 同上 |
| keeps busy after a streaming tombstone while the top-level turn is unfinished | 机制已删除 | 同上 |
| restores busy from the full snapshot when the persisted cursor has no new tail | 机制已删除 | 同上，且依赖本地转录缓存 |
| does not restore busy when the snapshot top-level turn completed | 机制已删除 | 同上 |
| external Goal sends establish the top-bar projection and restore paused goals across sessions | DIFFERS（收窄改名） | 新名「external Goal sends carry their Goal flags without a renderer-assembled objective」，只测发送带的 goal / disableGoal / hasGoal 标志。顶栏 Goal 由 Host 读口给出，此夹具没有 v3 Host；恢复与暂停见 migrated/workbenchGoal.items 11.2、useRunController.externalGoal.test.tsx。第二次发送的 hasGoal 依赖 Goal 读回，已不断言 |
| keeps parent turns emitted after opening out of the existing quick chat | DIFFERS | 去掉「父会话 messages 含后到的文字」；保留「快聊不含父会话文字」 |
| two quick chats and a normal chat isolate drafts, text, tools, busy state, and stop | DIFFERS（改名） | 普通会话只测草稿隔离；文字、工具、busy、停止只对两个快聊断言（普通会话的事件不得进入快聊） |
| closing a quick-chat tab immediately evicts its buffered transcript state | DIFFERS | 去掉对父会话 messages 的两条断言；快聊侧断言不变 |

## AppCodexSession.test.tsx

| 旧用例 | 结论 | 说明 |
|---|---|---|
| 各例中 `chatProps.messages` 含用户首条 / 磁盘回答 | DIFFERS | 断言删除。发出即显示由共享客户端 localInputs 提供，见 useRunController.launch.test.tsx；磁盘会话内容见 migrated/useTranscriptBuckets.items |
| keeps a new Codex conversation visible when localStorage is full / backfills … when localStorage is full | DIFFERS | 见 transcript-cache.test.md |

## AppPet.test.tsx

「contains no Pet approval, direction, or quick-chat cleanup route」原数 `type: "evict"` 恰为 1；403324877 起 Mimi 当前轮改为本地累积，唯一的清空点是 `setChatState(EMPTY_PET_LIVE_TURN)`，断言改数它。含义不变。

## transcriptsReducer.system-notice.test.ts（整文件删除，1 条）

| 旧用例 | 结论 | 说明 |
|---|---|---|
| system_notice lands only in its bucket and a repeated id is not duplicated | 机制已删除 | 6b46eb88b 删了 `system_notice` 动作（见 useRunController.delivery.test.md：系统提示改为只弹 toast） |

## externalRuntimeErrorSurfacing.test.ts

| 旧用例 | 结论 | 说明 |
|---|---|---|
| the send path renders that reason instead of dropping it | DIFFERS | 6b46eb88b 起 `reportRunResult(r, sendOpts.continueGoal, t, toast)` 不再往主聊天写本地 `turn_end`（主聊天无本地转录）；只断言原因比较与 toast。发出的输入由共享客户端 localInputs 保留 |
| the reason list is a superset of the engine's original three | 保留 | 只改了定位调用的字符串 |
