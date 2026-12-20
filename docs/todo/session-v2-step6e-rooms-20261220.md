# 第 6E 步 CLI 房间迁移核对

基于 `e9aae14af`，对应统一条目方案 §6、§6.1、§13.6 和 §13.7。

## 建议记入 §14

- Host 在授权打开外部 CLI 后启动跟踪。只读观察和未启动代理的空闲房间都适用，包含手机 `ccRoom.openSession` 的 `view: true`。等待房间会话登记完成后复核房间版本。关闭房间、接管、启动代理或退出 Host 时停止。关闭单个窗口不会关闭房间。重启只恢复回执，下一次授权打开才恢复跟踪。
- 首次从原始 transcript 或 rollout 的开头读完整记录，写入 `room-<roomId>` 的会话输出日志。新检查点目录与旧界面订阅的进度分开，避免跳过只给界面看过的前缀。后续校验原文件及已提交前缀，重建解析器的块序号，从已提交位置继续写入。未写完的行留待下次读取。
- 同一 CLI 条目用原始 `itemSource.itemId` 和原始块号识别。工具开始和结果可以共用一个 id，两种事件分别核对。冷启动从日志恢复来源标识和未结束的观察轮。没有共同 id 的记录无法仅凭 id 去重，特别是 §14 已记录的 Codex rollout 和 app-server 助手消息标识差异。
- 房间所有者在房间根目录的 `room-inputs.sqlite` 管理 `room_inputs(roomId, deviceId, clientMessageId, intentHash)`。按房间事务导入回执和完成标记。导入失败回滚，修复后下次启动重试。后续重试查表，输入仍保留发送前的占位保护。旧 `messages.jsonl` 留在原处，不追加、不作为历史展示。
- 房间附件按会话、轮、条目和附件 id 读取。旧房间序号和文件偏移地址被拒绝。手机房间详情使用独立的共享客户端观察，不改前台输入目标。
- 并行桌面任务合并前，`shared/workbench-rooms.ts` 暂留 preload 使用的五项类型，分别为 `ccRoom/history`、`rooms/messages`、`rooms/historyPage`、`rooms/subscribeTranscript` 和 `rooms/unsubscribeTranscript`。Host 未注册这些处理器。合并后删除 preload 的旧方法、重连恢复、空监听及类型，再删除相应共享声明。
- `renderer/cc-room/CCConversationView.tsx` 仍通过旧订阅快照补回卸载期间错过的审批。合并后按 §5.3 从 v3 `sessions/open` 的 pending 和 `session/status` 恢复。同步迁移 `preload/desktop-host-client.test.ts` 的旧订阅恢复用例。

## 旧测试与新断言

| 原覆盖点 | 接续测试 | 行为核对 |
| --- | --- | --- |
| Web 旧历史分页、消息转换、详情请求 | `useRemoteApp.test.tsx`、`mobileSessionReads.test.ts`、`DesktopApp.test.tsx` | 打开房间会话，拒绝迟到的上次选择，展开轮、按条目读取详情，答复、状态和错误顺序正确 |
| 房间浏览器的旧快照和增量 | `useRemoteApp.roomBrowser.test.tsx`、`useRoomBrowser.test.ts`、`mobileSessionReads.test.ts` | 详情独立观察，移除后忽略过期结果，前台选择和草稿不被替换 |
| 手机工具明细及旧差异解析 | `room-tool-detail.test.ts`、`itemDiff.test.ts`、`room-queue.test.ts` | v3 条目的完整命令结果、逐文件差异、延迟读取、队列目标 |
| CLI 历史窗口、旧文件尾部转换 | 两个 `session-history.test.ts` 和发现测试、`transcript-stream-events.test.ts` | 原始长文本、工具参数与结果、上下文过滤、最新 rollout、跨块 UTF-8、目录计数 |
| 订阅、取消、按窗口恢复观察 | `linked-session-observation-ipc.test.ts`、`transcript-subscriptions.test.ts`、`phone.test.ts` | 核验项目和委派身份，撤销期间不能启动，空闲打开先跟踪再回复，关闭和接管释放跟踪 |
| 旧快照与跟读衔接 | `transcript-polling.test.ts`、`transcript-recovery.test.ts`、`room-transcript-journal.test.ts` | 已有记录回填、断行、重启、替换与改写、并发关闭、接管重放去重 |
| Codex 房间消息降级、手机与 Host 的工具详情读口 | `room-journal.test.ts`、`codex-session-agent.test.ts`、`claude-session-agent.test.ts` | 从日志和投影核对完整文本、隐藏结果、逐文件差异、拒收、未完成轮与附件 |
| 历史文件写入、旧索引与追加成本 | `room-history.test.ts`、`room-manager.append-scaling.test.ts`、`room-receipt-index.test.ts` | 元数据原子写入，无新消息文件，导入不阻塞、冲突回滚、冷重试不读旧文件 |
| 队列从房间消息推断轮次结束 | `turn-queue-host.test.ts`、`room-input-receipts.test.ts` | 核对实际代理收到的输入和轮边界，丢回执、图片重试、异常退出、关闭与恢复 |
| 同设备多页面订阅身份及历史路由 | `remote-host-manager.test.ts`、`mobile-client-event-validator.test.ts`、`linked-session-ipc.test.ts` | 验证连接隔离、伪造身份被拒、旧命令被拒、旧路由未注册 |
| 旧附件下载 | `http-api.test.ts`、`desktop-web-session-attachment.mjs` | 旧地址不触发读取，v3 原图与缩略图可读，撤权中断在途请求 |
| 手机原始 CLI 观察与恢复 | `mobile-legacy-lifecycle.ts` | 经配对连接验证两种 CLI 的原有记录、增量、只读拒写、空闲重开与无代理执行 |
