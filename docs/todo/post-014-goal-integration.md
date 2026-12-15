# 0.14 后 B06a 复审与手机 Goal 联合修复

2026-12-15，工作树 `drive-codex-2o0r5ag6`，分支 `codex/integration/post014-goal-ownership-2o0r5ag6`。结论限定于本地源码与隔离夹具。分批余量见[总表](post-014-batch-audit.md#goal-联合修复后)。

## 输入与合并

1. 初始工作树干净，在 B06a。检查分支、状态和工作树，按 AGENTS.md 读取 CODESHELL.md。抓取 `origin main` 得 `e30110322546a847055ce9be9bcdabc0c1114126`，相对两输入的共同祖先 `0bf4954d65d5d70616eb24515c59a217492a00fd` 左右差为 0/94，主线未漂移。0.14 指本地集成，包版本仍是 `0.13.0-rc.1`。
2. 从已抓取主线建无跟踪分支，`git merge --ff-only 6055d31bae2a17df46876b7e1a2f1be12b5ba4f6`。确认 `3880e04db2d18c51c707d1c8025441a4db31d35c` 为其祖先，复核三点差量 29 文件、+1042/−82 和 [B06a 记录](post-014-b06a-turns.md)。先提交隔离补强 `acd1e8495`。
3. 唯一合并为 `git merge --no-ff --no-commit a051299a1eeb4ec7a59a533897fbba59ed7fb5b9`。该输入含 B03a `d51a551c7`。唯一交叉文件 `packages/desktop/src/main/desktop-host/utility.ts` 自动合并，无冲突。逐父对照确认 F5/F6 的 `focusDigestOperation` 与手机活动状态的 `[input, roots, undefined, mobile]` 均保留。组合增量 103 文件，先构建，再跑下列 7 文件共 243 过、1,910 断言，随后提交 `d2ebe756ef7fde07a98224997bb811d353150576`，第一父为 `acd1e8495`，第二父为指定 B03b。
4. `5d1fa8554` 隔离第 6 分片的日志。第 5 分片暴露 B03a 的 `engine/turn-model.ts` 反向导入 Engine，`360a1f958` 将该队首包装函数移到唯一调用方 ChatSession 所在的 `protocol/turn-model.ts`，仅改路径和导入。原架构断言保留。M3 在 `87b58c78b`，自动进度在 `7c5d011fd`。

## 独立复审 B06a

| 路径 | 判据与本批结论 |
| --- | --- |
| Focus | 重建读线程时先发范围 0，旧线程的回包不进入新代。启动抛错仍保留已提交目录，64 个并行读占满时串行范围更新仍可进入。检查活动线程、撤权、范围变化和缺段补问。日报只推进连续成功前缀，其他会话可继续。组合前后保留真实 worker 客户端与整理测试。F1 及正式候选另验。 |
| O03 | 保留生产顺序的原生 6 × 5、外部 2 × 7 × 5 个切点，覆盖 Stop 先到、终态先到、重发和拒停。文本按可见回答限定，工具结果追溯到本轮首锚点，迟到的终稿不会重新打开流指针。对照实时合并与每页 1、2、5 帧的 Main IPC 冷读，不把任意乱序或无身份数据算进保证。 |
| TG 与 DK-24 | 可停放的依据为当前进程、当前根任务、可核验的子代理或本地 Bash 工作和可返回的回调。取消保留中断原因，不能把旧进程任务带到下一次启动。终端列表、状态文字与缺少可追踪回调的工作不提供唤醒证明。复跑运行时合成可执行文件和桌面服务测试。TG-6 与 TG-7 的历史身份和冷 worker 协议仍需独立设计。 |
| FE-13 / O21 | 手动压缩保持单次 RPC、失败可重试、队首一次提交、后续逐条引导和按原会话撤回。未交给引擎的草稿不发 unsteer。已有自动摘要只在成功后发完成分隔，专用进度补修见下文。 |

### TG-2 隔离边界

[B06a](post-014-b06a-turns.md) 最早两次均缺少有效替身证据，第二次出现未登录提示。保留两次无效结果及可能启动过本机 CLI 的风险，不推断有无对外请求。此次没有重放旧 Electron 夹具，也不把上批 Electron 结果算成本批实测。

`42335ebc7` 限制启动路径和子进程，但同路径替换普通文件仍能通过 realpath，且实际送入会话的 spawn 没有再次校验父子回执。先在隔离 Node 进程内用永不创建进程的 spy 复现缺少许可时仍会调用底层启动。补修后安装时固定脚本字节摘要和 Node 实际路径，加载及每次启动前重验。Main 根据当前 Main 与 Host 两份 ready 回执独占创建许可，Host 发起会话前再核 PID、许可与两份回执。预检只容许已固定的 PATH 打印替身和版本探测。负例验证裸命令、错误位置、无许可、少一份回执和同路径换内容均在底层启动前拒绝，完整回执只到 spy 一次。未尝试在已有沙箱中再启动完整 Electron 应用。

## 第 6 分片

原文件 `packages/core/src/engine/engine.workspace-profile-session.test.ts:638` 的自定 15 秒、模型轮次和 304 个断言原样保留。上批整组 17.93、33.53、22.38、30.36 秒及单例 10.224 秒按历史保留。

| 本批测量 | 结果 |
| --- | --- |
| 同样的 guarded runner、独立依赖、真实分组，修复前 | 单筛 6.301 秒。第 6 分片 48 文件 336 过 1 败，目标用例 18.198 秒，整组 134.06 秒。 |
| 仓外诊断，不作通过依据 | 同一测试计划附临时 I/O 探针。单例 28 次合成请求，日志同步追加 321 次共 1.657 秒。整组探针到第 12 次请求，前 121 次追加已耗 9.013 秒，单次峰值 115.5 毫秒。探针组本身耗时 37.957 秒并超时。 |
| 归因 | 目标进程主线程样本 972 个，其中 853 个在 openat。两次探针的状态锁 mkdir 分别 472 次约 141 毫秒、188 次约 136 毫秒。没有发现成批重复构建、子进程等待或长轮询，采样点没有悬挂句柄。单纯复制同长度字符串的文件没有复现同量级差异，不能把原因归结为字节数或某一系统组件。 |
| 原组复验 | 三轮均 48 文件、337 过、0 跳过、0 败、1,801 断言。目标用例依次 6.890、7.675、8.039 秒，整组依次 116.50、113.32、98.63 秒。 |

`packages/core/test-setup.ts` 一次性设置日志位置。各用例更改 CODE_SHELL_HOME 后仍会反复打开前序引擎共用的日志。令该测试文件每例切到独立临时日志目录，保留实际文件写入，结束后恢复原日志位置和原 HOME 变量。复验未加载探针，未改执行计划、预算或轮询。

## M3 最终写入

[B03b 第 23–29 行](post-014-mobile-goals-state.md#L23-L29) 已覆盖授权、分发和排队领取。此次在真正落盘位置验证竞争。

- 先让 ChatSession 驱动真实 Engine，用另一个 SessionManager 在队首之后或最后一次保存调用前先写。托管外部走 ExternalRuntimeService 的提交钩子和真实 ExternalRuntimeGoals，阻塞验证后的返回。提供方边界均为合成实现。旧版 11 例中 1 过、10 败，实见原生 5 次、外部 4 次覆盖。原生继续当时未进入保存，外部继续提前拦截，这两例均不算覆盖证据。
- 手机创建明确携带 null，替换与继续携带原 ID 和版本。入口复制条件，已有会话在异步准备前绑定目录和会话身份，新草稿创建时绑定。原生还核对本轮 runId，外部在运行时排队和兼容重建中传递条件。没有条件的旧路径沿用原语义，供应商输入剥离条件。回执摘要区分空值、版本与省略。
- `session/goal-write.ts` 处理预期与生命周期变换。在已有 state.json 的跨进程锁内读取并还原最新状态，核对会话、开始时间、关闭代次、目录设备号、inode、创建时间及 Goal 条件，再由原状态版本检查和原子替换发布。创建可以基于已见过的终态，拒绝期间另建再清空的新终态。已有目标拒绝终态、问题等待和版本不符。元数据竞争重试时保留原始条件。没有用进程内排队代替文件锁。
- 补测先复现重新注册后旧操作借用新代次，以及外部过期继续返回普通完成。锁定操作原代次，带预留的过期继续显式报冲突。真实子进程插在最后一次读与锁内写之间清空目标，另测同 ID 复制目录、关闭重开、无关标题更新及冷读。原生与外部分别测创建、编辑、替换、清空、完成、继续和重复输入。冲突不启动提供方，不发旧的 goal_set，不回滚桌面后写结果。手机命令层复核签名失效及重新读取。
- 原生输入可能先于 Goal 被登记。已登记的冲突按原路径返回零轮 model_error 与刷新提示，重放同一输入不再调用模型。外部未接受时没有成功回执。成功路径按输入身份重放一次结果，变更基准不能借用成功回执。输入收据不能单独证明目标已设置，仍须读 Goal 状态。未修改通用 V2 结果、权限、附件、历史读取或 TG-6/TG-7 协议。

## 自动摘要的实时进度

没有把 `context_compact` 用作开始事件。它继续只表示实际发生的压缩边界。选择已有的 `output_checkpoint`，保留游标语义，增加可选 `autoCompact`，包含 sessionId、轮内 attempt 和 started / completed / failed / cancelled。runId 使用既有事件元数据。普通合并增量的游标通知不变，摘要检查点经原输出链路取得自己的游标。旧消费者仍可仅处理游标。已发布 V2 schema 快照原样通过。

1. 主轮 ContextManager 满足真实摘要条件后、调用模型前才开始。太短、无收益和异常均以失败收口，成功在实际完成边界后收口。初测正常配对、失败、取消和桌面共 4 败。再测发现忽略取消的模型返回前尚无结束提示。现监听真实 AbortSignal，当场关闭一次，迟到成功不补分隔，保留用量记录。手动压缩和子代理不安装该观察者。
2. 桌面只从实时主轮的 session_started 建立归属，核对会话、runId 和单调递增的尝试号。已结束的尝试不能被旧开始重开，旧结束不会关闭下一次。终态、错误、恢复不完整及受影响的 worker 退出清理进度。补测复现了异常退出后下一条发送借用旧提示，已修。切会话只换当前显示。App 给 ChatView 的自动标志只用于状态行，排队、撤回、停止和手动命令仍按原控制器处理。
3. 合成提供方经真实自动阈值触发多次摘要，逐次核对事件、分隔与模型调用。首轮排三条撤中间一条，注入与冷读只留下按序两条。另测控制器切换、旧轮、错误会话、子代理、重复事件和退出。真实 Engine 输出接桌面进度函数，模型调用内看到进度，所有进度事件有游标。新建 Main 快照经真实 IPC 分页恢复只显示成功分隔。含未配对开始的历史也不会恢复成活动状态。冷开页面不从历史推断尚在运行的摘要，须等下一次有归属的实时信号。

## 本次验证方式

- 树根预置 node_modules 是指向原 checkout 的链接，未解除、改写或用于构建。以候选的受控文件在本树忽略目录 `artifacts/verify` 生成独立副本与文件索引，同步每次修改，单独冻结安装。使用 Bun 1.4.5 与 Node 26.13.1。首装缺少 6 份缓存，外部解析被拒，补齐本机对应版本的缓存副本后安装 946 包。复跑检查 972 项无变更，锁与原件逐字节相同。
- 仓外 `/private/tmp/g2o0r5ag6.XXXXXXXX` 下为本次临时 HOME、TMPDIR、独立缓存、PATH 替身、受限启动器与分次日志。启动器清空继承环境，仅放行本地回环和 Unix socket，限制可启动路径，拒绝真实 CLI、登录 shell 探测、系统钥匙串和用户配置。Bun 测试继续通过仓内 guarded runner 创建每组独立状态，并要求完整报告。未使用真实账号、模型、用户应用或真实设备。
- 以下是隔离启动器内的命令。第 5、19 分片的 SHELL 指向专用本地无解释器替身。5 只识别固定退出和存活请求，19 只识别固定存活和由测试选定端口的 127.0.0.1 监听模板。没有把传入文本交给 shell 执行。第 6 分片三次通过都没有改计划，定向命令只作诊断或额外回归。

```sh
bun install --frozen-lockfile --ignore-scripts --backend clonefile
bun run build
run_guarded() { node scripts/run-bun-test-shard.mjs --timeout 30000 "$@"; }
run_guarded packages/desktop/src/main/{activity-history-worker,focus/focus-organize,output-journal-recovery,mobile-remote/external-runtime-commands}.test.ts \
  packages/desktop/src/renderer/{streamRunOwnership.test.ts,AppCompactSession.test.tsx} \
  packages/core/src/protocol/chat-session-model.test.ts
node scripts/run-isolated-node-smoke.mjs --test packages/desktop/scripts/external-queue-process-guard.test.mjs
run_guarded --test-name-pattern 'isolates native choices' packages/core/src/engine/engine.workspace-profile-session.test.ts
run_guarded packages/core/src/{protocol/chat-session-model,session/session-manager.goal-controls}.test.ts \
  packages/desktop/src/main/mobile-remote/external-runtime-commands.test.ts
run_guarded --test-name-pattern 'external mobile Goal|reserved external replacement' packages/desktop/src/main/external-runtime-service.test.ts
run_guarded packages/coding/src/external-runtimes/{claude-code/background-tasks,claude-code/runtime,session-factory}.test.ts
run_guarded tests/session-v2-read.test.ts
run_guarded packages/core/src/engine/engine.auto-compaction-goal.test.ts \
  packages/desktop/src/renderer/AppCompactSession.test.tsx packages/desktop/src/main/output-journal-recovery.test.ts \
  packages/desktop/src/renderer/streamRunOwnership.test.ts
bun run test --list
for n in 5 6 19 26 28 32 35 98
do
  bun run test --shard "$n"
done
bun run typecheck
bun run typecheck:tests
bun run lint
bun run lint:engine-bypass
bun run lint:test-shards
bun run lint:workflow-test-paths
run_guarded tests/architecture-budgets.test.ts
bun run --cwd packages/desktop build:main
bun run --cwd packages/desktop build:preload
bun run --cwd packages/desktop build:renderer
git diff --check
```

### 分次结果

定向回归与分片交叉，不相加。守卫 Node 1 过。M3 的原生、存储与手机命令 73 过，外部服务新增组 7 过，合成外部运行时 69 过。V2 真实 Host、认证连接及 schema 21 过，含重开登记库和跨设备拒绝。桌面控制器与日志 16 过。

- 5 首次 245 过 2 败。除模块边界外，拒绝型 shell 替身对有限后台任务返回 126。改用脚本替身曾出现等待超时，再用不解释命令文本的编译替身，原文件 6 项通过。没有修改 Bash、Shell 产品或对应测试。
- 19 首次 290 过 3 败，拒绝型替身未保留等待所需进程，也没有回环监听。为该组提供两种受限行为并允许现有的本地端口归属检查，整组 293 过。
- 28 首次 321 过 1 败，面板进程无法取得所需的本机启动身份。对隔离策略补充 sysctl、ioreg 后整组 322 过。此后增加真实自动摘要与 IPC 的对接测试。
- 98 首次 415 过 1 败。大日志用例已输出 13,534 帧的读页统计，总耗时 51.156 秒，超过原 30 秒。同期有其他隔离测试在读写。未根据同时发生推断根因，保留预算与断言，安排单独重跑完整分片。

第 5 分片完整复跑 247 过。第 98 分片无其他测试组并跑时完整复跑 416 过，原性能用例 23.181 秒，保留前次超时记录。未改日志存储代码。

### 各分片最后一次完整执行

每个分片只取最后一次完整结果，合计 3,533 过、0 跳过、0 败、24,939 断言。第 32 分片之后追加的命令层竞态另在 73 项定向组中验证，未改该分片的历史结果。第 26 分片使用已编译的 Goal 改动。最后的取消与 worker 退出补测经重新构建，再跑 28、35 与自动压缩、控制器、日志和 O03 四文件定向组，定向组 146 过。

| 分片 | 文件 | 通过 | 断言 | 耗时 |
| --- | --- | --- | --- | --- |
| 5 | 48 | 247 | 2,318 | 484.95s |
| 6 | 48 | 337 | 1,801 | 98.63s |
| 19 | 48 | 293 | 1,218 | 31.91s |
| 26 | 48 | 858 | 6,363 | 186.52s |
| 28 | 48 | 323 | 2,061 | 38.40s |
| 32 | 26 | 432 | 4,965 | 51.64s |
| 35 | 48 | 627 | 3,402 | 58.32s |
| 98 | 48 | 416 | 2,811 | 62.05s |

- 根 typecheck 含 11 个依赖构建和 12 个工作区类型检查。typecheck:tests 与桌面 Main、preload、renderer 构建均通过。renderer 仍有依赖注释和大块产物警告。全包 ESLint 0 错误、82 条既有警告，本树自行改动的代码与脚本最终定向 ESLint 无输出。
- 架构 6 过、31 断言。engine.ts 4,979/5,000 行，session-manager.ts 2,487/2,500，external-runtime-lifecycle.ts 2,491/2,500。engine-bypass 通过，扫描 2,966 个测试文件、单进程最多 57 个，239 个工作流路径通过。原始两输入与共同基线到交付点均查 git diff --check。
- 本地 `artifacts/goal-integration/results.json` 索引分次结果和日志哈希。同目录保留本批主要日志，不跟踪入库。分片初次失败条目与最终验收分开。测试输入与候选中变动的 packages、tests 文件逐字节核对 176 个。两个指定 SHA 均为交付提交祖先。共享 CI、锁文件、协议快照、历史报告和预置依赖目标未改。

## 手机清单的证据范围

沿用[手机 UI](post-014-mobile-ui-audit.md)、[Host](post-014-mobile-host-audit.md)、[B03a](post-014-mobile-session-p0.md)、[B03b](post-014-mobile-goals-state.md) 的既有证据。下表的“成”均指源码与对应隔离验收。B03 的历史截图、模拟设备和回环模型结果没有重算为本轮真机实测。

| ID | 当前 | 验收点与余项 |
| --- | --- | --- |
| M1 | 成 | 两个查看者可观察被占用的受管线程。检查不接管、不唤醒模型，释放后显式接续。不能证明任意外部进程已释放。 |
| M2 | 成 | 三图字节、顺序和输入身份。拒收释放旧票，失联核实后手动重试，回执重放不重复执行。 |
| M3 | 成 | 本文的版本条件落盘，加原有签名、传输与冷读。仅开放给声明并验证了所需能力的原生和托管外部会话。 |
| M4、M5 | 未 | 历史图片、工作区文件预览和行号定位留 B03c，本次不取其在途提交。 |
| M6 | 成 | 同一授权目录下用实时证明区分运行态，按运行、执行者和调用 ID 配对并行步骤。未知状态与证据不足时不推断。 |
| U1 | 成 | 已授权原生目录的显式斜杠选择、版本失效、独立 /loop 与普通输入分离。 |
| U2 | 成 | 原生与可写房间按能力给出风险提示，提权经 Host 确认，撤权和重连复核。 |
| U3 | 成 | 单次模型及强度在队首重新核验，保存会话模型，用户后来选择优先。独立房间保留房间级能力。 |
| U4 | 成 | 新建页的电脑、项目、执行位置与失败后重选。 |
| U5 | 成 | 聊天和 Mimi 共用锚定加号菜单，小可视区末项可达，关菜单保留草稿。 |
| U6 | 成 | 分页和推送交错时按序展示中途与最终回答，过滤内部行。无原始事故授权记录，不追认当时丢失位置。 |
| U7 | 成 | 纯历史缺口不再弹旧提示，诊断、错误与恢复屏障仍在。 |
| U8 | 成 | 头像保留进度、Focus、晨报和主动展开的最近活动，区分房间审批。 |
| U9 | 成 | 设置页冷读占位和热刷新保留内容，按具体标题和容器核对位置。 |
| N21 HO-10 | 成 | 已登记 V2 输出的断点续读、切换与页面冷开。未验证原生进程被杀后未决输入与未发照片恢复。 |
| N98 MO-6 | 成 | 未进入房间的重连快照按房间和审批 ID 隔离。错误详情、过期和桌面先答不产生第二次决定。 |
| N120 OT-2 | 成 | 原输入的权威记录决定已收、确实缺失或未知。允许手动重发，不自动重送。 |

MO-1 与 O07 保留部，O19 转候选验收。仍须核对 MO-1 其余差量、MO-4/5/7 与 J1。真机前后台、审批、相册、真实账号与中继、外部模型、安装包、完整 Electron、发布 CI 和最终候选 UI 没有在本批验收。仅使用当前独立会话，未切换模型或委派。环境没有提供可独立查证的精确模型子型号。
