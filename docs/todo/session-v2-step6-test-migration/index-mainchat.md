# 桌面会话目录和主聊天测试对照

以 4e17f57a7 为起点。路径相对于 packages/desktop/src。参数化测试按原测试声明列出。

| 原测试 | 新测试或删除原因 |
| --- | --- |
| main/desktop-host/business-calls.test.ts · a withdrawn catalog edit cannot create a draft, while an acknowledged edit survives a fresh reader | 同文件改用删除操作验证撤销围栏和已提交效果。JSON 写入本身已删除。 |
| main/persisted-browser-bucket.test.ts · uses the canonical bucket only when no saved alias exists | 同文件只接受核实项目及会话的规范桶键。旧别名、别名换绑和多别名消歧没有数据源，错误项目和别名均拒绝。 |
| main/persisted-browser-bucket.test.ts · uses one Main-owned UI alias without a renderer hint | 同文件只接受核实项目及会话的规范桶键。旧别名、别名换绑和多别名消歧没有数据源，错误项目和别名均拒绝。 |
| main/persisted-browser-bucket.test.ts · accepts a saved row whose UI and engine IDs are identical | 同文件只接受核实项目及会话的规范桶键。旧别名、别名换绑和多别名消歧没有数据源，错误项目和别名均拒绝。 |
| main/persisted-browser-bucket.test.ts · canonical fallback cannot collide with a UI ID bound to another engine | 同文件只接受核实项目及会话的规范桶键。旧别名、别名换绑和多别名消歧没有数据源，错误项目和别名均拒绝。 |
| main/persisted-browser-bucket.test.ts · multiple aliases require an exact saved hint | 同文件只接受核实项目及会话的规范桶键。旧别名、别名换绑和多别名消歧没有数据源，错误项目和别名均拒绝。 |
| main/persisted-browser-bucket.test.ts · cannot use a saved row bound to another engine Session or project | 同文件只接受核实项目及会话的规范桶键。旧别名、别名换绑和多别名消歧没有数据源，错误项目和别名均拒绝。 |
| main/persisted-browser-bucket.test.ts · invalidates an alias after %s | 同文件只接受核实项目及会话的规范桶键。旧别名、别名换绑和多别名消歧没有数据源，错误项目和别名均拒绝。 |
| main/persisted-browser-bucket.test.ts · title, selection, unrelated aliases and catalog revisions do not revoke a selected alias | 同文件只接受核实项目及会话的规范桶键。旧别名、别名换绑和多别名消歧没有数据源，错误项目和别名均拒绝。 |
| main/persisted-browser-bucket.test.ts · a new alias invalidates a previously unindexed canonical fallback | 同文件只接受核实项目及会话的规范桶键。旧别名、别名换绑和多别名消歧没有数据源，错误项目和别名均拒绝。 |
| main/session-catalog-ipc.test.ts · catalog IPC rejects embedded frames and unregistered windows before reading private data | 删除。目录 JSON 和退出时的目录刷盘 IPC 已下线。关闭取消、重试、窗口状态落盘仍由 window-state-lifecycle.test.ts 与 desktop-shutdown.test.ts 验证。 |
| main/session-catalog-ipc.test.ts · a new row is durable before IPC resolves and broadcasts reach other views | 删除。目录 JSON 和退出时的目录刷盘 IPC 已下线。关闭取消、重试、窗口状态落盘仍由 window-state-lifecycle.test.ts 与 desktop-shutdown.test.ts 验证。 |
| main/session-catalog-ipc.test.ts · a window closed during the quit save releases its pending acknowledgement | 删除。目录 JSON 和退出时的目录刷盘 IPC 已下线。关闭取消、重试、窗口状态落盘仍由 window-state-lifecycle.test.ts 与 desktop-shutdown.test.ts 验证。 |
| main/session-catalog-ipc.test.ts · normal quit waits for the owning renderer to acknowledge queued edits | 删除。目录 JSON 和退出时的目录刷盘 IPC 已下线。关闭取消、重试、窗口状态落盘仍由 window-state-lifecycle.test.ts 与 desktop-shutdown.test.ts 验证。 |
| main/session-catalog-ipc.test.ts · a renderer save failure rejects normal quit so pending edits remain available | 删除。目录 JSON 和退出时的目录刷盘 IPC 已下线。关闭取消、重试、窗口状态落盘仍由 window-state-lifecycle.test.ts 与 desktop-shutdown.test.ts 验证。 |
| main/session-catalog-ipc.test.ts · quit skips crashed renderers while still draining Main persistence | 删除。目录 JSON 和退出时的目录刷盘 IPC 已下线。关闭取消、重试、窗口状态落盘仍由 window-state-lifecycle.test.ts 与 desktop-shutdown.test.ts 验证。 |
| main/session-catalog-ipc.test.ts · Quit during workbench startup waits for the renderer's actual save | 删除。目录 JSON 和退出时的目录刷盘 IPC 已下线。关闭取消、重试、窗口状态落盘仍由 window-state-lifecycle.test.ts 与 desktop-shutdown.test.ts 验证。 |
| main/session-catalog-ipc.test.ts · a replacement persistence gate must acknowledge the pending quit even if its save fails | 删除。目录 JSON 和退出时的目录刷盘 IPC 已下线。关闭取消、重试、窗口状态落盘仍由 window-state-lifecycle.test.ts 与 desktop-shutdown.test.ts 验证。 |
| main/session-catalog-old-reader-snapshot.test.ts · `keeps the old index bytes before the first ${name} write` | 删除。旧版目录 JSON 的降级读取和导入已下线，不再给旧读口写快照。 |
| main/session-catalog-old-reader-snapshot.test.ts · reads, compatible writes and fresh installs never create a snapshot | 删除。旧版目录 JSON 的降级读取和导入已下线，不再给旧读口写快照。 |
| main/session-catalog-old-reader-snapshot.test.ts · a file rewritten by an old writer loses the fresh-install stamp and is protected | 删除。旧版目录 JSON 的降级读取和导入已下线，不再给旧读口写快照。 |
| main/session-catalog-old-reader-snapshot.test.ts · importing legacy rows into a fresh catalog keeps them protectable | 删除。旧版目录 JSON 的降级读取和导入已下线，不再给旧读口写快照。 |
| main/session-catalog-old-reader-snapshot.test.ts · legacy rows that already carry new fields are protected through commitLegacy | 删除。旧版目录 JSON 的降级读取和导入已下线，不再给旧读口写快照。 |
| main/session-catalog-old-reader-snapshot.test.ts · an index that is already unreadable by v0.12 is never labelled readable | 删除。旧版目录 JSON 的降级读取和导入已下线，不再给旧读口写快照。 |
| main/session-catalog-old-reader-snapshot.test.ts · a failed snapshot leaves the old index untouched, publishes nothing and can be retried | 删除。旧版目录 JSON 的降级读取和导入已下线，不再给旧读口写快照。 |
| main/session-catalog-old-reader-snapshot.test.ts · a failed catalog write after the snapshot reuses that snapshot on retry | 删除。旧版目录 JSON 的降级读取和导入已下线，不再给旧读口写快照。 |
| main/session-catalog-old-reader-snapshot.test.ts · an unrelated file at the snapshot name is not overwritten | 删除。旧版目录 JSON 的降级读取和导入已下线，不再给旧读口写快照。 |
| main/session-catalog-old-reader-snapshot.test.ts · concurrent instances create exactly one snapshot of the last old-readable state | 删除。旧版目录 JSON 的降级读取和导入已下线，不再给旧读口写快照。 |
| main/session-catalog-old-reader-snapshot.test.ts · a snapshot staged file replaced before linking is neither kept nor deleted | 删除。旧版目录 JSON 的降级读取和导入已下线，不再给旧读口写快照。 |
| main/session-catalog-old-reader-snapshot.test.ts · an occupied snapshot temporary name fails without deleting it | 删除。旧版目录 JSON 的降级读取和导入已下线，不再给旧读口写快照。 |
| main/session-catalog-profile-choice.test.ts · keeps none / inherit / named through apply and a fresh reader (restart) | sessionProfileChoice.test.ts、sessionProfileChoiceSwitch.test.ts 和 Host session-directory-query.test.ts 验证三态身份和重读。删除旧文件解析及补写断言。 |
| main/session-catalog-profile-choice.test.ts · removeFields clears a choice back to 'no field' | sessionProfileChoice.test.ts、sessionProfileChoiceSwitch.test.ts 和 Host session-directory-query.test.ts 验证三态身份和重读。删除旧文件解析及补写断言。 |
| main/session-catalog-profile-choice.test.ts · an invalid choice is rejected without overwriting | sessionProfileChoice.test.ts、sessionProfileChoiceSwitch.test.ts 和 Host session-directory-query.test.ts 验证三态身份和重读。删除旧文件解析及补写断言。 |
| main/session-catalog-profile-choice.test.ts · modelSource keeps the first run's source basis and rejects unknown values | sessionProfileChoice.test.ts、sessionProfileChoiceSwitch.test.ts 和 Host session-directory-query.test.ts 验证三态身份和重读。删除旧文件解析及补写断言。 |
| main/session-catalog-store.test.ts · `a ${persistent ? "lasting" : "temporary"} Windows sharing violation keeps the previous catalog readable` | 删除 JSON 锁、导入、合并、损坏恢复和墓碑实现断言。选择和删除见 sessionPersistence.test.ts，归档与失败回滚见 useSessionNavigation.mutations.test.tsx，写回执及重放由 Host 目录测试覆盖。 |
| main/session-catalog-store.test.ts · snapshotSync does not create files and sees external commits and deletion | 删除 JSON 锁、导入、合并、损坏恢复和墓碑实现断言。选择和删除见 sessionPersistence.test.ts，归档与失败回滚见 useSessionNavigation.mutations.test.tsx，写回执及重放由 Host 目录测试覆盖。 |
| main/session-catalog-store.test.ts · snapshotSync rejects corrupt, oversized and symbolic files without overwriting | 删除 JSON 锁、导入、合并、损坏恢复和墓碑实现断言。选择和删除见 sessionPersistence.test.ts，归档与失败回滚见 useSessionNavigation.mutations.test.tsx，写回执及重放由 Host 目录测试覆盖。 |
| main/session-catalog-store.test.ts · preserves an explicit first-run marker across reload and removes it on engine binding | 删除 JSON 锁、导入、合并、损坏恢复和墓碑实现断言。选择和删除见 sessionPersistence.test.ts，归档与失败回滚见 useSessionNavigation.mutations.test.tsx，写回执及重放由 Host 目录测试覆盖。 |
| main/session-catalog-store.test.ts · migrates every legacy project once, backs it up, and preserves canonical choices | 删除 JSON 锁、导入、合并、损坏恢复和墓碑实现断言。选择和删除见 sessionPersistence.test.ts，归档与失败回滚见 useSessionNavigation.mutations.test.tsx，写回执及重放由 Host 目录测试覆盖。 |
| main/session-catalog-store.test.ts · merges concurrent windows field by field, reloads other writers, and persists drafts | 删除 JSON 锁、导入、合并、损坏恢复和墓碑实现断言。选择和删除见 sessionPersistence.test.ts，归档与失败回滚见 useSessionNavigation.mutations.test.tsx，写回执及重放由 Host 目录测试覆盖。 |
| main/session-catalog-store.test.ts · tombstones fence late patches and pre-migration stale rows | 删除 JSON 锁、导入、合并、损坏恢复和墓碑实现断言。选择和删除见 sessionPersistence.test.ts，归档与失败回滚见 useSessionNavigation.mutations.test.tsx，写回执及重放由 Host 目录测试覆盖。 |
| main/session-catalog-store.test.ts · failed writes never publish success and leave the queue usable | 删除 JSON 锁、导入、合并、损坏恢复和墓碑实现断言。选择和删除见 sessionPersistence.test.ts，归档与失败回滚见 useSessionNavigation.mutations.test.tsx，写回执及重放由 Host 目录测试覆盖。 |
| main/session-catalog-store.test.ts · isolates subscriber/returned objects and does not report no-op changes | 删除 JSON 锁、导入、合并、损坏恢复和墓碑实现断言。选择和删除见 sessionPersistence.test.ts，归档与失败回滚见 useSessionNavigation.mutations.test.tsx，写回执及重放由 Host 目录测试覆盖。 |
| main/session-catalog-store.test.ts · rejects unsafe ids, payloads, corrupt files and symbolic links without overwriting | 删除 JSON 锁、导入、合并、损坏恢复和墓碑实现断言。选择和删除见 sessionPersistence.test.ts，归档与失败回滚见 useSessionNavigation.mutations.test.tsx，写回执及重放由 Host 目录测试覆盖。 |
| main/session-catalog-store.test.ts · restores sidebar archive state from disk across projects and preserves drafts and missing data | 删除 JSON 锁、导入、合并、损坏恢复和墓碑实现断言。选择和删除见 sessionPersistence.test.ts，归档与失败回滚见 useSessionNavigation.mutations.test.tsx，写回执及重放由 Host 目录测试覆盖。 |
| main/session-catalog-store.test.ts · an occupied temporary name fails the import without deleting it | 删除 JSON 锁、导入、合并、损坏恢复和墓碑实现断言。选择和删除见 sessionPersistence.test.ts，归档与失败回滚见 useSessionNavigation.mutations.test.tsx，写回执及重放由 Host 目录测试覆盖。 |
| main/session-catalog-store.test.ts · a backup staged file replaced before publication is not published | 删除 JSON 锁、导入、合并、损坏恢复和墓碑实现断言。选择和删除见 sessionPersistence.test.ts，归档与失败回滚见 useSessionNavigation.mutations.test.tsx，写回执及重放由 Host 目录测试覆盖。 |
| main/session-catalog-store.test.ts · the published backup leaves a reused temporary name alone | 删除 JSON 锁、导入、合并、损坏恢复和墓碑实现断言。选择和删除见 sessionPersistence.test.ts，归档与失败回滚见 useSessionNavigation.mutations.test.tsx，写回执及重放由 Host 目录测试覆盖。 |
| main/session-output-history-recovery.test.ts · backs up current and legacy projections for every Main catalog alias | 同文件保留手动恢复的规范 ID 证据，取消旧索引别名推导。 |
| main/task-inbox/task-inbox-sources.test.ts · source scans share one disk/catalog read; revisions ignore observedAt/version | 同文件验证并发读取、授权行覆盖旧标题和撤权后消失。 |
| main/trust-store.test.ts · trust and catalog mutations sharing the desktop directory cannot steal their own lock | 同文件改为两次信任写入验证并发，不再构造已删除的目录存储。 |
| renderer/App.attachment-ownership.test.tsx · a PDF remains with B while its directory identity requires reselection (%s) | 同文件保留 B 的模型未确认时阻止发送和 PDF 归属，去掉旧磁盘行的别名错配变体。 |
| renderer/AppQuickChat.test.tsx · a delayed disk page never deletes quick chats owned by main or opened mid-scan | 同文件改为目录更新不能清理主进程持有的快聊。桌面不再扫描旧目录页。 |
| renderer/app/notificationSessionNavigation.test.ts · malformed event targets fail safely before touching session storage or metadata | 同文件按 v3 目录核实项目、无项目、子会话、归档、缺失、迟到记录和非法 ID。磁盘游标循环和旧别名已无入口。 |
| renderer/app/notificationSessionNavigation.test.ts · maps engine ids to existing local ids without querying native disk for external sessions | 同文件按 v3 目录核实项目、无项目、子会话、归档、缺失、迟到记录和非法 ID。磁盘游标循环和旧别名已无入口。 |
| renderer/app/notificationSessionNavigation.test.ts · recovers fresh persisted indices and no-project ownership after renderer reload | 同文件按 v3 目录核实项目、无项目、子会话、归档、缺失、迟到记录和非法 ID。磁盘游标循环和旧别名已无入口。 |
| renderer/app/notificationSessionNavigation.test.ts · refuses archived or recently deleted rows instead of selecting a blank draft | 同文件按 v3 目录核实项目、无项目、子会话、归档、缺失、迟到记录和非法 ID。磁盘游标循环和旧别名已无入口。 |
| renderer/app/notificationSessionNavigation.test.ts · pages metadata and imports only the existing matching top-level session | 同文件按 v3 目录核实项目、无项目、子会话、归档、缺失、迟到记录和非法 ID。磁盘游标循环和旧别名已无入口。 |
| renderer/app/notificationSessionNavigation.test.ts · missing ids, child-only metadata and malformed pagination fail closed | 同文件按 v3 目录核实项目、无项目、子会话、归档、缺失、迟到记录和非法 ID。磁盘游标循环和旧别名已无入口。 |
| renderer/app/notificationSessionNavigation.test.ts · rechecks durable identity when indexing changes during the metadata request | 同文件按 v3 目录核实项目、无项目、子会话、归档、缺失、迟到记录和非法 ID。磁盘游标循环和旧别名已无入口。 |
| renderer/app/useAutomationSessionImport.test.tsx · registers a running session without reading its history | 同文件通过 useSessionIndices 验证目录出现、运行、结束及撤权。没有自动化历史导入或回填。 |
| renderer/app/useAutomationSessionImport.test.tsx · registers a completed session even while transcript IO is unavailable | 同文件通过 useSessionIndices 验证目录出现、运行、结束及撤权。没有自动化历史导入或回填。 |
| renderer/app/useBucketOverrides.test.tsx · a second window saving its Session model keeps the first window's saved model | 同文件验证目录条目更新、窗口草稿隔离、删除以及旧键原样保留。 |
| renderer/app/useBucketOverrides.test.tsx · a window adopts another window's saved choice and keeps its own draft choice | 同文件验证目录条目更新、窗口草稿隔离、删除以及旧键原样保留。 |
| renderer/app/useHostSubscriptions.test.tsx · automation %s retains its actual terminal status %s | 同文件直接发布授权行，验证权限与模型更新、迟到公告、运行结束和撤权。手机公告不提供设置，原始结束原因不再由桌面换算成目录状态。 |
| renderer/app/useHostSubscriptions.test.tsx · an explicit mobile restriction is retained for its own session | 同文件直接发布授权行，验证权限与模型更新、迟到公告、运行结束和撤权。手机公告不提供设置，原始结束原因不再由桌面换算成目录状态。 |
| renderer/app/useHostSubscriptions.test.tsx · a Host-accepted mobile model becomes that session's Desktop model | 同文件直接发布授权行，验证权限与模型更新、迟到公告、运行结束和撤权。手机公告不提供设置，原始结束原因不再由桌面换算成目录状态。 |
| renderer/app/useHostSubscriptions.test.tsx · mobile settings received before their bucket exists are all adopted with the session | 同文件直接发布授权行，验证权限与模型更新、迟到公告、运行结束和撤权。手机公告不提供设置，原始结束原因不再由桌面换算成目录状态。 |
| renderer/app/useHostSubscriptions.test.tsx · a new mobile default is installed before adoption can publish the Desktop bypass default | 同文件直接发布授权行，验证权限与模型更新、迟到公告、运行结束和撤权。手机公告不提供设置，原始结束原因不再由桌面换算成目录状态。 |
| renderer/app/useHostSubscriptions.test.tsx · an explicit mobile mode received before its bucket exists survives first adoption | 同文件直接发布授权行，验证权限与模型更新、迟到公告、运行结束和撤权。手机公告不提供设置，原始结束原因不再由桌面换算成目录状态。 |
| renderer/app/useHostSubscriptions.test.tsx · the latest explicit mode during project lookup wins over the announcement | 同文件直接发布授权行，验证权限与模型更新、迟到公告、运行结束和撤权。手机公告不提供设置，原始结束原因不再由桌面换算成目录状态。 |
| renderer/app/useHostSubscriptions.test.tsx · a delayed duplicate announcement cannot overwrite a later explicit mobile choice | 同文件直接发布授权行，验证权限与模型更新、迟到公告、运行结束和撤权。手机公告不提供设置，原始结束原因不再由桌面换算成目录状态。 |
| renderer/app/useHostSubscriptions.test.tsx · existing Desktop sessions keep their choice while new explicit mobile events still apply | 同文件直接发布授权行，验证权限与模型更新、迟到公告、运行结束和撤权。手机公告不提供设置，原始结束原因不再由桌面换算成目录状态。 |
| renderer/app/useNotificationSessionNavigation.test.tsx · native clicks and history actions map to the same local conversation | 同文件及 notificationSessionNavigation.test.ts 验证通知、并发点击、失败、卸载及授权结果。磁盘导入与本地别名已移除。 |
| renderer/app/useNotificationSessionNavigation.test.tsx · missing or deleted targets show an explanation without opening any conversation | 同文件及 notificationSessionNavigation.test.ts 验证通知、并发点击、失败、卸载及授权结果。磁盘导入与本地别名已移除。 |
| renderer/app/useNotificationSessionNavigation.test.tsx · an existing disk record uses the normal disk-session importer | 同文件及 notificationSessionNavigation.test.ts 验证通知、并发点击、失败、卸载及授权结果。磁盘导入与本地别名已移除。 |
| renderer/app/useNotificationSessionNavigation.test.tsx · an unreadable metadata catalog reports the target as unavailable | 同文件及 notificationSessionNavigation.test.ts 验证通知、并发点击、失败、卸载及授权结果。磁盘导入与本地别名已移除。 |
| renderer/app/useNotificationSessionNavigation.test.tsx · a later click wins over an earlier metadata lookup | 同文件及 notificationSessionNavigation.test.ts 验证通知、并发点击、失败、卸载及授权结果。磁盘导入与本地别名已移除。 |
| renderer/app/useNotificationSessionNavigation.test.tsx · a disk importer waiting for roots cannot override a newer indexed notification click | 同文件及 notificationSessionNavigation.test.ts 验证通知、并发点击、失败、卸载及授权结果。磁盘导入与本地别名已移除。 |
| renderer/app/useNotificationSessionNavigation.test.tsx · a current disk importer revalidates metadata and opens the existing disk conversation | 同文件及 notificationSessionNavigation.test.ts 验证通知、并发点击、失败、卸载及授权结果。磁盘导入与本地别名已移除。 |
| renderer/app/useNotificationSessionNavigation.test.tsx · disk metadata deleted during root resolution cannot be resurrected by the importer | 同文件及 notificationSessionNavigation.test.ts 验证通知、并发点击、失败、卸载及授权结果。磁盘导入与本地别名已移除。 |
| renderer/app/useNotificationSessionNavigation.test.tsx · unmount while the disk importer waits for roots prevents import and selection | 同文件及 notificationSessionNavigation.test.ts 验证通知、并发点击、失败、卸载及授权结果。磁盘导入与本地别名已移除。 |
| renderer/app/useNotificationSessionNavigation.test.tsx · unmount removes both subscriptions and ignores pending lookups | 同文件及 notificationSessionNavigation.test.ts 验证通知、并发点击、失败、卸载及授权结果。磁盘导入与本地别名已移除。 |
| renderer/app/useSessionHistorySync.test.tsx · renames every canonical engine alias while preserving a coincident UI id bound elsewhere | 同文件验证改名、重置和删除隔离。标题由共享目录发布，移除重命名回调、多别名传播和本地空标题翻译。 |
| renderer/app/useSessionHistorySync.test.tsx · a workbench snapshot cannot rewind a Host rename or propagate it to a rebound alias | 同文件验证改名、重置和删除隔离。标题由共享目录发布，移除重命名回调、多别名传播和本地空标题翻译。 |
| renderer/app/useSessionHistorySync.test.tsx · a retained success callback uses the latest localized empty-title fallback | 同文件验证改名、重置和删除隔离。标题由共享目录发布，移除重命名回调、多别名传播和本地空标题翻译。 |
| renderer/app/useSessionHistorySync.test.tsx · deleting a different session preserves the Host title only in loaded aliases | 同文件验证改名、重置和删除隔离。标题由共享目录发布，移除重命名回调、多别名传播和本地空标题翻译。 |
| renderer/app/useSessionNavigation.projects.test.tsx · %s imports history before awaiting local runtime activation | 同文件在共享目录刷新和运行时激活之间验证选择意图，取消后不覆盖新会话。 |
| renderer/app/useSessionNavigation.projects.test.tsx · history uses its reserved intent through disk import and reports a successful selection | 同文件在共享目录刷新和运行时激活之间验证选择意图，取消后不覆盖新会话。 |
| renderer/archiveAllSessions.test.ts · flags every session archived and stamps the project label | 同文件改为归档、移除后隐藏、重新挂载且获授权后恢复可见，选择保持为空。项目标签与扫描本地键已删除。拒绝和并发另见 useSessionNavigation.mutations.test.tsx。 |
| renderer/archiveAllSessions.test.ts · persists across a reload (label + archived flags survive) | 同文件改为归档、移除后隐藏、重新挂载且获授权后恢复可见，选择保持为空。项目标签与扫描本地键已删除。拒绝和并发另见 useSessionNavigation.mutations.test.tsx。 |
| renderer/archiveAllSessions.test.ts · is idempotent — re-archiving an already-archived index is a no-op on flags | 同文件改为归档、移除后隐藏、重新挂载且获授权后恢复可见，选择保持为空。项目标签与扫描本地键已删除。拒绝和并发另见 useSessionNavigation.mutations.test.tsx。 |
| renderer/archiveAllSessions.test.ts · handles an empty index without throwing | 同文件改为归档、移除后隐藏、重新挂载且获授权后恢复可见，选择保持为空。项目标签与扫描本地键已删除。拒绝和并发另见 useSessionNavigation.mutations.test.tsx。 |
| renderer/archiveAllSessions.test.ts · does NOT stamp deletedProjectLabel on a normal index that was never deleted | 同文件改为归档、移除后隐藏、重新挂载且获授权后恢复可见，选择保持为空。项目标签与扫描本地键已删除。拒绝和并发另见 useSessionNavigation.mutations.test.tsx。 |
| renderer/archiveAllSessions.test.ts · returns deleted-project indices not in the live repo set | 同文件改为归档、移除后隐藏、重新挂载且获授权后恢复可见，选择保持为空。项目标签与扫描本地键已删除。拒绝和并发另见 useSessionNavigation.mutations.test.tsx。 |
| renderer/archiveAllSessions.test.ts · ignores live repos and the no-repo bucket | 同文件改为归档、移除后隐藏、重新挂载且获授权后恢复可见，选择保持为空。项目标签与扫描本地键已删除。拒绝和并发另见 useSessionNavigation.mutations.test.tsx。 |
| renderer/archiveAllSessions.test.ts · ignores stale indices that were never delete-stamped | 同文件改为归档、移除后隐藏、重新挂载且获授权后恢复可见，选择保持为空。项目标签与扫描本地键已删除。拒绝和并发另见 useSessionNavigation.mutations.test.tsx。 |
| renderer/overridePersistence.test.ts · persists a bucket→value map and reads it back identically | useBucketOverrides.test.tsx 和 AppDraftOverrides.test.tsx 验证权限、模型与 Goal 开关。删除旧键的序列化和容错测试。 |
| renderer/overridePersistence.test.ts · survives a simulated refresh: a saved override is still there after a fresh load | useBucketOverrides.test.tsx 和 AppDraftOverrides.test.tsx 验证权限、模型与 Goal 开关。删除旧键的序列化和容错测试。 |
| renderer/overridePersistence.test.ts · returns an empty object when nothing was saved | useBucketOverrides.test.tsx 和 AppDraftOverrides.test.tsx 验证权限、模型与 Goal 开关。删除旧键的序列化和容错测试。 |
| renderer/overridePersistence.test.ts · clears the storage key when saving an empty map (no clutter) | useBucketOverrides.test.tsx 和 AppDraftOverrides.test.tsx 验证权限、模型与 Goal 开关。删除旧键的序列化和容错测试。 |
| renderer/overridePersistence.test.ts · keeps separate namespaces (permission vs model) from colliding | useBucketOverrides.test.tsx 和 AppDraftOverrides.test.tsx 验证权限、模型与 Goal 开关。删除旧键的序列化和容错测试。 |
| renderer/overridePersistence.test.ts · returns an empty object on corrupt JSON instead of throwing | useBucketOverrides.test.tsx 和 AppDraftOverrides.test.tsx 验证权限、模型与 Goal 开关。删除旧键的序列化和容错测试。 |
| renderer/overridePersistence.test.ts · strips the shared draft bucket (<repo>::_none_) so a draft choice never persists | useBucketOverrides.test.tsx 和 AppDraftOverrides.test.tsx 验证权限、模型与 Goal 开关。删除旧键的序列化和容错测试。 |
| renderer/overridePersistence.test.ts · clears the key when the only override is a draft bucket | useBucketOverrides.test.tsx 和 AppDraftOverrides.test.tsx 验证权限、模型与 Goal 开关。删除旧键的序列化和容错测试。 |
| renderer/overridePersistence.test.ts · strips ephemeral quick-chat buckets instead of persisting access elevation | useBucketOverrides.test.tsx 和 AppDraftOverrides.test.tsx 验证权限、模型与 Goal 开关。删除旧键的序列化和容错测试。 |
| renderer/sessionPersistence.test.ts · imports all legacy indices before removing them, leaving every other key untouched | 同文件验证每窗最近 ID、改名不抢选择、远端删除清空及额度不足。删除 JSON 导入、差异补丁、项目索引搬迁和刷盘重试。 |
| renderer/sessionPersistence.test.ts · emits only changed row fields and retains local edits while another window adds and pins rows | 同文件验证每窗最近 ID、改名不抢选择、远端删除清空及额度不足。删除 JSON 导入、差异补丁、项目索引搬迁和刷盘重试。 |
| renderer/sessionPersistence.test.ts · another window's selection updates the shared catalog without moving this window's Session | 同文件验证每窗最近 ID、改名不抢选择、远端删除清空及额度不足。删除 JSON 导入、差异补丁、项目索引搬迁和刷盘重试。 |
| renderer/sessionPersistence.test.ts · failed writes remain visible, notify errors, reject flush and retry without losing queued edits | 同文件验证每窗最近 ID、改名不抢选择、远端删除清空及额度不足。删除 JSON 导入、差异补丁、项目索引搬迁和刷盘重试。 |
| renderer/sessionPersistence.test.ts · ignores stale catalog snapshots and explicitly deletes rows without replacing another row | 同文件验证每窗最近 ID、改名不抢选择、远端删除清空及额度不足。删除 JSON 导入、差异补丁、项目索引搬迁和刷盘重试。 |
| renderer/sessionPersistence.test.ts · an empty installation acknowledges legacy migration once instead of leaving stale import open | 同文件验证每窗最近 ID、改名不抢选择、远端删除清空及额度不足。删除 JSON 导入、差异补丁、项目索引搬迁和刷盘重试。 |
| renderer/sessionPersistence.test.ts · a remote deletion does not resurrect an incomplete row from a pending local field edit | 同文件验证每窗最近 ID、改名不抢选择、远端删除清空及额度不足。删除 JSON 导入、差异补丁、项目索引搬迁和刷盘重试。 |
| renderer/sessionPersistence.test.ts · project migration commits the destination catalog before emptying the source | 同文件验证每窗最近 ID、改名不抢选择、远端删除清空及额度不足。删除 JSON 导入、差异补丁、项目索引搬迁和刷盘重试。 |
| renderer/task-inbox/taskInboxViewModel.test.ts · engine IDs resolve to the actual UI Session, including no-project bucket | 同文件改为按原始 ID 请求目录导航，缺失不导入，保留来源详情回退。 |
| renderer/task-inbox/taskInboxViewModel.test.ts · disk pagination finds and imports the original Session metadata | 同文件改为按原始 ID 请求目录导航，缺失不导入，保留来源详情回退。 |
| renderer/transcripts.quota.test.ts · keeps the new identity in memory while storage is full and persists it once storage recovers | sessionPersistence.test.ts 验证存储写满时内存选择可用。旧转录缓存及逐出策略已删。 |
| renderer/transcripts.quota.test.ts · a successful index write from another window supersedes an unpersisted fallback | sessionPersistence.test.ts 验证存储写满时内存选择可用。旧转录缓存及逐出策略已删。 |
| renderer/transcripts.test.ts · continues to read and write the legacy session-index key | sessionPersistence.test.ts 和 archiveAllSessions.test.ts 验证草稿、选择、删除及归档。置顶归入 v3 元数据，删除旧键写入要求。 |
| renderer/transcripts.test.ts · normalizes a dangling persisted active session to draft | sessionPersistence.test.ts 和 archiveAllSessions.test.ts 验证草稿、选择、删除及归档。置顶归入 v3 元数据，删除旧键写入要求。 |
| renderer/transcripts.test.ts · preserves an explicit draft when live sessions still exist | sessionPersistence.test.ts 和 archiveAllSessions.test.ts 验证草稿、选择、删除及归档。置顶归入 v3 元数据，删除旧键写入要求。 |
| renderer/transcripts.test.ts · keeps a legacy index without an active field in draft | sessionPersistence.test.ts 和 archiveAllSessions.test.ts 验证草稿、选择、删除及归档。置顶归入 v3 元数据，删除旧键写入要求。 |
| renderer/transcripts.test.ts · normalizes an archived persisted active session to draft | sessionPersistence.test.ts 和 archiveAllSessions.test.ts 验证草稿、选择、删除及归档。置顶归入 v3 元数据，删除旧键写入要求。 |
| renderer/transcripts.test.ts · deleting the active session enters draft instead of selecting an archived session | sessionPersistence.test.ts 和 archiveAllSessions.test.ts 验证草稿、选择、删除及归档。置顶归入 v3 元数据，删除旧键写入要求。 |
| renderer/transcripts.test.ts · clears the active session when archiving it or archiving the whole project | sessionPersistence.test.ts 和 archiveAllSessions.test.ts 验证草稿、选择、删除及归档。置顶归入 v3 元数据，删除旧键写入要求。 |
| renderer/transcripts.test.ts · refuses to activate archived or missing sessions | sessionPersistence.test.ts 和 archiveAllSessions.test.ts 验证草稿、选择、删除及归档。置顶归入 v3 元数据，删除旧键写入要求。 |
| renderer/transcripts.test.ts · persists explicit unstarted conversations and retires the marker when the engine binds | sessionPersistence.test.ts 和 archiveAllSessions.test.ts 验证草稿、选择、删除及归档。置顶归入 v3 元数据，删除旧键写入要求。 |
| renderer/transcripts.test.ts · persists Session pinning without changing last activity | sessionPersistence.test.ts 和 archiveAllSessions.test.ts 验证草稿、选择、删除及归档。置顶归入 v3 元数据，删除旧键写入要求。 |
| renderer/AppCodexSession.test.tsx · backfills and opens a disk conversation when localStorage is full | 同文件验证配额不足时打开授权目录及 Codex 首发。已取消本地目录写入前置条件，删除其延迟、失败与等待中停止的模拟。登记和未送达分别见 useRunController.launch.test.tsx 和 useRunController.delivery.test.tsx。 |
| renderer/AppCodexSession.test.tsx · waits for Main to persist the session before starting Codex with a full browser cache | 同文件验证配额不足时打开授权目录及 Codex 首发。已取消本地目录写入前置条件，删除其延迟、失败与等待中停止的模拟。登记和未送达分别见 useRunController.launch.test.tsx 和 useRunController.delivery.test.tsx。 |
| renderer/AppCodexSession.test.tsx · keeps a failed session save visible and never starts Codex | 同文件验证配额不足时打开授权目录及 Codex 首发。已取消本地目录写入前置条件，删除其延迟、失败与等待中停止的模拟。登记和未送达分别见 useRunController.launch.test.tsx 和 useRunController.delivery.test.tsx。 |
| renderer/AppCodexSession.test.tsx · honors Stop while the new session is waiting for its durable save | 同文件验证配额不足时打开授权目录及 Codex 首发。已取消本地目录写入前置条件，删除其延迟、失败与等待中停止的模拟。登记和未送达分别见 useRunController.launch.test.tsx 和 useRunController.delivery.test.tsx。 |

## 主聊天 Goal

下表同时覆盖 renderer/app/useWorkbenchFeed.goal.test.tsx 和 renderer/messages/session/migrated/workbenchGoal.items.test.tsx。两者共用 workbenchGoal.fixture.tsx，分别验证已有窗口内状态和初次打开时的视图。旧的并发读取已删除，更新顺序由订阅编号和连接决定。

| 原测试 | 新测试或删除原因 |
| --- | --- |
| renderer/app/useWorkbenchFeed.goal.test.tsx · 11.1 a successful empty Goal read clears the cached Goal bar after the feed opens | 11.1 验证明确空值清除控制栏，历史条目保留。 |
| renderer/app/useWorkbenchFeed.goal.test.tsx · 11.2 the same canonical Goal keeps its identity and paused bar and control | 11.2 验证当前目标身份、暂停状态和恢复按钮。 |
| renderer/app/useWorkbenchFeed.goal.test.tsx · `${name} (${order})` | 11.3–4 和 11.3–6 覆盖新目标和新修订，分别让旧订阅通知先到和后到。 |
| renderer/app/useWorkbenchFeed.goal.test.tsx · 11.4 an older revision answer cannot replace the newer revision | mainChatLocal.test.ts 验证同一批次的旧修订无法回退新状态，11.3–4 验证换订阅。 |
| renderer/app/useWorkbenchFeed.goal.test.tsx · 11.5 a new stream and its Goal survive the old empty read | 11.5–6 和 11.3–6 验证换流、新目标及旧通知乱序。 |
| renderer/app/useWorkbenchFeed.goal.test.tsx · 11.6 a new stream protects the same Goal identity and revision from an old empty read | 11.5–6 验证换流后同身份和修订仍能抵御旧连接的空状态。 |
| renderer/app/useWorkbenchFeed.goal.test.tsx · `11.7 a late empty read from A cannot clear the newly selected B (${order})` | 11.7 在线及离线切至 B，A 的迟到通知无效。 |
| renderer/app/useWorkbenchFeed.goal.test.tsx · 11.8 a rejected Goal read keeps the cached Goal bar | 11.8–9 缺失状态时保留上一次核实的 Goal。已无独立读取的拒绝分支。 |
| renderer/app/useWorkbenchFeed.goal.test.tsx · 11.9 a failed Goal read keeps the cached Goal bar | 11.8–9 缺失状态时保留控制栏。独立读取的失败回执已删除。 |
| renderer/app/useWorkbenchFeed.goal.test.tsx · `reconnect rereads the Goal once (${label}, old answer ${order})` | 11.5–6 分别覆盖流式和已完成轮，重连只建一次订阅，旧通知按两种顺序到达。 |
| renderer/app/useWorkbenchFeed.goal.test.tsx · an empty answer on the new connection clears the Goal after a completed turn | 11.5–6 和 11.8–9 覆盖已完成轮重连后明确空值。 |
| renderer/app/useWorkbenchFeed.goal.test.tsx · a failed read on the new connection keeps the Goal and is not retried | 11.8–9 重连缺少状态时保留原值，核对订阅次数，无额外读取。 |
| renderer/app/useWorkbenchFeed.goal.test.tsx · two consecutive reconnections read once each and drop old answers in any order | 11.8–9 验证连续两次重连，两份过期通知均不生效。 |
| renderer/app/useWorkbenchFeed.goal.test.tsx · identical notices on one connection do not multiply Goal reads | duplicate statuses 验证重复状态不增加订阅，恢复执行后清掉已回答的问题。 |
| renderer/app/useWorkbenchFeed.goal.test.tsx · no Goal read while offline; the new connection reads the selected Session only | 11.7 离线切换时不订阅，恢复后只订阅选中会话。 |
| renderer/app/useWorkbenchFeed.goal.test.tsx · a revoked Session ignores its pending Goal read | 11.8–9 和撤权测试分别验证旧通知不能改动或恢复已撤权的目标。 |
| renderer/messages/session/migrated/workbenchGoal.items.test.tsx · 11.2 the canonical Goal read restores identity, paused bar and control | 11.2 验证当前目标身份、暂停状态和恢复按钮。 |
| renderer/messages/session/migrated/workbenchGoal.items.test.tsx · `${name} (${order})` | 11.3–4 和 11.3–6 覆盖新目标和新修订，分别让旧订阅通知先到和后到。 |
| renderer/messages/session/migrated/workbenchGoal.items.test.tsx · 11.4 an older revision answer cannot replace the newer revision | mainChatLocal.test.ts 验证同一批次的旧修订无法回退新状态，11.3–4 验证换订阅。 |
| renderer/messages/session/migrated/workbenchGoal.items.test.tsx · 11.5 a new stream and its Goal survive the old connection's answer | 11.5–6 和 11.3–6 验证换流、新目标及旧通知乱序。 |
| renderer/messages/session/migrated/workbenchGoal.items.test.tsx · 11.6 a new stream protects the same Goal identity and revision from an old empty read | 11.5–6 验证换流后同身份和修订仍能抵御旧连接的空状态。 |
| renderer/messages/session/migrated/workbenchGoal.items.test.tsx · `11.7 a late answer from A cannot reach the newly selected B (${order})` | 11.7 在线及离线切至 B，A 的迟到通知无效。 |
| renderer/messages/session/migrated/workbenchGoal.items.test.tsx · `11.${label === "rejected" ? 8 : 9} a ${label} Goal read keeps the shown Goal bar` | 11.8–9 缺失状态时保留上一次核实的 Goal。已无独立读取的拒绝分支。 |
| renderer/messages/session/migrated/workbenchGoal.items.test.tsx · `reconnect rereads the Goal once (${label}, old answer ${order})` | 11.5–6 分别覆盖流式和已完成轮，重连只建一次订阅，旧通知按两种顺序到达。 |
| renderer/messages/session/migrated/workbenchGoal.items.test.tsx · an empty answer on the new connection clears the Goal after a completed turn | 11.5–6 和 11.8–9 覆盖已完成轮重连后明确空值。 |
| renderer/messages/session/migrated/workbenchGoal.items.test.tsx · a failed read on the new connection keeps the Goal and is not retried | 11.8–9 重连缺少状态时保留原值，核对订阅次数，无额外读取。 |
| renderer/messages/session/migrated/workbenchGoal.items.test.tsx · two consecutive reconnections read once each and drop old answers in any order | 11.8–9 验证连续两次重连，两份过期通知均不生效。 |
| renderer/messages/session/migrated/workbenchGoal.items.test.tsx · identical notices on one connection do not multiply Goal reads | duplicate statuses 验证重复状态不增加订阅，恢复执行后清掉已回答的问题。 |
| renderer/messages/session/migrated/workbenchGoal.items.test.tsx · no Goal read while offline; the new connection reads the selected Session only | 11.7 离线切换时不订阅，恢复后只订阅选中会话。 |
| renderer/messages/session/migrated/workbenchGoal.items.test.tsx · a revoked Session ignores its pending Goal read | 11.8–9 和撤权测试分别验证旧通知不能改动或恢复已撤权的目标。 |
| mainChatLocal 的目标读取围栏 | 同文件验证有序状态替换问题字段、旧的操作回执不能回滚新目标 |

## 主聊天显示和翻页

| 原测试 | 新测试或删除原因 |
| --- | --- |
| renderer/ChatView.composer-variant.test.tsx · keeps the earlier-history action inside the conversation stream | 同文件验证只渲染一次客户端视图。messages/session/migrated/useTranscriptBuckets.items.test.tsx 的 only the newest page 验证翻页、顺序和去重。 |
| 同文件 · shows retry after an initial history failure instead of a fresh-chat welcome | 同文件验证 loading、failed 不闪欢迎页。messages/session/SessionMessages.test.tsx 的 loading, unpublished, empty, failed retry and revoked 验证重试。 |
| 同文件 · disables an in-progress page request | messages/session/migrated/useTranscriptBuckets.items.test.tsx 的 a live turn arriving while an earlier page loads 增加按钮禁用断言，保留双击只请求一次及实时消息顺序。 |
| renderer/ChatView.attachment-quantity-fallback.test.tsx 的 MessageStream 桩 | 只移除无调用方的模块桩，原数量限制与附件回退测试保留。 |
| renderer/chat/linkResourceIntents.test.ts 的子代理工具结果及伪造文本 | 同文件改为独立工具条目，增加 v3 提交身份、父子位置、截断和状态的验证。 |
| renderer/AppQuickChat.test.tsx 的主会话问答 | 同文件保留主会话与两份快聊的路由及回执测试。useWorkbenchFeed.goal.test.tsx 用真实客户端验证停靠区必须同时匹配请求、工具、会话和未完成条目。 |
| main/session-output-history-recovery.test.ts · backs up recovery evidence only for the canonical project and Session | 同文件改为 recovery ignores old renderer caches，验证即使项目和会话 ID 匹配，恢复也不读取、复制、删除或改写旧缓存。恢复本身仍保留 Host 确认、写入围栏和登记校验。 |
