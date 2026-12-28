# 会话读取统一：v2 重写成「按轮、按条目」的唯一读口

2026-12-16。方案评审基于 `424cae39e`，实施从 `origin/main` 的 `7d551cea5`（PR #835）开始。对照 Codex 源码 `8703d32bd0`（2026-11-09）及 `codex-cli 0.177.3` 生成的协议类型。S1–S6 已于 12-16 定下。实施进度见 §9，两轮评审和实施修订见 §14。

本文取代 `session-settings-authority-and-mobile-open-20261215.md` 的 §3.3 第 5 条、§3.7、§3.8、§3.9，并把那份方案的其余步骤并进来一起做（见 §9）。1.0 路线图里的 CR-1、CR-2、CR-3、DK-10、MB-11、MB-12 因此提前，合并成这一件事。

## 0. 一句话

会话日志仍是唯一事实来源。Host 在日志旁边维护一份可重建的 SQLite 索引，把流事件折叠成「轮 → 条目」。桌面、网页、手机都只读这一份，实时更新也按条目寻址。三套各自拼气泡的代码删掉。

## 1. 起因

12-16 手机会话暴露的三个现象，根因是同一个：

| 现象 | 直接原因 | 共同根因 |
|---|---|---|
| 手机发的图片，电脑端不显示 | 图片记在 `historyAttachments`；手机的显示代码读它，电脑渲染层只读 `attachments` | 同一条事件，各端各自拼气泡 |
| 手机上标题显示成 `mobile-xxx` | 外部运行时跑完不生成标题；手机列表没标题就显示会话 ID，电脑侧栏另存了一份本地标题 | 标题有两处来源 |
| 手机「外部」列表切到 Claude / Codex 为空 | **已定位，与读口无关。** `0f076e42e`（12-14）把可见性开关从 `pet.showExternalCodexSessions` / `showExternalClaudeSessions` 改名为 `pet.externalSessions.visible.{codex,claude-code}`，没有迁移，旧字段被明确忽略（`external-session-visibility.test.ts` 有断言）。本机 `~/.code-shell/settings.json` 只有旧字段且都是 true，于是两个来源都被判为关闭，`externalSessionPage` 返回空 | 设置改名没迁移。用户 12-16 定：不补迁移，手动在电脑上重开开关 |

「统一 host」只统一了写（`submitInput` 和回执）。读现在有三套：

| 端 | 数据从哪来 | 谁拼成气泡 | 打开一个会话的代价 |
|---|---|---|---|
| 桌面 | Host 推原始流事件 `agent/streamEvent`；历史走 IPC `sessions:outputJournal` | 渲染层 `messages-reducer/`（8 个文件 2283 行，第 6 步起点有 11 个直接调用测试文件，共 9782 行） | 从头重放整份日志，每页 2048 帧 |
| 手机（v2 会话） | `session-v2/sessions/readOutput`，每 1.5 秒轮询一次 | Host 的 `projectJournal`：一帧一条，`kind` 就是事件类型名 | 每次读都回放日志；文件一追加就可能整份重算校验链 |
| 网页 Hub | `serve/sessionOutputPage`（投影 + 原始帧） | `packages/web` 的 `reduceStream` | 同上 |
| CLI 房间（桌面和手机） | 房间自己的 `messages.jsonl`，`room.history` | 桌面用的也是 `packages/web` 的 `reduceStream` | 首次打开把整个房间历史下载一遍 |

现在的 v2 只覆盖了「手机翻历史」，而且条目不是真正的条目：

- 一帧一条。一次工具调用会拆成 `tool_use_start`、若干 `tool_use_args_delta`、`tool_result` 好几条，客户端自己再拼。
- `readItem` 只返回文本，上限 65536 字；工具的参数和结果根本取不到。
- 没有推送。手机靠轮询，流式文字是日志里每秒合并一次的增量。
- 只登记原生引擎新建的会话。桌面上建的外部运行时会话、自动化任务、CLI 房间都不在里面。

所以电脑端迁不过去，两套只能并存，每加一个字段就可能只改一边。

## 2. Codex 是怎么做的（核实过的事实）

| 方面 | Codex 的做法 | 出处 |
|---|---|---|
| 事实来源 | rollout JSONL。SQLite 是「可重建的视图，可以落后，不会超前」 | `thread-store/src/local/live_writer.rs:440` |
| 什么时候写索引 | 每次追加写完文件后，在同一把写锁里顺手投影；失败只告警 | `live_writer.rs:414-452` |
| 投影怎么续 | 记住上次的字节偏移，只读新增的完整行，每批一个事务并同时推进偏移 | `thread_history_materialization.rs:71-119` |
| 表 | `thread_turns`（状态、起止时间、第一条用户消息 id、最终回复 id）、`thread_items`（类型、JSON、序号、更新序号）、`thread_history_projection_state` | `state/thread_history_migrations/0001…0008` |
| 落盘什么 | 轮的开始和结束、完成的条目。`item/started` 和所有增量只走实时 | `rollout/src/policy.rs:133-159` |
| 读 | `thread/turns/list`：默认倒序、每页 25（上限 100）、`itemsView` 默认 `summary` | `app-server-protocol/.../v2/thread.rs:1817` |
| `summary` 是什么 | 每轮最多两条：第一条用户消息和最终回复 | `thread_history.rs:373-417` |
| 取明细 | `thread/items/list` 按轮分页；`thread/items/read` 按 id 取；`deferOutput` 先不带命令输出 | `v2/thread.rs:1851-1962` |
| 一个来回打开 | `thread/resume` 附带 `initialTurnsPage` | `v2/thread.rs:419-487` |
| 实时 | `turn/started`、`turn/completed`、`item/started`、`item/completed`，加按 `{threadId, turnId, itemId}` 寻址的各类增量 | 0.177.3 生成类型 |
| 断线后对账 | 通知没有序号。客户端按 `(turnId, itemId)` 覆盖，再用「包含锚点的反向游标」重读一次 | 同上 |
| 子代理 | 每个子代理是独立线程；父线程里只有一条活动条目 | `thread_history_materialization.rs:278` |
| 会话设置 | 跟线程记录一起存，所有客户端同一套接口 | `persisted_resume_settings.rs:19` |
| 旧会话 | 不在读取时迁移，旧格式退回整份重放；后台迁移默认关 | `read.rs:228`、`thread_processor.rs:3407` |

两点更正之前的理解：

- **「压缩」不是压缩返回。** 它指把超过 7 天的冷会话文件压成 `.jsonl.zst`，默认关闭。让返回变小的是 `summary` 视图、落盘时把命令输出截到 64 KiB、以及 `deferOutput`。
- **分页模式在 0.177.3 已基本转正。** 新会话默认就是分页模式；只有 `initialTurnsPage`、`thread/items/read`、`deferOutput` 还标着实验。

我们比 Codex 多一样可以直接用的东西：Host 已经给每个事件打了 `{seq, epoch}`，积压过多会发 `host/streamResync` 让客户端回读。所以断线对账可以做得比 Codex 更确定（§5.3）。

## 3. 目标与范围

**做到：**

1. 桌面渲染层、网页 Hub、手机 App 读同一组方法，拿到同一份「轮 → 条目」。
2. 条目带类型和完整内容：命令和输出、文件改动和 diff、子代理、提问、Goal 等，各端只负责画。
3. 打开会话一个来回，只取最近一页；往上滑再取。代价与会话总长度无关。
4. 实时更新按条目寻址。手机在连接支持推送时收推送；经中继且中继还没改成消息级时，仍轮询 `sessions/changes`（§13.5）。
4a. 手机默认按轮折叠：每轮只显示你的话、一行执行摘要、最终回复和本轮改动汇总，工具明细点开才加载（§13.11）。
5. 所有会话来源都在同一个目录里：原生、外部运行时、无项目、自动化、CLI 房间。
6. 标题、置顶、归档、权限、模型以 Host 为准，各端一致（并入 12-15 方案）。
7. 删掉：渲染层 reducer、`reduceStream`、`projectJournal` 的一帧一条、`serve/sessionOutputPage`、旧手机历史接口、`room.history`。

**不做：**

- 不动写入侧：`submitInput`、回执、输出日志格式、哈希链都保持。（提交和回执后来另行改造，见[写入侧](session-v2-write-side-20261222.md)。）
- 不改日志的事实来源地位，SQLite 索引删掉可以重建。
- Mimi（pet）会话本期不进目录。
- 已读状态、「需要你」聚合（CR-5 的后半）不在本期；本期只保证目录里有它们需要的字段位置。
- 不做兼容层。按 12-10「直接改协议」，桌面和手机同一版切换。

## 4. 存储

### 4.1 索引文件

`<home>/session-v2/history-2.sqlite`，和现有的 `directory.sqlite` 分开。投影规则变化时更换文件名。新库从归档和已发布日志重建，不读写或迁移旧索引。旧索引可以单独删除。由当前 Host 已有的存储 worker 独占读写，不引入新的跨进程写者。桌面和直连、经中继的手机共用 `task-storage-worker.ts`。独立 Hub 复用 `createSessionIndex` 的业务存储线程 `session-index-worker.ts`，用启动配置传入 Hub 的 `session-v2` 目录。两端都从这个线程调用 Host 共用的投影和读取实现。

```sql
CREATE TABLE turns (
  sessionId TEXT NOT NULL, turnId TEXT NOT NULL,
  ordinal INTEGER NOT NULL,            -- 这一轮第一帧的日志序号
  endOrdinal INTEGER,                  -- 结束帧的序号；进行中为 NULL
  updatedOrdinal INTEGER NOT NULL,     -- 这一轮自身字段最后一次变化的序号
  status TEXT NOT NULL,                -- inProgress / completed / interrupted / failed
  reason TEXT, completionKind TEXT, error TEXT,  -- reason 为空或存放含 reason 和可选 modelStop 的 JSON 对象
  startedAt INTEGER, completedAt INTEGER, durationMs INTEGER,
  trigger TEXT, wakeWorkIds TEXT,      -- 后台唤醒时的工作 id 数组（JSON）
  firstUserItemId TEXT, finalAgentItemId TEXT,
  usage TEXT,
  stats TEXT,                          -- 本轮汇总：操作数、子代理数、按类型计数、改动文件数和增删行（§13.11）
  PRIMARY KEY (sessionId, turnId)
);
CREATE TABLE items (
  sessionId TEXT NOT NULL, turnId TEXT NOT NULL, itemId TEXT NOT NULL,
  parentItemId TEXT,
  ordinal INTEGER NOT NULL,            -- 首次出现的日志序号
  ordinalInFrame INTEGER NOT NULL,     -- 同一帧内的首次出现顺序，从 0 开始
  updatedOrdinal INTEGER NOT NULL,     -- 最后一次变化的序号
  type TEXT NOT NULL, status TEXT NOT NULL,
  json TEXT NOT NULL,                  -- 类型化内容；大字段截到 64 KiB 并标记
  detailFrom TEXT, detailThrough TEXT, -- 日志游标范围及必要的字段来源位置，全部淘汰后重建为 NULL
  attachmentRefs TEXT,                 -- 仅 Host 读取的附件定位与校验信息，随条目替换、撤销
  startedAt INTEGER, completedAt INTEGER,
  PRIMARY KEY (sessionId, turnId, itemId)
);
CREATE TABLE removed_items (           -- 被撤销的条目，供增量对账用
  sessionId TEXT NOT NULL, turnId TEXT NOT NULL, itemId TEXT NOT NULL,
  removedOrdinal INTEGER NOT NULL,
  PRIMARY KEY (sessionId, turnId, itemId)
);
CREATE TABLE projection_state (
  sessionId TEXT PRIMARY KEY,
  incarnation TEXT NOT NULL,
  archivedThrough INTEGER NOT NULL,    -- 归档文件已经读到哪
  nextSequence INTEGER NOT NULL, nextOffset INTEGER NOT NULL, -- 下一个物理帧的序号和起始字节位置
  hash TEXT NOT NULL,                  -- 上一个完整事件结束处的链哈希
  foldState TEXT NOT NULL              -- 折叠器的续接状态（各轮的段计数、未闭合条目的映射）
);
CREATE INDEX turns_page    ON turns(sessionId, ordinal, turnId);
CREATE INDEX turns_changes ON turns(sessionId, updatedOrdinal, turnId);
CREATE INDEX items_page    ON items(sessionId, turnId, parentItemId, ordinal, ordinalInFrame, itemId);
CREATE INDEX items_session_page ON items(sessionId, parentItemId, ordinal, ordinalInFrame, itemId);
CREATE INDEX items_summary_pending_v2 ON items(sessionId, turnId, ordinal, ordinalInFrame, itemId)
  WHERE (type IN ('question', 'approval') AND status = 'waiting')
     OR (type = 'question' AND status = 'inProgress')
     OR (type = 'notice' AND parentItemId IS NULL AND json_extract(json, '$.level') = 'error');
CREATE INDEX items_summary_reply ON items(sessionId, turnId, parentItemId, type, ordinal, ordinalInFrame, itemId)
  WHERE type = 'agentMessage' AND parentItemId IS NULL;
CREATE INDEX items_changes ON items(sessionId, updatedOrdinal, turnId, itemId);
CREATE INDEX removed_changes ON removed_items(sessionId, removedOrdinal, turnId, itemId);
```

第 2 步用 `EXPLAIN QUERY PLAN` 检查最近 25 轮、摘要的候选条目、轮和条目及撤销记录的增量查询、子代理内部分页、跨轮条目分页。要求按索引定位和排序，不能出现临时排序。摘要按主键取首条用户消息和最终回复。未完成的轮没有最终回复时，用 `items_summary_reply` 逆序取最后一条顶层助手消息。用 `items_summary_pending_v2` 取等待中的提问和审批、进行中的同步提问及顶层错误，保留子代理的待处理项。这些候选交给 `summarizeTurn`，不为摘要加载整轮工具内容。`items/list` 指定 `turnId` 时用 `items_page`，省略时用 `items_session_page`。`sessions/changes` 同时读取顶层和子条目，按 `sessionId` 和更新序号定位，索引中这两列必须相邻。

### 4.2 投影怎么跑

- **只投影到已发布的位置。** 由 `state.json` 的 `outputJournalHead` 固定水位文件身份和初始位置。用 `readPublishedOutputHead` 读取该文件里已发布的 `sequence`、`offset` 和 `hash`，只处理到这个完整事件边界。投影沿用现有读取的全部校验：分段清单、哈希链、完整事件边界（一个事件被拆成多个分片时，分片齐了才算）。
- **续投**：从 `projection_state` 记的位置开始，只读新增的完整记录，每批一个事务并同时推进位置和 `foldState`。校验只在投影时做一次，读索引时不再读日志。若已分批写入，最后却没能验证到冻结的发布水位，不能从这次未通过校验的位置继续，也不能据此向客户端回包。源文件恢复后重新投影受影响的会话。正常投影和 SQLite 写事务失败仍按已提交的有效批次续投。
- **触发**：Host 收到带 `outputCursor` 的事件时通知存储 worker 续投；打开会话的读请求（`sessions/open`、`turns/list`、`items/list`、`items/read` 等）进来也先续投到当前已发布位置再查库。目录列表不在此列，见下一条。
- **目录投影（12-20 用户定，照 Codex）**。`directory.sqlite` 的 `directory_state` 存列表要用的状态事实（根、执行目录、是否列出、标题、来源运行时、运行状态、工作区类型和分支、工作区配置），`directory_activity` 存活动时间和首条用户消息，`sessions/list` 和目录订阅的快照只读这些已提交行，加上项目级授权核对（项目是否挂载、是否已授权，每次都做，不缓存），不打开 state.json、日志头或会话目录，也不同步等投影修复。对文件的核验放在三处：一是写入和发布时，state.json 提交通知和输出发布的投影顺带核实并更新目录行；二是打开会话时，`sessions/open` 和写目录的方法先核实文件，发现目录行与文件不一致就修目录并通知目录订阅，列表随后更新；三是 Host 启动时整体对账一次，核实全部登记会话的状态并补投漏通知的发布。漏通知不再由列表发现，不加提示条，不做兼容层。投影发现日志损坏时把拒收记进目录行，列表隐藏该行，直到之后的发布、打开或启动对账重新核实。
- **历史库故障单独处理**。存储线程按需打开 `history-2.sqlite`。在历史命令内部处理该库的打开、读写和关闭错误，向调用方报告历史暂不可用，保留重试机会，不回传未验证的数据。`state.sqlite` 的读写和原有故障处理保持独立。
- **不依赖写者是谁**：投影只按位置读文件，不用给引擎 worker、Host 发布者、外部运行时记录器各加钩子。
- **尚未发布输出也要核对登记**。日志流返回 `absent` 时，带上按本次会话状态核实的 `coverageIdentity`。带登记身份的投影须先比对，一致才能按空会话处理。身份不同或无法核实时拒绝读取，保留已有索引行。该身份仅供内部校验。
- **进行中的条目也入库**：日志里每秒合并落一次增量，投影把它折成 `status: inProgress` 的条目。断线重连能拿到已经写出的那部分。
- **缺失的日志不能当成从未发布**。没有 `outputJournalIdentity` 且日志文件不存在时，若状态中仍有 `outputJournalBinding`、`outputJournalHead` 或 `outputJournalStorage`，或会话目录中仍有默认的水位文件、分段清单或历史归档，按日志损坏处理。拒绝查询并保留索引。只核对这些固定位置，不遍历目录、不尝试修复。
- **身份变了就重建**。目录以 `outputCoverageIncarnation` 核对登记。投影和分页还要区分 `readHeader` 给出的日志身份。投影的 `incarnation` 同时绑定这两者，正常轮转不变。只有通过当前会话和日志的身份校验后，发现索引的 `incarnation` 对不上，才清除这个会话的索引行，从归档和日志重新投影。文件被替换、哈希链损坏或登记失效时拒绝读取，不能用旧索引回包或自动登记。
- **读取绑定到本次登记**。Host 按会话反查已登记的项目，核对访问权限、根目录和当前登记。将核实的登记身份随内部读命令传给存储线程，与本次日志读取实际验证的 `coverageIdentity` 比对，再查首屏、轮、条目、详情或附件。回包前复查权限与原登记。只读请求不认未登记的输入草稿，不补登记。登记身份不进入公开协议。
  - 桌面会话可在独立工作树执行。核对登记使用已授权的项目主根 `mainRoot` 和对应的根标识。读取附件使用本次核实的执行目录 `workspace.root`。两者都要在读取期间保持有效，工作区变化后不能沿用原访问范围的游标。

**日志有容量上限，淘汰前先归档（不出「历史缺口」提示）。** 现有日志是分段存的：每段约 16 MiB，最多 16 段，总预算 256 MiB，超了就删最老的段并推进保留起点 `floor`（`output-journal-storage.ts:56-63`），而且轮转时 `incarnation` 不变。如果索引只能从日志重建，长会话删库后最早的几轮就没了。做法：

- 每个会话多一个只追加的归档文件 `sessions/<id>/history-archive.jsonl`，存的是**折叠好的条目操作**（就是 §4.3 的 `fold` 输出，大字段已截到 64 KiB），外加末尾的折叠状态检查点。
- 写日志的进程在删除一段之前，在同一把写锁里先把这一段过一遍 `fold`、追加进归档、落盘，然后才删。`fold` 是 core 里的纯函数，写者进程本来就能调，不需要跨进程协调。**归档提前做，不等到要删的时候**：一段写满封口时就归档它（此时离它被淘汰还隔着十几段），并把归档到的位置记进段清单；淘汰只允许删已经归档的段。封口时归档失败就在后续每次追加时重试。真到了要淘汰而最老一段仍未归档，就同步再试一次；还失败则这次追加按现有的日志写失败处理，不允许超预算（`output-journal-storage.ts:362` 打开时会拒绝超过保留上限的日志，所以「先超着」这条路不存在）。
- 每个封口段（含首次转为分段存储时的原文件前缀）在归档中都有对应的段末检查点。重建时只回放到与当前 `floor` 的序号、偏移、哈希均相符的检查点，恢复该点的 `foldState`，再从 `floor` 之后的完整事件续投到已发布水位。尚未淘汰的封口段按原日志投影一次，保留可读全文的位置。跨边界条目沿用原 id，继续处理补写和撤销。
- 归档成功后到原段淘汰前，要能按段核实归档内容及其检查点。淘汰前在写锁内验证即将失去原件的区间，校验失败就保留原件和原 `floor`，本次追加失败。校验范围随本次淘汰的段数增长，不能为每次轮转扫描全部旧归档。
- 手动备份和恢复覆盖清单所指向的 `history-archive.jsonl` 已提交部分，和已发布日志共同校验。恢复后须能从归档和日志重建同一份历史。归档记录损坏或备份超出现有单文件、总量限制时明确失败。保留原有的校验、证据留存和重试流程，不回退 `floor`，不复活过期游标。
- **对用户的表现**：往上翻永远翻得到头，没有缺口，也没有提示条。唯一的区别是：很早以前、原始日志已经淘汰的那部分，超过 64 KiB 的命令输出或工具结果只能看到截断后的内容，显示的是和任何超长输出一样的「已截断」标记，不单独解释为什么。
- 归档里的条目带格式版本号。以后投影规则变了，归档部分保持归档时的样子，新读取端要能读旧版本的条目。
- 归档体积：256 MiB 原始日志折叠截断后通常是几十 MiB 量级。归档本身这一版不设上限，体积量出来记进验收记录。
- 协议里不再向界面暴露 `historicalGap`。游标过期（`expired`）只在客户端内部处理：静默重新 `open`。

### 4.3 折叠规则只写一份

新增一个纯函数模块 `packages/core/src/session/item-fold/`（按 `tests/architecture-budgets.test.ts` 的 `coreNode` 归入已登记的 `session` 层，不单列子目录，不向上层引入运行时依赖）：

```
fold(state, StreamEvent) → 条目操作[]   // upsertItem / patchItem / removeItems / startTurn / endTurn
```

写日志前也要保留条目边界。`OutputDeltaJournal` 只允许合并同一来源通道、同一条目 id、同一内容块内的相邻增量，原有的类型、子代理、轮、消息和工具调用隔离条件继续生效。实时未提交的增量不能推进落盘水位。对账用日志的权威序号校正顺序，流式分片数不作为日志序号。

投影器和实时通知（§5.3）都调它，所以「落盘后读到的」和「实时推到的」不会两样。现在渲染层 reducer 里的归属判断（迟到输出、跨轮、Goal 回答并入原轮，`renderer/types.ts:149-435`）搬进这里，只此一处。

**轮结束先于输出送达。** 顶层 `turn_complete` 确定轮的终态。若中断时回复尚未交付完，折叠器在已关闭轮的保留窗口内，按原轮、请求及条目标识保留核对后续输出所需的有限状态。同一段的迟到增量接在原偏移处。原生同一请求的完整消息原位校正这一段，重复交付不增加条目。工具、插话和新请求等已有分段边界保持有效。已交付完整的外部条目仍按来源和条目标识去重。后到的文字不重开轮，也不改写另一轮或已确定的终态正文。

**撤销（`tombstone`）。** 流式请求失败后，引擎会撤销已经显示的助手文字和没执行的工具占位，再重试（`turn-loop.ts` 的 `revokePartialStream`）；现在的渲染层会删掉对应的消息、思考和子代理里的工具记录（`turnEndEvents.ts:90`）。所以 `fold` 要记住「每个 `messageId` 产生了哪些条目」，收到 `tombstone` 时发 `removeItems`。投影把它们从 `items` 删掉并记进 `removed_items`；实时发 `item/removed`。否则失败请求的半截回答会和重试成功的回答同时显示。在中断轮的保留窗口内，同一请求的撤销先于或晚于中断到达，都要移除该请求的全部文字与思考条目。去重窗口只约束重放记录，不能截断撤销范围。中断后的迟到条目也要遵守折叠状态的空间约束。

**核心约束。** 同一份事件序列，经过实时折叠、分批历史投影、断线恢复、删除索引后重建，得到相同的条目、顺序和终态。第 1 步的测试直接验这句话。

**条目 id 必须确定且稳定**，同一条在实时和历史里是同一个 id：

| 条目 | id 取自 |
|---|---|
| 用户消息 | `clientMessageId`，没有则用 transcript 事件 id |
| 工具调用 | `toolCallId` |
| 子代理 | `agentId` |
| 助手文字、思考 | `runId` + 这一轮里的段序号（被工具调用等硬边界切开一次加一） |
| 提问、审批 | 请求 id / `toolCallId` |
| 压缩边界、Goal、文件改动汇总 | `runId` + 类型 + 序号 |

同一条 `assistant_message` 可能一次产生多个条目。`fold` 按帧内首次创建次序分配 `ordinalInFrame`，与 `ordinal` 一起保存。覆盖、补写和重放已有条目时保留首次位置。展示和条目分页按 `(ordinal, ordinalInFrame, itemId)` 排序。`updatedOrdinal` 仍是日志水位，§5.2 的 `changes` 游标保持原样，拿到变化后按首次位置还原展示顺序。

现在的 `itemId = sha256(游标)` 废弃。

## 5. 接口

全部在 `packages/core/src/protocol/session-v2.ts`，`sessionVersion` 升到 3。旧的 `readOutput`、`readItem` 删除。`initialize` 的能力协商保留。

### 5.1 条目类型

`Item = { itemId, turnId, parentItemId?, ordinal, ordinalInFrame, updatedOrdinal, status, source, startedAt?, completedAt?, ...按类型的字段 }`

| type | 内容 | 现在对应的事件 |
|---|---|---|
| `userMessage` | 文本、附件（名字、类型、大小、取图用的 id）、是否插话、`clientMessageId` | `session_user_message`、`steer_injected` |
| `agentMessage` | 文本、是否最终回复 | `text_delta`、`assistant_message` |
| `reasoning` | 文本 | `thinking_delta` |
| `commandExecution` | 命令、目录、输出、退出码、耗时 | Bash 类工具的 `tool_use_*`、`tool_result` |
| `fileChange` | 每个文件的路径、增删改、diff | Edit/Write 类工具；`turn_diff` |
| `fileRead` / `search` / `webSearch` | 目标、摘要结果 | 对应工具 |
| `mcpToolCall` | 服务器、工具、参数、结果、错误 | MCP 工具 |
| `toolCall` | 工具名、参数、结果、是否出错 | 其余工具的通用兜底；`tool_summary` |
| `subAgent` | `agentKind`（`native` / `externalCli`）、`agentId` 或 `workId`、状态、最后活动、结果；外部 CLI 另带 `cli`、外部会话 id、工作区信息（§13.12） | `agent_start/backgrounded/end`、`background_work_started/updated`、`background_agent_completed` |
| `todoList` | 待办项和状态 | `task_update` |
| `question` | 问题、选项、推荐项、回答、是否超时 | 现在走 `agent/approvalRequest` 旁路，不是流事件 |
| `approval` | 请求了什么、决定、谁决定的 | 同上 |
| `goal` | 设定、更新、清除、进度 | `goal_*` |
| `contextCompaction` | 压缩或转移的边界 | `context_compact`、`context_transfer` |
| `notice` | 错误和系统提示 | `error` |

`tombstone` 不是条目：它撤销已经显示出来的条目（§4.3）。

- **工具归到哪个类型不靠猜**：原生工具在工具定义上声明自己的展示类型；Codex 适配器直接用 app-server 给的条目类型（它本来就是 `commandExecution`、`fileChange`）；Claude Code 适配器按工具名的固定表映射。没声明的一律是 `toolCall`。
- 内置浏览器工具沿用 `toolCall`。由宿主在写日志前确定展示范围。隐藏调用不生成公开条目。其余调用保留 `full` 或 `milestones`，并用结构化字段表示操作、是否为里程碑、交接及下载回执。后到的结果不能抹掉开始时的范围。工具名相同的其他来源不能取得内置工具的交接能力。同一会话内按回执种类和标识关联交接及下载。完成通知可早于工具结果，已核实的终态不能被迟到的等待或运行状态覆盖。关联信息须有界，恢复检查点后规则相同。
- **大内容**：索引里每个大字段截到 64 KiB 并带 `truncated`。完整内容按 `detailFrom/detailThrough` 回日志取（§5.2 `items/read`）。
- **不是条目的东西**：用量（挂在轮上）、标题（会话字段）、运行时状态和后台任务（会话级实时状态，§5.3）、`output_checkpoint`（内部）。

### 5.2 读

| 方法 | 参数 | 返回 |
|---|---|---|
| `sessions/list` | `hostId`、`projectId`，可选 `cursor`、`limit`（1–64）、`includeArchived` | `hostId`、`projectId`、`directoryVersion`、`sessions`，有下一页才给 `nextCursor`。每行含来源、运行时、标题和标题来源、创建和活动时间、运行状态、设置、生效值、工作区、置顶、归档及待处理数量 |
| `sessions/open` | `hostId`、`sessionId`，可选 `initialTurnsPage`（`limit` 和 `itemsView` 均可省略） | 会话记录 `session`、流身份 `incarnation`、首屏的轮 `turns`、可选的 `backwardsCursor`、水位 `watermark` 和当前仍可操作的提问与审批 `pending` |
| `turns/list` | `cursor?`、`limit`、`sortDirection`（默认 `desc`）、`itemsView`：`notLoaded` / `summary` / `full`（默认 `summary`） | `data: Turn[]`、`nextCursor`、`backwardsCursor` |
| `items/list` | `turnId?`、`parentItemId?`、`cursor?`、`limit`、`deferOutput?` | `data: Item[]`、`nextCursor`、`backwardsCursor` |
| `items/read` | `turnId`、`itemIds`（1–100）、`range?`、`filePage?` | 条目和缺项，可另取某一字段的一段正文，或续读一条本轮改动的明细 |
| `sessions/changes` | `hostId`、`sessionId`、`incarnation`、`since`（水位或上一页的游标）、可选的 `limit` | `turns[]`、`items[]`、`removed[]`、`next`（下一页游标；没有更多时给当前水位）、`more: boolean`；变化量超过恢复预算时改回 `reset: true`。对账不分视图，可能含工具条目，不带当前等待方 |
| `sessions/updateSettings` | `hostId`、`sessionId`、`operationId`，另传 `permission`、`model`、`effort` 中的至少一项 | `settings`、`effective`、`directoryVersion` |
| `sessions/updateMeta` | `hostId`、`sessionId`、`operationId`，另传 `customTitle`、`pinned`、`archived` 中的至少一项 | 完整的 `session` 和 `directoryVersion` |
| `sessions/subscribeDirectory` | `hostId`，可选 `projectId` | `subscriptionId`、`epoch`、`directoryVersion` |
| `sessions/unsubscribeDirectory` | `hostId`、`subscriptionId` | 空对象 |

- `sessions/list` 只读已提交的目录投影（§4.2「目录投影」），每次按当前项目授权、可见性、默认设置和实时状态呈现，不核验会话文件，会话数超过页大小也只读一次。默认设置和实时状态只影响呈现，不推进 `directoryVersion`。目录行的文件核验在写入、发布、打开和 Host 启动对账时做。
- `sessions/open` 取代 `resolve`，一个来回就能显示。
  - 第 2 步接入首屏查询和存储线程。会话记录由 Host 的目录提供，`pending` 来自仍有等待方的请求。第 3 步补齐目录时接入这两项，按 §13.1 公布 `sessions/open`。此前可独立公布已接通的 `turns/list`、`items/list` 和 `items/read`，不得用旧目录行、臆测的来源或固定空队列拼出首屏。
- `open` 从最新一轮开始倒序返回，`backwardsCursor` 供 `turns/list` 接着读更早的轮，排除刚读到的最早一轮。没有更早的轮就省略。`turns/list` 无游标默认倒序，`items/list` 无游标按展示顺序升序。两个列表的 `nextCursor` 沿本页方向继续，排除末行。`backwardsCursor` 从本页首行向相反方向读，包含首行，便于更新边界。方向和是否含锚点由游标认证。带游标时可省略方向，显式指定的方向必须与游标一致。改变页长不改变位置。
- `full` 只标在顶层条目已经给全的轮上。后续轮放不下时先结束该页，游标指向还没返回的轮。单独一轮也超过 200 条或 1 MiB 时，该轮返回实际的 `itemsView: "summary"`，由需要全文的客户端按 `turnId` 调 `items/list` 续读。若摘要本身也无法装入单页，用 `notLoaded` 和同一分页入口。不得把截断的数组标成 `full`，也不得反复返回相同的空页。
- `summary` 每轮给第一条用户消息、最终回复、仍为 `waiting` 的提问和审批，以及工具尚在等待结果的同步提问（`inProgress`）。包括子代理的提问和审批。客户端以 `pending` 和实时的 `session/status` 判断能否操作。
- **已登记且确认尚未发布输出**。存储核实登记身份一致且没有已发布的日志凭据后，`sessions/open` 返回空的 `turns`、与本次登记绑定的独立 `incarnation` 和零水位，仍须核对当前等待方。首条输出发布后流身份改变，客户端须重新打开，不能沿用原水位。无游标时，`turns/list` 和 `items/list` 返回空列表。`items/read` 按请求顺序保留全部缺项及重复次数，请求范围时另给 `range.status: "missing"`。照常核对回包预算。带游标时仍先核对签名、访问范围和筛选条件。无效游标返回参数错误，核对通过的旧游标因当前没有已发布的日志身份而返回 `-32021`。登记失败、来源损坏和存储不可用均不能按空会话处理。

单页按完整结果序列化后的 UTF-8 字节计量，包含 JSON 转义、游标和其余元数据。`turns/list` 和 `items/list` 查无结果时不带游标，扣除响应信封后能放下 `{"data":[]}` 的 11 字节就返回空列表。有记录但放不下首行时，仍按下述规则缩减或报告超限。下一条放不下时，结束当前非空页，从该条继续。单条本身就超限时，先将可分段读取的内容改成带长度的预览，逐文件 diff 可置 `diffDeferred`。文件或待办列表仍超限时，只保留放得下的完整元素，标记 `filesTruncated` 或 `tasksTruncated`。不缩短业务标识、路径和统计值，不改库中原条目。没有安全缩减方式时明确返回超限错误，避免空页循环。

桌面、手机和 Hub 对经过分页、缩减后仍放不下的读取结果统一返回错误码 `-32023`。客户端只在 `items/read` 请求含多条且收到此码时拆分批次，保留原顺序和重复次数。单条不能再拆，不能原样循环重试。传输层发现成功包违反预算或结构时仍按内部错误 `-32603` 处理。客户端不依赖错误文案或可选的 `error.data`。

`items/read` 没有分页游标。在同一轮内按请求顺序分别返回 `data` 和 `missing`，重复请求保留次数。只有条目不存在才记入 `missing`。指定了 `range` 时仍返回所请求的条目或缺项记录，字段状态由 `range.status` 单独表示。多条请求合计超限时，明确返回批量过大，由客户端拆成更小的批次重试，不把未返回的条目标为 `missing`。按范围读允许因转义开销缩短实际回包，按返回正文的 UTF-8 字节数推进。起点不在字符边界、长度连下一个字符都装不下时，返回参数错误。

`filePage` 只用于一个 `scope: "turn"` 的 `fileChange`，与 `range` 互斥。首段有 `fileWindow` 时，按文件、遗漏记录、跟踪路径、调用标识的顺序累计已收条数，以 `offset` 和原条目的 `updatedOrdinal` 续读，直到达到 `total`。每段最多 128 条，首段的记录预算为 32 KiB，头部和信封另计并受总预算约束。续页不覆盖原条目。快照换版后放弃旧页和旧补丁，以新版本为准。按文件读取补丁仍用 `range.field = "diff"` 和原路径。

`range.field` 要覆盖条目中可截断的展示正文。目标的 `objective`、`gaps`、`waitingForUser`、`openQuestion`，交接的 `transferSummary` 和提问的 `answer` 也按各自的有效写入位置读取。异步回答归原提问，依据请求标识关联，不能把用户消息或其他工具的正文当成答案。

普通工具结果的 `images` 只列出可展示图片的元数据，按原内容块顺序排列。列表和推送不带图片正文，投影和归档也不复制正文。展开后通过 `items/read` 读取单个条目，`range.field = "image"`，同时指定从零开始的 `imageIndex` 和该条目的 `updatedOrdinal`。按 Base64 文本的 UTF-8 字节偏移续读，沿用单段与整包预算。宿主核对原始结果、图片块和版本。条目换版或视图退役时丢弃旧片段。隐藏、敏感、已扣留的结果不提供图片，原始块已淘汰时遵循范围读取的归档规则。用户附件仍按 §13.1 取回。

每页最多 12 条图片描述。工具返回的图片总数不受用户附件数量限制。首屏、列表和推送只保留首批描述以及可展示图片的总数。其余描述按需通过 `items/read` 的 `imagePage` 读取，限定一个工具条目，传入已经取得的描述条数 `offset` 和原条目的 `updatedOrdinal`，与 `range`、`filePage` 互斥。宿主从同一条已核实的原始结果中按顺序取出下一页。续页不覆盖首批描述。正文的 `imageIndex` 始终是这次结果内所有可展示图片的序号，翻页后不从零重新计数。描述续页与正文读取遵守相同的归属、可见性、归档和换版规则。

同一帧可以有多条消息，一个条目的起止事件之间也可以穿插其他条目。对索引没放全的字段，投影时依据实际生效的折叠操作，在详情游标中记录重取所需的来源位置，例如事件序号、块序号或文字增量的有效区间。只存定位信息，不复制正文或每条事件的折叠状态。整条替换、字段覆盖、清除、回执转移和撤销同步更新定位。读取时在同一会话、同一轮内按条目核对字段，逐文件 diff 还要核对路径。只在原始区间的身份和哈希链验证成功后返回结果。不得按预览或长度猜测归属，也不得从头重放整个会话。已完整保存在索引里的内容可直接分段返回。所需的原始内容已淘汰时，保留条目预览并在范围结果返回 `archived`。跨淘汰边界的条目仍能取回保留段内完整写入的新字段。
- **`sessions/changes` 是唯一的增量接口**，断线恢复和手机轮询都用它。之前设计的 `items/list { updatedAfter }` 取消，因为它漏四种情况：
  1. `open` 返回后、订阅建立前，一轮刚好结束。
  2. 断线期间只有轮结束，条目没变。
  3. 流式失败后撤销的条目。
  4. 多个条目在同一帧更新（一个 `turn_complete` 会同时结束好几条），分页刚好从中间截断。
- 所以 `changes` 同时返回变化的轮、变化的条目、被撤销的条目 id；游标是复合的 `(updatedOrdinal, 种类, turnId, itemId)`，同一个序号内也能续页。**不设固定的结束水位**：索引里每个条目只存最新版本，如果第一页把结束位置定在 12，而第二页里的某个条目在翻页期间更新到了 13，它就会从这次查询里消失。所以改成一直按 `updatedOrdinal` 升序往后翻，翻到 `more: false` 为止；翻页期间被更新的条目会带着新序号排到后面，同一轮翻页里就能再读到。
- **恢复有预算**。一次恢复跨页累计，最多 500 条变化、1 MiB 公共数据。达到上限仍能恢复，超过任一上限则返回 `reset: true`。客户端清空该会话的本地状态，用 `open` 重新打开最近一页。正在翻阅旧历史时保留滚动位置所在页。
- 水位是索引已投影到的序号。`open` 返回的 `watermark` 直接作为订阅和 `changes` 的起点。两种请求都须带上同一次 `open` 返回的 `incarnation`，包括重连和续页。Host 先核实登记与授权，再对照当前投影的流身份。身份改变时返回 `-32021`，客户端重新打开会话。

### 5.3 实时

`sessions/subscribe { hostId, sessionId, incarnation, since: watermark }` 之后收到：

| 通知 | 内容 |
|---|---|
| `turn/started`、`turn/completed` | 轮 |
| `item/started`、`item/completed` | 按订阅视图提供条目，摘要订阅按 §13.11 缩减字段 |
| `item/updated` | 条目的非流式变化（子代理进展、提问被回答、待办变更） |
| `item/removed` | 被撤销的条目 id |
| `item/agentMessage/delta`、`item/reasoning/delta` | `{ turnId, itemId, offset, delta }`，`offset` 是这段文字在条目正文里的起始位置 |
| `item/toolCall/argsDelta`、`item/commandExecution/outputDelta`、`item/fileChange/patchUpdated` | 同上寻址。只有生产侧本来就流式的才有（§13.3） |
| `session/status` | 运行时线程状态、后台任务和终端、用量仪表、当前可操作的提问和审批。只走实时，不进历史 |
| `synchronized` | 首次表示补发完毕，随后每批已落盘的变化全部交付后再发送，标明可用于恢复的水位 |
| `session/upserted`、`session/removed` | 目录订阅（`sessions/subscribeDirectory`）更新时发完整行，移除时发 `hostId` 和 `sessionId`。客户端按订阅范围核对版本（§13.5）。 |

- **订阅从水位接上，没有空档**：`subscribe` 带着 `open` 给的 `watermark`。Host 先把水位之后已经落盘的变化按 `changes` 的形状发一遍，再接实时。`open` 和 `subscribe` 之间结束的那一轮不会漏。
- **由谁产生**：Host 里已有的事件流过同一个 `fold`，结果按订阅发出去。渲染层不再收到 `agent/streamEvent`。
- **通知有自己的连续序号**：每个订阅一个从 1 开始、逐条加一的 `n`。`epoch` 在订阅回执里，通知参数只带 `subscriptionId` 和 `n` 标识交付顺序。按物理连接和订阅分别校验，传输信封另带 `epoch` 时也要核对。原始事件的 `seq` 可能因合并跳号。客户端发现 `n` 跳了、`epoch` 变了、或收到 `host/streamResync`，就用自己手里最后一个已落盘的水位调 `sessions/changes`，补齐后重新 `subscribe`。
- **增量带偏移量**：现有日志是「实时先发、每秒合并落盘」（`output-delta-journal.ts`）。断线恢复时从索引读到的正文可能已经包含手里那几段增量，只靠订阅序号分不出来。客户端按 `offset` 处理：等于本地长度就追加；小于就丢掉重复的部分；大于说明中间缺了，用 `items/read` 重取这一条。文字和命令输出的偏移按 UTF-16 码元计。工具参数是从 `offset=0` 开始的累计对象，整体替换。文件补丁按路径替换。
- **手机**：通知经同一条通道推过去，连接支持推送时停掉 1.5 秒轮询。经中继时文字增量合并到 250 毫秒一发。没有推送能力时轮询 `sessions/changes`（§13.5）。
- **审批和提问**：请求和结果作为条目进历史。「现在还能不能点」不看条目，看 `open` 的 `pending` 和 `session/status`（§13.4）。

## 6. 哪些会话进目录

| 来源 | 现在 | 改成 |
|---|---|---|
| 原生会话（有项目） | 登记 | 不变 |
| 手机或 Hub 发起的会话 | 草稿 → 登记 | 不变 |
| 桌面上建的外部运行时会话（Codex / CC） | 不登记 | `externalRuntime.start` 成功时登记。它们写的是同一种日志，可以直接投影 |
| 无项目会话 | 不登记 | 登记到 `unassignedSessionProject` |
| 自动化、定时任务的会话 | 未找到登记点 | 登记，`source` 标明来自自动化 |
| 子代理的子会话 | 不登记 | 内部过程以父会话日志为准，折成 `subAgent` 的子条目（§13.3）。子会话自己有日志的才登记，不出现在列表里，只能从 `subAgent` 条目点进去 |
| CLI 房间 | 独立的 `messages.jsonl` 和 `room.*` 接口 | 房间现有的驱动（已经和外部运行时共用 app-server 连接）保留；在它把流事件降成房间事件**之前**，把流事件写进会话日志，走同一套投影和读口（§13.6）。`room.history`、`room.itemDetail` 删除 |
| Mimi 会话 | 不登记 | 本期不动 |

原生子会话单独登记父子关系，只允许受信任的运行生命周期写入。登记关联父会话和子会话各自的日志身份、发起轮及子代理条目。子会话不进入普通目录、搜索、草稿和写入通道。读取不能自动登记。独立入口按当前父会话的授权范围和有效登记核实，不能靠同项目、名称或交付编号认定归属。

`source` 从固定的 `"native"` 扩成 `{ runtime: native | codex | claude-code, origin: desktop | mobile | hub | automation | cli-room | unknown }`。`unknown` 只表示这条已登记会话的创建来源无法证明（登记时没有留下来源记录），不是默认值，不按会话 id 猜，也不在读取时补写。

`source.origin` 固定为创建来源，`source.runtime` 记录最近一次已确认的实际运行时，与下一轮的 `effective.model` 分开。运行时切换不改变创建来源。来源不可证明的既有登记行保持 `unknown`，读取时不补写。

无项目会话只允许使用 Host 控制的 no-repo 根。未挂载的 CLI 房间把会话历史的存储归属放在该根，真实执行目录由房间单独保存。自动化任务保留真实执行 cwd，缺少有效项目绑定时拒绝目录访问并记录原因。

`directory.sqlite` 中的设置和元数据分别存入以下两张表。来源、回执、摘要、排序及归档过程另表保存（§14）。

- `session_settings(sessionId, permission, model, effort, updatedAt, written)` 保存三个设置，字段为 NULL 时跟随默认。Host 用内部位标记 `written` 区分首轮初值和之后逐字段提交的设置，包含显式清空和同值提交。该标记不随目录行下发。
- `session_meta(sessionId, customTitle, pinnedAt, archivedAt, updatedAt)`：取代桌面的 `desktop/session-catalog.json` 和渲染层 localStorage 里的会话索引。「侧栏归档」和「磁盘归档」两个标志合成这一个。

**标题**：外部运行时第一轮结束后也用辅助模型生成一次，写 `state.title`。列表取值顺序是「自定义标题 → 生成的标题 → 第一条用户消息 → 会话 ID」。手机显示 `mobile-xxx` 的问题在这里解决。

### 6.1 旧会话：脚本手动迁移（S2，12-16 已定）

新目录从空开始。升级后列表里只有新版建的会话；旧会话不自动出现，也不在打开时自动登记。要哪些，自己跑脚本迁。

脚本 `scripts/migrate-sessions-to-v2.ts`，在桌面退出后运行：

- **选哪些**：`--session <id>`（可多个）、`--project <目录>`、`--since <日期>`、`--all`。默认 `--dry-run`，只列出会迁哪些、每个多大、哪些迁不了及原因；加 `--apply` 才写。
- **做什么**：对每个选中的会话，校验输出日志的哈希链 → 写 `registered_sessions` → 跑一遍和线上相同的投影器建索引 → 把 `session-catalog.json` 里它的标题、置顶、归档，以及 localStorage 导出里的权限和模型，写进 `session_meta` / `session_settings`。
- **迁不了的**：没有输出日志的更老会话（只有 transcript）、日志校验不过的、子代理和临时会话。脚本列出来并跳过，不猜、不补造日志。
- **可重跑**：已登记的会话跳过；`--rebuild` 只重建索引。不改、不删任何旧文件。`history-2.sqlite` 只是索引，可以删掉重建。`directory.sqlite` 不能删掉重来：自定义标题、置顶、模型和权限选择、排队、草稿、输入回执和 `hostId` 只存在这个库里。
- **目录库损坏或丢失**：Host 每次打开目录库都整库自检。坏文件连同附属文件移到 `session-v2/quarantine-*` 保留，不删除；能读出的记录和 `hostId` 抄进新库。然后按各会话 `state.json` 里的创建凭证重新登记，界面提示恢复了几个、哪些没有恢复及原因。没有凭证的旧会话仍由本脚本迁移。读不回的设置回到默认值。已运行过的会话如果丢失权限设置，只有上一轮明确记录为完全访问时才跟随默认权限。计划模式保留，其余最多允许先询问。外部运行时没有上一轮权限记录，也要先询问。CLI 房间沿用原来的权限规则。丢了回执的输入显示为结果未知，不自动重发。只有新建的库才扫会话目录，正常的库从不扫。
- **不走线上读路径**：脚本直接调 Host 包里的登记和投影函数，不新增任何协议方法，Host 运行时也没有「遇到旧会话怎么办」的分支。

旧读口删掉之后，没迁的旧会话在界面里看不到，文件原样留在 `sessions/` 下。「此旧会话仅供查看」这个状态随旧读口一起消失。

**「新目录从空开始」不等于清空 `directory.sqlite`。** 这个库除了目录还存着 `hostId`、手机草稿、输入回执（`session_inputs`）和确认偏移。升级时原样保留，只加新表。里面已经登记的会话（0.14 之后新建的）本来就是新格式，升级后直接可用，索引在第一次读时建。「旧会话」只指没登记在这个库里的那些。

**展示历史和输入回执分开处理。** 不迁移旧的展示历史，但回执必须连续，否则手机发送成功、还没收到确认时恰好升级，重试会让同一条指令执行两次：

- 会话的回执在 `session_inputs`，不动。
- 房间的回执现在是从 `messages.jsonl` 里恢复的（设备 id、消息 id、输入摘要，`room-manager.ts:1917`）。升级后第一次启动，把每个房间旧文件里的这三样导进新表 `room_inputs(roomId, deviceId, clientMessageId, intentHash)`，之后房间的去重查这张表。旧 `messages.jsonl` 只读这一次，不再追加，也不删。

## 7. 各端怎么改

**共用的客户端包**（路线图 MB-11）。新包 `packages/session-client`，只依赖协议类型，浏览器和 RN 都能跑：

- 归一化存储：按 id 存轮和条目，页和通知都是按 id 覆盖。
- **有限的内存缓存**：最近打开的 8 个会话保留快照和对应水位，切回去先显示快照，后台用 `changes` 对账。翻出来的更早历史按内存预算淘汰，只留最近几页。设备解绑、撤权、Host 身份或会话 `incarnation` 变化时清掉对应缓存。这一版不落盘；要删的是旧的磁盘 `transcript-cache/` 和各端自己的拼装缓存。
- 手机从 `projects/list` 收到新的授权范围时，立即清掉已移出范围的项目行、当前会话和对应缓存。保留仍获授权的项目行，后续分页繁忙时也一样。较早发出的请求不能覆盖较新的范围。无项目会话按 Host 对该会话的独立授权判断。范围更新后第一次通知订阅者时，项目、会话行、当前选择和详情就要一致。
- 手机初连和重连都等到客户端就绪才允许刷新目录或选择会话。握手完成后如果仍在恢复旧会话，调用立即失败，不发送新请求、不排队、不改变选择。重连时并行恢复目录、当前会话和待核实的输入。某一项先失败时，仍要等其余恢复请求结束才发布就绪状态。保留各自的错误和重试入口。
- **四种状态分开**：空会话、加载中、加载失败、已登记但还没有内容，各有自己的状态值。加载失败不能显示成「发一条消息开始」。
  - 手机列表只显示当前授权的登记行，不混入旧列表。模型按钮没有当前草稿选择时，从同一会话的目录设置和生效值恢复，不把上次运行时当作下一轮的模型。打开失败时可直接重试当前会话，重试期间仍处于加载状态。
- 管打开、分页、订阅、断线对账、乐观显示自己刚发的消息（按 `clientMessageId` 和回执对上）。
- 传输可换：桌面的 MessagePort、Hub 的 WebSocket、手机的直连或中继。
- Web 包公开发布，共享客户端包保持私有。Web 构建把同一份客户端实现和所需类型随包交付，安装者无需单独安装私有包。手机由 Metro 加载同一份客户端源码。用仓库外的独立安装和手机打包分别验证。

桌面「会话历史」从客户端的已授权目录读取，包含已归档的工作会话。标题和活动时间使用宿主返回的字段，重命名和清空自定义标题用 `sessions/updateMeta`。目录没有日志文件的物理大小，列表省去该字段，保留按标题和会话 id 查找、排序及翻页。「查看记录」按轮和条目只读展示，不导入工作区，不改变工作台当前会话。读取失败或失去授权时不回查旧目录或原始消息。

桌面工作台在首次创建草稿或打开会话之前接入 v3，历史页和主聊天共用同一个客户端。每个物理端口只协商一次会话读取协议。离开历史页只释放该页的订阅和只读句柄。重新连接后按新的宿主身份和授权重新打开会话，不能沿用旧端口的草稿凭据或自动重发。

已登记的工作会话在用户明确确认恢复后，若 Core 已发布检查点而登记切换尚未完成，桌面重新选中它时，先在当前授权和写入隔离下核实并完成该次切换，再按新身份打开。只处理已有预备记录且回执能证明来源的同一检查点。普通读取不得改写登记，未登记会话仍按 §6.1 手动迁移。真正撤权时继续清除缓存和订阅。

原生新会话首次发送使用当前连接签发的一次性草稿标识，由 `agent/run` 创建并登记。外部运行时在 `start` 成功登记后打开会话。已经登记的普通工作会话须经宿主核准打开且可写，发送和重试沿用 `sessions/submitInput` 和输入回执。未登记、拒绝打开和已经撤权的会话均不能当作新草稿发送。

桌面主聊天在切到新会话的同一帧显示本次输入，不等目录写入或外部运行时启动。登记前的输入由共享客户端按宿主、项目、会话和 `clientMessageId` 管理，正式用户条目到达时按身份替换。目录写入失败、发送前模型选择失效、启动失败或发送前取消时，原位标为「未发送」，提供显式重发，沿用原消息标识和内容，不再把同一条放回输入框或队列。未发出的 Goal 回复还要恢复原提问。交付未知的输入只对账，不自动重发。已送达后的运行错误和恢复时暂存的输入保持各自状态。只读详情不显示本机待发操作。

桌面工作台单独读取当前 Goal 的控制状态。首次读取尚未返回时若连接更换，旧连接的回复不能改当前状态。新连接恢复同一会话后要重新核对，即使轮次、条目和运行状态没有变化。只在同一连接、同一视图内合并重复通知。切换会话、目标或版本后丢弃迟到的回复。读取失败保留已有状态，只有当前读取成功且明确返回空值才能清除。

桌面迁移要保留两处原有交互。普通工具结果里的可展示图片随条目按需读取，列表、增量和推送不携带图像正文。隐藏、敏感或已扣留的结果不得提供图片。浏览器工具的展示范围由生产侧提供，不能从结果文案推断。选中若干轮创建新会话时，界面按轮选择，由已授权的宿主命令核实源会话和真实事件范围。渲染层不再为选区读取原始记录。

同一轮的浏览器操作按首次调用标识合成一张卡，过程中的主助手解说和常规步骤放在详情里，最终回复单独显示一次。插话、唤醒、其他工具和子代理等会中断分组。每张卡最多一次人工交接。交接状态和动作由当前会话的宿主核实，交接卡不请求页面预览，结束后也不请求。普通活动的页面图片仅在展开后显示。没有终答时，浏览器步骤之间的解说仍归活动卡。普通卡折叠时可向已授权宿主单独取标题，展开后才请求图片。交接卡的标题只取自当前宿主核实的交接回执，操作依次为打开、交还、取消。

| 端 | 换成 | 删掉 |
|---|---|---|
| 桌面渲染层 | 用客户端包的存储；现有消息组件改成按条目类型画 | `messages-reducer/`、`renderer/types.ts` 的 `applyStreamEvent`、`streamCoalescer.ts`、`outputJournalRecovery.ts`、`useTranscriptBuckets.ts` 里的三段式加载、`transcript-cache/`、IPC `sessions:outputJournal` / `sessions:transcriptPage`、localStorage 里的会话索引和权限/模型覆盖 |
| 网页 Hub | 主聊天目录和会话共用当前 WebSocket 上的 v3 客户端。重连后重新协商，按原水位对账 | 主聊天目录的 `readManagedSessions` 调用、`serve/sessionOutputPage`、`hub-output.ts` 的 `reduceStream` 用法、未登记会话的回退路径 |
| 手机 | 工作会话和 CLI 房间共用 `WorkSessionTranscript` 和按类型渲染的 `WorkItemView`，命令画终端块、改动画 diff、子代理可点进去 | `mobileSessionReads.ts` 的轮询和追帧、`mobileOutputClient.ts` 的旧历史接口（`session.history*`、`session.outputJournal`、`session.stream`）、`MobileHistoryItem` |
| CLI 房间界面 | 就是普通会话界面，加「只读观察 / 接管」的状态条 | `CCConversationView` 的 `roomMsgToEvent` / `ccHistoryToEvents` |

渲染层只留在本地的状态：输入框草稿、排队中的消息、滚动位置、面板开合。

## 8. 这次暴露的三个问题在新方案里怎么消失

| 问题 | 新方案里 |
|---|---|
| 手机发的图电脑不显示 | `userMessage` 的附件只在 `fold` 里组一次，各端读到同一个字段 |
| 手机标题是 `mobile-xxx` | 外部运行时也生成标题；列表有统一的回落顺序；标题只存 Host |
| 手机「外部」列表为空 | 不靠本方案解决：原因是开关改名没迁移（见 §1），用户手动重开开关，不补迁移。房间内容进同一份日志和索引是另一件事 |

按你 12-15「定了底层方案就不做界面补丁」，这三个不单独止血。

## 9. 步骤

集成分支 `feat/session-v2-items` 在第 1–5 步按 §13.1 同时提供 v2 和 v3，保留现有客户端的读路径。每一步一个 PR，CI 全绿后合进集成分支。第 9 步移除 v2，最终版本不带兼容层。真机验收通过后由用户一次合进 main，桌面和手机同一版发。

| 步 | 内容 | 主要位置 | 怎么算过 |
|---|---|---|---|
| 1 | **协议和折叠规则**：条目类型、`item-fold` 模块、v3 方法的 schema（和现有 v2 方法并存，见 §13.1）；**四种数据来源的条目 id 规则和敏感内容过滤点在这一步定死**（§13.6） | `core/src/protocol/`、`core/src/session/item-fold/` | §9.1 验收完成 · [#836](https://github.com/cjhyy/codeshell/pull/836) |
| 2 | **索引和读接口**：`history-1.sqlite`、投影器、`open` / `turns/list` / `items/list` / `items/read` | `packages/host/src/services/`、存储 worker | 追加一半时读、日志被换、索引文件删掉重建、65MB 会话首页耗时，各有测试 · 完成 · [#850](https://github.com/cjhyy/codeshell/pull/850) |
| 3 | **目录补齐**：外部运行时、无项目、自动化会话登记；`session_settings`、`session_meta`、`updateSettings`、`updateMeta`、目录订阅；发送路径由主进程填权限和模型；外部运行时生成标题 | `host-worker.ts`、外部运行时启动路径、`agent-run-metadata.ts` | 12-15 方案的第 1–3 步原样并入 · 完成 · [#851](https://github.com/cjhyy/codeshell/pull/851)、[#852](https://github.com/cjhyy/codeshell/pull/852)、[#853](https://github.com/cjhyy/codeshell/pull/853)、[#856](https://github.com/cjhyy/codeshell/pull/856)、[#857](https://github.com/cjhyy/codeshell/pull/857) |
| 4 | **实时**：`subscribe`、条目通知、`sessions/changes` 对账、中继限频 | `desktop-host/`、`mobile-remote/` | 断线、积压触发 resync、Host 重启换 `epoch` 三种情况下，客户端最终状态和直接读历史一致 · 完成 · [#858](https://github.com/cjhyy/codeshell/pull/858) |
| 5 | **客户端包** | 新包 `packages/session-client` | 同一份夹具在浏览器和 RN 环境各跑一遍 · 完成 · [#859](https://github.com/cjhyy/codeshell/pull/859) |
| 6 | **桌面迁移**（完成） | `packages/desktop/src/renderer` | 现有 11 个 reducer 测试文件里的场景逐个搬成「夹具 → 界面」测试，搬完才删旧代码；`bench:host-stream` 不退步 · [#875](https://github.com/cjhyy/codeshell/pull/875) |
| 7 | **手机和 Hub 迁移**；手机按轮折叠的界面（§13.11） | `packages/web`、`apps/mobile` | 模拟器和桌面用同一份夹具断网重连，得到相同条目；手机首页不下发任何工具明细（抓包核对） · [#872](https://github.com/cjhyy/codeshell/pull/872) |
| 8 | **外部运行时出类型化条目；CLI 房间的流事件写进会话日志；只读观察的 CLI 文件跟踪写进会话日志**；Codex 转换器补命令输出增量；后台工作的事件和点开入口（§13.12） | `coding/src/external-runtimes/`、`desktop/src/host/rooms/`、`host/src/services/external-rooms/` | 用真实 Codex 和 CC 各跑一轮（隔离 HOME）。**回归项**：Codex 房间的逐文件 diff、完整工具结果、被隐藏的敏感结果，迁移后一样都不能少 · [#871](https://github.com/cjhyy/codeshell/pull/871) |
| 8.5 | **迁移脚本**（§6.1） | `scripts/`、`packages/host` 导出的登记和投影函数 | 拿本机真实旧会话目录的副本跑：dry-run 清单正确；apply 后能打开、能继续发消息；重跑不重复；迁不了的有明确原因 · [#870](https://github.com/cjhyy/codeshell/pull/870) |
| 9 | **删除旧层 + 验收** | 各处 | §7 的删除清单清零；全仓契约和预算测试；真机：电脑和 iPhone 同时开同一个会话，发图、跑长命令、断网重连、往上翻旧消息 · 删除完成，契约、预算和全部单测分片通过 · 电脑与 iPhone 联测、隔离真模型试跑待验 · [#876](https://github.com/cjhyy/codeshell/pull/876) |

### 9.1 第 1 步的验收

夹具用真实会话日志，**先脱敏再进仓**（路径、用户名、项目名、用量数字都替换掉；公开仓不带本机用量数据）。

每份夹具都保留脱敏后的真实事件片段，按结构化字段选取、重编号和替换内容。现有日志还没有 §13.4 新增的审批、提问关闭、后台工作登记等事件。补入这类事件时逐条标明来源，断线、重启、丢回执等故障由回放器在指定帧注入，分别标出录制片段、补充事件和故障操作。仅有合成数据的单元测试不计入这组夹具。

基础六类：原生、Codex、Claude Code、带子代理、带提问、带压缩。

再加这些场景，每个一份夹具：

- 流式回答失败、撤销、重试成功。
- 两个并行工具，结果乱序返回。
- 子代理跨父轮运行，父会话已经开始下一轮。
- 异步提问在下一轮才回答；异步提问没回答就关了会话。
- 审批等待期间 Host 重启。
- `open` 和 `subscribe` 之间恰好结束一轮。
- 日志轮转淘汰了最早的段、旧游标过期、删库重建。
- 房间的长输出、逐文件 diff、敏感结果隐藏。
- 输入成功但回执丢失，升级后重试。
- 只读观察一个外部终端里的 Codex / Claude Code 会话，然后接管，同一条回复不出现两次。
- 文字流到一半断线，重连后正文不重复、不缺字。
- `changes` 翻页期间条目又被更新。
- DriveAgent：后台跑、在父会话的下一轮才完成；在隔离 worktree 里跑；前台跑；被取消；跑到一半 Host 重启。
- 后台命令在发起它的那一轮结束之后才退出。

每份夹具都验 §4.3 那句核心约束：实时折叠、分批投影（在任意帧处切批）、断线后用 `changes` 恢复、删库重建，四条路得到相同的条目、顺序和终态。另外和现有渲染层 reducer 逐条对照，差异逐项有解释。

**第 1 步的验证入口**

- `tests/session-v2-fixture-capture.test.ts` 验证提取和脱敏。`tests/fixtures/session-v2/recorded.json` 包含 24 份已脱敏片段，共 586 帧。`tests/session-v2-scenarios.test.ts` 按来源、替换字段和故障触发帧核查 28 个场景，实际淘汰日志段、验证旧游标过期，并通过重新打开目录验证输入回执去重。
- `tests/session-v2-replay.test.ts` 对原片和衍生场景逐帧切批，用临时 SQLite 索引、分页变化和归档检查点验证四路一致。第 2 步用生产投影和归档复验，第 4 步接入真实订阅和对账服务。
- `tests/session-v2-reducer.test.ts` 对照桌面 `transcriptsReducer` 的 `stream` 入口。按输入去重后有 40 组、792 帧。旧入口能接收其中 782 帧，另 10 帧属于五类新增事件。旧 Host 单独派发的提问和审批不属于这条路径。用 `bun tests/helpers/session-v2/reducer-review.ts` 列出场景，命令后加场景名和可选的条目 id 即可查来源和差异理由。
- 这批录制没有 `thinking_delta`，思考增量由单元测试覆盖。两处后台子轮缺少对应文字增量，无法从脱敏占位内容判断其原始终态文字是否与子代理结果相同。两条路径均按 `agent_end` 结算。

规模：这是一件大事，不是一两个 PR。最重的是第 6 步（8 个折叠文件共 2283 行，直接调用的 11 个测试文件之外还有间接依赖），其次是第 1、2 步。步骤 5 之后，6、7、8 三步可以并行。

## 10. 核实结果（12-16，含评审后的更正）

| 事项 | 结果 | 依据 | 对方案的影响 |
|---|---|---|---|
| 子代理的子会话有没有自己的日志 | 不一定有。本机最近 400 个会话里 112 个子会话，只有 26 个有输出日志 | 本机实查 | 子代理过程以父会话日志为准（§13.3） |
| 外部运行时会话能不能过目录的身份检查 | 能，本机库里已有登记成功的 | 本机 `registered_sessions` 实查 | 只加登记点 |
| 同步提问 | 结果在工具结果上：回答、超时、跳过、取消 | `core/src/types.ts:147-155` | 直接折出 |
| **异步提问**（更正） | 工具结果只有 `asked` 和 `requestId`。回答是后来的一条用户消息，`clientMessageId` 是 `ask-user-<requestId>`，可能插进当前轮也可能另起一轮；取消或关会话时可能根本没有回答 | 同上；`protocol/async-user-answer.ts:34` | 之前写「提问不用加事件」只对同步提问成立。异步的要补终态事件（§13.4） |
| 审批 | 完全不落盘 | 检索无结果 | 新增两个事件（§13.4） |
| 轮结束事件 | 有最终文本和起止时间，没有用量 | `core/src/types.ts:936-948` | 用量取 `getRunUsage()`（§13.2） |
| **日志容量**（新增） | 分段存储，约 16 MiB 一段、最多 16 段、总预算 256 MiB，超出删老段并推进 `floor`，`incarnation` 不变 | `output-journal-storage.ts:56-63` | 淘汰前归档（§4.2） |
| **CLI 房间现状**（更正） | 新版驱动已接线，Codex 房间和外部运行时共用 app-server 连接；逐文件 diff 和完整工具结果都保留，400 字只是预览；手机已有 diff 明细界面 | `desktop-host/utility.ts:792`、`host/rooms/codex-room-launch.ts:72`、`codex-room-items.ts:63`、`apps/mobile/src/RoomToolDetail.tsx` | §13.6 重写；Codex 房间 diff 从「不做」改成回归项 |
| **房间的流事件在哪被降级**（新增） | `sessionRoomOutput` 把流事件转成房间事件时会过滤子代理事件、截断助手文本、忽略参数增量 | `desktop/src/host/rooms/session-room-shared.ts:67` | 统一投影接在它之前 |
| **流式失败的撤销**（新增） | `tombstone` 会撤销已显示的文字和工具占位 | `turn-loop.ts` 的 `revokePartialStream`、`turnEndEvents.ts:90` | `fold` 加 `removeItems`（§4.3） |
| **原生 Bash 输出**（新增） | 写日志前已经头尾截断到 10 万字符，也不流式 | `tool-system/builtin/bash.ts:260` | 这次不承诺原生命令的完整输出和实时输出（§13.3） |
| **自动化会话的登记点**（已确认） | 原生：第一次收到 `session_started` 时；外部运行时：`onAccepted` | `automation-host.ts:376`、`automation-external-run.ts:64` | 登记加在这两处 |
| **白名单里三个陌生事件**（已确认） | `room_tool_result`、`user_message`、`assistant_text` 是旧房间消息和历史转换用的 | `packages/web/src/lib/messageMappers.ts:30-86` | 删旧转换层时一起清 |
| **Web 客户端只声明 v2**（新增） | `initialize` 里写死 `sessionVersions: [2]` | `packages/web/src/session-v2.ts:173` | 前五步新旧方法并存（§13.1） |
| 目录用的 SQLite | 两端都用 core 的 `sqliteDriver()`。桌面在存储 worker 里打开目录，独立 Hub 的 `createHubSessionInput` 在服务线程同步打开目录 | `session-v2-directory.ts`、`task-storage-worker.ts`、`hub-session-input.ts`、`session-index.ts` | 历史索引只交给各自已有的业务存储 worker 读写 |

投影事务耗时和存储请求排队延迟见 §14 的 `SessionIndex.readHistory` 实测。冷建在业务存储线程内分批提交，同一线程上已建索引的会话仍会等待整条冷建命令完成。

## 11. 风险

| 风险 | 应对 |
|---|---|
| 渲染层 reducer 里有很多边角（迟到输出、Goal 回答并轮、插话），搬的时候丢行为 | 第 1 步的夹具对照就是为这个；差异必须逐条有解释才能往下走 |
| 索引和日志不一致 | 索引只从「归档 + 日志」单向生成，只投影到已发布的位置，读前先续投，身份变了就重建；任何时候删库都能重建出同样的内容（§4.2） |
| 大会话第一次建索引慢 | 只发生在索引重置（worker 里跑，不占主线程，界面显示进度）或跑迁移脚本时（离线，脚本打印进度） |
| 升级后旧会话「不见了」 | 发版说明和升级后的首屏提示写明：旧会话文件都在，用迁移脚本按需迁入 |
| 桌面和手机必须同版 | 集成分支一次切换；`initialize` 版本不匹配时明确提示升级（现有 -32020） |
| 行数和契约预算 | `useHubController.tsx` 现在 1492/1500，这次只会变少；`session-v2.schema.json` 夹具随协议重新生成并在 PR 里说明；新模块遵守 `CORE_LAYERS` 中已有的 `session` 层约束；新测试不用 `mock.module` |
| 范围大，中途被别的事打断 | 集成分支上每一步都自洽可停；1–5 步不动任何现有客户端 |

## 12. 已定的决定（12-16）

| 编号 | 问题 | 决定 |
|---|---|---|
| S1 | 以哪个读口为底 | 以本方案的条目接口为底。路线图 3.2「以桌面现有的 Host 方法为底，不重写」那一句作废，待同步改 |
| S2 | 升级前的旧会话 | 写脚本手动迁移，不在打开时自动登记（§6.1） |
| S3 | CLI 房间 | 这次一起把房间内容写进会话日志（§13.6）；两套进程驱动的合并仍等 D41 |
| S4 | 切换方式 | 集成分支，全部做完一次合 main，桌面和手机同版发（§13.8） |
| S5 | 手机推送 | 用能力位区分推送和轮询，接口同一套（§13.5） |
| S6 | 已读、「需要你」聚合 | 这次不做（§13.9） |

## 13. 细节

### 13.1 协议

- 只协商 `sessionVersion: 3`。仅提供旧版本时返回 -32020「需要升级」。第 9 步已删除集成期冻结的 `resolve`、`sessions/readOutput`、`sessions/readItem` 和 v2 分派。
- 协商结果按桌面端口、手机连接（直连和中继）、Hub WebSocket 分别保存。重连后重新协商。`sessions/list` 只提供 v3 响应。v3 连接只分派本端已经接入且最近一次成功握手明确公布的读取方法，返回时再核对。重复握手失败不清空原有能力。输入、回执和手机专用方法仍沿用各自的协商规则。
  - 桌面端口成功读取 v3 历史后，沿用已有的 `session-v2/accessRevoked` 通知。按端口记录读过的会话。工作区变化或失去访问权时通知对应端口，供 §7 清除缓存。失败的读取不增加记录。撤权通知独立于条目推送能力。
- 方法名统一加前缀 `session-v2/`：`sessions/list`、`sessions/open`、`sessions/subscribe`、`sessions/unsubscribe`、`sessions/changes`、`sessions/updateSettings`、`sessions/updateMeta`、`turns/list`、`items/list`、`items/read`。输入的 `sessions/submitInput`、`sessions/getInputReceipt` 和手机专用的 `prepareAttachments`、`readWorkspaceFile` 保留方法名。`readWorkspaceFile` 用 `turnId` 和 `itemId` 指定所属条目，不再接受旧游标。
- `source.runtime` 取值 `native`、`codex`、`claude-code`、`acp`，另留一个通用兜底（未知运行时原样带名字），和现有协议里外部运行时的取值一致。
- **附件寻址**。按 `(sessionId, turnId, itemId, attachmentId)` 定位，在索引里核对这个条目确实带这个附件，再按现有的大小和 sha256 校验读文件。
  - 引擎在给模型拼附件说明前已经记录了 `historyAttachments.text`。带有效附件记录的用户条目优先使用这段展示正文，空字符串也有效。摘要、全文和实时推送使用同一规则，不从模型输入里解析路径或补正文。
  - `userMessage.attachments` 只传展示字段。写归档和投影时，对实际生成的用户条目按 `attachmentId` 关联经 `parseHistoryAttachmentInput` 验证的文件记录，把文件名 `leaf` 和完整 `sha256` 等校验信息留在 Host 内部。归档操作携带相同的私有引用，删库重建后仍可核对。不得向客户端传这份引用或把文件内容写进索引、归档。下载时核对同一条目里公开附件和私有引用的一一对应关系。读取文件仍用私有的 `leaf`、大小和摘要，响应中的下载名只取该条目的展示名。附件本身沿用原有清理期限。
  - 桌面本机工作台按同一组 v3 标识向 Desktop Host 读取原件，使用当前桌面连接的历史读取权限。Host 在读前和交付前核对授权、登记身份和工作树。工作台切换会话、切换连接或失去权限时丢弃旧回包并释放预览。只在用户打开附件时取内容。普通文件按每件 20 MiB 的上限保存原件，建议文件名沿用条目中的展示名。原有图片保存接口仍限 10 MiB。保存对话框返回时再次核对当前连接、会话、条目、授权及本次点击，过期操作不再交付文件或显示结果。
  - 桌面直连、中继和独立 Hub 使用同一路径 `/api/v1/session-attachments/content`。v3 只传 `hostId`、`sessionId`、`turnId`、`itemId`、`attachmentId`，可另带 `variant=thumbnail`。项目和读取根目录由已登记会话及当前授权确定。拒绝旧游标、房间消息地址、重复或多余字段。独立 Hub 走已有登录态和工作区授权，仅接 v3 条目寻址。
- **长度单位**：正文、工具参数和结果、diff、摘要预算、`items/read` 的 `range` 和大字段的 `totalLength` 统一按 UTF-8 字节计算，预览只保留完整字符。实时文字的 `offset` 用客户端字符串下标（UTF-16 码元），与按字节读取的 `range.offset` 分开。
- **摘要视图的大小预算**：`summary` 里用户消息正文最多 1 KiB、最终回复最多 2 KiB，超出带 `truncated`，全文用 `items/read` 取。手机首页请求 20 轮，正文合计最多约 60 KiB。`sessions/open` 以 `summary` 打开时（含默认视图），整个首屏按 100 KiB 计，包含会话记录、`pending`、JSON 转义、游标和响应信封。放不下 20 轮时先返回能装下的轮，按 §5.2 续读。没有轮或轮内没有条目也要核对预算。不得删减 `pending` 或标识，必要的元数据本身超限时返回明确的超限错误。`turns/list` 续页仍按 1 MiB 计。桌面首页用 `full` 取最近 10 轮，受单页 1 MiB 上限约束。
  - 历史读取为响应信封预留 1 KiB。桌面端口和独立 Hub 的 JSON-RPC 请求标识可能更长。传输层按实际标识序列化后的 UTF-8 字节数算出成功响应的信封开销，通过内部上下文传给读接口，按实际开销和预留值的较大者计算剩余空间。不得截断标识或把字节预算放入客户端参数。
- `capabilities` 新增 `push: boolean`（这条连接能不能收服务端主动消息）和 `maxTurnsPage`、`maxItemsPage`。
- 上限：

| 项 | 值 |
|---|---|
| `turns/list` 每页 | 默认 25，上限 100 |
| `items/list` 每页 | 默认 50，上限 200 |
| `items/read` 一次的条目数 | 1–100 |
| 索引里单个大字段（命令输出、工具结果、diff） | 64 KiB，超出带 `truncated: true` 和总长度 |
| 一页返回的总大小 | 1 MiB，装不下就提前结束并给 `nextCursor` |
| `items/read` 取大输出的一段 | 每段 256 KiB，按字节范围 |
| 附件 | 沿用现状：每条消息 12 个，每个 20 MiB，图片按 `attachmentId` 走现有的 `/api/v1/session-attachments/content` |

- 游标对客户端不透明，包含 `{sessionId, incarnation, ordinal, includeAnchor}` 和对应分页的排序字段，加签名（沿用目录列表游标现有的加密做法）。条目分页的边界包含 `ordinalInFrame` 和 `itemId`，同一帧中途切页也能接上。`turns/list` 和 `items/list` 的游标最多 1024 个字符。长标识可用原始排序位置和完整业务标识的摘要表示，按位置查索引后核对摘要，继续沿用原始标识排序。筛选条件和会话身份都要参与认证。若条目已撤销，从其首次位置继续，不把同名新条目认作旧锚点。`incarnation` 对不上时返回 -32021，客户端整会话重新 `open`。

### 13.2 轮

- `turnId = runId`。一次提交连同它引出的工具调用、插话、Goal 续跑算一轮，到顶层的 `turn_complete` 结束。
- 运行中回答 Goal 的提问：回答是这一轮里的一条 `userMessage`，不开新轮（沿用现在的 `withinRun`）。
- 插话（`steer_injected`）：当前轮里的一条 `userMessage`，带 `steer: true`。
- 没有 `runId` 的事件（Host 在运行之外发的后台任务完成、迟到的错误）：挂到这个会话最近的一轮末尾；会话还没有任何一轮时，放进一个合成的轮 `pre:<sessionId>`。
- 后台任务属于运行中的会话。切换会话、断开连接或取消一次订阅均不表示任务结束。重新订阅时，Host 核实授权和日志身份后，通过 `session/status` 提供仍有效的任务快照。任务结束、撤权、日志替换或运行进程退出后不得沿用原快照。快照只在 Host 有界内存中保留，不写入历史。未落盘的文本或参数增量达到暂存上限时，停止推送这段增量，保留已核实的同一份任务快照。增量暂存上限和连接的未确认通知上限分别处理。
- 状态：`inProgress`、`completed`、`interrupted`（用户停止）、`failed`（带 `error`）。来自 `turn_complete.reason`，按现有 `TerminalReason` 的固定取值映射。
- 完成轮保留 `turn_complete.outcome.modelStop` 明确提供的 `refused` 或 `filtered`。两者都维持 `completed` 状态，界面各展示一次对应的终止原因，保留已有的部分回复。没有该字段时不从回复内容或空白推断。
- 最终回复：`turn_complete.text` 对应的那条 `agentMessage`，记进 `finalAgentItemId`；没有文本的轮（只跑了工具就被停掉）这一项为空。
- 用量：`turn_complete` 上现在没有用量。结束时取 `getRunUsage()`（`run-finalize.ts:423`，只含本轮，不混会话累计值）并进 `turn_complete` 一起落盘，投影写进 `turns.usage`。`usage_update` 继续只走实时。
- `summary` 视图每轮返回：第一条非插话的 `userMessage`、最终回复、所有 `status` 为等待中的 `question` 和 `approval`。

### 13.3 条目

- 状态统一为 `inProgress`、`completed`、`failed`、`declined`（被拒绝的工具调用）、`waiting`（提问和审批等人处理）。
- **工具归类**：工具定义上加一个可选的 `presentation` 字段，取值就是 §5.1 的类型名。初始声明：

| 展示类型 | 原生工具 | Codex | Claude Code |
|---|---|---|---|
| `commandExecution` | Bash、后台 shell 相关工具 | app-server 的 `commandExecution` | `Bash` |
| `fileChange` | Edit、Write、NotebookEdit | `fileChange` | `Edit`、`Write`、`MultiEdit`、`NotebookEdit` |
| `fileRead` | Read | — | `Read` |
| `search` | Grep、Glob | — | `Grep`、`Glob` |
| `webSearch` | WebSearch、WebFetch | `webSearch` | `WebSearch`、`WebFetch` |
| `mcpToolCall` | 名字以 `mcp__` 开头的工具 | `mcpToolCall` | 名字以 `mcp__` 开头的工具 |
| `question` | AskUserQuestion、AskUserQuestionAsync | — | — |
| `todoList` | 待办工具（经 `task_update`） | `plan` | `TodoWrite` |
| `subAgent` | 子代理工具（经 `agent_*`） | `collabAgentToolCall` | `Task` / `Agent` |
| `toolCall` | 其余全部 | 其余全部 | 其余全部 |

  工具名以实现时仓内的实际名字为准；原则是只按工具定义的声明和固定的名字表，不解析输出内容。

- **命令输出的边界**：原生 Bash 在写日志前已经头尾截断到 10 万字符，也不产生流式输出（`bash.ts:260`）。所以原生会话的 `commandExecution` 这次只有工具记下的那部分输出，没有实时输出增量；Codex app-server 有命令输出增量，但现在的转换器（`codex/event-translator.ts:190` 起的分支）没有处理 `item/commandExecution/outputDelta`，第 8 步要补上这个分支。转换器只接受当前线程、当前轮内已经开始且尚未结束的可见命令，按命令独立计算 UTF-16 偏移。运行时通过私有回调提供片段，Host 校验绑定并把 CLI 轮号映射到本次会话的运行标识后送进 `SessionLiveSource.commandOutput`。完成帧仍按工具结果写日志，增量不拼到助手文字或工具参数里。同一轮内，完成后重放的开始帧不能重开输出流。退出码和耗时属于执行结果，不能据此改写输入参数。给原生命令补完整输出和流式输出是生产侧的另一件事，不在这次范围。
- **子代理**：不依赖子会话的日志（§10）。父会话日志里带 `agentId` 的事件折成 `parentItemId = 子代理条目 id` 的子条目。
  - **挂到哪一轮**：先按 `agentId` 找到它原来的 `subAgent` 条目，挂在那一条所在的轮下；找不到才用最近一轮兜底。后台子代理跑到父会话的下一轮时，内容仍然归在发起它的那一轮。
  - 子条目的 id 带上所属的 `agentId`，不同子代理里相同的工具调用 id 不会撞。
  - `turns/list` 和不带 `parentItemId` 的 `items/list` 只返回顶层条目。
  - `subAgent` 条目自带：名字、任务描述、状态、子条目数量、最后一次活动的摘要、最终结果。
  - 点开时调 `items/list { parentItemId }` 分页取内部过程。
  - 子会话如果有自己的日志并且已登记，条目上额外给 `childSessionId`，界面可以「在新会话里打开」；没有就不显示这个入口。交付记录里的编号仅供内部核对。对外提供独立入口前还要按当前权限核实子会话及其归属。核对不通过时，仍可在父会话中分页查看子条目。
  - 首屏、整轮、条目列表、详情、增量和订阅使用相同的独立入口判断。摘要订阅不带独立入口。子会话是否有日志与是否有工作树交付是两件事。续用已有子会话时，用该次运行保存的关联，不要求子会话编号等于本次代理编号。打开独立会话时再次核实，不能沿用失效的授权。
  - 原生子代理在子会话独立日志发布后、父日志发布该条目的完成事件前，由受信任的运行生命周期登记关联。登记使用发起轮、子代理条目和实际子会话的身份。后台结束时不能改用当时的活动轮。没有可核实的关联不影响父会话完成，也不在读取时补登记。
  - 独立工作树保留原项目和主根标识，执行目录是子工作树。核对创建时已验证的发起工作区、仓库和子工作树的关系。父会话可在仓库根目录、仓库子目录或另一棵工作树中。不能靠目录前缀推断归属，也不因此增加子代理可访问的根。
- **文件改动**：每次 Edit/Write 是一条 `fileChange`；`turn_diff` 折成这一轮末尾的一条 `fileChange`（`scope: "turn"`），就是现在的「本轮改动」卡片。diff 超过 64 KiB 的按文件用 `items/read` 取。
  - 本轮快照只更新能核实归属的轮。以捕获方给出的 `turnId` 为准，发送事件的 `runId` 可能不同。明确指向未知轮或已从折叠状态淘汰的轮时，不能回落到当前轮。子代理的快照不能覆盖父轮。
  - 同一轮按 `capturedAt` 比较快照新旧，缺少捕获时间时沿用事件时间。较新的空快照表示净改动已归零，迟到的旧快照不能恢复旧文件、统计或差异正文。条目位置保持稳定，可见更新仍按日志序号推进。实时读取、检查点续投和重建遵守同一规则。
  - 保留核实改动范围所需的捕获来源、跟踪信息和遗漏文件的路径与原因，遵守授权和单页字节上限。列表和推送只带有界摘要，较大的明细按条目读取。
- **助手文字的切段**：遇到工具调用、提问、压缩边界、插话就结束当前段，下一段是新条目。和现在渲染层 `sealStreamSegment` 的切法一致。

### 13.4 要新增或改动的落盘事件

| 事件 | 改动 | 原因 |
|---|---|---|
| `approval_requested` | 新增，Host 发，落盘。带请求 id、工具名、要做什么、风险档 | 审批现在完全不进历史 |
| `approval_resolved` | 新增，Host 发，落盘。带请求 id、决定、谁决定的（用户在哪一端点的 / 超时） | 同上 |
| `context_transfer` | 分叉时把转移边界写入新会话的输出日志，覆盖独立发布入口 | `session-fork.ts` 已生成 transcript 记录，旧桌面通过 `transcript-reader.ts` 转成展示事件。只改独立发布白名单不会为新读口生成事件 |
| `agent_backgrounded` | 保留原生子代理在父会话日志中的事件，补齐独立发布入口 | `run-stream.ts` 对带 `agentId` 的原生事件直接提交并带回游标。独立发布只接没有游标且允许持久化的事件，已提交的不得再写 |
| `turn_complete` | 加 `usage` | §13.2 |
| `session_title` | 复用独立发布，目录按 `state.title` 发 `session/upserted` | `run-stream.ts` 在旧轮被取代且标题与已保存值一致时交出无游标事件。`output-publisher.ts` 已允许独立发布此事件，接入目录时核对各入口，避免重复写入 |
| `background_work_started` | 新增，落盘。后台工作登记时发：`workId`、发起它的工具调用 id、种类、描述、`cli`、隔离方式、worktree 路径和分支、启动目录、发起它的那条用户消息 id | 现在日志里只有工具调用和完成事件，中间靠界面用正则从工具返回的文字里抠 `jobId` 再去查内存登记表（`driveAgentLink.ts:43`） |
| `background_work_updated` | 新增，落盘，只记会长期有效的事实：外部会话 id 确定了、worktree 的去留结果 | 外部会话 id 是启动后才拿到的；进度不走这条 |
| `background_agent_completed` | 加 worktree 路径、分支、去留结果。沿用 `observeOnly` 现有的完成事件，保持显式等待语义 | 现有完成事件缺少工作树元数据。有效的显式回执已经经过发布器，不能再发一遍（§13.12） |
| `question_closed` | 新增，Host 发，落盘。带 `requestId` 和终态（取消、撤回、会话关闭） | 异步提问没人回答就结束时，现在没有任何记录 |

**提问怎么折：**

- `async-user-answer.ts` 目前将问题与答案拼成给模型的文本，另用 `clientMessageId` 关联。生产侧须将原始答案作为结构化字段传到用户消息和插话事件。折叠器按请求 id 关联，不能拆解自然语言模板。只有展示文本时保留可追溯的回答消息引用，不从中推测原始答案。
- 同步提问（`AskUserQuestion`）：工具调用开出一条 `question`，工具结果给出终态。
- 异步提问（`AskUserQuestionAsync`）：工具结果是 `asked` + `requestId`，条目进入 `waiting`。之后 `clientMessageId` 为 `ask-user-<requestId>` 的用户消息到来时，把原提问标成已回答并记下回答；这条用户消息本身照常是一条 `userMessage`，带 `answers: <提问条目 id>`，界面可以选择只画在提问卡片里。收到 `question_closed` 则标成对应终态。

**历史记录和「现在还能点」分开：**

- 条目的 `waiting` 只说明「日志里还没看到结果」。
- 能不能操作，以 Host 当前的待处理队列为准：`sessions/open` 的 `pending` 和实时的 `session/status` 给出此刻有效的提问和审批 id。条目是 `waiting` 但不在 `pending` 里的，界面画成不可操作的「已失效」。
- Host 启动时，对上次遗留、已经没有等待方的请求补写终态事件（审批写 `approval_resolved`，决定为 `expired`；提问写 `question_closed`），让历史最终收敛，不会永远挂着一张点不了的卡片。

只有需要用户点的审批才产生条目。自动通过的不进会话，和 12-15「审批记录只记手点的」一致。

继续只走实时、归到 `session/status` 的：`runtime_thread_status`、`runtime_background_tasks`、`runtime_background_terminals`、`agent_heartbeat`、`usage_update`、`tool_execution_settled`、`output_checkpoint`。

### 13.5 实时和订阅（S5）

- 一条连接可以同时订阅多个会话：桌面每个窗口不限（实际是它打开的那几个）；手机和 Hub 每条连接最多 4 个，超出时最早订阅的那个被退订并通知客户端。
- `subscribe` 带 `open` 返回的流身份和水位。Host 先补发水位之后的变化，再接实时（§5.3）。
- 文字增量在 Host 侧合并后再发：本机连接 50 毫秒一发（等于现在渲染层的合并窗口，合并器从渲染层挪到 Host）；经中继的连接 250 毫秒一发，单条不超过 16 KiB。
- 命令输出的增量同样合并；一条命令的实时输出累计超过 256 KiB 后停止推增量，只推「还在输出，已 N 字节」，完成时发 `item/completed`。
  - 同一轮已完成的命令收到重复开始帧后，不能重新占用输出流名额，也不能转发迟到片段。活跃命令的重复开始帧保留原偏移。新一轮可以复用命令编号。
  - Codex 运行时绑定本轮编号后，同线程明确标为另一轮的开始、完成、中断和错误通知不能改变本轮的归属、输出偏移或终态。
  - 恢复 Codex 线程时，`thread/resume` 不带回历史轮次。每次发起新轮，若先收到带轮号的通知，等 `turn/start` 应答确认归属后再按原顺序交付本轮的条目、增量和终态。等待中的停止请求只发给确认的本轮，且只发一次。新建线程首轮仍可在收到本轮 `turn/started` 时立即停止。
- 连接的未确认通知达到 4096 条后，暂停发送后续通知。排空后发 `host/streamResync`。轮和条目用 `sessions/changes` 补齐。目录重新订阅并按项目读列表对齐，同一条连接必须能继续收到新通知。
- 目录先订阅，收到确认后缓存通知并读列表。项目订阅与列表共用项目版本，跨项目订阅用全局提交序号，逐个项目对齐列表。不同序列不能直接比较。单行写回执只能证明该行的版本，不能据此跳过其他行的更新。每个订阅的 `n` 从 1 开始。目录行更新发完整行，失去可见性时只对收到过该行的连接发移除通知。只有支持推送的连接才公布目录订阅方法。
- **手机没有推送时**（`capabilities.push` 为 false，即中继还没改成消息级）：客户端包自动改成轮询 `sessions/changes`，前台打开的会话 1.5 秒一次，后台停。用 `open`（`limit=1`、`itemsView=notLoaded`）核实等待方和会话记录，不使用这次读取的水位跳过变化。上层界面代码不区分两种模式。
- 中继的「服务端主动消息」做进 12-10 那份「中继改消息级」的方案里；它完成后只需要把能力位打开。

### 13.6 CLI 房间（S3）

现状比之前写的好得多（§10）：驱动已经统一到 app-server，diff 和完整结果都在。所以这一步**不改驱动、不改明细能力**，只统一日志和读口。

- 每个房间对应一个会话记录：`kind: "work"`、`source.origin: "cli-room"`、`source.runtime` 取实际运行时，会话 id 用 `room-<roomId>`，登记进房间目录对应的项目（没有就进 `unassignedSessionProject`）。
- 房间的会话代理（`codex-session-agent.ts`、`claude-session-agent.ts`）手里本来就是流事件。**在调用 `sessionRoomOutput` 之前**把流事件写进这个会话的输出日志。这样子代理事件、完整助手文本、参数增量都不会先被丢掉再去还原。
- 工具归类、条目类型和外部运行时会话完全一样，因为进来的就是同一种流事件。Codex 的 `fileChange` 带逐文件 diff。
- 敏感结果：现在房间对标记为隐藏的结果只留「结果已隐藏」（`codex-room-items.ts`）。**这个过滤放在写会话日志之前**，不放在 `fold`：日志里存的就是去掉正文、带 `withheld: true` 的事件。否则正文进了日志，`items/read` 就能把它重新读出来。
  - 对 `sensitive` 的工具结果，日志只能保留生产者明确提供并通过校验的展示文本或安全占位。缺少 `displayResult` 和 `transcriptResult` 不能证明 `result` 已脱敏。引擎需在生成展示结果时保留可核实的来源，避免把模型正文当成展示文本。
- **只读观察是第四种数据来源**（第二轮评审指出，代码核实成立）。在外部终端里启动、CodeShell 只观察的会话不启动房间代理（`room-manager.ts` 的 `openLinkedSession`），内容来自跟踪 CLI 自己写的 transcript / rollout 文件（`cc-room/transcript-subscriptions.ts` → `ingestTranscriptMessages`），手机走单独的 `ccRoom.subscribeTranscript`。这条路不经过 `sessionRoomOutput`，上一条覆盖不到。做法：
  - 文件跟踪器把读到的记录转成同一种流事件，写进这个房间对应会话的输出日志；跟踪位置沿用现有的检查点（`transcript-checkpoints.ts`）。
  - 四种来源汇到同一处：原生引擎事件、外部运行时事件、房间代理事件、外部 CLI 文件跟踪 → 流事件 → 日志 → `fold` → 索引。
  - **观察切到接管时不重复**：条目 id 一律取 CLI 自己的标识（Codex 的 item id、Claude Code 的消息标识和 `tool_use` id），不用我们这边的序号。同一条内容不管从文件来还是从代理来，id 相同，按 id 覆盖。接管后文件跟踪停掉，由代理事件接着写；接管前文件里已有而代理会重放的部分靠 id 覆盖吸收。
  - 一个 CLI 消息含多个内容块时，文字和思考使用消息标识加原始块序号（`itemSource.blockIndex`）区分。文件跟踪、流式增量、完整消息使用一致的序号，不能在过滤块后重新编号。工具仍使用 `tool_use` id。
  - Claude 的 `stream_event.uuid` 标识一帧，同一消息的相邻帧可以不同。流式路径从 `message_start.message.id` 取得消息标识，完整消息和文件记录用同一个 `message.id`。缺少消息 id 的完整记录才用消息自身的 uuid。恢复时逐块交付已核实的新增文字，保留块序号和消息归属。没有消息标识的独立完整记录按各自的 uuid 区分，即便只含一个块。续轮在收到最终结果时才确认，也要保留已知的多个块，不能用一段没有归属的结果取代它们。工具参数片段和结束帧按消息、原始块序号找到对应的 `tool_use`，不能取最近打开的工具。
  - 删除清单加上：`ccRoom.subscribeTranscript` / `unsubscribeTranscript`、`TranscriptSubscriptionManager` 面向界面的订阅部分（文件跟踪本身保留，改成只写日志）。
- 房间里超过 64 KiB 的结果：原始日志还在时用 `items/read` 取全文；日志那一段被淘汰后只剩归档里的 64 KiB（§4.2）。这是长期保留策略，对房间和普通会话相同。
- 「只读观察 / 已接管 / 被别的 Codex 占着」是会话级状态，放在 `sessions/open` 的会话记录和 `session/status` 里。接管、发送这些和读无关的 `room.*` 命令这次不动。
- 删除：`sessionRoomOutput` 及房间事件到消息的整条降级链、`room.history`、`room.itemDetail`、桌面的 `room:message` 推送、`messageMappers.ts` 里的旧房间事件转换、落盘白名单里那三个旧事件名。`room.json` 保留。
- 旧 `messages.jsonl` 仅按 §6.1 读取输入回执，按房间事务一次写入 `room-inputs.sqlite`。不转换、不展示旧消息，不再向旧文件写入。
- 两套 CLI 进程驱动是否还需要合并，等这一步做完再对照 D41 看还剩什么。

### 13.7 目录和标题

- 登记点：原生 `agent/run`（现有）、手机和 Hub 的草稿（现有）、`externalRuntime.start` 成功时（新增）、自动化任务创建会话时（新增，位置见 §10）、房间创建时（新增）。登记仍然只由 Host 根据可信事件发起。
- 列表只返回 `kind: "work"` 的顶层会话。Mimi 派活创建的 `pet-work-*` 会话和其他会话一样登记、列出、可打开（12-24 改；原先登记但不列出，导致从 Mimi 对话点不开）。
- `sessions/list` 默认排除归档会话，置顶组在前。组内按 `lastActivityAt` 降序，同一时间按会话 id 升序。游标绑定宿主、项目、版本、访问范围和归档筛选。
- 按 `updatedOrdinal` 和稳定次序从最近变更的有效条目往前找时间，优先取 `completedAt`，其次取 `startedAt`。确认尚无输出或没有任何有效时间时才用创建时间。文件修改时间不参与排序。
- 列表不补投。摘要缺失或落后（漏了发布通知）时列表照常返回已提交的行，由打开会话或 Host 启动对账补投并通知目录订阅。按 §4.2 确认日志损坏的会话由投影记下拒收，不进入当前可读列表，保留其登记和索引，单独拒绝其历史查询。其他会话仍可列出并接收更新。原件恢复后由下一次发布、打开或启动对账重新校验。
- 标题：`customTitle`（用户改的）→ `state.title`（生成的）→ 第一条用户消息的前 80 个字 → 会话 id。外部运行时和房间的会话在第一轮正常结束后，用和原生会话同一个 `buildSessionTitle` 生成一次；生成失败就留给回落规则。
- 桌面的 `session-catalog.json` 和 localStorage 里的会话索引、权限和模型覆盖，升级后不再读写。要带过来就跑迁移脚本（§6.1）。

- 登记时机：原生会话用首次创建凭据；桌面外部运行时在 start 成功后登记；手机和 Hub 草稿在首笔输入得到证明后发布；原生自动化在首次绑定时登记，外部自动化在 durable accepted 后登记；房间在共同创建点登记。创建来源、初始设置、登记回执和项目版本在同一目录事务中提交，首次登记只推进一次版本。
- 首轮已创建而登记因写锁失败时，只在原会话重新获得准入后重试那次创建的登记。必须核对可信的原始创建凭据、创建时间、项目、主根、挂载与会话身份，使用创建时的设置。列表、打开和重启本身不触发补登记。没有可信创建凭据的旧会话仍只能通过 §6.1 脚本手动迁移。
- 创建重试核对原创建令牌、`startedAt`、根身份和 coverage。重复通知幂等，身份冲突拒绝，结果不确定时只重试原登记。列表、打开、续跑不认领未登记旧会话。新来源在旧版列表里的可见性单独保存，留到第 6、7 步切换。
- 外部运行时与受控房间在首轮正常完成后，按会话身份抢一次标题生成资格，用原生 `buildSessionTitle` 处理展示问答。写入前复核授权、身份、轮次和人工标题，失败交给回落规则。纯观察房间留到第 8 步，当前不伪造会话历史。

### 13.8 集成分支和发版（S4）

- 分支 `feat/session-v2-items`，从当时的 origin/main 切。每一步一个 PR，目标是集成分支，CI 照常跑全部检查。
- 每周把 main 合进集成分支一次（merge，不 rebase），冲突当周解决。期间 main 上凡是改 `renderer/messages-reducer/`、`session-v2*.ts`、`mobileSessionReads.ts`、`external-rooms/` 的 PR，合之前先看集成分支上那块是否已经重写。
- 第 1–5 步不改任何现有客户端行为，集成分支上的桌面和手机一直可用旧路径跑；第 6、7、8 步逐端切换，切完一端删一端的旧代码。
- 第 8.5 步用本机真实旧会话目录的副本验证手动迁移。第 9 步清空删除清单，跑全仓测试、契约和预算检查，再用隔离 HOME 各跑一轮真实模型（原生、Codex、Claude Code、一个 CLI 房间）。
- 自动验收通过且步骤 PR 全部合入集成分支后，开集成分支到 main 的 PR，保持未合并。用户安装桌面包和 iPhone 包，按 §9 验收真机并决定最终合并。桌面和手机同版发布。版本不配对时两端都会看到「需要升级」。

### 13.9 这次不做的（S6）

- 各端已读位置、Mimi 蓝点、「需要你」的跨会话聚合。届时加一张 `session_reads(sessionId, principal, ordinal)` 即可，现有表不用改。
- 全文搜索。索引里的 `items.json` 之后可以直接建 FTS，这次不建。
- 原生命令的完整输出和流式输出（需要改 Bash 工具的生产侧）。
- 两套 CLI 进程驱动是否还要再合并（做完 §13.6 再对照 D41 评估）。
- Mimi 会话的读取界面。

### 13.10 验收指标

真机验收时量一次，作为基线记进发版记录：

| 场景 | 目标 |
|---|---|
| 桌面打开任意已建好索引的会话，到首屏显示 | 不随会话长度变化；Host 处理 ≤ 100 毫秒 |
| 手机经中继打开会话 | 一个来回；首页负载 ≤ 100 KiB（`summary` 视图，20 轮，正文预算见 §13.1） |
| 首页、增量、子代理分页三条查询 | 执行计划里没有临时排序（测试钉住） |
| 往上翻到会话最开头 | 没有缺口、没有提示条，包括日志已经轮转过的长会话 |
| 65 MB 的会话从零建索引（只在重建或迁移时发生） | 在 worker 里完成，不阻塞主线程；事务耗时和其他存储请求的排队延迟都量出来记录，不设硬指标 |
| 运行中的会话追加输出后再读 | 代价只和新增部分有关 |
| 断网 30 秒后重连 | 条目和一直在线的另一端完全一致 |
| `bench:host-stream` | 不比现在差 |

### 13.11 手机按轮折叠（12-16 用户定）

手机上不默认显示工具内容。一轮的样子：

```text
你
帮我重构会话读取模块

▶ 已执行 2分31秒 · 18 个操作 · 2 个子代理

助手
已经完成会话读取模块的重构，主要修改了……

┌ 本轮改动 ────────────────────┐
│ 6 个文件          +328 -146  │
│ › session-v2.ts              │
│ › 其他 5 个文件               │
└─────────────────────────────┘
```

- **首页只下发摘要**：`summary` 视图每轮给第一条用户消息、最终回复、等人处理的提问和审批，再加 `turns.stats`（耗时、操作数、子代理数、按条目类型的计数、改动文件名和增删行数）。不带任何工具条目，也不带 diff 正文。
- **点开那一行才加载**：调 `items/list { turnId, deferOutput: true }` 取这一轮的条目，列表显示类型、一行标题和状态。协议保留命令、参数和错误等字段，延后读取工具结果正文和逐文件 diff。再点某一条才用 `items/read` 取明细。点开「本轮改动」里的某个文件才取那个文件的 diff。
- **始终可见、不被折叠**：最终回复、错误、等人处理的审批和提问。没有最终回复的轮（被停掉、失败）显示最后一段助手文字。执行过程中的中间助手文字在轮结束后收进折叠区。
- **正在运行的轮**：显示最新一段助手文字，下面是按类型汇总的进度行（「读取 8 个文件」「搜索 3 次」「正在修改 session-v2.ts」「2 个子代理运行中」），加停止和补充指令。计数直接来自条目类型，不解析内容。
- **摘要级订阅**：手机 `subscribe` 带 `view: "summary"`，接收轮和条目的变化、撤销、助手文字增量、`session/status` 和同步水位。工具只推精简条目，保留类型、状态和定位信息。消息、错误及等待中的提问仍可带正文。工具参数、命令输出、思考过程的增量不推。用户点开某一轮后，客户端对这一轮改订 `full`。
- 用户手动展开过的轮，在这次打开期间保持展开。
- `stats` 由 `fold` 在轮结束时算好落进索引，运行中随条目变化更新；它是条目的汇总，四条路径（实时、投影、对账、重建）结果相同。
- 桌面这次不改默认展示（仍是 `full`，逐条显示），折叠组件做在共用层，桌面以后要用可以直接开。
- 工具的专用样式先做六种：命令、文件改动、通用工具、提问、审批、子代理。读文件、搜索、网页、MCP、待办先用通用样式，类型字段照常下发，样式以后再补。

### 13.12 后台工作：DriveAgent、后台命令、视频任务（12-16 用户定：和子代理同一种体验）

**现状（已对代码）。** 后台工作有四种，完成回执统一投射为 `background_agent_completed`，用 `workKind` 区分：`agent`（原生子代理，`resultEnvelopeToItem` 默认省略该字段，折叠时按 `agent` 处理）、`cc`（DriveAgent 驱动的 Codex / Claude Code）、`shell`（后台命令）、`video`。除原生子代理外，其余三种在日志里**没有开始事件**：

- 界面把工具卡片和任务对上的办法，是用正则从工具返回的文字里找 `jobId`，再去查内存里的后台任务登记表（`driveAgentLink.ts`、`DriveAgentJobsContext.tsx`）。
- 运行中的进度（阶段、最近活动、在等审批、被权限或沙箱挡住的次数）只在登记表里，不在日志里。
- 点进去看过程是桌面独有的 `DriveAgentTaskView`，走只读观察的文件跟踪。手机没有任何对应界面。

**显式回执的来源和去向（第 1 步核实）。** 调用方选择 `background_behavior: "observe_only"` 后，原生后台 Agent、后台 Bash、由原生会话启动的后台 DriveAgent 和 GenerateVideo 会标记 `observeOnly`。DriveAgent 拒绝前台或外部运行时使用该选项。这和 CLI 房间的只读观察模式无关。

- 工具跳过的是普通完成通知。Agent 在 `agent-registry.ts` 结算，DriveAgent 和视频在 `background-jobs.ts` 的 `publishObservedResult` 结算，Bash 由 `background-shell.ts` 的 `settleWait` 结算。它们将带 `workRef` 的 `delivery: "observe-only"` 结果交给通知队列。Shell 被禁止投递或结果为 `unavailable` 时没有这种有效回执。
- `agent-notifications.ts` 校验引用和工作种类，保留回执并向总线发布。在线的 `AgentServer` 将结果转为 `background_agent_completed`，经 `server-output.ts` 和 `SessionOutputPublisher` 写入可持久化会话的输出日志，再发给客户端。重启时恢复的邮箱记录不会重新广播。回执持久化和会话日志写入是两件事。
- 只有 `idle-drain` 结果进入普通自动唤醒。显式回执供 `WaitBackground` 按引用读取，也可推进已显式登记的等待（`backgroundPark.update`）。第 8 步复用现有投递，补元数据和关联，不为显式回执再发一次完成事件，也不改变唤醒条件。

**条目怎么折。**

| 后台工作 | 折成 | 说明 |
|---|---|---|
| 原生子代理 | `subAgent`，`agentKind: "native"` | 已有（§13.3） |
| DriveAgent | `subAgent`，`agentKind: "externalCli"`，带 `cli` | 发起它的那次工具调用不再单独出一条 `toolCall`，直接并进这一条，和原生子代理的做法一致 |
| 后台命令 | 发起它的那条 `commandExecution`，带 `background: true` | 命令没退出前是 `inProgress`，退出后补上退出码或信号 |
| 视频等其他后台任务 | 发起它的那条 `toolCall`，带 `background: true` | 同上 |
| `DriveAgentJobs`、`WaitBackground` 这类管理工具 | 普通 `toolCall` | 不特殊处理，手机折叠行里只计数 |

- **对应关系靠事件，不靠解析文字**：`background_work_started` 带着工具调用 id 和 `workId`，`fold` 用它把两者绑在一起。界面里那段正则删掉。
- **前台运行的 DriveAgent**（`background: false`）也发同一对开始和完成事件，`fold` 只有一条路径。
- **完成得晚也归回原处**：完成事件按 `workId` 找到原来那一条，更新它所在的那一轮，不挂到当前轮。和跨轮子代理同一条规则（§13.3）。
- **被唤醒的那一轮**：后台工作完成后自动续跑的轮没有用户消息。这一轮带 `trigger: "backgroundWake"` 和对应的 `workId`，摘要视图里它的标题行显示「后台任务完成后继续」加任务名，不显示空的用户气泡。

**卡片上直接能看到的（不用点开）。**

- 任务描述、是哪个 CLI、状态、耗时。
- 完成后：最终回复的前 2 KiB、改了几个文件；有被权限拒绝或被沙箱挡住的操作时标「已完成，但有 N 个操作被拒绝」。
- 运行中：当前阶段、最近一次活动的一句话、是否在等审批、是否被挡住。这些来自 `session/status.backgroundWork[]`（按 `workId` 对应），只走实时，不进历史。
- 手机折叠行里的「N 个子代理」把两种都算进去。一轮已经结束但它发起的后台工作还在跑时，这一轮下面保留一行「1 个后台任务运行中」，不折叠。

**点开看过程。**

- 原生子代理：`items/list { parentItemId }`，内容在父会话的日志里（§13.3）。
- DriveAgent：过程在那个 CLI 自己的 transcript 里，不在父会话日志里。条目上带外部会话 id；点开时调 `sessions/openLinked { sessionId, itemId }`：
  1. Host 核对这个条目确实属于这个会话，并且它的 `workId` 对应的任务记录里就是这个外部会话和目录。沿用现有 `DriveAgentTranscriptAccess` 的规则：只授予观察，不授予在那个目录执行命令或接管。
  2. 把它登记成一个关联会话：`source.origin: "drive-agent"`、`parentSessionId` 指向父会话，不出现在会话列表里。
  3. 启动文件跟踪，写进这个关联会话的日志（就是 §13.6 的第四种数据来源），返回会话 id。之后是普通的 `sessions/open`，用同一套会话界面，手机进入详情页，返回时保留父会话的滚动位置。
- **按需登记**：只有用户点开过才登记和跟踪。没人订阅且任务已结束时停止跟踪；再次打开从检查点接着读。不为每一次 DriveAgent 运行都常驻一个跟踪器。
- 外部会话 id 还没拿到时（刚启动的几秒），入口显示「正在启动」，不可点。
- 从这个界面不能接管、不能发消息，这一版只读。

**它改的文件。**

- 并进**发起它的那一轮**的「本轮改动」汇总（用 `originClientMessageId` 定位，和现有 `external_file_changes` 的归属一致），不是完成时碰巧在跑的那一轮。
- 在隔离 worktree 里跑的单独成组，标出分支名和去留结果（保留 / 已分离 / 已丢弃），不和当前工作区的改动合并计数。已丢弃的只列文件名，不提供 diff。
- 完成事件里只有文件路径列表。增删行数能从生产侧现有的 git 改动信息拿到就显示，拿不到就只显示文件数，不估算。

**重启后收敛。** Host 启动时，日志里还是 `inProgress`、但登记表和 `background-job-history` 里都查不到仍在运行的后台工作，补写一条失败的完成事件（原因：Host 重启时中断）。外部 CLI 进程脱离 Host 仍在跑、登记表认得的，保持运行中。

**删除。** `driveAgentLink.ts` 里从文字里找 `jobId` 的逻辑、`DriveAgentJobsContext` 的任务查询、`DriveAgentTaskView` 的读取部分（界面换成通用会话界面）、`transcript-reader.ts` 里为回放重建 `background_agent_completed` 的那段。后台任务登记表本身、取消和清理这些写操作不动。

**这次不做。** 在手机上停止或清理后台任务；从关联会话里接管外部 CLI。

## 14. 修订记录

**12-16 第一轮评审后。** 评审对照 `424cae39e` 提了 7 个主要问题和 5 个细节，我逐条回到代码核对，全部成立，已改进正文：

| 评审意见 | 处理 | 改在哪 |
|---|---|---|
| CLI 房间现状判断过时：驱动已统一，diff 和完整结果都有 | 接受。第 8 步改成只统一日志和读口，现有能力列为回归项；投影接在降级之前 | §1、§10、§13.6、§9 |
| 日志有 256 MiB 上限，索引不能保证随时完整重建 | 接受问题。**没有采用「界面提示历史缺口」**（用户明确不要这个提示），改成淘汰前先归档折叠后的条目，历史永远连续 | §4.2 |
| `updatedAfter` 完不成断线对账 | 接受。换成 `sessions/changes`（轮、条目、撤销、固定结束水位、复合游标）；通知用独立的连续序号；订阅从 `open` 的水位接上 | §5.2、§5.3 |
| `tombstone` 不能折成 `notice` | 接受。`fold` 加 `removeItems`，索引加 `removed_items`，实时加 `item/removed` | §4.3、§4.1、§5.1 |
| 异步提问没有完整落在工具结果上 | 接受。补 `question_closed`；回答按 `ask-user-<requestId>` 关联；历史状态和当前可操作分开；Host 启动时收敛遗留请求 | §10、§13.4 |
| 删旧存储会破坏输入幂等 | 接受。`directory.sqlite` 不清空；房间回执一次性导入 `room_inputs` | §6.1 |
| SQL 缺分页索引；首页 100 KiB 没有预算 | 接受。加索引并钉执行计划；摘要正文设预算，手机首页改 20 轮 | §4.1、§13.1、§13.10 |
| 附件接口依赖旧条目 id | 接受，随新寻址一起改 | §13.1 |
| 原生 Bash 写日志前已截到 10 万字符 | 接受事实；**决定这次不补生产侧**，方案不再承诺原生命令的完整输出和实时输出 | §13.3、§13.9 |
| 跨轮后台子代理可能挂错轮 | 接受。按 `agentId` 找原条目；子条目 id 带 `agentId` | §13.3 |
| 用量别取最后一次 `usage_update` | 接受，取 `getRunUsage()` | §13.2 |
| `source.runtime` 漏了 ACP | 接受 | §13.1 |
| Host 只认 v3 与前五步旧客户端可用矛盾 | 接受。集成期新旧方法并存，最终发版不带兼容层 | §13.1 |
| 第 1 步验收标准 | 接受全部场景和那句核心约束；夹具先脱敏 | §4.3、§9.1 |

一处我自己的更正：§1 里把「手机看不了外部 CLI 内容」归因于房间结果截断，这个归因是错的。12-16 用户补了现象（外部列表切到 Claude / Codex 为空）后定位到开关改名没迁移，见 §1。

**12-16 第二轮评审后。** 评审对照了 T3 Code 的做法。涉及本仓代码的事实我逐条核对过，都成立；T3 Code 那边的源码细节（128 条 / 1 MiB 的重放上限等）我没有去核对，只当作设计参考。

| 评审意见 | 处理 | 改在哪 |
|---|---|---|
| 只读观察的外部 CLI 走文件跟踪，不经过房间代理，方案没覆盖 | 接受。列为第四种数据来源；条目 id 用 CLI 自己的标识，观察转接管靠 id 覆盖去重 | §13.6、§9 |
| 流式增量要带偏移量 | 接受，加 `offset`。没有加 `revision`：撤销走 `item/removed`，完成走 `item/completed` 整条覆盖，用不上 | §5.3 |
| `changes` 固定结束水位会漏掉翻页期间更新的条目 | 接受问题。没有加变更记录表，改成不设结束水位、按序号一直翻到头 | §5.2 |
| 归档失败时「先超预算」与存储的硬上限冲突 | 接受。改成封口即归档，淘汰只删已归档的段 | §4.2 |
| 敏感结果要在进日志前过滤 | 接受 | §13.6 |
| 目录变化直接推行内容，不重新拉列表 | 接受，`sessions/changed` 换成目录订阅 | §5.3 |
| 断线恢复设上限，加 `synchronized` | 接受，超预算就重新打开最近一页 | §5.2、§5.3 |
| 统一客户端保留有限缓存；四种加载状态分开 | 接受，内存缓存，不落盘 | §7 |
| 执行过程按轮折叠、本轮改动汇总、运行中显示进度 | 接受，并按用户 12-16 的要求定为手机默认 | §13.11、§4.1 |
| 工具专用样式先做六种 | 接受 | §13.11 |
| Codex 转换器没处理命令输出增量 | 接受，核实成立，第 8 步补 | §13.3 |
| 手机「彻底不轮询」说得太满 | 接受，方案本来就有轮询回退（§13.5），目标里的措辞改了 | §3 |
| 标题自动生成后移 | **没有采用**。它是「手机标题显示成会话 id」的修法，量也小，留在第 3 步 | — |
| 整体步骤重排（目录提前、数据来源提前） | 部分采用：四种来源的 id 规则和过滤点提前到第 1 步定；实现仍在第 8 步，和第 6、7 步并行 | §9 |
| 子代理桌面侧栏 | 没有单列。子代理卡片可点开分页看已在方案里，桌面用侧栏还是内联留到第 6 步做界面时定 | — |
| 第 0 步复现手机外部 CLI 问题 | 已完成：原因是开关改名没迁移，用户定手动重开，不补迁移 | §1 |

#833（手机首次打开已登记会话读最新一页）是现有 v2 路径上的改进，第 7 步换成 `sessions/open` 后由新路径覆盖，行为保持。

**12-16 补充：后台工作。** 用户问 DriveAgent 等工具有没有覆盖。对代码后确认原方案只有一句笼统的「折进 `subAgent`」，开始事件、对应关系、点开入口、改动归属都没设计。按用户「和子代理同一种体验」补了 §13.12，新增 `background_work_started` / `background_work_updated` 两个落盘事件。两处是我定的：隔离 worktree 的改动单独成组；关联会话按需登记，不常驻跟踪。

**12-16 第 1 步代码核对（`7d551cea5`）。** §13.4、§13.12 更正显式回执的来源和发布行为。隔离 HOME 向原生通知队列注入四类有效回执，实时事件和日志各四条，普通自动唤醒零次。原生子代理省略 `workKind`。相关基线见 `server.bg-shell-wakeup.test.ts`、`background-result-wakeup.test.ts` 和 `background-wait.test.ts`。

§4.3、§11 更正分层登记要求。`coreNode` 只对 `tool-system/builtin` 细分目录，`session/item-fold` 已归入 `session`，保留原有预算和依赖检查。

§4.3、§13.1 补明增量合并和长度单位。`output-delta-journal.ts` 原先不区分来源条目。用同轮不同 CLI 条目 id 的连续增量复验，实时两条，日志回读一条。第 1 步将来源通道与条目 id 加入合并条件，日志格式和哈希链保持不变。

§13.4 补明异步回答的结构化来源。现有 `deliverAsyncUserAnswer` 将问题和回答拼接后进入插话或新轮，客户端不能从这段文本反推原始答案。

§4.3、§13.6 补明多块消息的标识。Claude Code 的 `event-translator.ts` 从 `content_block_delta` 提取文字和思考时没有保留块序号。用同一消息的两个块复测，折叠和日志合并都要区分块，第 8 步在生产端补齐。

§9、§13.1 统一集成期表述。桌面 `Connection` 和手机 `sessionReaders` 原先只记是否完成握手，Hub 的 `hubInputs` 跨连接共用。双版本需按连接保留协商结果，避免同名列表方法误走 v2。§13.8 按本次交付要求把手动迁移验收放回第 8.5 步，真机验收和最终合并留给用户。

§13.4 区分引擎直接提交和独立发布。隔离 HOME 使用 `buildWrappedOnStream` 与 `SessionOutputPublisher` 复验，`agent_backgrounded` 在子代理路径已带游标，下一轮开始后才返回的 `session_title` 经独立发布取得游标，日志各一条。`context_transfer` 还需从分叉的 transcript 接入输出日志。§9.1 补明旧日志缺少新事件时的逐条来源标注和故障注入方式。

§5.2、§9、§13.4 在隔离 HOME 复验。`SessionV2Directory.list` 的现有记录只有六个字段，`source` 是字符串，缺少 `lastActivityAt`、`effective` 等。用 `AgentServer` 同时发起两次内容相同的审批和一次提问，桌面 `HostApprovalState` 与 Hub `ApprovalLeases` 都能按 `requestId` 结清，但请求没有 `turnId` 和 `itemId`。第 3 步接入目录时须将请求与实际条目地址关联，不能按文案或顺序推测。

§13.1 重复握手保留上次成功选择的版本，异步握手以最后发起的尝试为准。Hub 对未尝试握手的旧标签保留原有 v2 调用，同一套接字的请求由 `headless-server.ts` 串行处理。第 9 步一并移除旧入口。

§13.1 用两个桌面测试端口和合成握手应答复验，一个只公布项目，另一个只公布轮与条目。原 `SessionNegotiation` 仅记版本，两端都能调项目，都不能调轮。按连接保存实际公布的读取方法，并与已接入的方法取交集，避免错用同名旧处理器。

§5.2、§13.1 用桌面 `DesktopHostServer.bind` 和通过 v3 校验的 101,376 字节合成摘要结果复验。256 个普通 ASCII 字符的请求标识使整个响应为 101,667 字节，换成 256 个 U+0001 后为 102,947 字节，超过首屏上限 547 字节。桌面 `isRpcRequest` 与独立 Hub 都没有限制标识的转义开销。补记按实际信封计量，手机现有标识的最大开销仍在预留内。

§7、§13.1 用两个 `DesktopHostServer.bind` 测试端口、合成的读取处理器和真实协商流程复验。工作区切换时，四种在途读都收到 `-32010`。在成功回包后切换工作区或标记会话删除，只有读过 `sessions/readOutput` 的端口收到撤权通知。原实现只记录了这个方法。三种新读接入时须复用相同的端口记录和撤权范围。

§5.2、§13.1 在 Node 22 和 24 的独立 Hub 上对照业务线程与回环 WebSocket。重复请求同一合成条目 15 次，业务线程返回 986,978 字节，含转义标识的信封为 61,598 字节，合计正好 1 MiB。信封多一个字节时返回 `tooLarge`。接入前 Hub 只公布项目列表，两种批读都返回 `-32601`。接入后要核对整包边界和 `-32023`。

§4.1、§4.3、§5.1、§13.1 补上帧内条目顺序。用同一帧包含 12 个文字块的 CLI 消息复验，旧索引按 `itemId` 排序时把 `block:10` 排在 `block:2` 前面，实时折叠则按消息原序。新增 `ordinalInFrame` 保存首次显示顺序，保持 CLI 标识和变化游标不变。

§4.1 以 `sessionTurn` 与 `fold.ts` 核实，轮表补入 `reason`、`completionKind`、`durationMs`、`trigger`、`wakeWorkIds`。用 SQLite 复验，原索引对父子条目一起对账和省略 `turnId` 的分页都会触发 `USE TEMP B-TREE FOR ORDER BY`。将 `items_changes` 改按会话和更新序号定位，新增 `items_session_page`，两条查询均消除临时排序。

§9.1 补入回放、差异查询和验证边界。复核发现原分页测试仅在配置投递回调时递增请求计数，未触发预定的翻页更新。测试改为每次请求独立计数，断言更新触发一次且同一次恢复读到最新条目。

§5.2 对同一合成条目重复请求 100 次触发 `tooLarge`，分成 10 批后读回全部 100 条。用项目列表处理器注入相同的合成 `WorkerCommandError`，桌面端口保留了 `error.data`，手机回环 WebSocket 只保留错误码和消息。两端均保留了 `-32023`。补明按数字错误码区分应拆批的请求和内部失败。

§4.2 核对 `publishedHead`、`initializeOutputStorage` 和 `rotateOutputStorage` 后补明水位文件与首段的处理。封口时归档，淘汰时才推进 `floor`。重建只用归档覆盖已淘汰的前缀，避免重复应用仍在日志中的增量。

§4.1、§10 核对了桌面和独立 Hub 的目录调用方。Hub 的目录与回执目前由服务线程同步处理，历史投影复用 `createSessionIndex` 已有的业务存储线程。该线程的会话根目录与 Hub 数据目录可以不同，启动时单独指定索引目录。

§4.2 在 `serveSessionIndexWorker` 中用损坏的合成 `history-1.sqlite` 复验。直接抛出 SQLite 错误码 26 时，`serveStorageWorker` 会停用同线程正常的 `state.sqlite`，会话目录查询返回 `null`。在历史命令内处理该错误后，原目录查询和写事务仍然可用。

§13.10 接线前做了排队对照。用 25 轮、600 个事件、约 67 MiB 的合成日志，在 `serveSessionIndexWorker` 内一次调用 `project`。Node 24 和 22 上各测一次，冷建分别用时 431 和 554 毫秒，最长写事务分别为 14 和 17 毫秒。另一个已有索引的小会话单独投影约 2 毫秒，排在冷建后分别等到第 434 和 556 毫秒才返回。任务写入分别在第 435 和 557 毫秒完成，独立目录读取均不足 1 毫秒。`serveStorageWorker` 按命令串行处理，事务提交不会交还命令队列。接线后要分别记录热会话单独打开和排在冷建之后打开的耗时。

§4.2 在 Node 22 和 24 上用发布水位为 1 的合成会话复验。单独移开日志文件或去掉身份字段都会拒读。两者同时缺失时，即使保留了日志绑定或水位文件，也会误回空会话，原索引从一条变为零条，恢复后重放一条。分段清单和归档分别用合成占位文件验证了同一判空分支。补明这些证据仍在时须拒读。

§4.2 核实 `outputCoverageIncarnation` 和 `readHeader` 分别使用登记身份与日志身份。两者都要参与投影校验，打开受损源文件失败与可信的新日志替换旧投影分开处理。`nextSequence` 是已提交事件最后一帧序号加一。

§4.2 在 Node 22 和 24 上用两个同名合成会话复验。取到原登记后暂时换入另一个会话，让索引投影，再放回原会话。前后两次 `canRead` 都通过，中间投影的 `coverageIdentity` 与原登记不同。补明存储线程要比对实际日志的登记身份，不能只靠排队前后检查。

§4.2、§13.1 用 `setSessionWorkspace` 将已登记的合成会话切换到工作树，`state.cwd` 仍是主根。`historyIdentity` 传主根成功，传工作树路径失败。用 `stageFileBytes` 在执行目录暂存文件并投影后，`readSessionAttachment` 从工作树读回原文，从主根读取返回 `unavailable`。切回主根后登记身份不变，须另行复核工作区。

§4.2 在 Node 22 和 24 上，将有一条索引记录的已登记会话暂时换为同名、尚未发布输出的另一会话。原登记在替换前和复原后都通过，替换期间 `absent` 没带身份，投影误回 `empty` 并删掉原索引行，复原后重读了一条事件。补明未发布分支也须先核对登记身份。

§4.1 将 `summarizeTurn` 的候选查询放到一轮一万条的合成样本上检验。Node 和 Bun 原先都对待处理项使用临时排序，最后一条顶层回复的查找也会扫描其后的工具条目。增加两条局部索引后，`ANALYZE` 前后均命中相应索引，回包仍包含子提问和顶层错误，不含普通通知。

§4.1、§13.1 对照了 `outputUserMessage`、`userText` 和 `readSessionAttachment`。用合成文件和图片复现了模型附件说明混入气泡、仅附件输入丢失展示语义的问题。公开条目没有 `leaf` 和完整 `sha256`，仅归档公开条目会使日志淘汰后的附件无法校验。补明展示正文优先级和私有文件引用的保存位置。

§13.1 用合成附件依次经过投影、`readSessionAttachment` 和 `createSessionAttachmentHttp`。直接传私有引用，缺少原名时 `Content-Disposition` 会包含暂存文件名，原名含完整摘要时也会照发。改用条目的展示名后，两种情况都只显示 `attachment`，普通文件名和响应正文保持原样。

§13.1 核对 `desktop-web/http-api.ts` 与 `serve/headless-server.ts`。原附件路径仅接在桌面 HTTP 服务。用通过 v3 校验的合成条目地址请求原件和缩略图，均得到 400，旧会话和房间地址正常。独立 Hub 已有上传和登录校验，尚未注册这条下载路由。补明相同路径下各自的授权和寻址边界。

§13.1 在 `createDesktopWebApi` 已支持条目地址后，用合成设备和同一组读取器对照桌面服务。回环 HTTP 分别使用直连和原生中继的请求上下文。直接调用 Server 的原件与缩略图均返回 200，经 `createDesktopWebService` 均返回 404，未调用 v3 读取器。旧会话和房间地址均正常。桌面服务须显式转交 `sessionAttachmentV3`，并在两种上下文中验证设备、参数和取消信号。

§13.1 在桌面服务接通后，进一步从 `createMobileGatewayShell` 创建的服务复验。用合成设备和回环 HTTP，在直连和中继请求上下文中，旧附件调用了私有读取方法，条目原件和缩略图均为 404，没有发出私有调用。网关仅传入了旧读取器。补接 `mobile/sessionAttachmentV3`，沿用设备授权和取消信号，存储线程定位的私有引用留在 Host。

§5.2 用真实折叠器与 v3 schema 复验，201 条顶层条目不能装入一个 `sessionTurn`，20 条含长输出的示例虽通过 schema 却已超过 1 MiB。补明超大轮的返回视图和按轮续读方式，保留原上限。

§9 第 2 步、§13.10 在 `serveSessionIndexWorker` 的测试命令内调用 `SessionHistoryPages.open`，使用合成目录记录和约 67 MiB 的真实格式日志，含 25 轮、600 个事件。Node 24 和 22 的冷建加首屏分别为 567 和 624 毫秒，最长事务为 25 和 19 毫秒。排在其后的任务写入分别在 583 和 628 毫秒完成，独立目录读取均不足 1 毫秒。各做 20 次热读，摘要和完整视图均未重读日志，计入结果校验和 JSON 序列化后最长 78 毫秒以内。20 轮摘要含手机信封 79,989 字节。请求 10 轮全文时，受单页上限限制先返回一轮，含信封 663,094 字节。追加一轮只读新增的 24 个事件。该测量不含连接授权、传输和渲染，完整 Host 入口另验。

§13.10 接通 `SessionIndex.readHistory` 后复测。桌面 Bun、独立 Hub 的 Node 24 和 22 各用一份约 67 MiB 的合成日志（25 轮、600 个事件、1,350 帧）。计入结果校验和 JSON 序列化，冷建加摘要首屏分别用时 322、569、825 毫秒。同一个已有索引的小会话，单独打开约 3 毫秒，排在冷建后分别要等 323、570、825 毫秒。任务写入也等待了相近时间，独立目录读取均不足 1 毫秒。各做 20 次摘要和 20 次全文热读，最长 24 毫秒以内。20 轮摘要含手机信封最多 76,563 字节。另在投影内计时，最长事务分别为 13、16、16 毫秒，热读均未重读日志，追加一轮仅读新增的 24 个事件。使用合成目录记录和待处理列表，未计入连接授权、网络和渲染。

§4.2 在临时会话封满 16 段后，等长改写首段归档中的一个字节。仅核对文件身份和长度会让 `floor` 前移，重建时才发现损坏。补入淘汰前对相应归档段的内容校验。

§13.6 核对 `toolResultForDisplay` 和日志写入口。用合成结果复现了未带展示字段的敏感正文落盘并能回读。保留现有引擎的安全展示形式，取消按字段缺失放行的判断。

§4.2 在合成会话中实际淘汰原段后，`backupOutputJournal` 备份了 16 个存活段和 4 个控制文件，漏掉已提交的归档。等长改写归档后执行 `restoreOutputJournalBackup`，返回 `repaired` 和 `coverage: ok`，而 `restoreOutputHistoryArchive` 仍报告 `damaged`。补充当前格式的手动备份和恢复校验。旧身份迁移明确拒绝分段日志，本步不改迁移范围。

§5.2 经 `foldEvent` 和 v3 schema 实测，单条 512 个长路径的文件变更或 160 条长待办均可能超过 1 MiB。合成的 256 KiB 控制字符按范围返回时，JSON 转义后达到约 1.5 MiB。补明整包计量、单条缩减和批量拆分规则，保留原有大小上限。

§5.2、§13.1 核对空列表的字节预算。桌面业务线程、Node 22 和 24 读取没有匹配子项的合成会话时，剩余 331 字节能返回空列表，剩余 330 或 11 字节却报超限。轮列表在只有标题的会话上也能复现。两种列表都为不会返回的游标预留了 320 字节。补明空列表按实际大小计量，首屏和非空页沿用各自的规则。

§5.2、§13.1 在 Node 22 和 24 上保持同一存储实例、会话地址和访问范围，改用另一个已独立登记的同名空会话。首次发布前，轮和条目列表对旧游标、其他设备或方法的游标、格式错误的游标都返回内部状态 `empty`。发布后才分别返回过期和参数错误。`empty` 本身也不符合三个读取方法的响应结构。补明游标验证时机，以及已核实空会话的列表和缺项规则。

§13.1 用 `foldEvent` 生成同一帧的 12 个文字块。第 11 条的 `itemId` 长 512 个字符、1518 个 UTF-8 字节，`items/list` 结果校验通过。按目录的加密开销测算，完整标识连同排序位置编码后是 2280 个字符，超过 `v3Cursor` 上限。保留排序位置并用完整标识的摘要核对锚点时，样例为 315 个字符。业务标识、排序和游标大小上限都不变。

§4.2 用两份同一会话、同一已验证前缀、等长且各自完整的合成日志模拟恢复中断。日志正文和发布水位不一致时，按每批一个事件投影能检出损坏，但先前写入的错误位置会让原件恢复后仍然读不出历史。补明校验失败时的续投边界。无效 UTF-8 或损坏的元数据也应按源文件损坏处理，不能和调用参数错误、消费函数异常混淆。

§5.2、§13.1 核对 v3 契约后补明翻页方向。`open` 只有 `backwardsCursor`，该游标须能直接取到更早的轮。`items/list` 没有方向参数，反向读取的方向由游标携带。两个列表的普通续页都不重复边界，反向重读包含边界。

§4.1、§13.1 在 1,400 轮、16,800 个条目的合成索引上核对跨轮游标。尚无 `ANALYZE` 统计时，按会话、父项和帧内位置查 `itemId, turnId`，Node 和 Bun 都可能选 `items_page` 且只用到 `sessionId`。只查 `itemId` 即可用 `items_session_page` 定位到 `ordinalInFrame`。验收包括锚点回查，不能只检查是否出现了 `SEARCH` 字样。

§4.1、§5.2 用真实分片日志核对了明细归属。同一帧的 `m:block:0` 和 `m:block:1` 共用从位置 1 到 4 的区间，预览均为相同的 64 KiB，总长均为 65,543 字节，末尾文字不同。工具 A、B 依次启动，B 先返回，A 的区间同时读到 B 和 A 的结果。补明按生效的折叠操作保存字段位置和原文回读的校验边界，保持原表结构和公开协议。

§5.2、§13.1 用 23 轮合成日志复验 `open`。同样请求 20 轮摘要，普通正文的响应为 79,998 字节，密集换行时为 109,918 字节，控制字符时为 386,398 字节。仅有标题或仅有空轮时，合法的 `pending` 也可能让结果超过 1 MiB。首屏按请求的视图选预算，先计入固定开销，再决定可以返回几轮。

§4.1、§5.2 核对 `items/read` 的参数和结果。协议允许重复请求，缺项数组与字段状态分开。把合成库第二轮条目的 JSON 放进第一轮对应行时，原分页查询返回了第二轮的正文，结果仍通过 v3 校验。索引读回条目时要先核对正文的 `turnId` 和 `itemId` 与该行主键一致，错配按索引损坏处理。

**12-17 第 3 步子 PR A（目录事务、设置解析与 schema）采纳的取舍。** 对应实施报告第四节第 1、2、7、9 条，本 PR 只落存储、解析和 schema，不对外开放新方法。

§13.1 清除设置与 `effort`。`updateSettings` 的三个字段可单独传 `null` 表示清除，省略表示不变，按键是否存在校验，响应和目录行不带 `null`。`session_settings` 增加 `effort` 列，换模型且未同时给新 `effort` 时清掉旧值。两种写按 `operationId` 重放，同意图返回首次提交的结果且不加版本，不同意图报 `-32022`。

§6 来源存储。登记来源放在同库同事务的独立表 `session_sources`，`registered_sessions` 的四列和原有 INSERT、输入回执都不变。创建 `origin` 固定，只由可信创建事件随登记写入，不在读取时补写。重放凭据另放 `directory_writes`，不与 `session_inputs` 混写。

§6、§13.1 来源不可证明的已登记行。协议的 `source.origin` 增加 `unknown`，只表述不可证明，不默认 `desktop`、不按会话 id 猜、不做在线迁移。`unknown` 不能写入来源表，运行时未知仍用 `other` 加名字，不拿它充当来源。

§5.3、§13.7 活动、分页和订阅版本。项目订阅和 `sessions/list` 继续用 `project_versions`，一次逻辑变更只加一次，无变化不加。跨项目订阅另用全局单调序号，不取各项目版本的最大值，也不比较不同域的版本。订阅采用「先订阅并确认，再读列表对齐」。本 PR 只保证版本按提交递增，序号和订阅在子 PR D 实现。

§6、§13.7 默认值根与房间标题时机。项目默认值只从会话实际获得授权的主根读取，不读未授权的项目主目录，无项目会话只用用户默认。某一层读取失败时相应字段不给出生效值，不回落到下一层。受控房间的标题在第 3 步生成，纯观察房间等第 8 步。房间权限更新仍归 `room.*`。本 PR 只实现默认值解析，标题在子 PR B。

**12-17 第 3 步子 PR B（补登记和标题）采纳的取舍。** 对应实施报告第四节第 2、3、4、9 条。沿用子 PR A 的来源表、目录事务和来源未知规则，创建来源固定，运行时随已确认的实际切换更新。

§6、§13.7 房间历史存储使用已授权项目主根或受控 no-repo，执行目录和接管权限归房间服务。自动化不因登记改变执行 cwd，无有效项目绑定时拒绝目录访问并记录原因。本轮覆盖桌面和 Hub 两个宿主（Hub 现有自动化入口只有续跑），TUI 独立 cron 不在本轮范围内。

§13.7 外部运行时首帧实测已有 `outputCursor`，补真实 `createdSessionAt`。登记 coverage 在首写前后连续，与历史流 incarnation 分离。受控房间在流事件降级前采集首轮展示问答，纯观察房间等第 8 步。

**12-17 第 3 步子 PR C（主进程执行决策、B-19 和待处理请求）采纳的取舍。** 对应实施报告第四节第 5、6 条。

§13.7 新建会话的显式权限、模型及 effort 取 Host 准入结果，与可信创建登记同事务提交。手机和 Hub 草稿以首条输入令牌绑定初值，在接受凭据确认后发布。未显式选择的默认值不固化。

§13.1 已有登记会话按服务端协商版本解析。v3 以目录为准，v2 保留经校验的本轮选择，不能覆盖目录显式值或写回。派发前复核身份、挂载、归档、授权及设置版本；旧执行目标失效时拒绝本次派发，已接受的轮保持原执行决策。设置版本只由默认值版本、会话的三项选择和 Host 模式组成。不受信项目的设置文件不提供默认值，设置文件读不出时拒绝这一轮。

§13.7 自动化、Mimi 派活和后台唤醒共用准入解析器的 `hostMode`。任务权限只约束本轮。对已配置好的外部运行时续发只判身份、归档和挂载，不读默认值；外部执行器配置过期时拒绝沿用。外部运行时没有计划模式时映射为 default 加计划模式。

§13.3、§13.4 B-19：原生会话不新增 Host 代答路径，引擎按本轮实际权限放行是自动决定的唯一来源；外部运行时由 Host 按运行中的实际权限决定。渲染层不再按界面设置自动批准。自动处理的审批不进入人工决定历史；人工决定的来源面由 Host 按真实通道填写，不信客户端自报。新增落盘事件 `approval_requested`、`approval_resolved`、`question_closed`，桌面和 TUI 重放时不重复生成交互提示。外部运行时审批缺 `runId`、子代理提问地址的索引复核留给子 PR E。已登记 work 的归档以目录为准，执行端保护留待子 PR D 统一收口。

§13.4 第 3 步 C 复核。对已登记的外部会话，交叉测试目录权限（默认、完全访问）和本轮计划模式（开、关）。在 `11abd6f5e` 上，完全访问叠加计划模式时，提供方沙箱为只读，Host 审批后端仍自动同意模拟请求。此次只测到审批返回值，未执行工具。执行端须用当前运行和实际请求核对身份、代次及生效中的限制，不能用会话 id 代替运行 id，也不能用固定代次或空上限列表代替核对。计划模式、只读限制、授权失效或缺少有效运行凭据时不得自动批准。验收覆盖实际审批入口和同一会话连续两轮。

§13.4 在 `31fd134de` 上复验外部审批。Host 在请求进入时绑定输出运行、运行时实例代次和提供方轮次，呈现审批卡片和等待人工答复后均复核原请求、当前授权、撤回状态和实时权限上限。用测试提供方调用真实的 Core 写入工具，普通权限经人工批准后写入，完全访问无需审批，完全访问叠加计划模式时未写入。外部运行时的历史条目定位和子代理提问地址仍由 E 复核。

§13.1 第 3 步 C 的桌面回归。Electron 在同一会话把模型从普通文本切到工具调用后，界面已换模型，Host 却仍向首轮模型发送。复验发现，创建时保存的模型初值被当成了后续显式修改。第 1–5 步保留 v2 旧端经校验的本轮模型选择。首轮初值在后续请求未指定时仍生效，换模型不沿用旧模型的推理强度。目录中后来显式修改的设置优先，v2 请求不写回目录，不能借切模型提权。v3 已登记会话继续只用目录决定，版本取服务端协商结果。

§6、§13.1 在 `54d315c2a` 中按字段区分创建初值和 Host 后续提交。首次同值提交和显式清空会改变派发前的设置复核依据，可见值不变时保留目录版本。重新构建后验证了同一桌面会话先用普通文本模型再切到工具模型，第二轮执行并展示了工具调用。

§13.7 在 `70659f73a` 上复验原生登记。首轮持有目录写锁时，创建已落盘但登记失败。重启续跑生成了新的请求凭据，用它核对首轮凭据失败，第二轮结束后列表仍缺这条会话。恢复应重试原创建事务，不能用第二轮参数补写初值，不能重复发送。验收包括原会话只登记一次、旧会话继续不登记，以及旧游标和输入回执仍可使用。

§13.7 在 `a41736738` 上复验重启登记。Host 在目录写事务之外，按会话保存带 HMAC 校验的原始创建凭据和首轮准入初值。续跑重新获准后，先核对 Host、创建时间、代次、项目、主根、挂载和当前授权，重试原幂等登记，再重新解析本轮设置。登记完成、Host 或会话代次失效时按会话清理凭据。启动时不扫描。若独立存储写失败，仍尝试原登记。两处都写失败时，重启后缺少原始凭据，不自动补登记。

§9 第 3 步验收。在隔离 HOME 和临时私有钥匙串下，写锁期间首轮正常完成，重启后续跑只增加一条登记和一次版本，旧游标和回执仍可用，重复续跑和旧会话不增加登记。macOS 的操作记录测试只为卷身份校验放行固定的只读 `diskutil info -plist` 调用，原始场景和拒绝其他调用的测试均通过。

**12-17 第 3 步子 PR D（目录读写、归档和订阅）的取舍与验收。**

§5.2、§13.7 按 v3 协议核对列表、两种写方法和目录订阅。修改元数据返回整行，修改设置返回选择值和生效值。目录写入回执保留完整七天。每次新增回执时按时间索引最多清理 64 条过期记录，高频写入不会挤掉重试期内的回执。

§6、§13.7 已登记 work 的归档以 `session_meta.archivedAt` 为准。新旧归档入口共用同一流程。先持久化发送保护，释放工作区并复核授权，再提交元数据、版本和回执。Core 的执行保护由 Host 同步，同步未完成时继续阻止发送。

§4.2、§13.7 在 `b86c85063` 的合成项目中移开一个已发布的日志文件。连续三次列目录均返回 `-32012`，另一条健康会话改名成功却收不到更新。恢复文件后两行都能读到。验收须分开覆盖日志损坏、摘要待补投和原件恢复，不能把损坏当作未发布或反复补投而阻塞整个项目。

§5.3、§13.5 在列表读取和回包之间隐藏一行并置顶另一行。先推新版本再登记旧页时，已返回的旧行漏掉移除通知。验收同时检查旧页不覆盖新行、已交付行能移除、未交付的隐藏 id 不外发。另用桌面端口对照，积压后开启消息确认的连接重订可收到新行，未开启的连接只反复收到重同步通知。两种连接都要验证同端口恢复。

§4.2、§6、§13.7 在 `ea1019fa9` 上复验。已发布的日志缺失时，健康会话仍可改名、列出和推送，损坏行不反复补投，原件恢复且通过校验后重新列出。暂时无法核实日志时保留上次交付状态，返回 `-32012`。来源不可证明且运行时有非内建名称时，保留 `origin: unknown`、`runtime: other` 和实际名称。

§5.3、§13.5 列表请求发出时记录该连接上的订阅，传输接受回包后才记录交付过的行。迟到页不能回退版本，也不能把旧订阅收过的行交给新订阅。桌面端口不论是否开启确认，积压达到 4096 条后都能重同步，在原端口重订并收到下一条更新。

§13.5 写入和运行事件触发目录刷新，默认在 400 毫秒内合并，同一连接的重叠订阅共用一次授权快照。每 4 秒重新核对一次，覆盖跨进程变化和丢失的末条通知。不同连接分别授权，最后一个订阅退出时停止监听和定时器。

§6、§13.1 合并 C 的逐字段设置来源后，D 仍按旧结构取模型并把整个内部记录写入响应。目录查询出现四处类型错误，23 项测试均未通过。目录行、设置回执和订阅应只使用公开的设置值。Host 派发时仍要区分创建初值、显式同值提交和清空。

§6、§13.1 复验 C、D 合并结果。候选模型、写前复核、目录行和回执只读取公开设置。Host 保留逐字段的来源，首次显式提交同值会改变后续执行的依据，可见值和版本不变，也不推送。清空后跟随默认值，换模型不继承旧的推理强度。后续写入不改变旧操作重放的结果。

§5.3、§13.7 原生登记的 Electron 验收原来把跨轮的目录版本当作登记次数。在隔离环境逐次核对目录事务，控制会话收到新输入时，活动更新把项目版本从 1 推到 3。写锁期间、关闭、重启和重放原输入都保持 3。补登记只插入一行并把版本推进到 4，随后活动更新到 5。已登记会话再运行时只有活动更新，未登记旧会话续跑不影响目录。验收须分开核对登记事务、有效活动变化和无变化的重放，不固定每轮中间投影的次数。

§9 第 3 步 D 登记验收。隔离测试库分别记录登记插入、有效活动时间变化和项目版本写入。以已完成的轮和相符的投影身份、序号、哈希为核对边界，逐项检查每个原因只推进一个版本。复验写锁、重启、回执重放和旧会话续跑均无额外登记或版本变化。只在测试副本中额外推进一次版本，断言能抓住多出的写入。

**第 3 步子 PR E（首屏和待处理请求）的取舍与验收。**

§5.2、§13.4 用合成事件验证审批号和工具调用号相同的情形。通知给出的初始地址指向工具本身，折叠器另为审批分配了条目。两个子代理使用相同调用号提问时，条目分别归属各自的代理。同步提问尚无工具结果时是 `inProgress`，异步提问已经有 `waiting` 也不能证明仍有等待方。以经过核验的投影确定地址，以当前等待方确定能否操作。重新使用子会话时，子会话 id 和当前代理 id 可能不同。

§13.4 在 Hub 提交审批至收到执行进程确认之间，重复提交已被拒绝，待处理计数仍为一。应在此期间停止提供可答请求，只有执行进程未接收决定且原请求仍有效时才能重新提供。另在桌面和 Hub 验证了继续等待的情形。生产方撤掉期限后，用原请求号再次通知，等待队列仍按旧时间移除问题。须以原生产方确认的期限为准，重放和已结束的请求不能复活。

§4.2、§5.2 采纳实施报告第四节第 8 条。已登记且经存储确认尚未发布输出、身份一致的会话，首屏使用与登记身份绑定的独立标识和零水位，不公开内部登记凭据。首条输出发布后切到真实流身份，客户端重新打开。不能沿用空会话的水位接收另一条流，也不能把损坏、失去授权或无法核实的来源当成空会话。

**12-17 第 3 步 E 首屏复核。**

§5.2、§13.3、§13.4 在 `ed392a284` 用隔离的 Electron 和本地模拟模型发起原生同步、异步提问。日志里的工具开始都缺少 `presentation`，异步结果有 `asked` 和请求号。按实测字段在 MessagePort 重放，有一个等待方时两种首屏均返回 `-32012`。ACP 适配器用合成传输发出的提问也能复现。只给同步提问补上类型后，全文能打开，摘要有可答地址却没有对应提问。提问类型须由真实生产方按声明发出，摘要索引和折叠结果都要包含本页尚未结束的同步问题，能否回答仍以当前等待方为准。第 8 步继续负责其他外部条目和房间事件。

§5.2、§13.4 在同一 Host 上，只让另一会话在两次读取时各新增一条等待请求，未变化的目标会话也返回了 `-32012`。首屏应核对目标会话的等待方及变更，保留原连接、授权、流身份和投影水位的复核。另在测试回包中把审批地址换成同一轮可见的普通工具条目并重新计量，原检查仍交付了这个地址。回包有可核实的条目时须核对类型和归属，不要求页外请求出现在本页。

§13.4 Hub 已绑定连接和代次的请求收到只有请求号的结束通知后，会失去等待方。此类通知须匹配原路由。由 Host 根据原派发记录关联的执行进程确认另行处理，保留提交期间的锁定、重试和补终态语义。

**12-17 第 3 步 E 复验（`6fbb8b03d`）。**

§5.2、§13.3 原生工具按注册声明标记提问。外部提问沿用实际调用号，没有对应调用时单独记录开始和结束。用隔离的 Electron 工作者和本地模拟模型复验，原生同步和异步提问均有可信类型。通过 MessagePort 读取原生和 ACP 提问时，摘要和全文均能定位问题。同一轮的连续 Codex 提问各有独立标识。摘要保留 `inProgress` 的同步提问和 `waiting` 的异步提问，只重建派生索引 `items_summary_pending_v2`，不改历史日志、投影行或折叠检查点。

§5.2、§13.4 能否作答由目标会话的当前等待方决定。另一会话的变更不再使首屏失效。交付前核对可见条目的地址、类型、状态和归属，实测将审批指向普通工具并重新计量后，回包仍会被拒绝。Hub 只接受匹配原连接和代次的终态通知。执行进程的确认绑定当次派发，提交期间不再提供该请求，拒收后仅在原等待方仍有效时恢复。

**12-17 第 4 步的恢复起点。**

§5.2、§5.3、§13.5 在第 3 步合并提交 `38033640e` 上实测，尚未开放的 `changes` 和 `subscribe` 都接受零水位，却拒绝随请求传入 `open` 给出的 `incarnation`。同一会话首次发布输出时会从未发布身份切到真实流，换日志后也可能再次出现相同的序号。重连后的新连接无法单凭数字区分这两条流。两个 v3 请求都带上公开的流身份，保留数字水位和不透明续页游标。Host 独立复核登记和访问权限，不公开登记凭据。正常轮转不改变流身份，仍能从原水位恢复。

**12-17 第 4 步增量读取复验（`611947057`）。**

§5.2 同一帧内先读轮，再读条目，最后读撤销记录。撤销取 `removedOrdinal`，同类按 SQLite 的 BINARY 顺序比较 `turnId`、`itemId`。续页从上次交付的完整键之后开始，原行更新或消失都能继续。末页的 `next` 取本次投影水位。

§5.2 恢复预算按公开变化对象序列化后的 UTF-8 字节累加，包含 JSON 转义。再次交付同一行的新版本也计入。预检将已交付和剩余的变化相加，缩小页长不会重置预算。每页另受 1 MiB 限制，计入 JSON 标点、游标和传输信封，信封按实际大小与 1,024 字节中的较大值预留。单条无法装入一页时返回 `-32023`。

§5.2、§13.5 续页游标长 128 个字符，认证范围包括 Host、会话、流身份、方法、访问域和恢复状态摘要。每个存储 worker 最多保留 2,048 份复合键和计量状态，不保存正文。游标通过认证但状态已被淘汰，或流身份已变时返回 `-32021`。worker 重启换密钥后，旧游标无法通过认证，返回 `-32602`。重连时客户端可丢弃临时游标，从上一次完整对账的数字水位和对应流身份重新请求。

§9.1 对 42 组脱敏回放逐帧检查 844 个断线位置，共读取 1,673 页。交替改变页长，并对部分回包重复应用，增量恢复结果均与完整折叠一致。本项验证覆盖持久化增量读取，实时订阅另验。

**12-17 第 4 步实时订阅复审（`bec37d859`）。**

§5.3、§13.5 订阅应答的水位表示本次要补到哪里。客户端收到序号连续的 `synchronized`，或读完 `changes` 末页，才能保存新的恢复水位。同一帧里的多条变化尚未收齐时仍从上个完整水位恢复。提前推送的文字、运行状态和单个条目的序号都不能单独推进水位。

§5.3、§13.11 用同一台模拟手机的两个 WebSocket 连接分别协商 v3 摘要和 v2。实测 v3 已拦下 `agent/streamEvent`，仍收到通过广播、指定连接集合、指定单个连接发出的三条同会话 `session.stream`。旧流过滤必须同时识别两种信封，只作用于当前连接正在订阅的会话。其他会话和 v2 连接照常接收。

§13.5 桌面主进程向手机连接写入订阅应答后，才通知 Host 释放首批消息。用一对真实消息端口模拟这次交接，若此时撤权，订阅可能既没有首批消息也没有结束通知。已接受的订阅失效时必须明确退订或要求重同步。另将第 5、6 个订阅同时送入已订阅 4 个会话的端口，两个应答都指向第 1 个会话，实际依次退订了第 1、2 个。各次应答告知的淘汰对象须与实际退订一致，取消或交付失败不得提前淘汰已有订阅。

§5.3、§13.5、§13.11 在 `ddd175802` 上复验。手机按物理连接和会话过滤旧流及主动推送的旧快照，显式 `session.sync` 回包只给请求方。同设备的 v2 连接仍收到原有消息。远端订阅按接收顺序处理，交付或取消一份应答后才确定下一份的淘汰对象。并发新增两份订阅时，回执和实际退订均依次指向最早的两份。取消第一份新增请求时，只淘汰最早的一份。成功应答后、首次同步前撤权，连接只收到一次 `host/streamResync`，不交付失效内容。

§13.5 同一连接上的目录和会话共用 4,096 条积压上限。桌面按 `host/streamAck` 计数，手机直连与 Hub 按 WebSocket 写回调计数，写完成只说明传输层已处理。桌面端口积压时写入一轮，排空后只触发一次重同步。重订补发的两条记录与 `changes`、`items/list` 逐条一致，恢复水位与重新打开时一致。独立 Hub 在输出途中接入第二条连接，重启后 Host 和流身份不变，`epoch` 改变，补发的已提交正文与重启前一致。中继仍声明 `push=false`，第 5 步由客户端轮询 `changes`。中继的 250 毫秒合并窗口和命令输出超过 256 KiB 后仅报累计字节由适配器夹具验证。原生 Bash 维持 §13.3 的输出边界。

**12-18 第 5 步协议核对与初审（`ce057fc18`）。**

§5.2、§5.3、§13.5、§13.11 核对 `session-v3.ts`、`session-history-changes.ts`、`session-history-item-size.ts` 和 `session-live-output.ts`，区分首屏摘要、订阅、断线对账和展开列表的字段。手机首屏仍只取摘要，不下发工具明细。客户端按订阅回执识别进程代次，按通知序号检查丢包，按完整同步或对账末页保存水位。

§7、§13.5、§13.10 用协议校验过的回包连续上翻 110 轮，默认缓存下有 29 轮在显示前被淘汰。新取的页和当前阅读位置必须连续可读，到顶后不能绕回最新页。主审另复现了淘汰过程中收到撤权、项目列表之外的缓存未失效、失权波及其他项目和目录回包倒序。缓存修订与授权代次须分开核对。目录移除时停用旧快照，重新取得可见性后再读。跨项目通知与项目列表交错时，不得用较旧的通知回退新页。

**12-18 第 5 步翻页复验与目录复审（`93dc9436a`）。**

§7、§13.5 原 11 项探针通过。用真实日志写入器生成 337 轮合成数据，客户端通过 Host 的 SQLite 投影和双向游标读取。桌面默认 80 轮、手机 31 轮和 9 轮缓存各往返两次，每次单向遍历都覆盖全部 337 轮，保留阅读锚点，窗口连续，到达边界后再翻没有额外请求。Chromium 与 Metro 构建的 Hermes 运行时使用相同的 42 组、802 帧输入，模拟断线及恢复后的归一化结果一致。该回放使用桌面读取配置，手机摘要和真机交互另验。

§5.2、§7、§13.5 核对 `session-v3.ts` 和 `session-directory-query.ts`。`updateMeta` 返回完整行，`updateSettings` 只返回选择值、生效值和项目版本。复现同一会话先改名再换模型，设置回执先到，迟到的改名回执或项目页被整行丢弃。设置回执只能确认设置字段。合并迟到的完整行时应保留较新的设置，也要接收仍有效的标题、置顶和归档变化。另复现首屏加载期间已收到改名通知，首屏返回后标题仍旧，以及未持有目录时写成功但当前会话未更新。对没有可比版本的同一行按需核实，不能让旧操作重放回退现值。

§7、§13.5 在 `a20e5b919` 上复验。设置和整行各自核对版本，改名、置顶和模型设置的两组测试共覆盖 144 种回执顺序，均与各组最终提交的值一致。首屏与同一会话的目录行冲突时只补读一轮 `notLoaded` 核实会话记录，保留原来的水位、历史和等待方。原 20 项探针均通过。另复现推送连接尚未取得目录行时，写回执已到，核实期间切走再切回或刷新同一会话，会话视图仍持有旧标题。会话订阅和 `changes` 都不提供标题。复用历史时须让当前视图完成未决的记录核实，已退役视图的回包不得改变当前授权。

§7、§13.5 在 `9af5e48ab` 上复验。切回会话时先显示缓存历史。若写入成功后会话记录仍待核实，复用这份历史的当前视图会在订阅同步后独立核实一次，也可在旧读取先完成时提前核实。核实异步完成，`open` 返回时可能仍在进行。旧视图的回包和拒权不影响新视图，当前撤权继续生效。没有推送时复用前台读取等待方的请求。原 20 项探针、144 种回执顺序、8 个切换和同步场景、129 项客户端回归均通过。再次双向遍历 337 轮并回放 42 组输入，Chromium 与 Hermes 的恢复结果均与 Host 直读一致。

**12-18 第 6 步桌面迁移前核对（`07762f675`）。**

§7、§9 桌面有 11 个测试文件直接调用 `applyStreamEvent`，其中渲染层 10 个，另一个是主进程的 `pet-notice-external-stream.test.ts`。计入使用 `transcriptsReducer` 的测试后共 27 个文件。逐项核对场景再删除旧实现，保留 §9.1 的逐帧对照证据。Mimi 的 `PetStateProvider` 也借用旧实现显示当前轮草稿，聊天历史仍由自己的接口提供。拆除这处依赖时保持当前轮展示，不将 Mimi 历史接入工作会话目录。

§13.1 桌面 `DesktopHostClient` 在提交普通输入前仍用 v2 的 `resolve` 查项目。v3 提供原有提交和回执方法，没有 `resolve`。同一端口重新协商会使既有订阅失效。桌面切换后，已登记会话使用当前授权的会话记录确定项目，Host 继续复核。保留首轮创建路径及未决输入的原始身份，不能用读取失败推定未登记或重发输入。

**12-18 第 6 步桌面端口与输入复核。**

§9、§13.10 在桌面迁移前的干净提交 `cb61c0e43` 上运行 `bench:host-stream`，核对了性能追踪文件的摘要。Main 最长任务 2.304 毫秒，滚动最大间隔 34.3 毫秒。启动、空闲、流式输出时的列表 p99 分别为 1623.8、0.4、1.3 毫秒。持有写锁 1200 毫秒时 200 次采样耗时 93.353 毫秒，流中任务行变更 0 次。生产界面切换后用相同负载和采样方式复验。

§7、§13.1、§13.5 在 `749e12a94` 上通过物理 MessagePort 复核。桌面 Host 的 2.0 握手与会话版本 3 的协商分开。同一端口积压 4096 帧后，排空并重新建立目录和会话订阅。隔离 Electron 中验证了跨桥错误码、重载去重和独立的操作与输入标识。此时生产工作台尚未切换。

同一端口上切走再切回，旧首屏、条目详情或改名核实迟到的拒权会清掉新视图的输入资格。旧首屏迟到的归档记录也会阻止发送。另用真实 DesktopHostServer 和 SQLite 复现了归档后恢复、复用缓存时记录已经恢复但输入被本地拒绝。输入资格须与当前有效的会话记录一致，退役请求不得改变新视图，显式撤权和当前拒权仍须生效。端口明确未发出的输入不能作为送达未知的消息保留。已发出但结果未知的输入在重连时只核实回执。

在 `7badcd756` 复跑相同的 12 项检查，全部通过。共享客户端将视图退役通知发给原物理连接。预加载层保留已核实的项目归属，按当前记录判断能否发送。原探针和新增的无目录订阅对照均使用真实 Host 和 SQLite。正常打开及归档后切回两组各执行一次发送，每次都只派发一次。隔离 Electron 中，旧首屏的拒权迟到后，界面没有残留明确未发送的消息，手动编辑后只提交了一次。

**12-18 第 6 步桌面展示核对。**

§5.1、§7 用六组合成工具帧经过 `redactEventForJournal`、`foldEvent` 和 v3 条目校验。隐藏调用没有生成条目，敏感和扣留结果均无图像正文。普通、完整展示和仅展示里程碑三组的日志输入保留了图片，公开条目没有图片，也无法区分后两种展示范围。原 `types.test.ts` 验证了工具截图回显，`worker-output.ts` 在主进程接收输出后才标记浏览器展示范围。迁移时须补齐这两项展示信息，不能借用用户附件地址或恢复旧事件流。未复验截图展示前保留原回归。

§7 核对 `MessageStream.tsx` 和 `contextSelection.ts`。原选区打包读取原始事件，把相邻选中轮合成包含首尾事件的范围。条目标识、轮标识和日志序号都不能当作原始事件标识。保持原有多选和是否包含工具历史的语义，由宿主核实对应关系。

**第 6 步，桌面消息展示与文件改动复核（工作台尚未切换）**

§7、§9.1 在隔离环境复跑新面板的 67 项回归和 76 项架构、边界、导出及读取检查。Chromium 用 `supplement` 一组经 Host、SQLite 和共用客户端核对实际界面。另用合成数据验证一万次子代理增量、切回与迟到通知，并在保留 20 轮的窗口中逐页核对 96 轮从末到首再回到末轮的顺序。11 个直接引用旧折叠逻辑的测试文件共 484 个场景，清单中 112 个已验证、44 个部分验证、40 个缺字段、288 个待接入，保留原断言继续迁移。

§4.3、§13.3 对照 `engine.ts` 的捕获轮标识、`turn-diff.ts` 的捕获时间和原桌面 `messages-reducer/turnDiff.ts`。新折叠的 8 项独立测试有 5 项失败。捕获时间 40 的空快照之后收到时间 20 的旧快照会恢复已撤销文件。显式未知轮可清空当前轮。连续 67 轮后，第 1 轮的迟到快照在连续折叠和恢复检查点两条路径上均清空第 67 轮。遗漏文件只剩数量，无法展示路径和原因。按上述归属和顺序在共用折叠层修正，再核对界面。

§7 另核对两项在本段起点即失败的浏览器夹具。390 像素视口下顶栏宽 366 像素，会话身份按钮使滚动宽度达到 369 像素。子代理导航夹具传空项目列表，面板按现有规则过滤了所属项目。对照中仅补入对应项目，16 次导航均通过。工作台接入时保留项目移除保护、原断言和宽度容差。

**第 6 步，文件改动复验与条目正文核对**

§5.2、§13.3 修正捕获轮和时间后，主审原 8 项、新增 23 项及架构等 76 项检查均通过。SQLite 到 Chromium 的合成回放中，水位依次为 7、8、11、13，条目首次位置始终为 3，更新序号为 3、8、8、12。迟到快照没有替换已展示的补丁，最后净改动归零。另核实 `trackedPaths` 含还原和遗漏，`toolCallIds` 属于整轮，不能据此计算每文件写入次数或断言父快照已包含子代理改动。跨工作树来源和覆盖关系仍待逐项核实。

§13.3 用真实 `TurnDiffTracker` 在临时目录捕获两个文件。首个文件名含制表符时，生产方仍给出两条记录，折叠在第一条停止，后一个普通文件的短补丁和超过 64 KiB 的补丁末段均返回 `missing`。换成普通文件名后均可读取。单条无法展示的路径不能遮掉后续合法文件，按原记录和精确路径核对差异，不能因筛选而错位。

§5.2、§13.2 经日志写入和 SQLite 投影，普通消息从字节偏移 69,000 处可读，目标四个字段、交接摘要及同步、异步回答的同一读取均被拒为参数错误。`run-finalize.ts` 已给出拒答和过滤的结构化原因，原桌面按原因展示，但完整和摘要两种 v3 读取各自都无法区分普通完成、拒答和过滤。下一段按上述字段补齐受控读取和展示。

**第 6 步，长字段复验与历史索引版本**

§5.2、§13.2、§13.3 主审复跑 22 项探针和 18 项新增回归，全部通过。单条异常路径不再遮掉后续合法补丁。目标的四个长字段、交接摘要和问题回答都能按原日志位置续读。同步和异步回答按问题身份核对，保留用户原文。拒答和过滤保留已生成的部分回复，轮状态仍为 `completed`。

§4.1、§4.2 核实 `session-history-store.ts` 将运行结束原因和可选的模型停止原因一同写入 `turns.reason`，列清单不变，索引文件升为 `history-2.sqlite`。主审复跑 Host 相关测试 11 项通过。Hub 两个测试文件 15 项通过、1 项失败，失败处仍要求旧库存在。另有三处检查旧库不存在，无法验证新库的访问边界。四处都应检查当前版本，同时保留授权、目录隔离和按需建库的原断言。

**第 6 步，Hub 建库复验与工具图片读取**

§4.1、§4.2 主审对 `ff079bf1b` 的两个测试文件复跑 16 项通过，第 60、64 分片分别通过 321、985 项，统计有重叠。授权读取在正确目录创建新库，旧库未创建。拒绝访问、禁用历史服务及通知的独立工作目录均未创建新库。第 64 分片的旧手机客户端超时用例曾间歇失败，复跑未改代码或时限。集成分支仍用 `history-1.sqlite`，第 6 步的投影变化随同一份 PR 一起升为 `history-2.sqlite`。

§5.2、§7 在同一普通工具结果中交错写入文字和两张合成 PNG。真实日志保留了两张图，首屏、条目列表和默认详情没有图片正文。条目也没有图片描述，两张图的独立读取和第二张图的续读都被拒为参数错误。10 项检查中 6 项通过、4 项失败。补充图片的顺序、寻址和换版规则。修复后须另证实可读图片与受限结果的区别，不能把所有读取都被拒绝当成隔离验证通过。

**第 6 步，工具图片复验、多图续读与浏览器展示范围**

§5.2、§7 主审在 `b2ed0f340` 复跑原始图片探针 10 项、定向测试 71 项、契约和边界检查 76 项、第 103 分片 410 项，均通过。整片回归另有 23 片通过，合计 8865 项通过、5 项跳过，统计有重叠。隔离 Chromium 经 Host、SQLite、共享客户端和新消息面板解码了 JPEG 和 PNG，第二张跨两段读完。水位从 22 到 23 换版时旧图消失。GIF 和 WebP 只验证了折叠与过滤。登记冒烟首次遇到 `SQLITE_BUSY`，原时限独立复跑两次通过，持锁方未确认。

§7 核对浏览器工具的展示范围。写入日志前已标记 `hidden` 的调用不会出现在新读口。给同一组事件分别标记 `full` 和 `milestones`，两组公开条目相同，无法还原两种展示范围。另在受控路径上先写日志再由桌面输出层标记 `hidden`，实时事件带标记，历史仍能读到工具条目。此对照只验证标记时序，实际入口须分别核实。展示策略应在日志写入前确定，交接和操作结果必须有结构化依据。

§5.2 实测 `browser_observe` 在受控浏览器下按引用返回 12、13、25 张有效图片，旧界面按内容块逐张读取。新投影只保留前 12 张，三个样本中只有第一组能读取末图。已把 12 明确为描述的单页上限，补充按原结果续读描述、全局序号读取单图的规则。既有日志、单段与整包预算不变。

**第 6 步，多图续页复验与浏览器交接依据**

§5.2 在 `dd9f7a3a8` 上主审复跑多图原件 3 项、原图片探针 10 项、定向回归 77 项及边界检查 76 项，全部通过。复跑第 49、52 分片分别通过 432、137 项，前者跳过 1 项。核对 26 个分片日志共 9161 项通过、5 项跳过，统计有重叠。冻结的 v2 方法和可达定义保持一致。两个独立会话各 257 张图，22 页都能读取。改动索引总数或首批描述顺序后，续页和末图读取均被拒绝。完整计数仍需遍历该次有效工具结果。

§7 主审在隔离 Chromium 中验证 25 张图按 12、12、1 张往返翻页。首批没有后页请求。第 25 张的缩略图和原图与合成源逐字节一致。关闭、切换会话和替换条目后，迟到续页没有恢复旧图。未单独验收 GIF、WebP 解码，生产工作台尚未切换。

§5.1、§7 同一提交上，开始和结果均标记展示范围、仅开始标记范围两组对照仍无法区分 `full` 与 `milestones`。`run-stream.ts` 在写日志前调用 `prepareEvent`，而 `worker-output.ts` 和 `stored-output.ts` 处理的事件可能已有日志游标。受控浏览器返回的无进展错误码和快照中的交接回执，经内置工具转成字符串后都失去了独立的结构化字段。按原有分卡与交接行为补充条目要求。桌面端不能通过解析工具输出文字来恢复这些状态。

**第 6 步，浏览器活动复验与回执顺序**

§5.1、§7 在 `e9f0c7dbf` 上，主审重跑原始探针 18 项、专项测试 29 项和架构等检查 76 项，均通过。核对 57 个分片各自最后一份完整结果，共 20,819 项通过、82 项跳过，统计有重叠。冻结的 v2 方法和可达定义未变。隔离 Chromium 复验了交接、下载、图片翻页和退役回包。隔离 Electron 中，登录交还后原引擎只恢复一次，关闭另一任务的窗口只取消该任务。桌面 11 个直接引用文件中，本段有 16 项旧场景通过新面板验证。生产工作台尚未切换。

§5.1 用真实工具注册表和通知总线配合立即应答的合成宿主，交接和下载两组都先收到完成通知，再收到工具结果。逐帧恢复检查点后，条目仍分别显示等待交接和等待下载。合成的迟到下载状态也能在另一条查询结果中再次显示运行中。补充同一回执的结算顺序要求。这里核实的是总线和折叠顺序，未据此推定线上发生频率。

§7 在导航和交接之间插入主助手解说，正常空终答、`aborted_tools` 和 `aborted_streaming` 三组均被拆成两张卡。展开首卡会请求导航预览。核对 `Turn.tsx` 发现，缺少 `finalAgentItemId` 时会把中途解说当成终答。含流式和明确终答对照、总线及折叠回放的 18 项补测中 7 项通过、11 项失败。另在隔离 Chromium 对照原卡片，16 项检查中 10 项通过、6 项失败，涉及普通页和交接标题缺失及交还、取消顺序颠倒。保留原交互，标题与预览分开取。

**第 6 步，浏览器交接复核与桌面会话历史入口**

§5.1、§7 在 `745c1febf` 上复核。交接和下载按会话、回执种类和标识保留先到的可信终态，沿用 128 项窗口。主审重跑分组及顺序 18 项、标题和交互 16 项均通过。交接不读取页面标题或预览。57 个分片最后一次完整结果共 20,840 项通过、82 项跳过。网页计时用例整片复跑通过。Electron 历史恢复在混合负载下两次超时，单独复跑及主审复验通过，原因未确定。

§7、§13.7 同一合成会话在新旧接口分别提供不同标题和正文。共享客户端能读目录、打开会话并改名，实际 `SessionsView` 仍取旧列表、标题和改名接口，`SessionHistoryDetail` 仍按字节读取原始消息。四项界面对照均未通过，其中模拟新目录拒绝访问时页面仍显示旧标题，页面未调用新目录。核对 `directoryEntry` 后，明确历史页的读取范围、只读行为和文件大小字段处理。工作台主聊天入口另行切换。

**第 6 步，会话历史复验与工作台首发**

§7、§13.7 在 `3a90411f0` 上复核。真实历史页已接入共享目录和独立只读详情。界面沿用每页 50 条，宿主单次最多取 64 条。主审新旧数据对照由 1 项通过、4 项失败变为 5 项通过。隔离 Electron 和 Chromium 验证改名、清空、展开工具、从最近 10 轮补至 12 轮及返回。38 个完整分片按各自最后一次运行的最外层结果统计，14,146 项通过、82 项跳过、0 项失败。分片统计排除了内嵌测试命令的重复摘要。

§7 同一窗口先发消息时，工作台协商 v2，随后历史页无法接入 v3。先查看历史再新建对话时，历史页释放了最后一个连接句柄，普通首发未到达宿主。去掉请求转发和页面重载仍能复现两种故障。先发消息的对照中另有运行请求发出后模拟模型未收到的问题，原因待核实。补充工作台持有连接、可信草稿和已登记会话打开的要求。交叉验收覆盖两种顺序、续发、重连及撤权。

新增待办 B-30 至 B-40 和 Q-06 纳入排查与回归。独立问题按项提交，B-37 首条消息即时显示和失败重试、B-39 模型连接身份需在工作台迁移后联验。Q-06 的外部会话交还唤醒单独验收，浏览器活动卡显示完成不能证明运行时已恢复。

**第 6 步，工作台连接复验和主聊天首帧**

§7 在 `6b73cf136` 上复验。先聊天再查历史和先查历史再聊天都只协商一次 v3，原生首发走一次 `agent/run`，续发核实回执后只提交一次。隔离 Electron 两种顺序均收到本地模拟模型的两次回答。原验收脚本没有调用 `assertWorker`，隔离夹具在核实子进程前一直阻塞标准输入。补齐核实后，修前仍有协议冲突，修后两个顺序均通过。第 108 片的启动器单测与全局模拟钥匙串开关冲突，只对独立 Node 测试进程移除该开关后 589 项通过。真实 Electron 验收仍用隔离环境。

§7、B-37 主审暂缓首条目录写入，两个顺序均已清空输入框，主聊天没有显示首条消息。恢复写入后各完成两轮，但主聊天未订阅会话，也未显示按轮组织的条目。`useRunController` 在持久化及启动后才显示输入，`ChatView` 仍渲染旧消息流。补充首帧、未发送与回执对账验收。另确认两轮后旧状态中的 `modelConnectionId` 均缺失，v3 的选择值和生效值正确，B-39 仍需单独复验持久化和重启。

**第 6 步，工作台首帧和显式恢复后的登记核对**

§7、B-37 在 `bed7fe422` 上用原验收脚本复核。先聊天和先打开历史页两种顺序均在目录写入暂缓、尚未发送时显示首条输入。完成两轮后，各有一个主聊天区、两条用户输入和两条回答。只读历史不占用主聊天订阅。外部运行时的输入归轮和后台任务计数仍需单独验收。

§5.3、§7 显式确认恢复后，Core 已发布检查点并更换日志覆盖标识。隔离 Electron 复现中，备份回执摘要正确，会话标识和创建时间不变，但 SQLite 登记只匹配备份状态的覆盖标识。桌面 Host 在重开时无法核实新身份。仅在已获授权、可核实同一会话恢复前后关系的恢复流程中更新登记，完成前保持写入隔离。普通读取不得修复登记或绕过身份校验。此项不改变 §6.1 手动迁移范围。

**第 6 步，恢复事务中断后的首次打开**

§5.3、§7 在 `0c69bde0f` 上，Host 和桌面恢复专项 36 项通过。隔离 Electron 显式确认恢复后，SQLite 登记匹配新检查点，旧身份失效。主进程入口的一行接线把写入隔离内的登记操作交给 Host 私有管道，没有增加渲染层可调用的写接口。

另用独立进程发布已确认的检查点，保留待切换的登记后退出。新启动的 Electron 首次读取时，两次 `sessions/open` 都在重置通知前返回 `-32010`，共享客户端已移除会话句柄。此后登记切换成功，首屏仍未加载。启动前先完成登记和仅刷新渲染页两组对照均能逐页读回 38 页相同内容。验收增加待切换状态下首次打开，不依赖手动刷新，不重新确认、提交输入或回读旧消息。

**第 6 步，冷启动、旧场景与重连复核**

§5.3、§7 在 `cc452e16e` 上复核已确认恢复。隔离 Electron 两次从待切换登记启动，一次从已切换登记启动，首读和重载的 38 页内容摘要一致。待切换时先收到重置并完成恢复状态读取，再打开会话。原有显式确认路径也通过。

§7、§9 在同一提交上逐文件重跑直接依赖旧折叠逻辑的 11 份测试和条目界面的 7 份测试，分别通过 484 项和 116 项。按原用例名和参数顺序逐项核对。新增界面测试使 82 个旧场景引用的断言位置后移，另有 4 个场景通过公共函数断言。迁移验收要核对实际行为，不能按文件行号或通过数销项。

§7 用模拟桌面桥接入真实共享客户端和工作台。首次 `goalGet` 在途时断线，同一会话重连后已重新订阅，旧回复被丢弃。但 `useWorkbenchFeed` 的去重条件没有区分连接，原轮次和状态未变时没有重新读取。流中三种回包顺序和已完成轮均复现。加入一条改变状态字段的通知后会重新读取。

§7、§13.1、§13.3 组件测试显式传入附件和子会话的操作回调。工作台只传入提问、审批、浏览器及文件审查操作。合成图片在工作台显示了文件名，未生成打开按钮。子会话入口尚需验证自己的日志和登记，不能仅凭交付事件里的子会话标识显示入口。

**第 6 步，第 81 片偶发失败**

CI 第 81 片“Desktop application state hooks”在 `513745549` 之后偶发失败，失败的总是 `SessionPanelDock.browser.test.tsx`，但每次的用例不同。每份失败日志都先有一条未处理错误：`usePanelBuckets.ts:404` 报 `window.codeshell.log is not a function`。随后的“Cannot update an unmounted root”和 WEBVIEW 数量为 0 都是连带结果：Bun 把未处理错误记在当时运行的用例上，提前判失败并执行清理，用例主体仍在继续渲染。

根因在 `usePanelBuckets.approvals.test.tsx` 夹具。夹具里的快聊会话已经没有面板标签，`usePanelBuckets` 按设计请 Main 删除这个会话。但桥接桩没有 `cleanupQuickChatSession`，`cleanupQuickChatWithRetry` 每次都失败，并按 100 毫秒、200 毫秒用真实定时器重试。用例结束后，重试链仍跨过后面十几个测试文件，持续约 0.7 秒。最终的 `.catch` 调用的是届时那份测试的 `window.codeshell.log`。落在有 `log` 的文件时没有报错；落在 SessionPanelDock 时，它的桩没有 `log`，就会抛出错误。插桩日志确认整片只有这一次清理，调用栈来自 `usePanelBuckets.ts` 的失效会话清理 effect。`513745549` 没有改动这段代码，只是给两者之间的 `useRunController.launch.test.tsx` 增加了用例，使重试结束的时间移进 SessionPanelDock。当前 HEAD 又多了 `useWorkbenchFeed.goal.test.tsx`，落点移到 `usePanelAppCatalog.test.tsx`，所以本机连跑 6 次都没有复现。确定性复现方法：在 SessionPanelDock 第一条用例开头临时等待 1 秒，再按顺序只跑这两份文件，修复前必定报同样的错误，修复后通过。

产品代码不改。卸载后继续删除快聊会话是有意设计，删除只调用 Main 接口和记录日志，不更新 React 状态；生产环境的 `log` 始终存在。修法是在夹具桩里补上 `cleanupQuickChatSession`，并断言被关闭的快聊恰好请求删除一次，参数为会话标识和创建随机数。这样删除请求在该用例内首次就会完成，不再留下跨文件的定时器。没有新增 `mock.module`，也没有改动重试、超时或跳过设置。修复后第 81 片连跑 20 次，失败和未处理错误均为 0。修复前的当前 HEAD 本机也连续 6 次未复现，因此修复是否有效以上述确定性复现为准。desktop 第 24–45、66–88 片和契约及预算检查均已通过。第 80 片要先把 TMPDIR 规范为 realpath，否则 macOS 的 `/var` 软链会使桩 CLI 路径校验失败，这与本修复无关。

§5.3、§7 主审在 `cc452e16e` 上用两个独立的隔离 Electron 进程复验首次打开已确认、待切换登记的会话。两次都读回 38 页，共 1,221,690 个字符，与启动前已完成登记的对照逐页和整体摘要一致。SQLite 登记只匹配新检查点。显式恢复、工作台先聊天与先历史、相关分片等 25 项检查通过。

**第 6 步，中断时的迟到输出**

§4.3、§13.2 在 `cc452e16e` 上按 `streamRunOwnership.test.ts` 的 100 种交付顺序，经日志脱敏、折叠、共享客户端和展开的 React 消息组件复现 14 项差异。中断先到时，`closeScope` 丢弃请求和当前段。10 项原生回放重复显示完整消息，其中 4 项还留下草稿。另 4 项在一条工具后回复的两段增量之间中断，无条目标识时拆成两条，给两段加上同一外部条目标识后，后半段被当作重放丢弃。两组逐帧恢复折叠状态都与连续回放一致。按原请求和段处理迟到输出，保留跨轮隔离和已结束条目的重放保护。

另对照 13 个边界场景，先到终态的版本有 5 项失败。只后移这 5 项的旧轮终态，保持续发与输出的相对顺序，13 项全部通过。其中一项在工具前后已有两段正文，迟到的完整消息又多显示一条合并正文。校正时要保留原分段。

**第 6 步，主聊天性能基准的测量路径**

§9、§13.10 在 `cc452e16e` 核对脚本和生产入口。`benchmark-host-stream.mjs` 对旧聊天容器的父节点发送滚轮事件，列表调用 `listDiskSessions`，实际走 `sessions/listDisk`。工作台主聊天已由 `SessionMessages` 的 `[data-session-feed]` 自身滚动。迁移基准时以主聊天回复和实际滚动区域为准，列表采样走同一端口的 `session-v2/sessions/list`，核实项目和流中会话。保留原负载、写锁、样本量和判定阈值，记录读口变化。采样不得再次协商或替换工作台订阅。

§4.3 在 `d72239936` 上，原有 100 种中断交付顺序分别用原始和带来源标识的输入重放，界面与状态均符合预期。增加长请求后，90 组折叠对照有 12 组失败。`holdSegments` 只保留最后 512 个文字和思考条目，迟到的撤销漏掉更早的条目。反过来先中断再交付，迟到的条目标识继续累积。用真实 `TurnLoop` 和模拟模型产生流式失败、撤销与重试事件，分别在撤销前和重试后插入中断帧。40 组中有 8 组残留草稿或思考，均为中断先到，513 个条目残留 1 个，768 个残留 256 个。连续回放与恢复检查点的结果相同。引擎发出撤销的位置为 `turn-loop.ts` 的 `revokePartialStream` 和 `revokeToolPlaceholders`。

§4.3、§4.1 在同一修复上用真实日志写入器和 SQLite 索引复核。16 组历史读取有 4 组撤销不全，均为中断先到的 513 或 768 个条目。另在撤销后、重试前重开索引，6 组中有 4 组仍能读到草稿。原生交替输出样本的重试正文复用了未撤销草稿的标识和序号，单看最终正文会漏检。原始事件随日志分段淘汰后再撤销，持续更新的索引与从归档新建的索引结果相同。512 个条目的对照全部移除，原生和带外部标识的 513 个条目各残留 1 个。验收须核对重试前的条目列表、撤销记录和重试回答的位置，覆盖跨归档检查点的恢复。

§4.3 在 `6e1c29be5` 改为定长请求记录。请求只记起点位置、起点时的派生计数和已显示的文字与思考条数，撤销按派生标识点名，外部标识的条目用 `removeItems.since` 在同一轮同一层内补齐，历史库用索引查询解析。重试另起请求，不复用草稿的标识和位置。工具不再记入请求。90 组折叠对照的原脚本只在打印时读取旧字段 `request.items.length`，字段删除后每组在断言前抛出类型错误。适配版只把这一处打印值改为请求记录的序列化长度，5 条断言原样保留。适配版在修复前同为 78 组通过、12 组失败，修复后 90 组全部通过。仓内 `late-delivery.test.ts` 原断言要求保留列表只含文字和思考、长度不超过 512。新设计不再有列表，改为断言 600 次工具加文字与 1 次相比，请求记录长度差小于 16 个字符，并保留状态里不含正文的断言，约束比原来更严。全量分片中 Desktop 应用状态钩子一片偶发失败，失败用例集中在 `SessionPanelDock.browser.test.tsx`，每次不同。这次修复之前的提交上即有同样失败，集成分支和共同祖先上全部通过。按提交二分，`ec5d0390e` 全部通过，`513745549` 起出现，与本修复无关。

§7、§13.1 在隔离 Electron 工作台中，依次打开两条已登记会话并切回第一条。两张同名图片内容不同，三次都显示了正确的正文和文件名，均没有打开按钮。主进程和 Host 均在隔离环境中，未启动模型进程。以桌面身份调用已有条目附件读取逻辑的六项对照通过，包括读取途中切换工作树和收回权限。

§13.3 在父会话写入带交付编号的 `agent_end`。子会话不存在、仅有独立日志且未登记两种情况下，Host 的 `items/list` 和 `items/read` 都返回了该编号。不带交付编号时，两处都没有返回它。三种情况下均可按 `parentItemId` 从父日志读到子条目。此项验证到历史投影层，未据此认定能打开未授权会话。

§6、§13.3 在 `6c12d17fe` 上，用真实目录、合成日志、存储线程读取逻辑及订阅连接复核。父会话已登记，分别让交付编号指向不存在的会话、未登记的子日志、另一个父会话的子日志、同项目已登记的普通会话。四组的首屏全量、整轮、条目列表、详情、增量、完整订阅和展开指定轮的订阅都返回了该编号，摘要订阅未返回。再由原生 `agentTool` 配合本地执行替身生成带交付记录标识的事件，结果相同。无交付的两组都没返回编号。六组均可在父会话内读到子条目，未读到独立日志的正文。

§6、§13.3 现有普通登记拒绝带父会话的记录。`subagent-spawner.ts` 仅在工作树交付捕获成功时生成交付标识，`agent.ts` 据此附加交付信息。原生子会话使用单独的只读关联，保留普通登记限制，沿用父会话的子条目分页。外部 DriveAgent 仍按 §13.12 处理。

§6、§13.3 在 `f23b7cc1b` 上，用离线模型替身、真实父子引擎、原生 Agent 工具和临时 Git 仓库核对三种父目录。六个子会话都发布了独立日志。普通子会话三组均能登记，独立工作树三组均缺项目绑定。`subagent-spawner.ts` 在工作树分支清除了工作区上下文。`creation.ts` 将主仓库根写入 `state.cwd`，将子工作树写入 `state.workspace.root`。仅在测试中给子引擎补入按执行目录调整的项目上下文，父目录为主仓库根时登记成功，另两组仍因目录比较被拒。按已核实的工作树关系校验，保留普通登记限制。

§13.3 在上述对照中，读到完成条目后再登记，重新打开能看到独立入口，原游标的增量没有该更新。把测试登记点提前到子引擎结束且父日志尚未发布 `agent_end` 时，六组都可读到子日志，父条目都仍在运行。三组普通子会话均在原游标的完成条目收到入口。以此确定登记时序，生产接线还需覆盖后台结束、续用和取消。

§13.1 桌面工作台接通预览后，在隔离 Electron 中交替打开两条会话的同名图片，三次都读到了各自的原件。普通文件复用图片保存接口时，工作台拒绝了比 10 MiB 多一个字节的文件。Host 能读取 20 MiB 原件，图片导出逻辑却拒绝该大小，还给无扩展名和扩展名为 `.parquet` 的样本追加了 `.png`。用模拟保存对话框延迟返回成功，在切换会话、切回原会话、重连、撤权和再次点击后均看到了旧操作的成功提示。普通文件按登记的附件保存，单独验证文件名、大小和回执归属。

**第 6 步，剩余清单（`5682a8fd2` 起点）**

§7、§9 在 `5682a8fd2` 上逐文件核对桌面非测试代码。已切换的部分：工作台主聊天在有 v3 连接时由 `useWorkbenchFeed` 渲染 `SessionMessages`，会话历史页、历史附件、长请求撤销和原生子会话关联已接入共享客户端。旧折叠仍有以下使用方，按会话种类和用途列出。

一、主聊天（原生、外部运行时、无项目、自动化会话，均已登记）。`ChatView` 在没有 `sessionFeed` 时仍渲染 `MessageStream`。即使有 `sessionFeed`，App 仍从旧桶状态读取：提问停靠区（`state.messages` 中可回答的提问）、Goal 状态（`activeGoal`，七处读取和三处乐观更新）、思考提示（`streamingAssistantId` 和最后一条消息）、欢迎页判断（`messages.length`）、顶栏活动和任务（`summarizeLiveActivity`、`task_list`）、搜索计数、新建项目对话框的上下文、交接摘要（无工作台端口时）、上下文用量与缓存提示（`promptTokens`、`singleTurn*`、`cumulative*`）、停止和续发的围栏（`streamRuns`、`activeStreamRunKey`）。`useTranscriptBuckets` 的三段式加载（本地缓存、`sessions:outputJournal` 或 `sessions:transcriptPage`、主进程快照重放）和 `goalGet` 对账、`useIdleTranscriptEviction`、`NativeOutputHistoryRecovery`、`useWorkbenchRecovery` 的持久化草稿、`runDeliveryReconcile` 和 `workbenchResult` 的本地提示、`useHostSubscriptions` 按桶合并流事件和提问投影、`questionCards`、`switchActiveModel` 的用量清零都仍写入或读取旧桶。

二、快聊（侧边会话，`qchat-*`）。`usePanelBuckets`、`SessionPanelDock`、`QuickChatPanelHost`、`appUtils.quickChatLiveTurnActive` 全部基于旧桶和 `MessageStream`。

三、子会话详情。`SubagentSessionDetail` 通过 `getSessionTranscript` 读子会话原始记录，经 `foldTranscriptIncremental` 折叠后交给 `MessageStream`。工作台没有传入 `onChild`，子会话入口目前不显示。

四、云端项目。`runtime/cloudHistory.ts` 和 `CloudProjectRuntime.ts` 用 `applyTranscriptStreamEvent` 折叠云端服务的事件流和日志，`CloudProjectWorkspace` 经 `ChatView` 渲染 `MessageStream`。

五、CLI 房间的桌面视图。`CCConversationView` 仍走 `room.history` 和房间事件，不经旧折叠，但也未接入 v3。

六、Mimi。`PetStateProvider` 私有一份 `transcriptsReducer` 只折叠当前轮的流事件，供 `petChatDraft` 和 `describePetChatActivity` 使用。聊天历史由 Mimi 自己的接口提供，Mimi 会话不登记（§6）。这是实时通知，不是读历史。

七、会话索引与覆盖。`transcripts.ts` 的 `codeshell.sessionIndex.*`、`codeshell.transcript.*`、`codeshell.overrides.permission/model/goal` 以及主进程 `session-catalog.json` 和 `sessionCatalog:*Transcript` 转录缓存（`session-transcript-cache*.ts`、Host 路由 `transcripts/read|write|delete`）。侧栏、导航、审批页、自动化、任务收件箱、设置的归档列表等约 40 个文件经 `loadSessionIndex` 使用本地索引，桶键用本地会话标识。

八、自动化。`automation/foldTranscript.ts`、`mergeTranscripts.ts`、`hydrateOrder.ts` 和上下文包创建（App 的 `getSessionTranscriptPage` 加 `foldTranscript`）。

九、测试。直接调用旧折叠的 12 个测试文件（§9 的 11 个加上后来的 `useWorkbenchFeed.goal.test.tsx`）共 354 个 `test`/`it`，含参数展开的场景约 484 个；使用 `transcriptsReducer` 的另有 19 个文件；`sessions:outputJournal`/`sessions:transcriptPage` 的使用方另有主进程 6 个测试、仓库根 2 个集成测试和 9 个桌面 e2e 脚本。桌面 IPC 没有按通道计的路由预算，相关契约只有 `preload/ipc-contract.test.ts` 的注册对应检查。

与方案冲突、需要先定的四处（每处都有不止一种合理改法，未自行选择）：

1. 快聊不能从 v3 读取。快聊会话是 `ephemeral`，Host 目录 `readSession` 和桌面 `authority` 都明确排除，§6 的表里没有快聊。可选：登记为不进列表的会话种类后走 v3；或保留快聊专用的本地折叠，旧折叠因此不能整体删除；或快聊只显示当前轮，不再保留历史。
2. 云端项目没有 v3 传输。§7 的桌面删除清单未提云端运行时，云端服务的协议在服务端重设计中。可选：云端服务提供 v3 读口后再切；或保留云端专用折叠，旧折叠因此不能整体删除。
3. CLI 房间的流事件在第 8 步才写进会话日志（§13.6，§13.7 末条「纯观察房间留到第 8 步」）。现在把房间视图切到 v3 会显示空历史。可选：第 6 步内先做房间写日志；或房间视图随第 8 步切换。
4. 上下文用量没有 v3 来源。`usage_update` 在 `item-fold` 中被忽略，`turn.usage` 是整轮合计，不等于最近一次请求的上下文占用，`session/status` 也没有用量字段。可选：在 `session/status` 和轮上增加最近一次请求的用量；或保留只读实时用量通知，不随历史恢复；或重新打开会话时不显示用量直到下一次请求。主聊天去掉三段式加载后，重新打开的会话靠的是第 2 种以外的来源，所以这一处决定之前，主聊天的旧桶和三段式加载不能删除。

不受上述四处影响、本次按批执行的部分：Mimi 改为本地的当前轮累积（理由见六）；子会话详情改读父会话 `subAgent` 条目的子条目（§13.12 原生子代理一条），子会话入口只在 Host 核实关联后给出 `childSessionId` 时显示；主聊天的提问停靠区、Goal 状态、思考提示、欢迎页、顶栏活动、搜索计数和停止围栏改由共享客户端的条目、轮和状态提供；旧场景测试逐文件搬成夹具到界面的测试并附对照表。会话索引改用目录（七）和自动化（八）依赖桶键改造，排在主聊天之后。

**第 6 步，上下文用量改读 `session/status`（12-20 主代理按 §5.3、§13.4 核定，不属冲突）**

上一段第 4 处按方案执行：`usage_update` 只走实时，归入 `session/status` 的 `context`。Host 在内存里保留最近一次请求的读数（上下文占用、本次提交与整个会话的缓存计数），不进历史、不落盘。只带累计数的边界心跳、为零或缺失的提示词计数都不覆盖当前读数，也不再让状态校验失败；手动压缩按自身的 `context_compact` 事件下调读数，保留系统提示等固定部分。桌面上下文用量和缓存提示改读这里，重新打开会话时 Host 没有读数就不显示，直到下一次请求。渲染层不再伪造 `usage_update`，切换模型时不再在本地清零本轮缓存计数，下一次请求的读数会覆盖它。

**第 6 步，四处待定的决定（12-20 用户定）**

快聊（第 1 处）：照 Codex 的做法。快聊改为普通会话，带临时标记，走同一条 v3 读口。Host 目录的 `readSession` 和桌面 `authority` 不再排除临时会话，默认列表不显示它；关闭快聊时连同会话数据一起删除。快聊专用的旧折叠删除。

云端项目（第 2 处）：选 B。桌面云端项目改用 Hub（`packages/server`）第 2 步起已有的 v3 读口，删除 `runtime/cloudHistory.ts`、`CloudProjectRuntime.ts` 中的旧折叠。不改 services 私有仓。

CLI 房间视图（第 3 处）：第 8 步把房间流事件和观察到的 CLI 记录写进房间会话日志（分支 `codex/session-v2/step8-external`）。该分支合进 `feat/session-v2-items` 后，把集成分支合入本分支，再把 `CCConversationView` 切到 v3；合入之前先做其他部分。

上下文用量（第 4 处）：按 `89f195075` 的做法，见上一段。

**第 6 步，快聊改走 v3 的五处细节（12-20 用户定，均按推荐项）**

D1：只有 `qchat-*` 落盘并走 v3。面板应用任务、隔离指令验证、优化实验等其他临时运行仍只在内存中登记，启动清扫仍按前缀匹配。

D2：`forkSession` 对 `qchat-*` 目标写创建证明，主进程在 `QuickChatForkRouter` 的成功回调里提交，回执带 `hiddenV2`。空白快聊复用首轮路径，`bindSessionCreation` 不再跳过临时会话。

D3：新增清除命令，删 Host 库里该会话的目录行和历史行。`deleteDesktopSession` 和启动清扫只对快聊调用。普通会话删除后 Host 库残留含正文的历史行，记为根目录 TODO.md 的 B-41，本次不修。

D4：操作账本保持内存账本。检查改为接受 `ephemeral: true` 且 `startedAt` 相同的 `state.json`。快聊不进用量账本。

D5：`forgetEphemeralSession` 只在显式关闭时删除，空闲卸载不再丢历史。

**第 6 步，渲染层快聊改读 v3（12-20 落地）**

快聊面板改由 `app/useQuickChatFeed.tsx` 用共享客户端 `watch` 读自己的会话，渲染走 `SessionMessages`；不改变主聊天的选中会话，关闭面板时 `client.close` 释放订阅。界面只显示快聊自己的轮次，父会话的历史留在子引擎的模型上下文里（与 Codex /side 一致，`session-history-quick-chat.test.ts` 已断言打开快聊不含父轮次）。发送先用 `stageWorkbenchInput` 暂存本地输入（附件气泡来自这里），运行失败只弹错误提示，不再在本地补一条结束行。忙碌状态按快聊自己会话最新一轮的状态更新。

删除：`renderer/transcriptsReducer.ts` 及其测试、快聊的事件合并器、`turnEpoch`/`liveTurnActive` 等快聊旧参数；问题卡片统一放在 `app/mainChatLocal.ts`。`renderer/streamCoalescer.ts` 暂留，它的最后一个使用方 `main/output-journal-recovery.test.ts` 属于历史 IPC 删除那一批，随那一批一起删。测试搬迁见 `docs/todo/session-v2-step6-test-migration/quick-chat.test.md` 和 `transcriptsReducer.test.md` 第二张表。

**12-19 合并预演（集成分支 `c468f6305` 和 main `26b83d74e`）。**

§13.5、§13.8 两边在 `external-runtime-port.ts` 的同一处增加了回调。合并时同时保留工具提问的在途调用校验和浏览器交还结果的会话登记、授权校验。两个回调的处理代码逐字核对通过。组合构建后，端口和交还 24 项、问答与审批 80 项、外部会话生命周期 360 项、模型与视觉 45 项、外部输出日志 19 项均通过。桌面弹窗和文件链接另有 69 项单测、18 个 Goal 浏览器场景及文件链接浏览器测试通过。组合后的 `external-runtime-lifecycle.ts` 原为 2,502 行，超出 2,500 行上限。将单会话串行调度和结束后补唤醒检查移到 `external-runtime-background-wake.ts` 后降到 2,472 行。会话状态、授权和结果投递仍由生命周期模块管理。主审复跑调度 6 项、端口和交还 24 项、问答与审批 80 项、生命周期 360 项、外部输出日志 19 项、契约与预算 75 项，均通过。

**12-19 第 8 步外部运行时的生产入口核对（`c468f6305`）。**

§13.3、§13.5 核对 Codex 转换器和 `session-live-command.ts`。在基线中只有测试调用 `SessionLiveSource.commandOutput`。用两个交错命令复现实时片段缺失，补入带类型的开始事件并将片段交给 Host 后，含补充平面字符的两段偏移正确。工具类型按 Core 现有声明表给出，完成帧单独到达也要保留类型。

§13.6 用合成通知经实际转换器、`OutputDeltaJournal` 和折叠检查点复现相邻 Codex 条目合并及接管时重复显示。相同来源条目标识的对照可正常去重。Claude 直接流丢失块序号，`ClaudeResumeText.take` 拼接多块，`claudeTranscriptEvents` 也未保留消息和块的身份。交错两个工具块时，按最后打开的工具收集参数会同时丢失两组参数。第 8 步在转换、恢复和文件跟踪入口保留结构化标识。

§13.3、§13.6 在 `f9ce5a8c8` 复核。原有十项转换对照通过。另用模拟 CLI 走实际运行时，Codex 已完成的命令收到重复开始帧后又从零偏移转发迟到输出。折叠检查中，正常退出和非零退出都会把退出码和耗时写入参数。Claude 续轮收到两条无消息标识、各有独立 uuid 的完整记录时，单块记录丢失归属，多块记录只交付第一条。用结果帧确认续轮时，已区分的两个原始文字块也被合为一段。先确认再送这两个块的对照通过。补充两处验收条件。

§13.3、§13.5、§13.6 在 `08b1a77b8` 上独立复跑原有 27 项探针和外部运行时 485 项测试，均通过。Claude 续轮保留无消息编号的完整记录各自的标识和原块号。Codex 退出码和耗时不再引起参数更新。

§13.5 补测同轮长序列。已完成工具的编号仅保留最近 256 个。完成 257 条后重放第一条的开始帧，转换器重新转发了片段，折叠后的条目仍为已完成，Host 没有展示旧片段。另用本地模拟服务和实际 stdio 客户端，在同轮完成 320 条命令，再分别重放最早的 0、63、64 条。新命令的两段实时输出依次收到 2、2、0 段。最后一组中，重放的旧命令占满了 64 个活跃流名额。三组均收到了新命令的完整结果和轮次完成事件。

§13.5、§13.6 在 `5f26b58e7` 上用实际 Codex stdio 客户端和本地模拟服务复验。本轮编号已绑定，在同一条命令的两段输出之间插入同线程另一轮的开始、完成、中断或不可重试错误通知。四种情况都丢了第二段。默认模式下前三种还丢了最终结果，错误通知使本轮先报错结束又正常结束。关闭实验接口后仍有四项失败。两种模式下，不插入通知、其他线程、其他轮的条目完成、可重试错误和重复开始本轮的五项对照均正常。按已绑定的轮号隔离这些通知，保留本轮开始与请求应答可能先后到达的行为。验证限于合成乱序，不推断实际出现频率。

§13.5 在 `999287528` 上用本地模拟服务和实际 stdio 客户端补测启动应答前的通知。恢复时使用 `excludeTurns`，当前进程已见过并结束的轮次可正确去重。若先到的是同线程、当前进程未见过的旧轮号，首轮和后续轮均能复现混入旧结果、提前结束或停止发往旧轮。旧轮和本轮相继开始时，即使收到本轮完成通知，调用方也可能仍在等待。默认模式和关闭实验接口各跑 27 项，各有 16 项失败。新线程提前停止、本轮提前完成等对照通过。按启动应答确认恢复线程的轮号，保留合法的提前通知。上述时序为合成输入。

**12-20 第 8 步收尾（`dd5d7664b`、`271430c79`、`0ba94d89f`）。**

| 项 | 处理 | 改在哪 |
|---|---|---|
| 真实模型试跑范围（用户 12-20 定） | 不再用真实 Codex 试跑。第 8、9 步的真实模型试跑只做原生、Claude Code 和一个 CLI 房间，均在隔离 HOME | §9 第 8 行 |
| 房间流事件进会话日志 | 房间代理在 `sessionRoomOutput` 降级前把流事件写进 `room-<roomId>` 的日志，同一房间的代理和文件跟踪共用一个写入器。被拒收的输入不留轮 | §13.6 |
| 核实：Codex `fileChange` 在 v3 条目里没有逐文件内容 | 补 `ToolResult.fileChanges` 和条目的 `movePath`、`diffFormat`，`items/read` 按文件取 diff。三项回归（逐文件 diff、完整结果、隐藏敏感结果）有测试 | §13.3、§13.6 |
| 只读观察写日志 | 文件跟踪把 Claude Code 记录和 Codex rollout 转成带 CLI 标识的流事件写进同一份日志。Claude 同一消息的块可能分在几条记录里，块序号按同一消息已见的块数累计（一条多块也适用）；中途从检查点续读时，接续前已读的块不再计数，序号可能偏移 | §13.6 |
| 观察转接管去重 | 折叠的条目以「轮 + id」为键，id 相同但落在不同轮仍是两条。改为写日志时去重：代理已写的 CLI 条目、代理发出的提示在文件里的回显、同一进程内重读的记录不再写入；代理跑轮期间文件跟踪不写日志。跨进程重启后重读待提交检查点的那一段仍可能重复 | §13.6 |
| 核实：Codex rollout 的标识与 app-server 条目 id | 命令和工具用 `call_id`。助手消息 rollout 带的是 Responses 的 `id`，app-server 的 `agentMessage` id 不是它，两边不能靠 id 对上，接管后的重复仍靠「代理跑轮时不写」兜住。未联网核对 Codex 源码 | §13.6 |
| 文件跟踪只在有人订阅时运行 | 现状：跟踪由界面或手机的订阅启动。改成「只写日志、不面向界面」要等界面不再订阅，随下一行一起做 | §13.6 |
| 桌面 `CCConversationView` 切 v3（第 6 步确认由第 8 步做） | **第 6 步已做（`4e17f57a7`）**。房间视图用共享客户端 watch `room-<roomId>`，由 `SessionMessages` 渲染；已绑定房间仍在可见时调用 `subscribeTranscript`，只用来启动记录跟踪和补回漏掉的审批。原文：渲染层的 v3 传输和按条目画的组件只在未合入的 `codex/session-v2/step6-*` 分支上，等第 6 步合进集成分支后再切，届时删桌面的 `room.history` / `room.itemDetail` 读路径并加「只读观察 / 接管」状态条 | §7、§13.6 |
| 删 `room.history`、`room.itemDetail` | **未删**。除桌面外，网页 `useRoomBrowser`、手机房间视图、服务端校验和 `turn-queue-host` 仍在用，属第 7 步迁移范围 | §13.6 |
| 观察 / 接管 / 被占用状态 | 写在目录条目的 `link` 上，`sessions/open` 和 `session/status` 读同一处，房间变化时重算 | §13.6 |
| `sessions/openLinked` | 协议有 schema，Host 未实现，随界面切换一起做 | §5.2 |
| 后台工作（§13.12） | DriveAgent、后台命令、视频任务按 id 写开始、更新和完成；前台 DriveAgent 转后台仍是同一条目；完成事件带工作树路径、分支和去留；前台完成只记日志，不当唤醒；`observeOnly` 仍只发一次显式回执。视频完成不再用时间戳当 id | §13.12 |
| 核实：原生工具除提问外没有声明条目类型 | Bash 声明为 `commandExecution` | §13.3 |
| 房间附件 | 房间写日志时用户消息只记正文，附件未进日志 | §13.6 |

§6.1、§9 第 8.5 步。退出桌面及共用数据目录的 Host 后手动运行 bun scripts/migrate-sessions-to-v2.ts。默认预览全部，按行输出会话、文件总字节数、项目、主根、处理结果及跳过或失败原因。--session 可重复，--project 按主根目录匹配，--since 按本地创建日期含当天筛选，多个条件取交集。--apply 须明确选择范围，全选单用 --all。用 --local-storage 指定可信 JSON 导出，可传 codeshell.overrides.permission 和 codeshell.overrides.model 的原始字符串或解码后的映射。按旧目录的引擎会话 ID 找到界面 ID，再取对应的标题、置顶和设置，侧栏与磁盘任一处归档即保留归档。

§6.1 的执行顺序调整为先验证再登记。逐个核对项目绑定、续发所需的 transcript 和已发布日志，用 Host 的 SessionHistoryIndex 在临时库从头校验并投影。再用 SessionV2Directory 的登记事务复核发布头，写入目录、来源、元数据、设置、活动摘要及该会话的索引。任一步写入失败就回滚，首次登记只推进一次项目版本。预览和 --rebuild 使用目录库副本，--rebuild 配合 --apply 只替换已登记会话的索引。保留原有 hostId、草稿及输入回执，不恢复未完成的归档操作，不新增协议或启动时迁移。

由本版 Host 创建的会话带有创建凭证，脚本先核对凭证和会话文件，来源以凭证为准。凭证对不上、文件不是创建时那一份或创建尚未确认的，逐个列明原因后跳过。没有凭证且缺少可核实的创建来源时保留 unknown。无项目会话只接受 Host 的 no-repo 根，自动化须有项目绑定。缺少登记或续发所需字段、只有 transcript、日志校验失败、子会话和临时会话均列明原因后跳过。日志绑定包含目录和文件的物理身份，复制到其他位置后身份变化也会被拒绝。脚本不修改旧文件，不重绑日志或补造事件。

**第 7 步，手机握手与 Web 包的交付边界**

§7、§13.5 在 `c468f6305` 核对。手机入口 `useRemoteApp` 通过 `MobileSessionReads` 使用旧读取器。在支持推送和不支持推送的两组模拟 Host 上，手机均只声明版本 2，未进入版本 3 的目录和摘要读取。主审六项对照中协议样本和旧版拒绝通过，直连、中继、目录更新和错误 Host 分类待修。发布清单中 Web 公开、共享客户端私有，补充 §7 的打包和独立消费验收。保留现有版本 2 的冻结定义，不增加回退读口。

§7、§13.5 在手机传输层首次接入时复核。桌面 Host 的 `projects/list` 返回已授权项目。原手机入口在请求会话分页前就应用该范围。新入口的 18 项传输测试通过后，另用两种推送配置各验五项。项目移除后仍显示当前会话、两次刷新倒序返回使旧项目重现、范围缩小后列表繁忙仍保留旧项目，三种情况在两种配置下都复现。摘要重连和设备解绑对照通过。补充 §7 的目录刷新约束，保留无项目会话的独立判断。

§7、§13.5 在 `d7e973e31` 复核。推送和轮询两种模式下，目录刷新和客户端原有 12 项检查通过。逐次记录订阅者收到的快照后，发现新项目范围为空时，共享客户端先清除选择并同步通知，手机端此时还发布了一次旧项目和会话行。另在重连握手完成后暂缓历史回包，手机状态仍为连接中，刷新与选择却已发出请求并改变选择。两项各在两种模式下复现。另测已选中和未打开的会话，目录繁忙时保留、项目明确拒绝时清空，八项对照通过。补充 §7 的首个快照和重连验收条件。

§7、§13.5 在手机重连时分别暂缓目录和历史回包。另一项先返回繁忙时，`SessionClient.resume` 的 `Promise.all` 提前失败，手机端据握手结果发布就绪状态。推送和轮询各复现两种顺序。两项都成功的对照均等待恢复结束。输入回执核对已经等到各自请求结束。补充 §7 的就绪条件，不改变忙时保留已授权内容的规则。

§7、§13.11 在 `5f2a80369` 核对手机实际入口。`useRemoteApp` 仍用 `MobileSessionReads` 打开会话，未登记时可走旧历史。已登记会话读取失败时，`WorkSessionTranscript` 的错误分支直接返回文字，无法触发另一分支的重试。另用通过 v3 校验的合成目录行单测 `listedWorkSessions`。原生、Codex 和 Claude Code 各验选择值与生效值相同、仅有生效值两种情况，六次都丢了模型。仅旧列表有的会话也混入结果。无模型、同编号旧模型、拒绝访问和版本不符四项对照通过。B-15、B-16 需在手机生产入口切换后再验收。

**12-19 第 7 步网页 Hub 接入前核对（`c468f6305`）。**

§7、§13.1 用已登记的合成会话连接独立 Hub。网页主聊天在首连和重连时都用 HTTP 读取目录，选中会话后只申请版本 2，随后调用 `session-v2/resolve` 和 `serve/sessionOutputPage`。断线期间追加的一轮在重连后可见。另用模拟传输复现握手返回 `-32601` 时网页会回退到 `agent/query` 的 `session_detail`。迁移时主聊天的目录、正文和恢复路径都要切换，协商失败不得再读旧记录。

同一回环场景下，共享客户端两次都协商到版本 3，重连时从水位 4 调用 `sessions/changes` 补到 8。按轮次序号排列后，两轮共四个条目的标识、类型、更新序号和正文均与重新 `sessions/open` 一致。两次独立复验结果相同。此项只验证接入前的读取链路，网页切换后还需重跑。

§7、§13.1 首发也依赖旧的 `resolve`。用 Hub 的 SQLite 输入登记和模拟写入器延迟写入用户消息，网页和共享客户端重连后都能按原标识核对回执，均只派发一次。用 v3 时从当前连接的 `projects/list` 取得项目标识，首发不需要预先登记草稿。明确拒绝时，网页保留原草稿。

§13.1 用隔离浏览器打开独立 Hub 提供的网页构建产物。合成用户条目带有附件及展示正文，旧网页显示了模型输入，未显示附件名。按条目标识请求则能读回完全相同的附件字节。迁移验收要同时核对页面正文、附件入口及实际请求的五个标识，不能只查服务端读取结果。

**12-20 第 7 步协议边界**

- 依 §5.3，子代理历史按父条目通过 `items/list { parentItemId }` 分页读取，停止和引导的凭据随 `session/status` 实时下发，不写入历史。保留控制命令，删除 `session.subagentTranscript` 和独立的历史与权限查询。
- 依 §7 删除清单移除 `session.stream`。账户设备执行是主进程内部消费者，不属于渲染层，为缩小改动范围改用已有的 `agent/streamEvent` 通知。手机工作会话只消费 v3，移除旧流双信封隔离逻辑。
- 依 §13.1、§13.2，外部运行时截短结束事件的回复副本时显式设置 `turn_complete.textTruncated`。折叠保留已有增量正文及其全文地址，无增量时展示仅有的副本。无标记仍按结束文本纠正，不猜测正文，也不特殊处理旧日志。

**12-20 第 7 步回归场景对照**

| 原场景 | v3 验收 |
| --- | --- |
| 首次进入、旧目录分页、未登记、授权缩小、乱序回包、重连 | `packages/web/src/hooks/mobileSessionReads.test.ts`、`packages/web/src/session/mobileSession.test.ts`、`useRemoteApp.test.tsx` 覆盖目录、订阅和首个快照。旧 Host 拒绝读取，不回退。B-15、B-16 另见 TODO.md |
| 历史拼装、长输出、图片、手机与桌面续读一致 | `tests/session-v3-phone-acceptance.test.ts` 对照条目和摘要帧。原生及外部运行时的手机 smoke 经认证连接检查正文、附件和冷重启。折叠测试覆盖有标记保留正文、无标记纠正、仅结束副本三例 |
| 同设备 v2 与 v3 两条连接隔离旧流 | 删除 `session.stream` 后不再构造双信封。手机验收检查摘要订阅没有工具明细，`mobile-client-event-validator.test.ts` 拒绝旧请求，`cloud-account-relay.test.ts` 验证账户设备执行。v2 冻结契约单独测试 |
| 子代理历史、停止、引导、迟到的凭据 | `subagent-control.test.ts` 验证 attempt 轮换、跨父会话和兄弟隔离。手机验收核对实时控制项撤回。配对网页和手机按父条目展开，`test-subagent-state-browser.mjs` 在两种宽度检查子任务和工具卡，失败保留演练改用缺失结果替代固定旧 reducer |
| Hub 旧分页、未登记回退、运行状态与提交回执 | `useHubController.restart.test.tsx` 用真实索引核对重启、回执自动恢复及状态先后顺序。`test-chat-operations-browser.mjs` 挂起 open 或 changes，验证切换会话时迟到的回复。旧日志探测窗口随旧接口删除 |
| 手工旧 Host 脚本 | 下线依赖旧手机历史和流信封的脚本。目录、输入、队列、审批、目标和控制场景分别由钩子、浏览器、手机工程及输出 smoke 覆盖。真机联合验收仍在第 9 步 |

**第 6 步，合入第 8 步与 CLI 房间视图（12-20）**

合入集成分支（`b4eda6e65`，含第 8 步 #871）时，`item-fold/fold.ts` 保留本分支 `turn-files.ts` 的 turnDiff 和集成分支工具结果的逐文件写入；`detail.ts` 的工具结果逐文件 diff 改按唯一路径查找并核对同一工具调用，补了回归测试。

CLI 房间视图（`4e17f57a7`）改读 v3 房间会话 `room-<roomId>`，删掉房间历史和实时消息的渲染层折叠、序号缺口处理和自绘的工具卡与子代理详情页。快聊和房间共用 `app/useWatchedSession.ts`。与旧视图的差异（对照表 `cc-room.test.md` 的 DIFFERS 5 条）：房间状态行和错误行、被拒输入的 CLI 诊断不写日志，因而不再显示；记录跟踪失败时界面不再提示；外部子代理改为原地展开；打开时滚到底部改由 `SessionMessages` 处理。

待用户定：记录跟踪何时运行。现在仍由桌面或手机订阅启动，房间视图只为此保留 `subscribeTranscript`。跟踪停止时，只读观察的房间会显示停在某处的历史而没有提示。

**12-20 第 6 步合并收尾（6A 至 6E）**

以下决定补齐前面的分支记录。有关订阅启动文件跟踪、房间降级、快聊合并器、审批快照及旧渲染层折叠的阶段性安排到此结束。测试映射见[桌面迁移对照](session-v2-step6-test-migration/README.md)、[收尾对照](session-v2-step6-test-migration/step6-closeout.md)及[房间核对](session-v2-step6e-rooms-20261220.md)。

- §6、§7、§13.7，6A。窗口使用 Host 授权目录，草稿在发送前留在窗口内。项目移除选 A，依次归档已登记且未归档的会话，成功后才移除项目并隐藏目录。失败保留项目，已经成功的归档继续生效。团队元数据选 A，目录行保存团队 id 与角色，创建及后续元数据更新都由 Host 核验。模型来源和工作区配置选择随目录行返回。窗口选择选 B（体验优先），按工作台槽位仅保存选中的会话 id，重开时先核对授权目录。窗口不共享当前选择，存储不可用时仍可在窗口内切换。
- §6、§7，快聊沿用前述 D1–D5。D1 仅快聊这类临时会话写入隐藏的 v3 会话。D2 分叉和首次发送都登记创建证明。D3 显式关闭和启动清扫删除快聊的目录、历史及会话数据。D4 操作账本留在内存，核对临时标记和创建时间，快聊不入用量账本。D5 空闲卸载保留历史，关闭后重用标签必须取得新会话标识。
- §7，6B。自动化记录以首个用户输入的任务身份核对归属，缺少身份时不按标题、时间或提示词猜测。上下文选区使用当前客户端视图的轮和条目，分叉后等待已登记的目录快照。外部交接从已核实的轮读取摘要。
- §5.3，6C 和第 7 步。子代理控制选 B，历史只按父会话、发起轮和父条目分页，独立入口须核实关联。停止和引导从当前 `session/status` 的 `pending.subagents` 取凭据，提交时再次核对，Host 仍执行最终授权。凭据不落历史。旧流 `session.stream` 选 A，删除该信封，账户设备内部执行改用已有的 `agent/streamEvent`。截断标记选 A，只有显式 `turn_complete.textTruncated` 才保留已有增量全文和地址，未标记的结束文本仍可纠正正文。
- §13.2、§13.6，6D。外部运行时首条用户输入绑定准入的 `runId`。CLI 房间终答归入该轮，文件观察和代理共用同一份日志。隔离引擎曾在没有模型连接列表时按密钥前缀自动填充模型池，多个服务商的密钥前缀相同，可能覆盖调用方指定的服务商、模型和端点。隔离作用域跳过这一步，保留显式协议和请求目的地。三种合成配置以离线传输核对地址、模型及鉴权归属。真实试跑脚本需单独授权使用实际模型。
- §13.6，6E。文件跟踪启停选 A，授权打开后等待登记并复核房间版本，只读观察和空闲房间均可启动。关闭房间、接管、启动代理或 Host 退出时停止。关闭单个窗口不停止，重启后等待下一次授权打开。首次回填选 A，从 transcript 或 rollout 开头读取完整行，使用独立检查点。恢复时复验文件和已提交前缀，恢复块序号与未结束轮，半行留待下次读取。
- 依据原始条目标识、块号和事件类型去重。Codex rollout 与 app-server 对同一助手消息可能给出不同 id，缺少共同身份时仍可能重复展示。不得按自然语言内容猜测或合并。
- 房间根目录的 `room-inputs.sqlite` 用 `room_inputs` 保留设备、消息及意图回执，按房间事务导入并登记完成，失败回滚后可重试。旧消息文件仅用于回执导入。附件按会话、轮、条目及附件 id 读取。手机独立观察房间，保留前台输入目标。
- 桌面房间通过 `sessions/open.pending` 和 `session/status` 恢复或撤销可操作审批。Host 在实际轮写入请求和终态，只按仍在等待的房间、轮及请求读取控制表单并提交。原始参数和多题表单仅由实时控制端保存。权限模式变更继续归请求方确认。
- §13.10，性能基准以工作台主聊天实际滚动容器为目标。列表用同一连接的 `session-v2/sessions/list`，核对项目及当前会话，不再次协商。冷启动、空闲、流中样本数仍为 10、200、200，写锁仍持有 1200 毫秒。对比旧基线时须注明其列表使用 `sessions/listDisk`。
- §4.2、§5.2、§13.7，12-20 目录列表改为只读 SQLite 目录投影。根因是 Sophos 让每次 open 约 0.2 毫秒，刷写后首开要数毫秒，原列表每次调用约 9 次 open（state.json 读三遍、日志头、会话目录和建 SessionManager 时扫目录），流式输出期间每秒一次的发布还会让列表撞上 dirty 并同步修复，`bench:host-stream` 流中 p99 为 10.8 至 32.1 毫秒。用户定照 Codex 做，列表信任 `directory_state`、`directory_activity` 等已提交行，只核对项目授权。文件核验挪到写入和发布、打开会话以及 Host 启动时的一次对账，删除 `directory_order` 和读线程按页大小放弃的分支。默认设置和实时状态改为按次呈现，不再推进目录版本。另查实启动首读偶发 `-32010`：未归属项目的唯一授权是 Host 自有的 `no-repo` 根，原先要等窗口首次请求才创建，现改为 Host 报告就绪前创建。

### 2026-12-20 第 9 步删除旧层

以第 6 步合并点 `f8a04ec18` 复核。此前的[准备清单](session-v2-step9-prep-20261220.md)记录合并前的状态。§13.1 集成期结束，直连、中继、桌面端口和独立 Hub WebSocket 各自协商 3。保留 `session-v2/` 方法前缀。手机工作区文件预览随条目改用轮和条目标识，Host 按授权、工作树和对应用户或助手条目核对文件。没有增加历史转换或缺口提示。

2026-12-21 合入第 6 步 `d303183ff`。目录列表只读 SQLite 投影。登记验收观察 `directory_state` 和 `directory_activity` 的提交，在打开核验后对比列表读取前后的登记、提交记录和版本。自动化绑定通过 `sessions/updateMeta` 归档后核对空目录。工作台与会话分别协商，任务收件箱在工作台端口核对可用能力和任务回退。手机仅在 v3 对账与重新订阅之间水位变化时有限重试，沿用原水位，不轮询历史或重发输入。

**删除证明**。用 `rg --files` 和 `rg -n` 核对 `packages/`、`apps/mobile/src/` 的 TS、JS 及各模块和 JSX 变体，排除依赖、构建产物、脚本、测试和夹具，合入 `d303183ff` 后共 3,762 个文件。按定义、文件名、调用和协议名核对。表内每项单独计数。脚本另查 `packages/desktop/scripts/`、`scripts/`、`evals/harness/`。

| 范围 | 删除项 | 剩余命中 | 现行路径 |
|---|---|---:|---|
| §7 桌面渲染 | `messages-reducer/`、`renderer/types.ts` 的 `applyStreamEvent`、`streamCoalescer`、`outputJournalRecovery`、`useTranscriptBuckets`、`transcript-cache/` | 0 | 共享客户端按轮和条目更新 |
| 桌面本地状态 | `codeshell.sessionIndex.*`、`codeshell.transcript.*`、`codeshell.overrides.permission/model/goal`、`session-catalog.json`、`sessionCatalog` | 0 | 目录、元数据和设置由 Host 管理 |
| 桌面读口 | `sessions:outputJournal`、`sessions:transcriptPage`、`sessions:transcript`、`sessions:rawEvents`、`sessions:listDisk`、`sessions/listDisk`、`sessions/history`、`getSessionTranscript`、`getSessionTranscriptPage`、`transcript-reader` | 0 | `sessions/open`、`turns/list`、`items/list`、`items/read` |
| 标题 | `sessions:titles`、`sessions:rename`、`activity/titles`、`listSessionTitles` | 0 | `sessions/list`、`sessions/updateMeta` |
| Hub 主聊天 | `readManagedSessions`、`serve/sessionOutputPage`、`hub-output.ts` 及其 `reduceStream`、未登记会话的回退 | 0 | 同一连接读目录和历史，未登记拒绝打开 |
| 手机 | `mobileSessionReads` 自建轮询和追帧、`mobileOutputClient`、`session.history`、`session.historyView`、`session.historyDetail`、`session.outputJournal`、`session.stream`、`MobileHistoryItem` | 0 | `sessions/subscribe`、`sessions/changes`、`session/status`，工作会话与 CLI 房间共用条目组件 |
| §13.1 协议 | `session-v2/resolve`、`sessions/readOutput`、`sessions/readItem`、旧读取类型及 `web/src/session-v2.ts`、版本 2 协商与 Hub 分派 | 0 | 只提供 v3，保留对不支持版本的拒绝测试 |
| §13.6 CLI 订阅 | `ccRoom.subscribeTranscript`、`unsubscribeTranscript`、`TranscriptSubscriptionManager` 界面订阅、`ccRoom.readHistory`、`rooms/subscribeTranscript`、`rooms/unsubscribeTranscript`、`sessionRoomOutput`、`rooms/messages`、`rooms/historyPage` | 0 | 文件跟踪只产生日志，历史走条目 |
| CLI 展示 | `room.history`、`room.itemDetail`、`room.message`、`room:message`、`onRoomMessage`、`roomMsgToEvent`、`ccHistoryToEvents`、`messageMappers.ts` 的旧房间转换 | 0 | 房间保留状态和控制入口，按会话读取 |
| CLI 落盘和信封 | 旧白名单的 `room_tool_result`、`user_message`、`assistant_text` | 0 | 统一事件与条目 |
| 脚本及夹具 | 原 16 个桌面 `sessionCatalog` 消费者、旧读口和转录调用，含评测取证 | 0 | 隔离目录登记合成会话，按 v3 检查目录、回执、分页和正文 |

**保留范围**

- §6.1、§13.6 的 `room.json` 保存房间元数据。`messages.jsonl` 只供已有的一次性输入回执导入，避免旧输入重发。房间接管、审批和发送仍走控制命令。
- 第 6 步已经删掉旧 `transcript-cache` 的备份逻辑。显式恢复备份当前日志和归档，旧文件原地不动。旧目录名仅见于验证这一点的 `session-output-history-recovery.test.ts` 和合成恢复夹具。
- `SessionV2Directory`、存储目录、SQLite 字段及协议前缀沿用原命名，避免改动已登记身份。`host/listDiskSessions` 用于任务等内部清单。管理页的 `readManagedSessions` 和非 Hub 独立连接的 `reduceStream` 不参与 Hub 主聊天。
- §6.1 的离线手动工具 `scripts/session-migration/legacy.ts` 仍能核对旧 `session-catalog.json`，不参与启动或会话读取。手机端只删除废弃的 `cs.sessionReadHost`、`cs.sessionReadCheckpoints` 两个键，不读取其中的数据。
- 同名的 `user_message`、`assistant_text` 只按旧房间转换及落盘白名单计数。Web 云端对话、独立文本回放和终端后台子代理展示仍有同名显示类型，不能据此生成房间消息或标记日志覆盖。
- §6 排除 Mimi 私有历史。宠物的实时事件、`pet.readChat`、手机 Mimi 和演示页使用的 `ChatItemView` 不读取工作会话或房间历史。`messageMappers.ts` 仍提取提问选项。历史安装包降级验收通过界面改名，无旧协议调用。

**测试迁移对照**。先运行新路径的行为断言，再删除对应旧实现测试。保留拒绝旧请求、非法寻址和越权的反例。

| 原覆盖 | 已运行的新断言 |
|---|---|
| 冻结客户端、v2 接收样本、旧 schema、`tests/session-v2-read.test.ts` | `session-v3.test.ts`、`session-v3.schema.json`、两端 `session-history-negotiation.test.ts` 覆盖协商、能力和拒绝；`tests/session-creation-receipts.test.ts` 覆盖真实引擎登记、手机输入及回执 |
| 主进程 `transcript-reader*` 的冷读、分页、身份、增量、首问、工具和 diff | `desktop-host/session-history-migration.test.ts`、`session-history-methods.test.ts`、`session-cold-paths.home.test.ts`、`item-fold/turn-files.test.ts` 与 `turn-diff-source.test.ts` 覆盖异常、合并和部分结果 |
| 转录 IPC、preload、目录与旧标题存储 | `session-port.test.ts`、`session-output-recovery-api.test.ts`、`ipc-contract.test.ts`、`session-titles-store.test.ts` 的共享登记校验及 `activity-history-worker.test.ts` 的串行读取。双窗口归档验收检查独立订阅、恢复、重新归档与冷启动。传输验收验证同一文档拒绝第二个监听者，刷新后只提交一次 |
| 外部运行时、Goal、附件和手机预览 | `external-runtime-structured-questions`、`external-runtime-question-consistency`、`external-runtime-directory`、`goal-preview` 及手机桥测试覆盖问题身份、未登记、字节截断、条目与工作树核对 |
| Web 旧读包、手机追帧、Hub 分派和断线 | 共享客户端回放、`mobileSessionReads.test.ts`、`useHubController.restart.test.tsx`、`hub-server`、`hub-session-history`、`headless-backpressure`、`headless-lifecycle`、`visible-output-coverage.hub` 覆盖重协商、撤权、限流和输出连续性 |
| 桌面验收、评测和独立进程 | `harness-evals-desktop.test.ts`、隔离 Electron 登记和归档验收、Hub 和输出日志冒烟测试，核对同一会话的条目、回执与重启后的分段读取。工作台两种打开顺序都经过真实 preload，未发送场景在一次性草稿交给 Host 之前拒绝，显式重试沿用原输入标识 |
| 第 6 步前的手机历史、房间与输出覆盖 | `session-v3-phone-acceptance`、`transcriptReplay`、`history-attachments`、`main-output-durability.integration` 核对重连、图片与自写文本、旧事件拒绝。已合并的房间重启场景见准备清单末尾对照 |
| 合成恢复与跨设备审批 | `NativeOutputHistoryRecovery.test.tsx` 断言本窗口暂存输入不可提前重发。隔离 Electron 的 `e2e-output-history-recovery` 逐页核对正文与备份摘要，确认旧缓存不能产生待发输入。已明确确认但登记尚未完成的恢复经受保护的状态请求完成核验，再重新加载目录打开。`e2e-cross-device-confirmation` 从真实日志取得问题标识，用合成的待处理快照和通知检查后台提问、刷新后保留期限及另一端解决 |
| 桌面 UI 夹具 | 独立的模型、权限、项目选择器和云端页面不持有本机工作台端口。云端检查待发条目的实际滚动区域，审批卡检查会话滚动离开行内审批后仍可操作浮动控件，挂载后的重新渲染不重置滚动位置 |

本地验证覆盖根目录与桌面构建、两套类型检查、静态检查、Link 契约、30 个契约和预算测试文件、0–110 全部分片、独立 Hub 和 Docker 冒烟、40 个 Web 浏览器步骤及 50 个桌面 UI 夹具。桌面 UI 第一组在 macOS 上通过，第二、三组在 Linux 容器中通过。手机类型检查、163 项测试、iOS Metro 打包和 Hermes 字节码编译通过。真实设备与模型验收另列在 §9。普通会话删除后的 Host 行清理仍由 B-41 跟进。

2026-12-21 合并后复验。媒体播放从已授权项目的真实回合读取，偏好设置在撤销授权前核对重载的草稿。已有云端项目用 v3 夹具验证同标识会话隔离、审批与取消。重连要等新连接订阅原会话才继续验证重新登录。Linux Electron 主套件 25 项、三组 Linux 桌面 UI 共 50 个夹具、40 个 Web 浏览器步骤、30 个契约和预算文件共 265 项、单测 0–110 分片及手机与 iOS 编译复验通过。Linux ARM64 无锁定的托管 Node 包，PDF 和 ASAR 验收在隔离的 macOS 副本运行。

**第 6 步，外部输入归轮和后台任务计数**

§13.2 在 `f8d72c910` 上用合成协议帧经过 Codex 和 Claude Code 翻译器、桌面录制器和 Host 索引。两次提交的日志帧都有本轮身份，用户事件本身缺少它。实时折叠、检查点重放、SQLite 增量读取和冷重建都将首条输入放在合成轮、第二条放在第一轮。只在内存对照中给已接纳的用户事件带上对应身份，两种运行时都得到两个完整轮次。正式修复保留日志顺序和真正无运行身份事件的归属规则。

§5.3、§13.5 同一版中，Claude Code 的后台任务快照经过桌面输出存储和 Host 实时源，持续订阅和晚订阅均可见。`SessionLiveSource.watch` 在最后一个监听退出时清空运行时状态。本机和中继订阅分别复现切回、重连、取消未确认订阅后丢失计数的情况。保留另一订阅时计数正确。复验须同时覆盖任务结束、撤权、进程退出、换日志和拒绝访问。首次打开的桌面队列还需端到端验证。

**第 6 步，长输出期间的后台任务状态**

§5.3、§13.5 在 `f5ee5932c` 和第一版修复上做对照，输入归轮、后台快照和首份日志订阅的 53 项复验由 30 项通过变为全部通过。另用同一份 Claude Code 任务快照，分别让未提交文本超过 1 MiB 和 4096 帧。原版持续订阅时仍有一个任务，重新订阅后丢失。第一版修复在两种情况下持续订阅时就清空了任务，而生产端仍持有该任务且不会重复发送相同快照。补充增量超限时的验收，任务结束、撤权、换日志、进程退出和日志不完整仍须使原快照失效。以上为隔离测试，未据此判断实际发生频率。

**第 6 步，跨会话切换后正在运行的任务**

§5.3、§13.5 在 `7a3d1bc58` 上叠加长输出修复后，用同一 Desktop Host 实时源和 Claude Code 任务生产器做隔离复验。原会话只有一个仍在运行的任务。另有 31 个会话依次产生输出时，切回、首次订阅和同一日志再次发布游标都能读到它。另有 32 或 96 个会话时，这三种读法的计数都变为零。保持订阅时计数正确。生产器收到相同快照不会重发。`SessionLiveSource.ensure` 淘汰无监听的输出缓存时连同运行中的任务一起淘汰了。增量缓存的淘汰不能结束任务。只保留当前日志仍有效的任务身份和类型，结束、换日志、日志不完整、撤权或进程退出时清除。保留现有输出缓存上限，不为此长期保存增量或扩大缓存。

以上三段是 12-19 的复验记录。首条输入归轮的修复已随第 6 步合入，后台任务快照的修复于 2026-12-23 合入 `session-live-output.ts`。
