# 用量账本按会话存储与索引

- 日期：2026-11-30
- 状态：已实施（分支 `claude/core/usage-ledger-per-session`），与设计的差异见第 11 节
- 基线：`origin/main` @ `412771458`（文中行号以此为准）
- 相关：[第 17 章 Host 进程与存储层](../../architecture/17-host-process-and-storage.md)
- 路径约定：`core/…`、`desktop/…`、`server/…` 分别指 `packages/<包>/src/…`

## 1. 问题

### 1.1 症状

App 重启后发出的第一条消息，要等 5–35 秒才发出模型请求，期间界面没有任何输出。引擎日志 `engine.prep_timing` 里，`costStateMs` 几乎占满了全部准备时间。同一个 worker 进程后续的运行只要几十毫秒。

### 1.2 原因

1. 运行开始时，`core/engine/engine.ts:1968-1969` 同步调用 `usageCostState()`，经 `UsageLedger.sessionState()` 走到 `summary({ scope: "session" })`（`core/cost-ledger/store.ts:416`）。
2. `summary` 列出 `sessions/.usage-ledger/<ns>/` 下**全安装**的收据，逐个 lstat、读取、解析，最后才按会话过滤。新会话的结果是 0，也要把全部收据读一遍。
3. 解析结果只缓存在进程内存里，所以每次重启后的第一次运行都是全量冷读。本机的终端安全软件会扫描首次打开的文件，冷读比热读慢约 10 倍。
4. 读取用的是同步 API，跑在 worker 主线程上，期间整个 worker 停摆。
5. 同一份汇总还会在这些地方重新计算：每轮结束（`engine.ts:3717`）；收尾（`core/engine/run-finalize.ts:417`，以及 `engine.ts:4067`、`4105`）；记录辅助用量和压缩用量（`engine.ts:1378`、`4038`、`4471`）。

### 1.3 算出来的汇总几乎没人读

- 汇总写进 state.json 的 `costState.summary`。其他代码只用到其中的记账引用（`accountingSessionId` 等），而 `sessionReference()`（`store.ts:372`）不读任何文件就能给出这些字段。
- 读 `summary` 的只有三处：
  - 老会话缓存计数的迁移（`core/session/usage.ts:21`）；
  - 外部运行接入时沿用旧快照（`desktop/main/external-runtime-operations.ts:74`）；
  - 两个 e2e 脚本。
- 界面上的缓存计数来自 state.json 里的累计计数。用量页在 Host 的历史 worker 里按需全量扫描（`desktop/main/usage-history-service.ts:31`）。TUI 的会话花费经协议 `usage` 查询同步全量扫描。
- 外部运行在 780c60aa2 里已经改为只写引用，当时的注释记录了同样的冻结问题，原生引擎没有跟着改。

### 1.4 结构问题

- 账本在第 17 章的存储体系之外：所有会话的收据平铺在同一个目录，只增不删，每个读取方都各自全量扫描。
- `summary` 默认最多取 `MAX_RECEIPTS`（1 万）张：先按 requestId 排序，再截断。全安装的收据超过 1 万张后，会话汇总会悄悄变得不完整，只标记 `partial`。

## 2. 目标与不做

**目标**

- 收据按会话存进会话数据根；Desktop 在 `state.sqlite` 里建可重建的用量索引。
- 会话范围的读取只读这个会话（以及子孙会话）的收据；Desktop 的全局查询走索引。只有 TUI 和 serve 里用户明确发起的全局查询，才会读全部收据。
- 运行开始、每轮结束、收尾这些关键路径不读收据。
- state.json 不再保存会过期的汇总副本。

**不做**

- 不兼容旧版本。旧版本读不到新位置的收据。
- 不处理"删除会话时恰好还有请求在写收据"的情况。那次写入失败，这一笔不记。
- state.json 里的累计计数（`tokenUsage`、`cumulative*`）不动。它们是增量维护的，不扫盘。
- `.model-traces` 这次不动。
- TUI 和 serve 不接 SQLite。

## 3. 落盘与写入

### 3.1 布局

```
sessions/<会话>/usage/<requestId>.json                   会话目录存在
sessions/.usage-ledger/sessions/<会话>/<requestId>.json  会话目录不存在：已删除的会话、只在内存里的会话
```

`sessions/` 这一层子目录，用来和迁移完成前还在的旧目录 `.usage-ledger/<ns>/` 分开，免得对账把旧目录当成一个会话。

- 收据的 JSON 内容和文件名都不变。`namespace` 仍在 JSON 里，读取时照常校验；路径里不再有命名空间哈希这一层，因为生产代码只用 `default`。
- 会话 ID 拼进路径前，先用 SessionManager 的会话 ID 校验；不合法的 ID 改用它的 SHA-256 做目录名。现有的 `textId` 只排除控制字符，不足以防止路径穿越。

### 3.2 写入（`UsageLedger.persist`，`store.ts:531`）

- 每次写入都按同一条规则选目录：会话目录存在，就写 `<会话>/usage/`；否则写 `.usage-ledger/sessions/<会话>/`。
- 写 `<会话>/usage/` 时，只创建 `usage/` 这一层（非递归），**绝不递归创建会话目录**。`.usage-ledger/sessions/<会话>/` 可以递归创建。
- 写法不变：先写临时文件再改名；外部收据仍用 link 防止重复写入。
- `read(id)` 和外部收据查重也按同样的规则，先查会话目录，再查 `.usage-ledger/sessions/<会话>/`。
- `UsageLedger` 的构造参数从 `storageDir` 改为会话根 `sessionsRoot`。现有的调用方传的都是 `join(root, ".usage-ledger")`。

### 3.3 删除

- `deleteSessionDir`（`server/sessions-service.ts:102`）和 `cleanupStaleQuickChatSessions`（`:129`）在删目录前，先把 `<会话>/usage/` 移到 `.usage-ledger/sessions/<会话>/`：目标不存在就整个目录改名，已存在就逐个文件改名。
- 移动失败时：用户发起的删除中止并报错；自动清理跳过这个会话，下次启动再试。
- Desktop 在删除文件之前，已经先关闭会话、停掉外部运行时（`desktop/main/shell/session-lifecycle.ts:88-98`）。

### 3.4 一次性迁移

- 新版本启动后在后台执行：逐张读出旧目录 `.usage-ledger/<ns>/` 里的收据，按 3.2 的规则改名移到所属位置，全部移完后删除旧目录。
- 异步、分批执行，不阻塞启动和对话。Desktop 由 Host 存储线程执行；TUI 和 serve 在引擎启动后执行。
- 重复执行、多个进程同时执行都安全：改名是原子的，遇到 ENOENT 说明已被别的进程移走，直接跳过。
- 单个文件失败就跳过，下次启动再试。旧目录还没清空时，查询不读旧目录，结果标记 `partial`。

## 4. 索引（仅 Desktop）

### 4.1 表

在 `core/storage/schema.ts` 的迁移数组末尾追加一项：

- `usage_requests`：`request_id`（主键）、`session_id`、`accounting_session_id`、`started_at`、`dir`、`file_size`、`file_mtime_ns`、`receipt_json`。在 `accounting_session_id`、`started_at`、`dir` 上建索引。
- `usage_ancestors`：`request_id`、`ancestor_accounting_id`，两列联合主键；在 `ancestor_accounting_id` 上建索引，用来算含子代理的花费。
- `usage_dirs`：`dir`（主键）、`mtime_ns`，记录每个 usage 目录的修改时间。

索引可以重建：删掉数据库后从文件重新建出。`receipt_json` 存校验过的收据，汇总时复用 `summarizeReceipts`（`core/cost-ledger/summary.ts:33`），不另写一套 SQL 聚合。

### 4.2 对账

由 Desktop 存储线程的固定命令执行（`desktop/main/task-inbox/task-storage-worker.ts`）。

- 列出所有 usage 目录：各会话的 `usage/`，以及 `.usage-ledger/sessions/` 下的各个子目录。
- 逐个 stat 这些目录，修改时间和 `usage_dirs` 一致就跳过；不一致才列出目录：新文件读入，大小或修改时间变了的重读，已消失的删掉对应行。按批在事务里提交。
- 时机：启动迁移完成后执行一次；之后每次用量查询前，先做一次增量对账。
- 对账失败不影响事实文件，下次对账时修复。

### 4.3 查询

- 用量页（`desktop/main/usage-history-service.ts`，跑在 Host 的历史 worker 线程）：先请求存储线程做增量对账，再用只读连接按范围、会话、是否含子代理、时间段取行，交给 `summarizeReceipts` 汇总。返回结构不变，渲染进程不用改。
- 存储不可用（JSON 模式）或索引还没建好时，退回 core 的文件读取（第 5 节）。

## 5. 不经过索引的读取（core）

- 会话范围：只读这个会话的两个位置。`includeChildren` 时先按 `parentSessionId` 找出子孙会话，再读它们的位置：Desktop 查会话索引；TUI 和 serve 扫描 state.json，成本和列出会话列表相同。
- 全局范围（TUI、serve 里用户明确发起的查询）：读所有 usage 目录。
- runtime 范围不变，只看内存里的记录。
- 文件读取仍受 `MAX_RECEIPTS` 限制，超出时标记 `partial`；走索引的查询不受这个限制。

## 6. state.json 与关键路径

- `usageCostState()`（`engine.ts:3902`）只返回 `sessionReference()`，有 `legacyStore` 时一并带上。这样第 1.2 节列出的所有调用点（`engine.ts:1378`、`1969`、`2258`、`3717`、`4038`、`4067`、`4105`、`4471`）都不再读收据。
- `costState` 不再写 `summary`。已有的旧 `summary` 在下次写入时被覆盖掉。
- 删掉 `summary` 的读取方：
  - `core/session/usage.ts:21` 的 `migrateCacheUsage`：老会话（`cacheUsageVersion` 不是 1）下次运行时从 0 开始统计缓存。现有代码在历史不完整时本来就是这样另起一段统计。
  - `desktop/main/external-runtime-operations.ts:74`：外部运行接入时只写引用。
  - `desktop/scripts/e2e-operation-read.mjs:644`、`:653` 和 `e2e-operation-resolution.mjs:381`：改为直接查账本。
- 保留 `engine.prep_timing` 里的 `costStateMs`，用于验收。

## 7. 出错处理

| 情况               | 处理                                                                   |
| ------------------ | ---------------------------------------------------------------------- |
| 收据写入失败       | 和现在一样计入 `persistenceErrors`，汇总标记 `partial`，不影响模型请求 |
| 删除与写入撞上     | 按写入失败处理，这一笔不记                                             |
| 迁移中单个文件失败 | 跳过，下次启动重试；旧目录清空前查询标记 `partial`                     |
| 删除前移动用量失败 | 用户发起的删除中止并报错；自动清理跳过，下次启动再试                   |
| 索引写入或对账失败 | 事实文件不受影响；查询退回文件读取；下次对账修复                       |

## 8. 测试与验收

**core**

- 会话目录存在时，收据写进 `<会话>/usage/`；不存在时，写进 `.usage-ledger/sessions/<会话>/`。
- 不会递归创建出已删除的会话目录。
- 不合法的会话 ID 不会写到会话根以外。
- 会话范围的查询不会打开其他会话的文件（注入读取函数来断言）。
- 迁移可以重复执行；两个进程同时迁移，结果正确且没有重复。
- 运行开始、每轮结束、收尾读取收据的次数为 0；state.json 的 `costState` 不含 `summary`。

**desktop**

- 删除会话前，用量被移到 `.usage-ledger/sessions/<会话>/`；移动失败时不删除目录。
- 对账覆盖新增、修改、删除，以及目录没变时跳过。
- 同一份夹具下，索引汇总和文件汇总的结果一致，包括含子代理和按时间分桶。

**性能**（使用与本机同一量级的冷文件夹具）

- `costStateMs` 小于 5ms，首次运行和后续运行都一样。
- 索引建好后，重启后第一次打开用量页小于 200ms。
- 首次迁移和建索引在后台完成，期间对话和界面不受影响。

## 9. 分步

1. **关键路径只写引用**（第 6 节）：单独就能消除重启后首条消息的卡顿，可以先合入。
2. **按会话落盘、删除时移动、一次性迁移**（第 3 节、第 5 节）。
3. **Desktop 用量索引和用量页查询**（第 4 节）。

## 10. 文档

- 第 17 章：第 6.2 节（0.12 之后迁入）的清单加入用量索引；第 6.3 节"保持文件"加入按会话存放的收据。
- `docs/architecture/03-core-llm-session-context.md:546` 中对 `costState` 的说明，改为"记账引用"。

## 11. 实施时的调整

- **老会话的缓存计数迁移保留。** `migrateCacheUsage` 在会话恢复时读磁盘上已有的旧 `summary`，早于运行开始覆盖 `costState`。不再写新的汇总，旧汇总会在下次写入时被覆盖掉，所以这里不需要删。
- **旧收据的一次性迁移由引擎运行时触发。** `EngineRuntime` 在启动 5 秒后，于后台执行（每个进程、每个会话根只执行一次）。Desktop 的 worker、TUI 和 serve 都会经过这里。Host 的存储线程只负责建索引。
- **有索引时，"含子代理"直接查祖先表**，不扫描 state.json 去找子孙会话。找子孙会话的 `descendantSessionIds` 只在没有索引时使用，放在 `cost-ledger/receipt-files.ts`。
- **对账按批进行。** 每次最多读 128 个有变化的收据文件。Host 启动 15 秒后在后台循环补建索引；每次用量查询前先对账一批，结果没追上时标记 `partial`。存储不可用时，用量页退回历史 worker 读文件。
- **内部入口新增 2 条导出语句**（`descendantSessionIds`、`detachSessionUsage`，以及 `reconcileUsageIndex`），架构预算从 135 调到 137。
