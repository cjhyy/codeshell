# 桌面窗口的房间历史读口 → 删除与迁移

CLI 房间视图已改读房间会话 `room-<roomId>`（4e17f57a7），渲染层不再调用窗口上的房间历史读口。本批删掉：

- 预加载：`rooms.history`、`rooms.onMessage`、`ccRoom.roomHistory`、`ccRoom.roomHistoryPage`、`ccRoom.onRoomMessage`、
  `ccRoom.onTranscriptRecovery`、`ccRoom.onTranscriptResumed`、`ccRoom.readHistory`、`ccRoom.readCodexHistory`，
  以及 `types.d.ts` 里的声明和 `RoomMessageWire`。`workbench-rooms.ts` 在 Host 重启后照旧重新订阅已确认的转录跟随，
  只是不再通知窗口（成功无事，失败只忘掉这条跟随）。
- Main：`native-rooms.ts` 向窗口推送的 `room:message`、`ccRoom:transcriptRecovery`；`remote.broadcast` 照旧发给手机。
- Host 窗口端口的业务读 `rooms/messages`、`rooms/historyPage`（`workbench-methods.ts`）与只为它服务的 `parseHistoryRequest`；
  窗口端口的 `ccRoom/history`（`cc-room-reads.ts` 的 `methods`，窗口只剩 `WindowCcRoomReads` = probe/sessions）；
  辅助窗口回退 IPC `register("ccRoom/history")`；预加载 `serviceDeadlines` 里的 `ccRoom/history`。

保留（第 7 步手机/网页仍在用）：原生业务调用 `rooms/messages`、`rooms/historyPage`（历史 worker、`native-rooms` 的 `roomHistory`、
Host `service.ts` 的 `history`、主进程监督的超时表）；`ccRoom/history` 的 `read`（Host 手机）与 `native`（`mobile-gateway` 的 `readCcRoom`）；
手机协议 `room.history`、`room.itemDetail`、`ccRoom.readHistory`；`room.message`、`room.recovery` 广播。

| 旧测试 / 断言 | 类别 | 新测试 / 引用 | 说明 |
|---|---|---|---|
| main/cc-room/linked-session-ipc.test.ts「Host history routes preserve cursor reads and resume frozen pages across restart」 | COVERED | packages/host/src/services/external-rooms/room-history.test.ts（分页游标跨重开续读、游标不能跨房间）；desktop/src/host/rooms/service.native.test.ts（手机 `room.history` 经真实 Host 进程） | 窗口路由已删；游标、冻结页、跨房间拒绝都在 RoomManager/RoomHistoryReader 本身 |
| main/cc-room/linked-session-ipc.test.ts「malformed page objects never enter either history storage path」 | MECHANISM REMOVED | 引用 packages/server/src/mobile-remote/mobile-client-event-validator.test.ts「Room pages bound view correlation, filter and opaque continuation fields」 | `parseHistoryRequest` 只服务已删的窗口路由；手机页请求由服务端校验器拒绝同类越界值 |
| main/desktop-host/server.test.ts「Room routes reject private authority fields…」里 `rooms/messages`（外来 `rootIdentity`）、`rooms/historyPage`（游标与 sinceSeq 并存）得 -32602 | MIGRATED | 同名用例 | 改为断言这两个方法在窗口端口上已不存在（-32601）；其余私有字段拒绝与文档撤销断言不变。两处替身里的 `history` 删除 |
| preload/desktop-host-client.test.ts「a Room subscription restores only a confirmed observation…」的 `onTranscriptResumed` 收到 `[roomId]`、`onTranscriptRecovery` 为空 | MECHANISM REMOVED | 同名用例 | 两个窗口通知已删；重启后只恢复已确认的跟随、参数带 `recoverySource`、换文档后不再恢复等断言保留 |
| preload/external-runtime-routing.test.ts「legacy room read methods…」的两次 `ccRoom/history` 原生 IPC | MIGRATED | 同名用例 | 删去两次调用与期望；新增断言窗口读口不再有 `readHistory`/`readCodexHistory` |
| scripts/smoke-desktop-host.mjs `ccRoom.readHistory(root,"../other",4)` 拒绝 "Invalid CLI history request" | MIGRATED | host/composition/cc-room-reads.test.ts「the phone's CLI history read rejects a session id outside the project before any I/O」 | 校验在 Host `read` 里，手机路径共用；新测试还验非法 limit、且不触发任何读 |
| scripts/smoke-desktop-host.mjs Main 暂停期间 `ccRoom.readHistory(mount,"host-cli-fixture",5)` 读到 "Host CLI transcript" | DIFFERS | 同脚本（只剩 `listSessions` 检查）；引用 packages/coding/src/cc-orchestrator/session-history.test.ts、main/mobile-remote/handle-cc-room-event.test.ts「CLI history pages backwards from a previous startIndex」 | 窗口已无 CLI 历史读口，冒烟只验 Main 暂停时 Host 仍答出 CLI 会话列表；转录内容的读取由单元测试覆盖，不再在冒烟里经真实 Host 验一遍 |
| （新增）窗口业务读只剩 probe/sessions | MIGRATED | host/composition/cc-room-reads.test.ts「windows can only probe and list CLI sessions; CLI history stays on the phone routes」 | 锁定删路由后的窗口与原生两组方法名 |
| scripts/e2e-workbench-rooms.mjs `rooms.history(id,1)`、`ccRoom.roomHistory(id,2)`、`roomHistoryPage` 两页拼出 1..3 且同一 snapshot | MECHANISM REMOVED | 引用 room-history.test.ts、service.native.test.ts | 预置的旧 `messages.jsonl` 房间没有会话日志，窗口改读房间会话后这几条读口已不存在；`messages.jsonl` 未被改写的断言保留 |
| scripts/e2e-workbench-rooms.mjs `onRoomMessage` 在真实 Host 重启后收到转录新增的那条消息 | MIGRATED（未在本机运行） | 同脚本 | 改为：文档换成 `loadReaderDocument` 的读者文档，自己持有 v3 读口；重启后轮询 `session-v2/sessions/open` + `items/list` 读 `room-<roomId>`，直到出现该条 `agentMessage`。仅 `node --check` |
| scripts/e2e-workbench-rooms.mjs 重启后 `rooms.history(roomId, roomCursor)` 恰好含一次该消息 | MIGRATED（未在本机运行） | 同脚本 | 改为房间会话里该文本的 `agentMessage` 恰好一条 |
| scripts/__fixtures__/hosted-rooms.ts、scripts/activity-history-worker.test.mjs | 不变 | — | 走的是保留的 Host `history` / worker `roomHistory`（手机路径） |

Summary：12 行 — MIGRATED 6（其中 2 行 e2e 未在本机运行）、COVERED 1、MECHANISM REMOVED 3、DIFFERS 1、不变 1。
