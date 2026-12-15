# B06a · 轮次、外部等待与压缩

2026-12-15。按[分批台账](post-014-batch-audit.md#b06a-后)的源码口径，TG-1–4、FE-13 可销账。O03、FE-1 和 OT-1 补查后维持成。O21、O31 仍要验最终候选。DK-24 / R21 只认当前运行时能证明的后台工作，范围见下表。

## 基线和 B05b 复审

本树检查了状态、分支和工作树后抓取 main。主线仍为 `e30110322`，与 `0bf4954d6` 的左右差为 0/94。新分支从该主线快进至 `3880e04db`，根版本仍为 `0.13.0-rc.1`。复审前确认 `git merge-base 7eb8eaed5 3880e04db` 为 `7eb8eaed5`，逐项看三点差异 33 文件、增 941 行、删 160 行。代码、测试和[上批判据](post-014-b05b-focus-im.md)分别对照。没有合入其他在途工作。

| 复核项 | 实现与本轮证据 |
| --- | --- |
| F4、F6 线程和项目范围 | `activity-history-worker-client.ts` 出错后旧代不再收包，在途操作失败，下一次需求才启动新代，写入不自动重送。复现两条旧根残留路径。提交新范围时启动抛错，下一次读又装回旧范围。64 个读请求占满时，串行范围变更也被拒。原测试加两例得 9 过 2 败。`98758fcc5` 在启动失败时仍记住已提交的根，给串行更新留一个位置，普通读上限仍为 64。再跑 11 过。真实 Node 线程夹具 3 过 |
| F5、F6 撤回和可见性 | `focus-native-sessions.ts`、`focus-digests.ts`、`mimi-external-activity.ts` 对照 Host 注册表、目录和线程。初始列表未就绪时不放行，区分列表失败与确实删空，主根和附加根一起生效。全局与项目级来源均复核，扫描中范围改变不返回旧结果。超时和主动撤回经 signal 和共享许可到分页及逐文件检查。已经开始的同步读可等到下一检查点才退出 |
| F7 补问和日报 | `focus-organize.ts` 每批至多补问一次，只推进各会话连续获答的前缀。第二问仍漏时，同会话后续段和相应日报不越过缺口。独立会话可继续。新增 22 段跨批回归，第二批只拿可用段和刚保存的同日日报，最终正确合并，缺口仍有两段。冷读按来源最多收 200 个有增量会话，独立探测上限 5,200，不能推断任意长目录一次读完 |
| F9 和产品范围 | `focus-wiring.ts`、`focus-week.ts`、`pet-proactive.ts`、`focusText.ts` 分开处理读设置失败、缺模型和失效选择。损坏设置不触发模型回退。保留按事、日报、用户可选每日自动整理、手动周报和仅用户可写的私人笔记。无新素材不调模型。旧按事项用量与旧模型摘要已取消 |
| OT-1 | `packages/chat/src` 下 delivery-queue、dingtalk、media 三文件 44 过。默认失败 12 次归档，无路由首败归档。核对重开后原消息、缓存附件字节和同 ID 去重，附件仍受保留上限约束。钉钉拒收不确认，重试受理只确认一次。独立 CLI 入口未恢复。未投递真实 IM，OT-2 另批 |

上批销账经本次补修后成立。F1 外部整理、周报与只读工具仍需真机，候选须包含新范围修复。B05b 中涉及 O03 的迟到输出另按下节重新核账。

## O03 · 生产顺序和允许的交付切点

原生 `engine/turn-loop.ts` 通过请求 ID 关联增量和终稿。外部 `external-runtime-lifecycle.ts` 校验正在运行的 Goal 和问题，`external-runtime-state.ts` 的 `recordGoalReply` 给回答独立的输入身份，保留原 run。后续输出仍可带最初的 clientMessageId。外部可跨工具继续同一流，`external-runtime-turn.ts` 不将每次提供方结束当成逻辑终态。已停放后再开一轮走新 run。

区分生产顺序、取消回包和已经产生但稍后交付的输出。保持各输出流内部顺序。没有把同一日志的游标倒排，没有模拟真实终态后提供方又开始新任务。拒停保持运行，不在此时伪造已成功重发。连续游标的去重由 `transcripts.ts` 负责，缺少身份的旧日志只使用可确认的外层身份或原有兼容路径。

| 生产路径 | 每个切点允许的交付 | 核验 |
| --- | --- | --- |
| 原生，首段和用量后依次为第二请求、思考、两段文字和有 ID 终稿。重复交付一次终稿 | 5 步前、中、后共 6 切点。每处测本地 Stop 先确认、真实终态先到，各有立即重发和不重发两种。另测拒停后正常完成 | 6 × 5 = 30。终稿只替换本请求的草稿，重复终稿不多一行 |
| 外部，连续 1 或 2 次可见回答，含回声和隐藏注入。随后思考、文字、工具开始、结果和两段后续文字 | 6 步共 7 切点，同样 5 种交付。问题与权限、拒停和切会话另由控制器验证 | 2 × 7 × 5 = 70。回答后不回填前段，思考能关闭，工具前后文字分开，结果归原轮 |
| 工具早于回答开始，Stop 后重发，原结果及终态迟到 | 先查旧工具已收口，后查结果回填。原运行用量多次到达 | 旧工具只一行，新运行指针、单轮用量与完成代数不受影响。每轮只一份用量 |
| 实时与恢复 | `output-journal-recovery.test.ts` 将同一原生或外部序列送入实时 coalescer 与真实日志和 IPC，每页 1、2、5 帧。含一个旧回答内层无 runId、外部两次回答和原生压缩边界 | 逐行比较角色、文字、工具结果、完成标记、用量和压缩边界，并核对最后游标。另测控制器切会话、旧轮错误、进行中重发、未标身份的历史和被拒的停止 |

`streamRunOwnership.test.ts` 初版 85 过 32 败。加回答前已启动的工具后 123 过 1 败。再扩到连续增量后 110 过 12 败。`647d10827` 把本地 Stop 和有 runId 的真实结束共用同一封口规则。保留私有请求位置供迟到终稿替换，流式指针保持关闭。最新可见回答限定文字区间，`streamRunStart` 以本轮首个用户锚点限定工具和终止清理范围。查找文字位置可越过同请求思考，不能越过工具或可见回答。旧快照没有首锚点时沿用可见锚点。最终两组 360 和 157 过，100 个生成组合已含于前组。

## TG-1–4 与 DK-24 / R21

查[路线 D9、§5.5](roadmap-0.12.0-20261203.md)和[轮次语义 P3–P5](turn-completion-semantics-20261202.md)，再核实 #544、#571、#546、#545 的合并提交 `99edd8bcc`、`2e2fc47c8`、`c6882027d`、`ac0d47379` 都在已抓取主线上。历史真机回执不计作本轮实测。

| 项目 | 生产路径和反例 |
| --- | --- |
| TG-1 | `pet/src/session-index.ts`、`main/pet/pet-state-aggregator.ts` 和 `renderer/pet/petWidgetActivity.ts` 读取运行状态和 `completionKind`。普通摘要恰为“等待后台结果”仍为工作中。显式 `background_wait`、更新的盘上终态与过期投影有相反方向的用例 |
| TG-2 | `claude-code/runtime.ts` 暂存 result，后续根活动可接续，idle 或退出收尾。出现子代理时，任务列表先清空也要等最终回复。排队输入只能在完整非空的纯 shell 快照、已有真实回复且没等过子代理时提前让出进程。无用量的旧通知、沉默、缺失或截断列表均不能证明可让位 |
| TG-3 | `codex/event-translator.ts` 只认本线程活动轮，映射等待审批、用户输入、恢复和 systemError，去掉旧轮及重复状态。终态由 turn/completed 决定。`codex/runtime.ts` 仅在已协商实验能力时读终端，最多 16 项，400 ms 失败也保留原终态。Renderer、会话索引和 Mimi 协调器仅作展示，审批仍要有实际请求。[app-server 的线程和后台终端协议](https://learn.chatgpt.com/docs/app-server#clean-background-terminals)将终端列举与轮次分开 |
| TG-4 | 原生 `engine/turn-outcome.ts` 的 modelStop 区分 refused 和 filtered。`turnEndEvents.ts`、`session-outcome.ts`、`pet-long-task-coordinator.ts` 和磁盘投影验证空拒答、已有文字的拒答、过滤、重启后恢复。按受阻处理，不用普通回复文字猜停止原因。未将只报通用错误的外部协议升级为已知拒答 |

### Goal 的两种等待

`external-runtime-lifecycle.ts` 原来的 awaitsBackground 只查询 Host 登记表。TG-2 保护了子进程，调用工具时仍会收到“没有后台任务”。`runtime_background_tasks` 和 `runtime_background_terminals` 按 `protocol/stream-event.ts` 只供展示，重放旧观察不能获得等待资格。

| 此刻可证实的工作 | 调用 wait_for_background 后的行为 | 丢失、提前和重复 |
| --- | --- | --- |
| Host 有运行中工作且无待消费结果 | 校验 Goal 身份和修订，再按原控制器在轮末复查并持久停放 | 先有结果不空等。完成、失败或取消各唤醒一次。已有队列、Stop、暂停、物理运行时替换和重开由原有领取与恢复回归覆盖 |
| 本会话当前 Claude Code 进程的具名子代理或 local_bash 后台任务 | 通过连接、Session 和活动轮的只读状态向工具确认当前进程承接结果，不写入 Host 停放位。用户新输入仍按 TG-2 处理 | 只接根会话的明确后台启动或成员快照，排除 ambient 和前台。更新和通知可先移除已终止任务，漏单条回调用下一份全量快照校正。同 ID 复用时按 [run_id 的先后条件](https://code.claude.com/docs/en/agent-sdk/typescript#sdktaskstartedmessage)分辨旧完成，旧版无字段按 task_id。退出、取消、撤权、换会话和新进程不继承等待 |
| Codex 的线程标志、后台终端、普通协作工具卡，或未知种类、无身份、仅展示的任务 | 不足以证明有完成回调。没有其他可等工作时拒绝等待，Goal 继续 | 当前适配器没有从这些信号到 Goal 的唤醒保证。不增加定时判定或跨重启推断。若提供方既不发更新也不结束进程，Host 无法证明已完成，用户仍可停止 |

按 [Claude Agent SDK 的任务消息和快照](https://code.claude.com/docs/en/agent-sdk/typescript#sdkbackgroundtaskschangedmessage)与仓内已有的进程让位契约，前台转后台可由整表确认，不能只凭不带类型的补丁认作子代理。普通 shell 标识和 Codex 终端列表均不等同于 Claude 具名后台任务。只有完整快照可授权纯 shell 提前让位。单条启动不授予这一权限。

- 三个探针先全部失败。补测恢复后的旧完成和暂存 result 后 Stop，首次夹具把脚本常量放错作用域，改正后仍两败。原取消会错误发 completed。`bccbb585d` 修实时证据传递、终止清理和取消原因。进程替身实测同会话下一次带 --resume，开始时没有上轮证据。服务替身覆盖另一会话有任务、本会话无任务、重复请求、提前完成和无通知退出。
- 分片 26 首轮 850 过 1 败。工具说明中的 Never 大小写不符合既有 never poll 契约。`cd14d15f9` 保留原约束，未放松断言。工具文件 11 过，整组 851 过。
- 再查具名 local_bash，新增用例 3 过 1 败。`123b9dae1` 补进程内等待与让位条件分离。最终五文件定向 21 过，筛掉的用例不计通过。此处只覆盖当前实现识别的任务类型，不宣称所有 CLI 版本、MCP 或远程代理均可唤醒。

### TG-2 的隔离异常与重验

补跑 Desktop 后台排队时，最初两次都配置了临时 HOME、模拟钥匙串、网络检查和脚本替身。第一次等待旧版提示超时，第二次界面显示 `Not logged in · Please run /login`。替身没有本次输入的调用记录。**可能启动了真实 Claude CLI**，两次均不能算作隔离验收。未登录，也没有调用模型成功的证据。因当时没有子进程身份回执，无法追认其可执行文件或证明没有对外请求。

追查发现 `login-shell-path.ts` 会把登录环境新增的目录提前，`external-runtime-launch.ts` 通过当时的 PATH 查找命令。旧脚本只调整初始 PATH 和设置一个目录变量，无法证明最终使用替身。当前 `runtimeObservationText` 的后台提示也已改用“外部运行时”。

`42335ebc7` 复用 `external-cli-fixture.mjs` 的登录 shell，在 `--background-queue` 的 Main 与 Host 启动前加载进程限制。校验本树夹具生成的绝对路径、实际文件和 Host 的固定 PID 登记命令，拒绝裸命令、系统安装路径和任意 shell。提交前必须取得两个进程的隔离回执。每次输入的替身 PID 和父进程均须匹配。macOS 对这些子进程另加进程与回环网络限制。

调试时外层沙箱与进程监控、Chromium 子沙箱冲突。改为在已验证的子进程边界加限制后，先后拦住会话日志的只读卷身份查询、固定 PID 登记命令和系统 sh 的 bash 解释器。逐项查实后只补所需命令。最终脚本通过，第一条等待期间原进程仍在，第二条显示在队列中。解除闸门后按原顺序收到两次回执，第二次续接同一会话。这里只重验后台排队场景，未跑此脚本的整套浏览器与原生输入场景。

## FE-13 / O21

[路线第 650 行的 #642](roadmap-0.12.0-20261203.md#L650) 对应 `83de1e260`，是当前主线祖先。按手动压缩进度、输入、完成分隔和队列归属复核。

1. `ChatView.tsx` 和 `useRunController.ts` 独立维护每个会话的手动压缩状态。提交同一事件中重复的压缩命令只发一个 RPC。输入仍可编辑，Enter 和按钮均进入本地队列。原会话成功或失败均解除占用，失败提示可重试。外部线程不调原生压缩。队首启动一次，其他可引导条目按序交给同一引擎，收到 steer_injected 才移除。切到另一会话时原队列仍回原会话。
2. `AppCompactSession.test.tsx` 首轮 5 过 1 败。压缩时全部清空会对从未交付的草稿发 unsteer。`786edd344` 改为只对已交给引擎的条目撤回。测试覆盖中间项撤回、整批撤回、已消费与仍在途分离、失败重试和两条后续引导。相关 8 文件 204 过。
3. 原 `e2e-compaction-queue.mjs` 在等待 worker 回执时失败。隔离诊断复现界面要求重选模型，尚无 worker，未进入压缩阶段。为夹具持久化已有回环连接 ID，保留隔离校验和原超时。真实 Electron 输入、Main、Host、worker 和回环摘要 RPC 通过。等待时零投递、零完成行，解除后原会话一次投递、一次写入、一个完成分隔。Chromium 输入夹具 11 个场景通过。
4. 自动压缩在普通轮中由 ContextManager 触发。扩展 `engine.auto-compaction-goal.test.ts`，在首次摘要调用内排入三条并撤回中间一条。第一次探针假设整轮只有一次摘要，实见五次。改为逐次核对摘要调用数与完成边界数，并断言第一条边界后只按序注入两条、重开历史也只有两条。合跑 App 与自动压缩 11 过。实时与分页重放见 O03。不同步骤真实发生的压缩均应保留。
5. 自动摘要期间只有一般运行中状态和引导队列。`context/manager.ts` 的 reportCompact 和 `engine/engine.ts` 的 setOnCompact 只在压缩后发 context_compact。子代理阶段不能当成主轮进度。未用计时器或文案模拟专用进度。若要和手动压缩共用独立提示，交 Core 归属组在 `packages/core/src/context/manager.ts:210`、`packages/core/src/engine/engine.ts:3579` 和 `packages/core/src/protocol/stream-event.ts` 明确主轮开始、失败、停止与结束配对。由 Desktop 在 `packages/desktop/src/renderer/app/useHostSubscriptions.ts`、`packages/desktop/src/renderer/ChatView.tsx` 接入，再用 `AppCompactSession.test.tsx` 与 `output-journal-recovery.test.ts` 验交错、切换和重放。该信号未纳入本次已验收结论。

## 复验办法

本树预置依赖为指向其他 checkout 的链接，未使用和改写。在本树忽略目录内从指定提交归档出独立副本，建立只用于分片发现的索引，逐文件比对 26 个代码、脚本与测试文件。仓外临时 HOME、TMPDIR 和平台目录，清空继承环境，独立复制依赖缓存，模拟钥匙串。Bun 1.4.5、Node 26.13.1。冻结锁、忽略安装脚本并用 clonefile 安装 946 项。Electron 45.4.1 使用经校验的本机缓存副本，未安装应用。未登录真实账号、未投递 IM。附加的 TG-2 旧夹具运行有越界风险，见上文的隔离异常记录。

下列命令在已隔离副本执行。分组来自 `bun run test --list`，按各组实际结果计一次。根 typecheck 包含构建和工作区检查，重建 dist 期间不运行读取方。Desktop 构建覆盖本次工作台所需的 Main、preload 和 renderer，不运行另行下载并执行原生电脑操控驱动的打包路径。

```sh
bun install --frozen-lockfile --ignore-scripts --backend clonefile
bun run build
bun run typecheck
bun run typecheck:tests
bun run lint
bun run lint:engine-bypass
bun run lint:test-shards
bun run lint:workflow-test-paths
node scripts/run-bun-test-shard.mjs --timeout 30000 tests/architecture-budgets.test.ts
node scripts/run-isolated-node-smoke.mjs --test packages/desktop/scripts/activity-history-worker.test.mjs
for n in 5 6 7 19 25 26 28 31 33 34 35 36 37 41 45 46 49 75 76 77
do
  bun run test --shard "$n"
done
bun run --cwd packages/desktop build:main
bun run --cwd packages/desktop build:preload
bun run --cwd packages/desktop build:renderer
bun run --cwd packages/desktop test:e2e:compaction-queue
node scripts/run-isolated-node-smoke.mjs --private-keyring packages/desktop/scripts/e2e-external-session-acceptance.mjs --background-queue
node scripts/run-isolated-node-smoke.mjs packages/desktop/src/renderer/ChatView.submit.browser.fixture.mjs
```

浏览器夹具通过 CODESHELL_TEST_CHROMIUM 指向本机浏览器，使用临时配置。定向 Bun 测试均走同一 guarded runner。Focus、Host 和预算 18 文件 375 过，补回归后重点两文件 53 过。定向结果与整组覆盖有交集，不相加。分片扫描 2,962 个测试文件，最大进程 57 文件。工作流路径 239 条，架构预算 6 项，engine-bypass、根类型与测试类型检查通过。

### 分片、超时和未验范围

下表为相同代码范围最后一次整组结果，重跑不累加。每次至多同时执行两个分片。**20 组中 19 组通过**，这 19 组合计 9,322 过、3 跳过。计入第 6 组共 9,658 过、3 跳过、1 败。第 46 组跳过的三个测试显式要求真实外部账号，未启用。

| 分片 | 通过 | 分片 | 通过 | 分片 | 通过 | 分片 | 通过 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 5 | 244 | 6 | 336，另 1 败 | 7 | 250 | 19 | 283 |
| 25 | 377 | 26 | 851 | 28 | 322 | 31 | 330 |
| 33 | 646 | 34 | 297 | 35 | 625 | 36 | 589 |
| 37 | 508 | 41 | 472 | 45 | 363 | 46 | 673，另跳过 3 |
| 49 | 508 | 75 | 953 | 76 | 602 | 77 | 429 |

- 第 6 组仅 `packages/core/src/engine/engine.workspace-profile-session.test.ts:638` 的首轮、次轮与冷启动配置隔离用例超出自定的 15 秒。四次记录为 17.93、33.53、22.38 和 30.36 秒。单独跑整组、改用同版本 Apple Git 的直接路径均未消除。单筛该例原预算 10.224 秒通过，304 个断言。另单跑与 TG-4 相关的 `engine.turn-outcome.test.ts` 和 `turn-outcome.test.ts`，36 过。保留分片失败，交工作区配置维护者对照整组和单测耗时。单例命令为 `node scripts/run-bun-test-shard.mjs --timeout 30000 --test-name-pattern "isolates native choices" packages/core/src/engine/engine.workspace-profile-session.test.ts`。未改该用例或预算。
- 上次压缩并发超时本轮没有复现。第 5 组加用例前 243 过，加用例后与第 26 组一起执行，244 过。五条自动压缩用例耗时 1.57–9.33 秒，新增一条 8.81 秒。两条发现工具的摘要与强制压缩分别 13.84、13.71 秒，手动压缩刷新目录一条 25.38 秒。实测有慢例，不能由此确定上次失败原因。Electron 压缩夹具修复后两次通过。
- 工作区 ESLint 0 错误、82 警告，单查 26 个变更文件无诊断。分支相对起点的空白检查通过。以上为本地检查，尚未跑远端必需 CI。
- 最终候选按 [RL-5 与 RL-7](../../TODO.md) 复验 O21、O31、F1、O03、TG-1–4 和 DK-24，自动压缩专用进度的接口交接见 FE-13 第 5 条。B06b 先设计 TG-6/O01 的未消费输入历史身份和 TG-7/O02 的冷 worker 协议。EX 和其他在途组不计入本轮。未修改 Core 主引擎、移动端、房间输入或其他组的并行实现。
