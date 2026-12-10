# 17 · Host 进程与存储层改造（0.12 技术方案）

**0.12 主线，2026-12-03 核对。** rc.1 的 L1–L7 与后续的 #500 集成已合入，源码版本为 0.12.0-rc.5。外部运行时迁入 Host、由 Host 分发以及最终安装包的性能复测仍在推进。原候选的检查见 [PR 421](https://github.com/cjhyy/codeshell/pull/421)，后续场景见[桌面收尾计划](../todo/desktop-0.12-completion-plan-20261202.md)。
影响范围：`packages/desktop`（main、preload、renderer 接线）、`packages/host`、`packages/core`（会话索引、存储驱动）、`packages/coding`（外部 agent 会话绑定）、`packages/server`（worker 启动）、打包工具链。
决策变更：修改第 16 章第 10 节已定的第 2 条决策（「S1、S2 内嵌 HostRuntime」），见第 12 节。
版本策略：**0.11 线不再做性能改动，直接进入 0.12。** 止血分支 `fix/main-process-scroll-jank` 不单独合入，其中仍然适用的部分（外部绑定读缓存、开关缓存）在 L4/L6 迁入 Host 时复用。

## 0. 摘要

**问题**：Desktop 的数据和业务逻辑都跑在 Electron 主进程。同步读写、等锁、全量重建会卡住主线程；macOS 的输入事件经主进程路由，于是会话输出时滚动卡顿。任务中心每次都全量重建，没有隐藏或永久删除，也不跟随会话的归档和删除。已结束的任务会被元数据改动重新「顶起来」。

**方案**：参照 Codex 桌面端（数据库全部在独立的原生进程 `codex app-server` 里，界面通过 JSON-RPC 取数据），做三件事。

1. **进程**：数据层和业务逻辑搬到独立的 **Host 进程**（Electron `utilityProcess`）。渲染进程通过 **MessagePort** 直连 Host，主进程只管窗口和系统能力。
2. **存储**：引入 **SQLite**（Electron 45 自带的 `node:sqlite`）存放可重建的索引和投影。所有可能等锁的写入放在 Host 内的独立**存储线程**里。
3. **任务中心**：按变化增量更新；用户意图（隐藏、删除）和来源投影分开存；任务跟随会话的生命周期。

**已有实测**（附录 A）：

| 验证项                                            | 结果                                                                               |
| ------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Electron 45 下 `node:sqlite`                      | 可用。Node 24.22.3、SQLite 3.54.1；单行 upsert 0.16ms，热区查询 0.27ms             |
| 渲染进程经 MessagePort 直接查 Host 里的 SQLite    | 往返 p50 0.2ms，p99 0.4ms（无竞争基线）                                            |
| 主线程被人为阻塞 1.5s 期间发起 300 次查询         | 全部在阻塞期间完成，延迟不变                                                       |
| 另一连接持有写锁时，同步写入（`busy_timeout` 5s） | 卡住所在线程 5.2s，同线程的定时器也被推迟 5.2s，所以写入必须离开消息循环所在的线程 |

## 1. 问题与证据

### 1.1 卡顿

2026-11-20 录到的 Performance trace（20s，边输出边滚）：

- 渲染进程只有 1 个超过 16ms 的长任务；
- 主进程有 26 个长任务，合计约 2.6s，最长 221ms；
- 输入事件间隔最大的 12 个空档里，9 个落在主进程长任务里；
- CPU 采样集中在三处：任务中心全量重建；每个流式事件触发的输出记录同步校验；每次新建 `SettingsManager` 重读设置文件。

### 1.2 结构性问题（主进程盘点：约 13.1 万行、542 个非测试文件）

| 问题                          | 位置                                                                                                                        |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| agent 引擎跑在主进程          | `automation-host.ts:298`（定时任务）、`dream-service.ts`（记忆整理）                                                        |
| 每个流式事件都做同步磁盘 I/O  | `agent-bridge.ts:577` → `main-output-publisher.ts:60` → core `outputJournalCutover`（`output-journal.ts:232-241, 435-455`） |
| 每个流式事件都全量转发        | 逐行 `JSON.parse`，发给所有窗口，再交给 6 路订阅，还写一条脱敏日志                                                          |
| 等锁是同步睡眠                | `acquireFileLock` 重试时调用 `Atomics.wait`（`core/src/utils/file-mutex.ts:62,127`）                                        |
| 每次 `agent/run` 都有同步读写 | `agent-bridge.ts:775-804`                                                                                                   |
| 会话列表被重复投影            | Mimi 聚合器、会话目录、任务中心、侧边栏的 `listDiskSessions`（每次扫描并解析全部 `state.json`）                             |
| IPC 全部经过主进程            | 约 480 个 `handle`、22 个 `on`、50 个推送通道                                                                               |

### 1.3 任务中心的产品缺陷

- **没有隐藏和永久删除**，用户无法清理已结束的任务。
- **不跟随会话生命周期**：来源映射完全没有处理 `archivedAt` 和目录删除标记。投影只会给消失的记录打失效标记，从不删除。本机统计，会话类任务中约四成属于已归档的会话，约两成属于已删除的会话；后者大多永远停在「已中断」。
- **元数据改动会让已结束的任务重新「动起来」**：会话任务的 `updatedAt` 取磁盘状态、实时活动、目录元数据三者的最大值（`task-inbox-sources.ts:243-247`）。改名、归档这类与运行无关的改动也会刷新它，于是任务被重新排序。本机有已归档会话的任务在最近 7 天内被更新过。

### 1.4 参照：Codex 桌面端（本机按进程核实）

- 界面进程打开的 SQLite 文件数为 0。所有数据库（会话索引 `state_5.sqlite`、`queue_1.sqlite`、`logs_2.sqlite`，均为 WAL）都由原生进程 `codex app-server` 打开，SQLite 静态链接在里面。
- 会话索引表 `threads` 一行一个会话，在 `updated_at`、`archived`、`source` 上建了索引；用 `backfill_state.last_watermark` 从原始文件增量补建。**表里没有运行时状态**，运行状态只在内存里，通过事件推送。

## 2. 目标架构

```
Renderer（每个窗口）
  preload 按功能域路由 ──MessagePort（JSON-RPC）──┐
          └──ipcRenderer（窗口类功能）──┐        │
                                      ▼        ▼
Main（壳）                          Host（utilityProcess）
  窗口 · WebContentsView · 菜单        主线程：连接上下文、RPC 路由、业务服务、
  protocol.handle · 浏览器驱动              流式分发、执行者、SQLite 只读连接
  更新器 · 通知投递 · 全局快捷键        存储线程（worker_threads）：
  系统能力适配器（Host 反向调用）            SQLite 写入、所有需要拿文件锁的 JSON 写入
  端口交接 · Host 监控与重启                 对账与补建
          ▲                                 │ stdio JSON-RPC（不变）
          └──── parentPort 反向 RPC ────────┤
                                            ▼
                                      agent worker（可重启、崩溃隔离）
```

### 2.1 进程与线程分工

| 位置              | 负责                                                                                                                                                  | 防的是什么                                          |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| **Main**          | 盘点中的 C 类服务（窗口、协议、浏览器驱动、更新器、通知投递等）；系统能力适配器；端口交接；Host 的启动、监控和重启                                    | 输入不被业务工作耽误                                |
| **Host 主线程**   | HostRuntime 与 A、B 类服务；连接上下文与权限判断；流式分发；执行者（worker 管理、调度器、外部运行时、定时任务和记忆整理的 `Engine`）。不打开 SQLite | —                                                   |
| **Host 输出线程** | 会话输出追加与快照读取，只做这一件事 | 输出不排在业务提交或对账后面 |
| **Host 业务提交线程** | SQLite 业务写入（任务、凭据、Mimi、目录等）；所有需要拿文件锁的 JSON 写入（`mutateJsonFile`、`acquireFileLock`） | 等锁和大文件读写不卡 Host 的消息循环（附录 A 实测） |
| **Host 索引维护线程** | 会话索引的启动补建、增量对账与定期全量对账；独立写连接，每批最多 128 行短事务 | 目录扫描不挡业务提交 |
| **Host 只读线程** | 命名读查询（会话历史与目录分页、任务快照与单条任务），每次查询在一个 WAL 快照内 | 读查询不占 Host 主线程 |
| **agent worker**  | agent 运行，不变                                                                                                                                      | 崩溃隔离                                            |

**存储线程的接口**：Host 主线程通过 `postMessage` 提交领域请求（如 `sessions/reconcile`、`tasks/reconcile`），拿回 Promise。每条通道按接收顺序处理固定领域命令，批量索引更新在事务内提交；每个线程在途请求超过 1024 个时拒绝新请求。两条写通道共用一个数据库，写锁等待超过 `busy_timeout` 只让本次调用失败，不关闭 SQL。各数据根可独立推进。加锁的业务写入经领域命令提交，渲染进程不能指定 SQL 或任意文件路径。[存储线程](../../packages/core/src/storage/worker.ts)

**读路径**：SQLite 读在独立只读线程完成（`query_only`，`busy_timeout=0`）。线程间不能传闭包，所以读查询以命名处理器注册在只读线程里，Host 用 `query(name, payload)` 调用。遇到 busy 时有限退避（4 次）并重新排到队尾；次数用尽只让本次调用退回原有兜底，不关闭 SQL 模式。其他 SQLite 错误仍切到 JSON。任务快照由只读线程比较已提交的版本头，Host 已持有同一版本时不回传快照。JSON 存储的读取由各服务维护的内存副本承担，与现在相同。[只读线程](../../packages/core/src/storage/reader.ts)

选 `utilityProcess` 的原因：同一个 Electron 二进制，不需要额外打包和签名；支持 Node、`child_process`、`worker_threads` 和 MessagePort；生命周期跟随 App。以后如果要做本机守护进程（第 16 章 3.3），Host 代码不变，只需把端口换成 socket。

### 2.2 生命周期

- `app.whenReady()` 后先启动 Host，再创建窗口。
- **Host 崩溃**：Main 按退避策略重启（60 秒内最多 3 次）。重启期间，渲染进程的请求返回「宿主重连中」，界面显示可恢复状态。工作台在新端口重新握手，从输出游标补读已落盘内容，并重新查询当前待审批状态。旧代 worker 随 Host 退出，失去执行者的任务按中断处理。
- L2 在 macOS、Windows、Linux 上关闭最后一个窗口后保留 App 和 Host。Windows 和 Linux 用户可用托盘显示工作台或退出，工作台原生 CodeShell 菜单也提供退出。托盘创建失败时常显该菜单，窗口全关后可从启动器重新打开。打开新窗口时重新绑定端口，显式退出时沿用原有保存和清理流程。S2-C 继续负责连接期间阻止睡眠等在线能力。

## 3. 通信、身份与撤权

### 3.1 Renderer ↔ Host

- JSON-RPC 2.0 消息通过结构化克隆传对象。Desktop 专用端口复用 Core 的请求、响应和通知信封，先协商协议版本，再调用握手清单中的方法。L2 首个方法是 `links/listLocalProviders`。0.12 候选的清单还覆盖会话、任务、会话输出与审批，以及工作区等已迁领域。新端口以本次握手返回的 `methods` 为准。[工作台方法注册](../../packages/desktop/src/main/desktop-host/utility.ts)
- **preload 路由表**：`window.codeshell.*` 的接口形状不变，preload 内部维护「功能域 → 通道」表。工作台的已迁功能使用 Host 路由，原生窗口和配对设备分别使用各自经授权的适配器。
- 推送：Host 只向**有权接收**的端口推送（见 3.2），不再广播给所有窗口。

### 3.2 端口身份与实时授权

现有实现会在异步操作生效前重新检查主 frame、会话是否正在删除和会话归属，并处理 A→B→A 的会话转移（`renderer-browser-session-ipc-authority.ts:51-65`、`renderer-browser-session-access.ts:190`）。迁移后必须保持同等强度：

1. **端口只绑定「窗口 + frame 代次」**：Main 在交接端口时，把 `{webContentsId, frameToken, frameGeneration, windowKind}` 作为不可伪造的元数据交给 Host。**会话归属不进入端口身份**。
2. **会话归属每次请求实时判断**：Host 维护会话归属表，归属变化由 Main 的 `sessionOwnerClaimed` 事件同步过来。凡是作用于会话的请求，在**生效前**都要调用 `assertCurrent()`；检查和生效之间如果有 `await`，生效前要再查一次。
3. **作废规则**：
   - 窗口导航或重载导致 frame 代次变化：Host 收到 Main 的撤权或新代次绑定后关闭旧端口；这个端口上还没完成的请求一律以 `revoked` 结束，**不产生副作用**。
   - 会话转移到另一个窗口：转移前原窗口发起、还在进行中的请求，生效前的检查会失败。
   - 会话进入删除流程：所有针对它的请求都会失败。
4. **不受信任的内容**（Panel、云端工作台、浏览器 guest）拿不到 Host 端口，继续走 Main 现有的受控通道。
5. **L2 验收**：伪造身份；窗口重载后旧请求不生效；A→B 转移后 A 的在途请求不生效；A→B→A 后 B 遗留的请求不生效；删除期间的请求被拒绝。

L2 的 `assertCurrent()` 检查 **Host 已收到的** frame、owner 和删除状态。即使会话从 A 转到 B 再转回 A，旧授权也会失效。Main 的控制消息与工作台请求走不同端口，Main 变更与 Host 收到消息之间存在时间差。L2 的 Link 目录只读且无会话权限要求。后续迁入的有副作用方法由实际执行者在**写入、发出命令等提交点**确认授权。例如，任务存储线程在事务内领取一次性许可后才提交用户操作。两条端口的消息到达顺序本身无法确定哪一项先发生。[任务提交](../../packages/desktop/src/main/task-inbox/task-projection-storage.ts)

### 3.3 Host → Main：系统能力的反向 RPC

L2 首先开放 `app/getVersion`，供 Host 缓存版本并答复各端口的握手。L6 按具体业务接入原生能力。下表列出权限归属，实际调用经私有通道和固定操作完成。

| 能力                                    | 用途                             | 约束                                       |
| --------------------------------------- | -------------------------------- | ------------------------------------------ |
| `safeStorage` 加解密                    | 凭据                             | **不能在持有文件锁时等待这个 RPC**，见 8.2 |
| `dialog.*`                              | 选择目录、导出、确认框           | 参数带连接上下文里的 `webContentsId`       |
| `shell.*`、`clipboard.write`            | 打开链接、在文件夹中显示、复制   |                                            |
| `notification.deliver`、`dock.setBadge` | 通知投递                         | 路由和去重留在 Host                        |
| `screen.*`、`powerMonitor` 事件         | Mimi 的窗口几何、空闲和电源事件  | 事件由 Main 推给 Host                      |
| `session.cookies.*`                     | 从浏览器分区刷新凭据             |                                            |
| `windows.*`                             | 打开、聚焦窗口；向非托管窗口广播 |                                            |

### 3.4 Host ↔ Worker

0.12 的 Desktop Host 用 `WorkerBridgeCore` 启动 stdio JSON-RPC worker。工作台请求在当前文档和会话上下文中获准后，Host 解析可信工作目录并发给当前 worker。已保存输出可按游标重读，审批权按当前窗口和 worker 代次重新确认。[worker 组合](../../packages/desktop/src/main/desktop-host/host-worker.ts) · [原生流式验收](../../packages/desktop/scripts/e2e-desktop-host-stream.mjs)

## 4. 存储层

### 4.1 原则

1. **事实来源不变**：`state.json`、`transcript.jsonl`、输出记录、会话目录 `session-catalog.json` 仍是事实来源。SQLite 存的是**可重建的索引和投影**，并保存任务隐藏、删除等用户意图。存储线程在操作时另写意图镜像，供重建和 JSON 模式使用（4.5）。
2. **执行者确认实时状态。** 投影记录最近观测的运行和等待状态，界面接收变更。恢复连接后重新核对执行者，过期投影不能授权取消任务或批准请求。
3. **一个会话数据根对应一个库**：L3 将库放在会话根的同级目录 `.codeshell-state/<根目录名的 SHA-256>/current/state.sqlite`。同一父目录下的两个会话根各用各的库，旧版本枚举会话目录时也不会看到 SQLite 文件。默认的 Desktop 和 TUI 共享同一个根，所以共享同一个库；serve 默认使用 `<dataDir>/worker/sessions`，不同身份使用各自的根（`headless-server.ts:146`、`chat-session-manager.ts:201`），这些范围不会混在一个库里。审批记录（`approval-log/`）也放在这个容器里，它不能重建：删容器重建索引时不要连它一起删。
4. **驱动按能力加载**：`node:sqlite`（Node ≥ 22.13，Electron ≥ 35）或 `bun:sqlite`，上面一层很薄的同步接口。core 仍然声明支持 Node 20.10，无法加载驱动时，会话列表扫描原文件；存储线程仍可用时，任务投影和用户意图使用 JSON（4.4–4.5）。存储线程本身退出时，在途请求报错，未经确认的用户操作不会报告成功或自动重试。
5. **写入顺序固定**：先写事实来源（JSON），再写索引。索引写失败不影响事实，由对账修复（4.3）。
6. **Schema 迁移**：`schema_migrations` 表，迁移脚本只增不改。发现损坏或未知版本时，先检查其他进程是否仍持有连接；可安全隔离时将库及 WAL、SHM 一起移开，重新建库。用户意图表先从镜像恢复（4.5）。

### 4.2 表

**`sessions`（会话索引）**

| 列                                                                                | 说明                                                   |
| --------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `id`（主键）、`cwd`、`project_id`、`title`、`origin`、`kind`、`parent_session_id` | 来自 `state.json`                                      |
| `status`、`completion_kind`、`archived_at`                                        | 持久化状态                                             |
| `created_at`、`updated_at`、`last_activity_at`                                    | `last_activity_at` 使用会话持久化的运行活动时间（见 4.3）  |
| `external_kind`                                                                   | 外部运行时类型，替代逐会话读取 `external-runtime.json` |
| `state_mtime_ns`、`state_size`、`external_mtime_ns`、`external_size`、`indexed_at` | 对账分别检查会话状态和外部绑定文件。纳秒时间戳以十进制文本保存 |
| `dir_mtime`、`metadata_json` | 目录顺序和可空的列表投影。保留尚无可展示状态的目录位置，以兼容旧数字偏移 |

列表按 `(dir_mtime DESC, id)` 排页，子会话用 `(parent_session_id, dir_mtime DESC, id)`。另有按更新时间、项目、归档时间的索引。历史文件列表的大小、标题和日期存在可重建的 `session_history` 表。[迁移定义](../../packages/core/src/storage/schema.ts)

**会话目录不并入这张表**（评审第 2 条）。草稿（`pendingFirstRun`，还没有 `state.json`）、置顶、手动标题、删除标记仍然在 `session-catalog.json`，由会话目录服务维护。查询时把两边组合起来：

- 草稿只来自会话目录；
- 有删除标记的会话被过滤掉；
- 用户在目录里设置的标题和置顶覆盖索引里的值。

**`tasks`（任务中心的来源投影）**：`task_key`（主键）、`source`、`source_id`、`attempt`、`session_id`、`project_id`、`status`、`tier`（`hot` 或 `cold`）、`activity_at`、`terminal_at`、`stale`、`source_revision`、`record_json`、`projection_only`。索引：`(tier)`、`(status, activity_at DESC)`、`(session_id)`、`(project_id, activity_at DESC)`。

**`task_user_state`（任务的用户意图）**：`task_key`（主键）、`hidden_at`、`hidden_reason`（`user` 或 `session-archived`）、`deleted_at`、`deleted_revision`、`deleted_activity_at`。另存 `session_id` 和隐藏时冻结的 `frozen_activity_at`。会话归档及删除策略使用 `task_session_state`，投影版本、意图版本和来源错误使用 `task_projection_state`。详见第 5 节。

### 4.3 补建与对账

- **增量补建**：启动时由存储线程比对目录、`state.json` 和外部绑定文件的指纹，补建新增或发生变化的会话。Desktop 在状态提交后通知 Host，每批最多合并 512 个变更 ID。旧版客户端、TUI 写入的变化由下面的对账兜底。
- **按 ID 集合对账**（评审第 3 条）：枚举会话目录，与 `sessions` 表的 ID 集合比对：
  - 目录不在了：清除会话索引行。任务对账另行检查曾经观测到的会话，确认数据根可读且目录确实消失后，会话所属任务才按 5.3 清理；
  - 目录存在但没有索引行，或者修改时间、大小和索引不一致：重新 upsert。
- **对账时机**：启动时一次；之后每 60 秒比对目录和文件指纹，只对变化的文件读取内容。根目录监听及 Desktop 写入通知触发单个会话更新。
- **崩溃一致性**：JSON 写完、索引还没写就退出时，下次对账会按修改时间不一致或缺行补上。隔离验收涵盖旧客户端在 Host 在线时删除会话，以及 JSON 已提交但索引尚未更新时退出的情形。

L3 的目录查询继续使用已有的目录修改时间和 ID 游标，兼容旧的数字偏移。新状态在 run 或状态改变时保存 `runActivityAt`，改标题和归档保留这个时间。历史状态缺少该字段时，索引用已有的会话创建时间。索引只复制列表展示字段和外部运行时种类，原始状态、会话内容与运行时连接句柄继续由原文件保管。

可通过 `node scripts/run-isolated-node-smoke.mjs scripts/smoke-session-index.mjs` 验证重建。夹具让独立进程在写好 JSON 后立即退出，再启动索引；另在 SQLite 写锁被占用期间持续写真实输出记录并读取会话列表，以 p99 小于 10ms 为验收门槛。

**0.12 的两项限制（D5）**。重建在当前数据目录中进行。损坏库会先整体移到 `quarantine-*`，进程在移动后退出时，下次启动重新建库。这个版本没有按代保存可切换的索引和记录完成状态的清单，首次列表要等启动对账。每个打开会话索引的实例都会注册自己的目录监听及定期对账，同一数据根的多个实例可能重复扫描。SQLite 串行提交写事务，数据根尚未选出唯一负责索引维护的进程。[存储初始化](../../packages/core/src/storage/database.ts) · [会话索引维护](../../packages/server/src/session-index.ts)

构建工作区和 Desktop 后，`bun run test:host-storage-crashes` 可复测四个退出位置。隔离子进程分别在发布旧版 v1、保存会话源文件、索引行写入但事务尚未提交、隔离损坏库后立即退出。每次重新打开存储后，检查首跑前置顶草稿、延迟写入无法复活已删目录行、任务历史、分页和夹具凭据。已有任务删除标记的三个场景还会重放原记录并核对删除结果。

### 4.4 迁移与降级

**2026-12-03 决定：0.12 不再承诺降级到 0.11。** `v1.json` 不再是提交点，SQL 事务提交即确认。旧版本输出记录不做转换。

- **首次启动 0.12**：补建 `sessions`；从 `task-inbox/v1.json` 导入 `tasks`。旧文件不删除、不改名。
- **镜像**：存储线程维护两个用途不同的文件：
  - `v1.json`：尽力写入的旧格式镜像，变化后按 30 秒窗口合并写入，正常关闭时刷新。只写投影独有的记录。强杀后可能落后最多一个窗口，不作为任何确认的依据；
  - `task-inbox/user-state.json`：用户意图在确认本次操作时写入镜像，用于数据库重建和 JSON 模式（4.5）。
- **旧版本遇到更新的 schema**：只退回扫描目录（JSON 模式），不隔离、不改名 `current/`，新版本的索引原样保留。只有真正的损坏才隔离。
- **历史验收记录**：早期 [macOS arm64 降级实测](evidence/l4-downgrade-macos-arm64.json)覆盖 0.12.0-rc.1 到 0.11.0-rc.7，作为历史记录保留，不再是发布门槛。
- **退役的 Focus 摘要**：旧 Focus 页的摘要缓存 `sessions/.focus-summary-v1.json` 是派生数据。它的用量收据在 `sessions/.usage-ledger/sessions/focus-analysis/` 下；用途 `focus_summary` 已经从账本里删掉，这些收据通不过校验，留着会让每个用量合计都显示「数据不完整」。Host 的启动维护（`startup/quickChats`）找到就删：链接不跟随也不删，收据目录空了才删，失败就等下次启动。「最近会话」旧的整理结果只在 Host 内存里，没有要清的。[清理](../../packages/desktop/src/host/composition/retired-focus-summary.ts)
- **隐藏问答会话**：Mimi 在外部运行时上问的每个隐藏问题各用一个会话：Focus 整理是 `pet-focus-<UUID>`，通知回复、通知的重要性、主动简报和心跳是 `pet-reply-<UUID>`。会话目录里有问过的内容。Focus 的会话在运行时停掉后就删；通知回复的问完不删。退出、崩溃或停不掉时留下的，以及通知回复的，由启动维护（`startup/quickChats`）删掉目录修改时间早于 15 分钟前的：整理的问题 180 秒就停，其他最多 30 秒，正在问的删不到。链接不跟随也不删。Claude Code / Codex 自己的会话记录不在会话目录里，这里不删。[清扫](../../packages/desktop/src/host/composition/hidden-question-sweep.ts)

### 4.5 用户意图的持久化

同一数据根的意图版本由 `task_user_state` 和 `task-inbox/user-state.json` 共同维护。存储线程在镜像文件锁内检查版本、提交数据库事务并原子替换镜像，完成后才确认请求。若在 SQL 提交和镜像替换之间退出，下次初始化会按版本补齐；数据库重建时从现存镜像导入。JSON 模式把投影和意图一起保存在这个文件中，SQLite 恢复后再导入。共用 Electron 档案的其他会话数据根各有独立镜像目录。[镜像、恢复和关闭](../../packages/desktop/src/main/task-inbox/task-projection-storage.ts)

### 4.6 会话输出记录

对齐 Codex：**流式增量不单独落盘**。`text_delta`、`thinking_delta` 和工具参数增量不带游标，只走实时通道；输出记录把它们合并成段，随下一个持久事件同批写入，或在 1 秒 / 64 KiB 后写一个 `output_checkpoint`。快照带上尚未落盘的实时尾部（liveTail），重连时先按游标补读已落盘部分，再接上实时尾部。一个批次的文件操作数固定，不随批次大小增长（测试上限 36）。

窗口端的流量控制：渲染进程在握手时声明 `streamAck`，每 256 帧或 50ms 确认一次。单个连接未确认的输出帧超过 4096 时，Host 暂停向它推送输出（控制消息照常），窗口追上后发 `host/streamResync`，渲染进程只重新补读受影响的会话。

## 5. 任务中心

### 5.1 冷热与终态是两件事

| 概念     | 取值                                                                                               | 决定什么                                                   |
| -------- | -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| **层级** | 热区：`queued`、`running`、`waiting`；冷区：`done`、`failed`、`cancelled`、`interrupted`、`paused` | 刷新方式：热区每 60 秒核对执行者是否还在；冷区只靠事件驱动 |
| **终态** | `done`、`failed`、`cancelled`（沿用 `isTerminalTaskStatus`）                                       | 可参与「清理已结束」及最近 2000 条终态记录的保留上限      |

`interrupted` 和 `paused` 只参加全量对账和来源事件更新。用户可单项删除已中断任务；暂停任务保留查看和恢复入口。

### 5.2 按变化增量更新

- 任务来源提供 ID 时，`markDirty(source, id)` 将一秒内的重复通知合并。来源适配器每批读取最多 32 个 ID，随后把结果交给同一存储线程按键提交。仅提供来源级通知的适配器重读该来源。
- 会话来源从 Host 分页读取会话索引，单个 ID 可直接查；执行者提供运行、等待及可用操作等实时信息。首次启用、Host 重连和每 10 分钟的兜底检查全量核对已配置来源，每 60 秒核对热区。来源读取失败时保留上次记录并标为过期。
- 全量和增量使用同一函数合并。时间相同时优先保留终态；普通文本输出不会把未改变的会话任务写入投影。[刷新调度](../../packages/desktop/src/main/task-inbox/host-task-inbox-service.ts) · [投影合并](../../packages/desktop/src/main/task-inbox/task-projection.ts)

### 5.3 生命周期与用户意图

**状态流转**（来源投影和用户意图叠加后，决定任务是否可见）：

| 事件                                    | 来源投影    | 用户意图                                                        | 结果                                                                                     |
| --------------------------------------- | ----------- | --------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| 新任务出现                              | 新增，热区  | —                                                               | 可见                                                                                     |
| 运行结束                                | 热区 → 冷区 | 不变                                                            | 可见，按 `activity_at` 排序                                                              |
| **用户隐藏**                            | 不变        | `hidden_at = now`，原因 `user`                                  | 默认不可见；筛选「已隐藏」时可见。**冻结**：元数据变化不改变它的排序，也不会让它重新出现 |
| **用户永久删除**（仅终态和已中断）      | 删除这一行  | `deleted_at`，并记录删除时的 `source_revision` 和 `activity_at` | 不可见。相同 key 的来源刷新继续忽略该记录，直到收到相应的用户继续操作                    |
| **批量清理**                            | 同上        | 同上                                                            | 清理全部已结束，或仅清理截止时间之前已结束的任务                                                      |
| 会话被归档                              | 不变        | `hidden_at`，原因 `session-archived`                            | 默认不可见；取消归档时自动清除这条隐藏                                                   |
| 会话被删除（目录消失，或带删除标记）    | 删除这一行  | 清除                                                            | 彻底消失                                                                                 |
| **会话重新运行**（同一个 key 回到热区） | 冷区 → 热区 | 见下                                                            | 见下                                                                                     |

**继续会话时的可见性规则**

- 用户主动发送新消息后，清除该会话对应任务卡的隐藏或删除标记。其他任务和历史尝试继续保留原选择。
- 定时任务、Mimi 派发和观察器重连保留原选择。隐藏只改变列表可见性，实际任务继续由原执行者负责。
- 改标题或写备注保留任务排序。取消归档只解除归档引起的隐藏，用户主动隐藏的任务保持隐藏。

### 5.4 活动时间只反映运行

同一 `runId`、同一状态的刷新沿用原 `activity_at`。有新的运行或状态变化时，采用来源的结束或活动时间。手动隐藏和归档隐藏均保存当时的排序时间，直至解除隐藏。

### 5.5 控制命令跟着执行者走（评审第 5 条）

读取任务投影和更新隐藏、删除等意图走 Host 存储。用户执行取消、重试、立即运行等操作时，`TaskInboxActions` 先找到来源适配器，重读任务并核对来源 ID、版本、可用操作和当前窗口权限，再交给已有执行者。任务按键排队，相同的在途操作共用一次执行。来源已消失时，保留记录可以打开，控制命令返回不可用。Host 重连后重新读取投影和来源，已发出的控制命令不会自动重放。[执行路由](../../packages/desktop/src/main/task-inbox/task-inbox-actions.ts) · [工作台验收](../../packages/desktop/scripts/e2e-task-inbox-sources.mjs)

## 6. SQLite 迁移清单

判断标准：改动频率、单次改动的成本（是否整文件重写）、是否有查询需求、是否有多进程并发写。

### 6.1 0.12 迁入

| 数据                               | 理由                                                                |
| ---------------------------------- | ------------------------------------------------------------------- |
| **会话索引**（新建）               | 替代每次全量扫描并解析全部 `state.json`；侧边栏、Mimi、任务中心共用 |
| **历史列表索引** `session_history` | 缓存历史条目的标题、大小和时间，文件内容仍由原文件提供 |
| **任务中心投影** `tasks`           | 写入非常频繁、每次整读整写的 MB 级文件；有按状态和时间查询的需求    |
| **任务用户意图** `task_user_state` | 新需求，支撑隐藏和永久删除                                          |

### 6.2 0.12 之后按优先级迁入（同一套驱动、存储线程和镜像机制）

| 数据                                                                        | 现状                                                                                                | 优先级                                 |
| --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | -------------------------------------- |
| 外部 agent 会话绑定 `external-agent-sessions.json`（coding 包）             | L6 已为 JSON 写入增加跨进程文件锁，每个文件保留最多 4096 条绑定 | 后续按 ID 查询需求再评估入库 |
| 会话目录 `session-catalog.json`                                             | 每次渲染进程改动都同步加锁、整读整写；和会话索引一起查询                                            | 高。等会话索引稳定后迁，需要镜像       |
| Mimi 工作记忆 `pet/work-memory.json`                                        | MB 级，每次追加都整文件重写                                                                         | 中高                                   |
| Mimi 其余账本（长任务、动作回执、上下文链接、提醒、日志、摘要、已投递通知） | 有上限，每次改动整文件重写                                                                          | 中，统一成几张表                       |
| 后台作业历史、后台 shell 记录（core）                                       | 多进程靠 pid 加 token 判断归属；shell 历史重启后丢失                                                | 中                                     |
| 用量收据索引 `usage_requests`、`usage_ancestors`、`usage_dirs` | 已迁入（2026-11-30）。收据按会话存放；用量页查询索引，存储线程每批最多读 128 个变化的收据文件 | 已完成，见[设计](../superpowers/specs/2026-11-30-usage-ledger-per-session-design.md) |

### 6.3 保持文件

设置和项目设置、模型目录（人工编辑，其他工具也读）；`credentials.json`（自有的加密和权限模型）；`state.json`、transcript、输出记录、按会话存放的用量收据（事实来源，只在 SQLite 里建索引）；转录缓存（可重建，已在独立线程）；日志和 TUI 输入历史（只追加）；Focus 日志 `.focus-log-v2.jsonl`（只追加；记的是模型的整理结果和主人的更正，重跑不出来，视图由存储线程从它重放）；agent 记忆文件（人和 agent 都直接读写）；插件、面板应用、运行时、备份（大块二进制）；几 KB 的小配置。

## 7. 服务迁移范围（主进程盘点）

| 分类                    | 服务                                                                                                                                                                                                                                                          | 方式                      |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- |
| **A：原样迁移**         | 任务中心、会话目录、会话标题、转录读取、run 历史、项目存储、信任存储、设置服务、自动化（含 `Engine`）、记忆整理（含 `Engine`）、IM 网关、cc-room（对话框除外）、MCP、插件、技能、模型、记忆、来源、文件搜索、工作区文件、附件、媒体、日志、git review、数字人 | 搬进 Host                 |
| **B：注入适配器后迁移** | AgentBridge 和输出发布器、外部运行时、Mimi 主体、凭据和 cookie 凭据、账号和中继、手机远程、操作批次、结果解析、优化实验室、pty                                                                                                                                | 搬进 Host，系统能力走 3.3 |
| **C：留在 Main**        | 窗口和 `WebContentsView`、菜单、标题栏、窗口状态、Mimi 挂件和气泡窗口、Mimi 伴随窗口、浏览器驱动和浏览器分区、Panel 协议和窗口、云端工作台窗口、更新器、通知投递、语音权限、`protocol.handle`                                                                 | 不动                      |

`main/index.ts` 拆成 `main/shell/*`（窗口、协议、适配器，目标在 1500 行以内）和 `host/composition/*`（服务组装）。

## 8. Electron 45 升级

### 8.1 命中项与处理

| #   | 变更                                                              | 版本 | 处理                                                                   |
| --- | ----------------------------------------------------------------- | ---- | ---------------------------------------------------------------------- |
| H2  | macOS 通知改走 `UNNotification`，未签名的应用会收到 `failed` 事件 | 42   | 我们是自签名或 ad-hoc 签名，**必须真机验证**；监听 `failed` 并提供降级 |
| H3  | `clipboard` 改为 W3C 接口；`writeImage` 删除                      | 44   | `link-credentials-ipc.ts:200` 加 `await`；改写 e2e                     |
| H4  | `console-message` 的位置参数废弃                                  | 35   | 改从首个事件对象读取字段（`index.ts` 三处监听器）                       |
| H5  | `toBitmap()` 归一化为 sRGB                                        | 43   | 检查截图和主题 e2e 的像素阈值                                          |
| H6  | 安装时不再下载二进制；`ELECTRON_SKIP_BINARY_DOWNLOAD` 删除        | 42   | 移除旧变量，首次构建显式准备二进制（8.4）                                         |
| H7  | 屏幕捕获权限改为 `display-capture`                                | 45   | 已兼容，重跑相关 e2e                                                   |
| U1  | ASAR 文件描述符只能经 `fs` 使用                                   | 45   | 重跑 `test:upload-asar`、`test:mobile-asar` 和打包冒烟                 |

- Electron 45 自身从 macOS 13.0 起可用。0.12 安装包的最低支持版本为 macOS 13.5，更新规则见 8.3。
- 工具链：`electron-builder` 升到 26，`@electron/rebuild` 升到 4（依赖 `node-gyp` 12，要求 Node ≥ 22.12）；`node-pty` 在三个平台重新编译。
- 策略：直接升到 45，必要时在临时 worktree 里构建中间版本二分定位。

### 8.2 凭据改为异步（H1，单列）

Electron 45 废弃了同步的 `safeStorage` 接口。0.12 的 Desktop 凭据路径使用 `AsyncEncryptionCipher`，Core SDK 继续提供原有的同步接口。[平台密钥实现](../../packages/desktop/src/main/credential-cipher.ts) · [Core 凭据事务](../../packages/core/src/credentials/async-store.ts)

1. 存储线程读取带版本的密文快照。Electron Main 在文件锁外调用系统钥匙环。只读操作在交出结果前复核版本。写入时，存储线程在锁内比较版本并原子替换文件。并发修改会触发重读，每次重试都重新核对授权。
2. 桌面 Link 修改用户层连接时，同时核对当前项目层的版本。如果项目后来新增同名连接，由存储线程拒绝旧快照。工作台发起的提交还须持有当前文档的有效许可。提交成功后才通知界面或把授权任务标为已连接。[桌面 Link 适配器](../../packages/desktop/src/main/desktop-link-service.ts) · [存储版本检查](../../packages/core/src/storage/credential-files.ts)
3. 启动清理只向存储线程查询待撤销授权的数量。队列为空时无需打开钥匙环。Panel 或 worker 请求 cookie 文件时，存储线程写入临时文件，Native 在交付前再次检查凭据和调用者。[Link 回归测试](../../packages/server/src/links/service.test.ts) · [Cookie 交付回归测试](../../packages/desktop/src/main/desktop-cookie-lease.test.ts)

### 8.3 自动更新与发布

**0.12 的安装和更新下限是 macOS 13.5（Darwin 22.6.0），本轮实机验收使用 macOS 15.6.1 arm64。** 低于 macOS 13.5 的 0.11 用户留在 0.11，包括 macOS 12 和 13.0–13.4.x。发布说明注明该边界。PDF 解析和 Panel 后台服务使用随包独立提供的 Node 24.22.1，其官方 arm64 和 x64 二进制均以 macOS 13.5 为部署目标。本机 0.11.0-rc.7 随包 Node 的 arm64 可执行文件也标为 `minos 13.5`。[Electron 系统要求](https://www.electronjs.org/docs/latest/breaking-changes#removed-macos-12-support) · [Node 24.22.1 构建目标](https://github.com/nodejs/node/blob/v24.22.1/BUILDING.md#official-binary-platforms-and-toolchains) · [Apple 13.5 源码清单](https://github.com/apple-oss-distributions/distribution-macOS/blob/macos-135/release.json) · [对应 Darwin 版本](https://github.com/apple-oss-distributions/xnu/blob/xnu-8796.141.3/config/MasterVersion)

**把系统门槛送到旧客户端。** 0.11 的 `electron-updater@6.8.3` 在提示更新前把清单顶层的 `minimumSystemVersion` 与 `os.release()` 比较。缺字段会放行，非法 semver 会告警后放行。builder 25 和本次核对的 26.18.1 都只用 `mac.minimumSystemVersion` 设置 App 的最低版本，须另行生成清单字段。[旧更新器比较逻辑](https://github.com/electron-userland/electron-builder/blob/electron-updater%406.8.3/packages/electron-updater/src/AppUpdater.ts)

兼容性测试继续加载 `electron-updater@6.8.3` 的更新器和渠道选择代码，Release 清单从本地夹具读取。仓库统一使用 `builder-util-runtime@9.7.1`，旧版测试别名也使用这一运行时。[上游安全公告](https://github.com/advisories/GHSA-p2f4-r6v6-j797)

1. 在 Desktop 打包配置设置 `build.mac.minimumSystemVersion = "13.5"`。mac 任务打包后校验 arm64、x64 两个 App 的 `LSMinimumSystemVersion` 均为 `13.5`，并核对随包运行时和原生模块的部署目标。
2. 在双架构 ZIP 和更新清单都已生成、上传 Actions 工件之前，解析 `latest-mac.yml`，幂等写入顶层字段 `minimumSystemVersion: "22.6.0"`。校验重新读取的值、目标版本、两个架构的 ZIP 文件名和 SHA-512。缺失、重复或不匹配即停止发布。Windows/Linux 清单沿用自己的平台规则。用旧客户端的 6.8.3 回归边界：本次单独调用其比较函数，门槛为 `22.6.0` 时，Darwin 21.6.0、22.5.0 均被拦截，22.6.0、23.0.0 均放行；非法值会放行。
3. 正常发布和恢复发布共用上述清单校验。恢复流程在 `collectReleaseAssets` 中检验原始工件，只对 0.12 这条升级线及后继适用版本启用新规则，仍可恢复旧标签。如果未来上传独立的 `rc-mac.yml`，两条发布流程的白名单和校验须同时覆盖它。[发布工作流](../../.github/workflows/release.yml) · [恢复工件校验](../../scripts/validate-release-recovery.cjs)

**更新通道。** 先发 `0.12.0-rc.N`，GitHub Release 标记为 prerelease，npm 使用 `next`。默认 GitHub 源下，正式客户端查询 Latest，已装 rc 的客户端选择同名 rc，并先请求该标签的 `rc-mac.yml`，缺失时回退到同标签的 `latest-mac.yml`。沿用当前只上传 `latest*.yml` 的约定。正式版发布时提示 rc 用户如何手动切回正式版，该版本的 GitHub provider 会继续寻找同名 rc。[GitHub 渠道选择源码](https://github.com/electron-userland/electron-builder/blob/electron-updater%406.8.3/packages/electron-updater/src/providers/GitHubProvider.ts)

**更新验收。** 本轮用已发布的 0.11 客户端、真实 GitHub provider 和同一份可达的候选清单回放系统版本边界。实机只验当前 Mac（macOS 15.6.1，Darwin 24.6.0，arm64）上的签名候选。记录清单响应、所选版本、签名路径以及升级后测试数据能否读回。公开 rc 和正式版发布后再核对线上选版。

| 起点与场景 | 通过条件 |
| --- | --- |
| 0.11 rc，模拟 Darwin 21.6.0、22.5.0（macOS 12、13.4.x） | 目标清单返回 200 后被系统下限过滤，客户端不提示安装，也不请求 ZIP。另测清单缺失，区别于系统版本拦截。 |
| 0.11 rc，模拟 Darwin 22.6.0、23.0.0 | 读取同一候选清单并发出更新可用事件，随后按已安装包的签名要求选择应用内更新或手动安装。 |
| 本机 15.6.1 的 0.11.0-rc.7 → 同证书的 0.12 候选 | 已发布 rc.7 的签名含 `certificate leaf` 和 `TeamIdentifier=not set`，提示用 DMG 手动安装。在隔离目录用候选替换旧包，重启后核对版本、原会话和消息、会话目录里的待首次运行条目（`pendingFirstRun`）、设置及测试凭据，实测 PDF 解析和一个测试 Panel 后台服务。后续同证书的 rc.N → rc.N+1 再验应用内更新。 |
| 公开正式版 → 0.12 rc / 0.12 正式版 | RC 期间仍指向公开正式版。正式切换时，macOS 13.5 及以上看到新正式版，低于 13.5 的客户端读取清单后被拦截。按发版当天实际 Latest 取起点，2026-11-20 核对时为 [0.10.1](https://github.com/cjhyy/codeshell/releases/tag/v0.10.1)。 |

0.11 输入框里尚未发送的文字只保存在内存中。本机分别实测 0.11 重启和 0.11 升级，两条路径都会清空输入框。发布说明提醒用户在退出旧版前先发送或另存需要保留的文字。

[0.11.0-rc.7 签名判断](https://github.com/cjhyy/codeshell/blob/v0.11.0-rc.7/packages/desktop/src/main/updater-signature.ts) · [下载入口与清单错误处理](../../packages/desktop/src/main/updater.ts)

### 8.4 L1 实施步骤

首轮以第 1–5 步的 PR CI 通过为完成条件。第 6–7 步先在同一候选提交的实包上验收。公开 rc 后复核 rc 通道，正式切换时再复核正式通道。L1 的改动限定在 Desktop 运行时、兼容修复和发布工具链。

1. **锁定依赖。** 首轮使用 `electron@45.4.1`（内置 Node 24.22.3）、`electron-builder@26.18.1`、`@electron/rebuild@4.2.1`、`electron-updater@6.8.12`。Desktop 直接声明所调用的 rebuild，签名 hook 沿 builder 实际解析的 `app-builder-lib`、`@electron/osx-sign`、`@electron/notarize` 核对版本。用仓库固定的 Bun 更新 `bun.lock`，在干净 checkout 验证 frozen install。[Electron 发布记录](https://releases.electronjs.org/release/v45.4.1) · [builder 工具链依赖](https://registry.npmjs.org/app-builder-lib/26.18.1)
2. **固定构建工具链。** Desktop 打包、Electron E2E 和原生验收 job 在安装前配置 Node 24。涉及 `electron/dist` 的步骤先用 Desktop 本地锁定的 Electron 显式下载、核验二进制，覆盖空缓存首次运行；移除失效的 `ELECTRON_SKIP_BINARY_DOWNLOAD`。Core 的 Node 20.10 兼容性矩阵继续运行。重审 DMG/NSIS 冒烟中的 25.1.8 版本断言、NSIS 模板适配和 `packaged-app-layout.mjs` 使用的 builder 私有文件路径，先核对新版命令和模板再更新守卫。
3. **重建并启动 PTY。** `rebuild-native.ts` 目前会因同架构的旧产物而跳过重编，使用 `bunx --bun` 启动工具，失败后仍返回 0。使用 Node 24 执行锁定的本地 CLI。开发安装可以容错，CI 和打包必须按目标 Electron 版本与架构强制重编，失败即退出。检查 mac arm64/x64、Windows x64、Linux x64 的产物，并在对应 Electron 中用包内的 `node-pty` 启动 shell、读回约定文本、确认退出；mac x64 标明 Intel 或 Rosetta 实际执行环境。随包加载 `@napi-rs/canvas` 并走 PDF 解析。
4. **修复 API 和打包配置。** H2 在通知 `show()` 前监听 `failed`，系统投递失败时保留可见的应用内提示。H3 等待剪贴板写入，仅在成功时返回 `codeCopied: true`，失败时仍展示设备码供手输；图片 e2e 改用新的异步读写。H4 从事件对象读取 `level/message/lineNumber/sourceId`，H5 用同一截图样本核对 sRGB 差异。按 8.3 接入更新清单、恢复校验和固定签名识别，覆盖 H7 的允许与拒绝路径。
5. **增加两项 PR CI 检查。**

   - 构建后检查主窗口、浏览器 guest、Panel、Mimi 的四个 `out/preload/*.cjs`。检测未绑定的 `Buffer/setImmediate/clearImmediate` 和 sandbox 无法解析的外部 `require`（可用 `electron`、`electron/renderer`、`electron/common`），允许显式打包的局部实现。复用 sandbox E2E 确认桥接可用。
   - 扩展 `ci.yml` 的 `electron-e2e`。使用隔离 HOME 和本地 fixture，实际启动 agent worker 并完成一次 RPC，经 Desktop Web 的 Panel 路由唤起 headless worker 并收到响应，通过 CUA MCP stdio 代理完成一次初始化。记录子进程的 Electron/Node 版本并验证限时退出。Web 路由在 Main，worker 和 CUA 代理使用 `ELECTRON_RUN_AS_NODE=1`，原生 CUA 驱动另在第 7 步验收。

6. **三平台打包冒烟。** 对同一 SHA 运行 `release.yml` 的无标签手动构建及现有 `desktop-ui-acceptance.yml` 的原生验收，复用 `test:upload-asar`、`test:mobile-asar`、DMG、NSIS 和 AppImage 安装/启动脚本。Windows 覆盖按用户安装与卸载。Linux 另在 Wayland 会话检查 Mimi 等无边框窗口，记录与 CI 的 X11 结果。[原生验收工作流](../../.github/workflows/desktop-ui-acceptance.yml)
7. **mac 真机验收。** 在当前 Mac（15.6.1、arm64）运行候选签名包并按 8.3 复核本机升级路径。记录本机系统与 Darwin 版本、架构、起点签名、候选 SHA 和逐项结果。12、13.4.x、13.5 的系统边界用旧客户端自动回放验收。

   在支持系统的独立测试账户中，只使用自建窗口、页面和凭据，完成以下操作：

   - 触发一次后台任务完成通知。允许通知时须收到系统通知；在已有投递失败条件的测试环境中，回到应用须能看到对应任务的提示。
   - 分别从 Panel 和云端工作台捕获带有不同测试字样的窗口，核对返回图像能读出所选窗口的字样。
   - 让原生 CUA 助手在自建测试窗口输入一段约定文字并读回。随后在浏览器面板打开本地测试页、导航并执行一次截图，核对页面内容。
   - 从旧版本写入一条测试凭据。升级并重启后，用它完成一次受控的测试操作，回执只记成功或失败。账号、凭据值和屏幕里的非测试内容不进入验收记录。
   macOS 正向录屏验收在已允许主应用录屏的测试账户运行。`node scripts/run-isolated-node-smoke.mjs packages/desktop/scripts/e2e-packaged-screen-capture.mjs <签名候选.app> <新回执.json>` 使用隔离配置和本地测试页面，分别从 Panel 和云工作台的媒体流读出测试窗口中的 PANEL、CLOUD。回执记录系统授权、包树哈希和读回文字。未获得授权时，脚本在枚举窗口前返回 `permission-required`。[实包验收脚本](../../packages/desktop/scripts/e2e-packaged-screen-capture.mjs)

8. **回退。** L1 按依赖/锁文件、API 修复、发布保护和 CI 分组提交。集成期间可成组 revert，重跑旧运行时基线；要定位引入回归的大版本，用 39 或 42 的临时构建二分。公开候选出现问题时停止推广，以更高的 rc 序号或正式补丁发修复包；对已安装用户另验数据可读及恢复路径。

## 9. 分层实施（集成分支 `release/0.12-host-process`）

集成分支从最新 `origin/main` 建立。各层按独立提交迭代，通过 PR 触发全量 CI。L1 先提交 8.4 的第 1–5 步，记录升级前后的冷启动基线；第 6–7 步的实包结果随候选提交保存。0.12 先经 rc 验证再正式发布。

| 层     | 内容                                                                                                                                                                                          | 出口验收                                                                                                                         |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| **L1** | Electron 45、原生模块、H2–H7/U1 及新旧客户端发布兼容（8.3–8.4） | 首轮 PR CI 验 preload 和运行时入口。候选须通过三平台安装与启动、mac 双架构 PTY、本机 macOS 15.6.1 的功能与升级验证，以及 0.11 客户端对 Darwin 22.6.0 边界的自动回放（8.3）。公开渠道随发布复核。 |
| **L2** | Host 进程骨架：启动、监控和重启；端口交接；JSON-RPC 信封（与 Protocol v2 一起定稿）；**端口身份、实时授权和作废规则**（3.2）；反向 RPC 适配器；preload 路由表。先迁一个无权限要求的只读功能域 | 3.2 列出的五项安全验收；Host 崩溃重启；窗口重载；多窗口；主线程阻塞时托管的功能域仍然可用                                        |
| **L3** | 存储层：驱动按能力加载、退回 JSON；存储线程（含 JSON 加锁写入）；schema 迁移；`sessions` 表；写入挂钩；补建和对账；`listDiskSessions` 改为查表                                                | 4.3 的两项实测；补建正确性（新建、修改、删除、归档、TUI 写入）；库损坏后重建；**并发写锁 + 流式输出 + 列表查询**同时发生时的 p99 |
| **L4** | 任务中心：`tasks` 和 `task_user_state` 表；增量更新；冷热与终态（5.1）；生命周期和用户意图（5.3）；活动时间（5.4）；隐藏、永久删除、批量清理的界面；镜像；控制命令路由（5.5）                 | `e2e-task-inbox*.mjs`；全量与增量一致性的属性测试；**降级验收**（4.4）；横跨切换的真实任务（5.5）                                |
| **L5** | 流式路径：AgentBridge、输出发布器、快照、下游订阅、worker 管理迁入 Host；渲染进程从端口接收流式事件；输出游标和待审批状态分别续传；把每个事件一条的转发日志降为采样或汇总                     | 外部会话、手机远程、Panel agent 任务、审批、Mimi 汇报的端到端测试；断线重连不漏、不重复；trace 验收（第 10 节）                  |
| **L6** | 其余 A、B 类服务按功能域逐个迁移；凭据异步化（8.2）；外部 agent 会话绑定加锁和上限；拆分 `main/index.ts`                                                                                      | 各功能域现有的 e2e；`index.ts` 降到预算以内                                                                                      |
| **L7** | 删除已迁移功能域的旧 IPC 注册；更新 `architecture-budgets` 和 IPC 契约测试；更新文档（第 08、09、16 章）                                                                                      | 全量 CI 和三平台真机验收                                                                                                         |

## 10. 验收指标

| 指标                                                                | 迁移前或 L1 基线      | 目标                             |
| ------------------------------------------------------------------- | --------------------- | -------------------------------- |
| 会话输出时，**由数据处理或流式转发引发的** Main 长任务（20s trace） | 26 个，最长 221ms     | 0                                |
| 输出期间输入事件的最大间隔                                          | 约 290ms              | < 50ms                           |
| 渲染进程查数据的往返延迟：无竞争                                    | 依赖主进程是否繁忙    | p99 < 2ms                        |
| 同上：并发写锁 + 流式输出 + 列表查询同时发生                        | —                     | p99 < 10ms，且不随锁等待时间增长 |
| 打开会话列表、任务中心                                              | 扫描全部 `state.json` | 一次索引查询                     |
| 流式输出期间任务中心的写入次数                                      | 每次刷新都整文件重写  | 0                                |
| 冷启动到首屏 | 本机每版 10 次，中位数从 0.11 的 1491 ms 降至 0.12 的 1426 ms。[条件与原始样本](evidence/l1-startup-0.12.0-rc.1-macos-arm64.json) | 后续改造不比 L1 基线慢 |

2026-11-22 在 macOS 15.6.1 arm64 的 20 秒流式测试中，候选 `ca20c3e37` 收到 1,249 个滚动事件，最大间隔 33 ms。Main 的 9,730 个任务均小于 50 ms，流式阶段任务表写入 0 次。200 次空闲列表查询的 p99 为 0.6 ms。另一进程持有 SQLite 写锁 1,200 ms 时，200 次查询在 58.7 ms 内完成，p99 为 1.3 ms。启动阶段首批 10 次查询单列，p99 为 793 ms。历史采样曾出现 50.0 和 51.7 ms 的滚动间隔。原始 trace 的摘要、运行条件与各次测量见[本机流式测试记录](evidence/l5-stream-macos-arm64.json)。

L6 签名候选 `b45914a2d` 的十次启动中位数为 1837 ms，超过 L1 的 1426 ms。启动路径随后改为让工作台先导航，IM 网关和 Mimi 规则在后台恢复。同机同口径测得 `02084b3db` 十次启动中位数 1191.5 ms，十次中首次为 3740 ms，其余为 1151–1277 ms。集成候选 `bac559204` 的中位数进一步降至 1160 ms，首次为 3410 ms，其余九次为 1150–1186 ms。[签名包与逐次测量](evidence/l7-startup-macos-arm64.json)

Windows 和 Linux 的 `release UI acceptance` 原生任务从本次提交的目录包启动十次。每次使用新进程和空白用户目录，包完整性检查会预热文件缓存。产物 `packaged-cold-start.json` 保存提交、包摘要、系统、逐次首屏时间、中位数、最近秩 p95 和最大值。验收时在同一台机器用同样的脚本测 P2 基线与候选包，比对首屏 p95。

## 11. 风险

| 风险                                           | 缓解                                                                             |
| ---------------------------------------------- | -------------------------------------------------------------------------------- |
| IPC 面大（约 480 个通道）                      | 路由表按功能域切换；接口形状不变；每个功能域可以单独回退                         |
| 授权从 `event.sender` 改为端口身份后出现漏洞   | 3.2 的规则加五项验收；不受信任的内容拿不到端口；安全审查作为 L2 的出口条件       |
| Host 崩溃导致所有窗口的数据不可用              | 退避重启；界面显示可恢复状态；两类续传；worker 隔离                              |
| 存储线程和 Host 主线程之间的一致性             | 同一存储对象的写入严格串行；读只走 SQLite 只读连接和服务的内存副本；写完再发通知 |
| Electron 大版本升级的回归                      | L1 不动架构；三平台真机验收；必要时用中间版本二分定位                            |
| `node:sqlite` 仍是候选稳定                     | 驱动适配层；可重建的索引；退回 JSON 模式                                         |
| 任务索引损坏后丢失隐藏或删除选择 | 用户操作确认时写入 `user-state.json`，重建库时先恢复意图（4.5） |
| 降级后体验退化（被删除的任务在 0.11 重新出现） | 已知且可以接受；写进发版说明                                                     |
| 与第 16 章并行执行的批次冲突                   | 见第 12 节                                                                       |

## 12. 与第 16 章的关系

- **Desktop 宿主。** 第 16 章 §10 第 2 条在 0.12 落实为 App 管理的 utilityProcess。工作台在各自的文档端口握手，Host 管理 worker、执行者及存储线程。原生窗口、系统钥匙环、通知投递和显式退出由 Main 处理。独立于 App 运行的本机守护进程仍是第 16 章 §3.3 的后续选项。
- **输出与审批续传。** L5 已接入第 16 章 §4.3 的两条 Desktop 路径。工作台按 journal cursor 补读遗漏的输出；待审批状态按 epoch 和 stateVersion 重新获取，过期审批不能执行。真实工作台重载覆盖漏读输出和待答问题的恢复。平台首版第 8b 项仍负责通用回放缓存去重，第 11 项仍负责跨客户端的 AgentServer v2 契约。[原生续传验收](../../packages/desktop/scripts/e2e-desktop-host-stream.mjs) · [待审批状态](../../packages/desktop/src/main/desktop-host/approval-state.ts)
- **平台边界。** L2–L6 实现窗口关闭后 Host 常驻、重新开窗握手，以及工作台、手机和本地执行者共用会话数据。平台首版 S2-C 仍负责连接时防休眠与相应在线交付。Desktop 的已迁领域和各批次其余工作分别见[第 16 章](16-platform-consolidation.md)和[平台首版实施与验收](../todo/platform-first-version-plan.md)。

## 13. 不做

- 不在 0.11 线上做性能改动和任务中心改动。
- 本版不把 6.2 和 6.3 列出的存储迁入 SQLite。
- 不做开机自启的守护进程。
- 不改 transcript、输出记录的文件格式。

## 14. 0.12 采用的决策

1. Desktop 采用 App 内管理的 utilityProcess。L2 建立工作台端口，L5 迁入 worker 并接入两类续传，通用回放缓存去重另见第 12 节。
2. 整包最低支持 macOS 13.5（Darwin 22.6.0）。旧系统留在 0.11。本轮 macOS 实机为 15.6.1 arm64，更新下限按 8.3 由旧客户端回放验证。
3. 0.12 从 main 开集成分支。0.11 维持原存储与运行路径。
4. 每个会话数据根使用独立数据库和任务意图镜像。SQLite 不可用时按 4.4–4.5 使用原文件和 JSON。
5. 终态保留上限为 2000 条，包括完成、失败、取消。被中断和暂停的任务保留；用户可明确删除一条已中断的任务。
6. 用户主动继续会话时，其任务卡可重新出现；后台运行和元数据变化保留之前的隐藏、删除选择。归档隐藏和手动隐藏分别处理（5.3）。
7. 回到 0.11 后，会话、转录和目录草稿继续使用原文件。旧版可能重新显示隐藏或删除的任务。用户保留同一份数据再升到 0.12 时，已保存的意图重新生效。[降级记录](evidence/l4-downgrade-macos-arm64.json)

## 附录 A · 实测记录

| 项目                         | 环境                                                                   | 结果                                                                        |
| ---------------------------- | ---------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `node:sqlite` 可用性与性能   | Electron 45.4.1（Node 24.22.3，SQLite 3.54.1），`ELECTRON_RUN_AS_NODE` | 5000 行；单行 upsert 0.164ms；热区查询 0.266ms；取一页 200 行 0.091ms       |
| utilityProcess + MessagePort | Electron 45.4.1，sandbox 渲染进程                                      | 300 次查询往返 p50 0.2ms，p99 0.4ms，最大 0.6ms                             |
| 主线程阻塞下的直连           | 同上，主线程忙等 1.5s                                                  | 查询全部在阻塞期间完成，延迟不变                                            |
| `busy_timeout` 下的同步写    | Electron 45.4.1；评审另在 Node 25.8.1 复测                             | 写入 5207ms 后报 `database is locked`；同线程的零延迟定时器在 5210ms 才触发 |
| 当前 Electron                | 33.4.11（Node 20.18.3）                                                | 没有 `node:sqlite`                                                          |

## 附录 B · v1 评审意见的处理

| 评审意见                                           | 处理                                                                                                            |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| 端口身份不能是交接时的快照；需要撤权和在途请求作废 | 采纳，见 3.2                                                                                                    |
| 「四份投影合一」会丢失草稿等用户数据               | 采纳：会话目录保留为事实来源，查询时组合；投影独有的记录写镜像（4.2、4.4）                                      |
| 按修改时间补建无法发现删除                         | 采纳：按 ID 集合对账，固定写入顺序（4.3）                                                                       |
| `busy_timeout` 会卡住 Host                         | 采纳并复现：引入存储线程（2.1）                                                                                 |
| L4 迁任务中心时执行者还在 Main                     | 采纳：控制命令经路由器转发给执行者（5.5）                                                                       |
| 一个会话数据根一个库；驱动按能力加载               | 采纳（4.1）                                                                                                     |
| 冷热不等于终态                                     | 采纳（5.1）                                                                                                     |
| 第 9 节指标措辞、凭据异步化被低估                  | 采纳（第 10 节、8.2）                                                                                           |
| 先合 L0、发 0.11 正式版                            | **不采纳**：按产品决定直接进入 0.12。代价是无法单独衡量止血修复的收益；止血改动中仍然适用的部分在 L4、L6 里复用 |
