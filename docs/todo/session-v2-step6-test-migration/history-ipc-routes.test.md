# 历史读口 IPC `sessions:outputJournal` / `sessions:transcriptPage` → v3 迁移

渲染层已经全部改走共享客户端读 Host v3，不再调用这两条 IPC。本批删掉：
Main 的两条路由（`session-transcript-ipc.ts`）、预加载 `getSessionOutputJournal` / `getSessionTranscriptPage` 及其声明、
`preload/types.d.ts` 的 `SessionTranscriptPage`、渲染层 `renderer/app/outputJournalRecovery.ts`（`recoverDesktopOutputJournal`、
`OutputJournalUnavailableError`），`transcript-reader.ts` 的 `MAX_TRANSCRIPT_PAGE_BYTES` 不再导出。
`getSessionTranscriptPage` 函数保留：`sessions:transcript`（`getSessionTranscript`）和手机历史仍经它读旧转录。

桌面入口换成 Host v3 读口：测试用 `packages/host/src/services/session-history-pages.fixture.ts` 新增的 `hostItems(root, sessionId)`，
即生产的 `SessionHistoryIndex` + `SessionHistoryPages` 在同一个会话目录上投影并逐页列出全部条目。
只验日志本身的用例改为直接读 core `readOutputJournal`。手机、Hub 两个入口不变。

两条全局差异，下文不再逐条重复：

- **v3 桌面读口没有「unpaired」拒读。** 旧渲染层折叠在 `assertOutputCoverage` 发现未配对输出时整体拒绝恢复；v3 按 §4.2 只呈现日志里已落盘的前缀，不提示缺口。
  原用例里桌面的 `rejects.toThrow("unpaired")` 改成「v3 读到的正好是落盘前缀，重启后不变」，或在已无可验内容时删去；
  `state.json` 的覆盖证明、手机和 Hub 两个入口的拒读断言全部保留。
- **没有 `runId` 也没有 `sessionId` 的 `session_user_message` 在 v3 里视为界面回显，不成条目**（`item-fold/fold.ts` userMessage）。
  真实写入方（`outputUserMessage` 带 `sessionId`，Engine 回显带 `runId`）都满足条件，旧渲染层会借日志帧的 `runId` 补上。
  三处合成夹具的落盘输入按真实形状补了 `sessionId` 或 `runId`，见各行说明。

## tests/visible-output-coverage.integration.test.ts（共 18 条，删 1 条）

| 旧用例 | 类别 | 新测试 / 引用 | 说明 |
|---|---|---|---|
| actual owned Main publication + IPC/Desktop/Mobile recover a healthy cursor and fresh Host generation | MIGRATED | 同名用例 | 桌面改为 `hostItems` 读到 `agentMessage` "recorded answer"；Main 重启后条目完全相同（原为 `outputCursor` 相同）。夹具落盘的输入补 `sessionId`（见上） |
| a withheld pre-state user echo recovers its real journal on the same Main and Hub Hosts | MIGRATED | 同名用例 | 桌面断言改为 v3 `userMessage` 条目，`clientMessageId` 为 "input" |
| real {goal_updated,error,background_agent_completed,context_compact} gap survives eviction/run finish/restart at all three recovery entrances（4 条） | DIFFERS | 同名用例 | 桌面的两处 unpaired 拒读改成「v3 条目等于事件前读到的落盘前缀，重启后不变」。context_compact 的渲染层显示检查原以恢复出的状态为底，现以 `INITIAL_STATE` 为底，断言不变。手机、Hub、`state.json` 断言不变 |
| actual notification queue/bus completion displays in Desktop and shared Hub/Mobile reducer without finishing active turn | DIFFERS | 同名用例 | 实时显示的底态原为恢复出的状态，现为 `INITIAL_STATE`；末尾桌面 unpaired 拒读删除（该事件不落盘，v3 不拒读）。其余断言不变 |
| pending user inputs settle only from real durable anchors across more than 128 healthy turns | MIGRATED | 同名用例 | 原只断言恢复出游标；现断言 v3 按顺序列出 140 条 `next-*` 输入，重启后不变（比原断言更严）。落盘输入补 `sessionId` |
| real Engine-generated journal input and output remain recoverable with current coverage contract | 不变 | 同名用例 | 只走 Hub，未改 |
| whole-state save preserves coverage; a missing required field cannot become healthy after restart | DIFFERS | 同名用例 | 删去桌面 unpaired 拒读；`state.json` 覆盖字段与手机「缺证明即拒读」断言保留 |
| authority revocation and deletion/reuse during final join never publish a stale candidate or resurrect Session | MECHANISM REMOVED（部分） | 改名为 authority revocation and deletion/reuse never publish a stale candidate or resurrect Session | 删去的是渲染层把旧 IPC 页与换代后快照拼接时按 incarnation 拒绝的一段；v3 读口按登记身份投影，换入同名会话后旧内容不返回，见 packages/host/src/services/session-history-worker-read.test.ts「读链路把登记身份带进唯一一次投影：登记 A 后换入同名 B，五条查询都不返回 B」「替换后拒绝、恢复后原登记继续可用，同名的另一个会话只认它自己的身份」。手机撤权、证明不造目录两段保留 |
| actual Main publication survives coverage lock failure without sending the unproved event or banning the next healthy run | MIGRATED | 同名用例 | 重启后 v3 读到 "next healthy run"；重启前的桌面 unpaired 拒读删除（DIFFERS，见上） |
| a valid page followed by plain Session deletion cannot become a legacy complete candidate | MECHANISM REMOVED | 删除；引用 session-history-worker-read.test.ts「生产读命令必须带真实的登记身份；未发布的会话是 empty，不补登记」 | 整条只测渲染层拿着删除前的 IPC 页与删除后的快照拼接；v3 每次读都重新投影，没有可复用的旧页 |
| journal-unavailable fallback retains legacy sessions but rejects published durable gaps and pending inputs | DIFFERS | 同名用例 | 三类会话各删去桌面一路（legacy→null、background→unpaired、input→recorded anchor）。v3 对没有日志的会话读到 `empty`，不显示也不拒读；手机、Hub 两路断言不变（下标随之前移） |
| 其余 4 条（visible publication before a real Session…、FIFO…、finished persisted Hub coverage…、actual Mobile client…） | 不变 | 同名用例 | 不经桌面入口 |

## tests/independent-output.integration.test.ts（共 7 条，均保留）

夹具里 Hub 入口续页原借用桌面 IPC 读，现直接 `readOutputJournal(root, id, { maxFrames: 2 })`，分页粒度不变。

| 旧用例 | 类别 | 新测试 / 引用 | 说明 |
|---|---|---|---|
| cold Goal controls persist real no-run events before Main/Hub publication and recover on all existing consumers | MIGRATED | 同名用例 | 桌面改为 v3 读到 `goal` 条目（目标 "updated"），重启后条目相同；原断言桌面游标等于日志 `through`，该等式由 Hub、手机两路继续断言 |
| actual background queue completion remains durable during an active Run without borrowing its identity or finishing it | MIGRATED | 同名用例 | 桌面改为 v3 `subAgent` 条目（`agentId` background，结果 "DURABLE_BG_汉🙂"） |
| independent producers retain old gaps and reject deletion/reuse, corruption and malformed Session IDs | DIFFERS | 同名用例 | 删去桌面 unpaired 拒读；覆盖证明 `unpaired: true` 与其余拒写断言保留 |
| a no-run background result larger than the Main RAM budget recovers exact UTF-8 after Host restart | MIGRATED | 同名用例 | 桌面改为 v3 `subAgent` 条目：预览以结果前 160 字符开头，`totalLength` 等于全文 UTF-8 字节数；全文逐字节由同用例的日志直读断言 |
| 其余 3 条 | 不变 | 同名用例 | 不经桌面入口 |

## packages/desktop/src/main/output-journal-recovery.test.ts（8 条 → 5 条）

| 旧用例 | 类别 | 新测试 / 引用 | 说明 |
|---|---|---|---|
| actual Main IPC recovers output evicted from the snapshot and survives Main restart | MIGRATED + MECHANISM REMOVED | the Host v3 read recovers output evicted from the snapshot and survives Main restart | 快照只留 2 条时，v3 读到合并后的回答、工具结果和未完成的尾段，Main 重启后条目相同。删去：旧转录 3 条 `legacy-*` 作为 `legacyBaseItems` 拼在前面（渲染层旧底，v3 只读日志，旧会话由 §6.1 迁移脚本处理）；`../outside` 会话号校验（属于已删路由）；`createdAt: 42`、`done` 等渲染层字段 |
| a new Session whose journal appears before the snapshot is read again, not reported lost | MECHANISM REMOVED | 引用 session-history-worker-read.test.ts「生产读命令必须带真实的登记身份；未发布的会话是 empty，不补登记」 | 渲染层「先读不到日志、看快照再读一次」的重试；v3 未发布会话读到 empty，之后的条目经订阅到达 |
| a committed journal that is still unreadable when read again is reported lost | MECHANISM REMOVED | — | 只测已删的 `OutputJournalUnavailableError` |
| recovery appends the snapshot's uncommitted live deltas exactly once | MECHANISM REMOVED | 引用 packages/session-client/src/recovery.test.ts「a concurrent append behind the reading window does not lose the new tail」、client.test.ts「a summary preview with a real offset gap repairs once and never splices over missing characters」 | 渲染层把快照 `liveTail` 拼到恢复结果后面；v3 增量按 `offset` 续接 |
| cold Desktop replay uses the owning frame of an older same-run Goal reply | MIGRATED | the Host v3 read keeps an older same-run Goal reply inside its run | 四条条目同属一轮、顺序为 start/question/answer/next。首条输入原无 `runId`、无 `sessionId`，补 `...run`（Engine 回显形状，见上） |
| live and paged {native,external} output keep the same boundaries（2 条） | MIGRATED | live and indexed {native,external} output keep the same boundaries | 「实时」改为同一折叠逐事件应用，「分页」改为生产 Host 索引读出；两者条目完全相同，且等于整份日志一次折叠的结果；压缩边界条数（native 1、external 0）与无进行中条目仍断言。渲染层 reducer 和合并器不再参与 |
| a native automatic summary reaches the live controller but never reopens on cold IPC recovery | MIGRATED | a native automatic summary reaches the live controller and the Host v3 read keeps its boundary | v3 `contextCompaction`（summary）条数等于摘要次数；`state` 没有 `autoCompact` 字段一条属渲染层状态，删除 |

## packages/desktop/src/main/session-output-history-recovery.test.ts（改 1 条）

| 旧用例 | 类别 | 新测试 / 引用 | 说明 |
|---|---|---|---|
| confirmed Host recovery fences pending ingress and fully reloads canonical history before a new turn | MIGRATED | 同名用例 | 恢复后经 v3 读到 "synthetic answer"；`historicalGap: true` 由同用例前面的快照断言覆盖 |

## packages/desktop/src/main/external-runtime-service.test.ts（改 2 条）

| 旧用例 | 类别 | 新测试 / 引用 | 说明 |
|---|---|---|---|
| {codex,claude-code} journals background completion after a failed turn for cold Desktop recovery | MIGRATED | {codex,claude-code} journals background completion after a failed turn for the Host v3 read | 新 Main 快照为空时，v3 读到描述含 "delegated task" 的后台 `subAgent` 条目 |

## packages/desktop/src/host/composition/external-runtime-directory.test.ts（改 2 条）

| 旧用例 | 类别 | 新测试 / 引用 | 说明 |
|---|---|---|---|
| transcript IPC preserves turn outcomes across both provider switches and a legacy open run | MIGRATED | 同名用例 | 改走仍在的 `sessions:transcript`（同一个 `getSessionTranscriptPage` 读旧转录，窗口更大），断言不变 |
| Host commands retain one writer across resume and distinguish failure, unknown and cancel | MIGRATED | 同名用例 | 同上；日志帧里的结局序列断言不变 |

## main/__fixtures__/external-runtime-stream-restart.mjs

| 旧断言 | 类别 | 新断言 | 说明 |
|---|---|---|---|
| 新 Main 无内存后缀时恢复出 late-provider-call 与 "review passed"，游标等于末帧 | MIGRATED | 同一位置 | 新快照为空；v3 读到 `late-provider-call` 条目和结果为 "review passed" 的 `subAgent` 条目。游标等式删去（日志直读已在上方断言同一帧） |

## 冒烟与 e2e 脚本

| 脚本 / 断言 | 类别 | 现状 | 说明 |
|---|---|---|---|
| scripts/smoke-output-journal.mjs：编译后 Main IPC 读分段日志、读到 retention_expired | MIGRATED | 改为编译后的 `readOutputJournal` 直读 | 只验日志本身。结果字段改名 `compiledSegmentedJournalRecovery` 等 |
| scripts/smoke-output-journal.mjs：桌面恢复全文哈希、重启游标不变、换 epoch | COVERED | 同脚本 `measureJournal(long-output)` | 全文哈希已由日志逐页重建验证；worker 两次读到的 `through` 改与日志直读比较。epoch 属 Main 快照拼接，删除 |
| scripts/smoke-output-journal.mjs：无运行的独立输出桌面恢复游标 | MIGRATED | 日志直读 `through` 等于 stdio 两次读到的值 | |
| scripts/smoke-external-output-journal.mjs：热/冷恢复全文哈希、冷进程游标、Goal 两轮只有一条用户输入 | MIGRATED | 改为日志逐页重建（`applyOutputJournalPage`）顶层 `text_delta` 与非注入输入 | 冷子进程不再输出 epoch（Main 快照字段）；`injected` 续轮输入原本也不显示。本机跑过，19 个场景全过 |
| packages/desktop/scripts/e2e-output-history-recovery.mjs：渲染层按页读检查点、旧游标 `cursor_invalid` | MIGRATED | 测试进程用 `readOutputJournal` 读同一会话目录 | 「渲染层 IPC 读页数 = 审计页数」与证据里的 `journalReads`、冷启动「没有 outputJournal 调用」三处属已删路由，删除 |
| e2e-cross-device-confirmation.mjs + cross-device-confirmation-guard.mjs：目标会话发生过 `sessions:outputJournal` 读 | MECHANISM REMOVED | 删除该断言与记录 | 同步骤里等到 `OWNED DURABLE OUTPUT` 显示的断言保留 |
| output-history-recovery-guard.mjs：记录 `sessions:outputJournal` | MECHANISM REMOVED | 删除 | |
| e2e-automation-binding.mjs：替换 `sessions:transcriptPage` 处理器 | MECHANISM REMOVED | 删除 | 路由已不存在 |
| e2e-desktop-host-stream.mjs、e2e-automation-browser-handoff.mjs、e2e-hosted-automation.mjs：渲染层 `getSessionOutputJournal` 读日志 | MIGRATED | 测试进程 `readOutputJournal(<CODE_SHELL_HOME>/sessions, id)` | 断言不变 |
| e2e-exported-native-receipt.mjs：渲染层 `getSessionTranscriptPage` + `getSessionOutputJournal` | MIGRATED | 转录改走仍在的 `getSessionTranscript`，日志改为测试进程直读 | 期望值不变 |

e2e 脚本需要打包后的 Electron，本次未运行。

汇总（按行内主类别计，参数化用例按展开条数）：MIGRATED 26 · COVERED 1 · MECHANISM REMOVED 8 · DIFFERS 8（含 4 条 gap 用例）。
