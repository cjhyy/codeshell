# B05a 桌面 Mimi 与 B02 独立复核

## 变更前的判断依据

MI-5 沿用 [PLAN §6a](mimi-main-session-20261203/PLAN.md) 的单轮登记和原输入身份。Host 通过专用端口接收 worker 控制答复，同时通过投影接收注入事件，二者独立到达。Core 的 turn-loop 先追加用户输入，再发 steer_injected。若已看到本次实际提交对应的注入，即使控制答复丢失也不应另跑一轮。尚在等就绪时的旧事件、其他会话或子代理事件不能作为证据。若没有确证，仍按既有路径撤回或用稳定 ID 重排。这里不改变持久队列、恢复协议或手机入口，跨进程失去两路证据的情况仍需 TG-6/7。

O04/R05 按[单入口设计 §5](mimi-single-entry-movement-plan.md)检查桌面移动形态。待决请求的状态来自 Host 投影。任务更新时间、是否读过完成提醒或目录有无该行都不能代替请求的解决事件。两种形态保持一会话一项，待决时优先显示可导航的请求，解决后恢复任务摘要。徽标沿用现有工作列表和授权跳转。

MI-7 按[即时派活设计](mimi-main-session-20261203/immediate-launch-design.md)的原生运行中一行，修正须核对具体 run。任务已有 startedAt、尚未收到 session_started 时，Host 可以按启动输入识别任务，但此时 Worker 的 matchesActiveTurn 只核对消息，不能区分同一输入的两次运行。无队列版本也无 runId 时暂不提供修正。保留按输入追加和取消、按排队版本改撤。重新读到账本和投影一致的 run 后再允许精确修正。

## 基线与判定范围

2026-12-15。分支 `codex/desktop/post014-mimi-2lheg78w`。按 AGENTS.md 与 CODESHELL.md 核对独占树、分支与工作区后，`git fetch origin main` 仍为 `e30110322546a847055ce9be9bcdabc0c1114126`，无漂移。从该点新建分支，`git merge --ff-only 57ac61ccf7b43eb447807fddf124aa823170e4aa` 接 B02。集成 `0bf4954d65d5d70616eb24515c59a217492a00fd` 左右差 0/94，根版本 0.13.0-rc.1。0.14 是本地集成称呼。复核至 `58ce94842`，未推送、合入、安装或发布。

本批按[总台账](post-014-batch-audit.md)的原始 ID 记账。PASS 限下列源码与本地受控测试。无真实账号、真实权限、用户数据、在线模型、真实微信或打包应用证据。独立核查未计入同时开发的手机、Shell、交付和 Diff。OT-1、FE-1/O31 保留给 B05b，FE-14 保留给 B12。

## B02 独立复核

`git merge-base 4b7b8e95f 57ac61ccf` 得到 `4b7b8e95fd237ab7cb917781c776d52f0149a712`。逐文件检查 `git diff 4b7b8e95f...57ac61ccf` 的 28 个文件，含 [B02 记录](post-014-b02-logs.md)和总台账 2 份、J3 的 Core 5 个、J5 的 Desktop 12 个、J6/J7 各 2 个、J4 的 3 个、O03 的 2 个。另查生产调用、现存断言与反例。独立结论为 **O03 原版未过，补修后 PASS。J3–J7 PASS**。

| ID | 生产行为和独立验证 |
| --- | --- |
| O03 | B02 能把迟到工具封口并将工具结果、文字、思考放在 Stop 前。另测同轮 Goal 回答后 Stop，下一步原生 `stream_request_start`、思考、增量和带 ID 的 `assistant_message` 才到，分别有无重发 B，再测撤回占位后的仅终稿。原 15 例通过，新增 3 例失败，出现重开流、重复或终稿在 Stop 后。`72d863806` 在 renderer/types.ts 只给已停轮记住步骤身份，复用 applyAssistantMessage，缺行在停标前补齐，不碰别轮同 ID 和 B 的指针。含旧日志重放和分段工具的 7 文件 254 过。 |
| J3 | logging/logger.ts 的 setter 归还原覆盖值，动态默认与显式固定目录分开。换目录要重新创建。三组测试在 finally 恢复原值，用另一个合成目录探测下一组是否串写，正序、反序各 7 过。 |
| J4 | turnEndEvents.ts 只折叠卡片。useHostSubscriptions.ts 只在实时主轮提交新卡时记一次数量和增删统计，不列路径。实时、重复序号、重连回放与冷折叠 4 文件 133 过。 |
| J5 | desktop-shutdown.ts 在保存和账号收尾后、销毁 Host 前等两个定时器所有者。保存取消时服务保持运行，重复退出共享同一过程，停止失败只重试失败方。host-task-inbox-service.ts 撤订阅，等待全量或 readOne 与磁盘观察，失败也要等另一侧并报告，撤回后不提交。mimi-scheduler-client.ts 解绑电源，合并重连和启动，排空在途请求。Host mimi-rule-scheduler.ts 和 pet-rule-schedule.ts 等已领取任务结算、拒绝迟到唤醒。临时规则表、消息端口、挂起读取、失败与再入等 9 文件 115 过。终止进程和原生退出选择留 O06。 |
| J6 | updater.ts 只在首次越过更高的 10% 档时记进度。1,031 次广播保留，进度日志 11 条。完成后忽略迟到进度，重试重新计档，旧下载 Promise 拒绝不能覆盖新下载。模拟 updater 5 文件 18 过，真实更新留 RL-6。 |
| J7 | window-state-store.ts 以 wx 独占创建，从句柄取身份。只在失败时对照文件类型、设备、inode 与创建时间，忙时重试前重查。碰撞、提交后重占、部分写入、替换、子进程硬中断与后续写 13 过。无法确认归属或硬中断可留存，路径检查和删除仍分两次系统调用。未推断现场 tmp 来源，也未清理用户文件。 |

J1 额外核对父写接管、目录替换、状态租约、子输出与当前损坏屏障，8 文件 117 过。历史接管者和持续无法恢复的原因没有证据，O20/J1 仍为「部」。B07 / HO-11 仍需脱敏的首次失败、接管代次、目录身份、尾游标与首次重开结果。J2 未在这 28 个文件内重新开发，不变更原结论。

## 生产入口与覆盖对照

先从 `packages/desktop/src/main/index.ts` 跟到 `main/shell/mimi-runtime.ts` 的部署和 `mimi-dispatch-adapters.ts`。NativeMimiDispatch 经 `main/desktop-host/mimi-dispatch-client.ts` 适配 Worker 回调和就绪标识。`main/desktop-host/utility.ts` 实际装配 `host/composition/{mimi-dispatch,mimi-chat,mimi-tasks,mimi-rule-scheduler}.ts`。HostedMimiDispatch 创建 PetDispatchService。桌面输入先写入用户行，finishTurn 持久化后广播。startWorkSession 经 startDelegation 交给 HostedMimiTasks 的 PetLongTaskCoordinator。外部控制从 runtimeControl 取得。规则唤醒和退出经过 J5 的同一调度器。未发现本组需要新共享接口，未据此关闭 HO-4/6 或其他 Host 迁移项。

以[路线 §5.1 和 §7.2](roadmap-0.12.0-20261203.md)、[主会话 PLAN](mimi-main-session-20261203/PLAN.md)及 D1/D6/D7/D18 定义范围。下列历史均用 `git merge-base --is-ancestor` 查到已在抓取的 main 和 B02。另核 `2113c1c6a` 的执行目标变更只在本地集成一侧。表内分片号见下文。历史验收只作对照。

| 主键与历史 | 现行实现、反例与结论 | 剩余验收归属 |
| --- | --- | --- |
| IN-3 · 78b647453 | **源码通过**。D1 的 resources/cua-driver.lock.json 固定原厂 0.66.0 通用包和许可证摘要。build-computer-use-driver.ts 校验，动画由 companion-choreographer 驱动。cua-activity-proxy 的目标输入等绘制确认最多 180 ms，[边界文档](../mimi-cua-companion.md)已同步。分片 41、50、69–71、103 验证动作、超时与构建约束。无须再合动画或加补丁。 | O29 / RL-7 真实驱动、批量选择、真人打字与切换 Space。候选 CI 仍需正式流程。 |
| MI-4 · 8785099b8 | **源码通过**。按[搭车设计](mimi-main-session-20261203/closure-notice-design.md)，pet-manager-turn-scheduler 先登记 waitingChats，独立汇报与用户共用槽位。已开始的汇报跑完，后续汇报让给等候用户。pet-closure-inbox 只领取同账号、对话、发送方且有明确指向的单份结果，歧义、跨路由及外部经理独立汇报。按 claim、决定、路由回执结算，取消撤权释放。分片 1、33、52 覆盖两条用户消息、重启、已确认不重发及失败。 | O11/O28 连发与两次任务完成交错的实机延时、微信单送达。 |
| MI-5 · c2ddfc419 | **补修通过**。worker-steer-readiness、Core protocol/server.ts、chat-session.ts 与 engine/turn-loop.ts 按会话、请求和首条消息等就绪。没有旧轮询。原来控制回复丢失后已有注入仍会重跑，未就绪时旧事件也能误标已合并，112 过 2 败。`e801b73d4` 只收已提交的匹配注入，过滤其他会话、子代理和不匹配的带范围输入。回包丢失或畸形时等原轮结束复核，撤回异常也检查注入，未消费按原 ID 重排。115 过，另有真实 stdio worker 接本地 Mock 1 过。分片 1、7、19、20、33、34、52 覆盖取消、启动失败、worker 退出与外部排队。 | 注册和精确消费的本地目标完成。跨重启丢失两路证据的恢复协议仍归 B06 的 TG-6/7。 |
| MI-6 · c2ddfc419、b81566774、b15accb6f | **现行展示通过**。mimi-chat-log、shared/mimi-chat、PetStateProvider 和 mimiChatView 以消息 ID 与修订归并。`37858ddad`、`20946569e` 将两个独立 Provider 和 PetChatHost、PetDesktopWindow 同时挂载。排队、重复合并、重载快照和重叠旧行后，每个表面各一条，合并无需等结束。分片 41，展示层没复现重复，无需另建订阅。 | RL-5/7 候选实体双窗，再看未结束时和重载后。 |
| MI-7 · 8785099b8 | **补修通过**。pet-immediate-turn 先记操作，再发往协调器。原生 callId 和外部操作票据按来源与经理轮次复用，冲突拒绝，未获确证不再起任务。分片 1、26、33、52 覆盖登记、交接不明、目标接收、记回执四处退出重放，第二项、旧记录、附件撤权与代次变化。原生尚未绑定 run 却提供修正，5 过 1 败。`3bd2c8a89` 让签发与执行前重读共用相同约束。7 文件 136 过，控制范围见下。 | O11/O28 微信派活单条确认，RL-7 实际权限与切换后重试。 |
| MI-8 · 04b72b0f6 | **源码通过**。main/computer-use/mimi-companion-host.ts 在主进程约每 100 ms 取光标，补渲染悬停迟报。分片 70、71 检查穿透、指针交接与停靠恢复。 | O04/O29 指针手动用例 14–17、渲染卡顿与跨屏。 |
| MI-9 · 04b72b0f6 | **源码通过**。pet-bubble-surface、输入闸门与 companion host 以输入焦点让出置顶并暂停 moveTop，失焦恢复。分片 33、70 覆盖打字、关闭、恢复及输入交接。 | O04/O29 真机输入、全屏与 Space。 |
| MI-10 · 5ac04683d | **四项源码通过**。pet-notice-router/policy 对 important 单独判断，否只记、未知入摘要，保留紧急与用户定时例外。pet-proactive-heartbeat 按任务和尝试去重超过两倍估时的提醒。pet-notice-settings 的 openHosts 经 mimi-owner-decisions 进入动作链接判断。mimi-runtime 读取 routes.all，pet-notice-rule-list 投影绑定行。分片 33、34、75 含退绑、过期及原聊天结果。 | RL-7 的 G1–G7，含真实绑定、企业域名与更换 Host。 |
| MI-11 · 36a31487e | **源码通过**。external-runtime-mimi-tools、tool-profile、tool-context 与 pet-mimi-notice-tools/reads 区分外部经理读 Notices、派工、触发器、设置和外部工作会话工具。工作会话 RequestMimiDelivery 保持 ask，复核活跃绑定、收件人与附件。pet-notice-external-stream 用本地工具宿主验证拒绝零次、允许一次。分片 1、26、75。受理回执不能证明实际送达。 | O11/O28、G1–G7 真实授权、拒绝、撤权与微信送达。 |
| MI-12 · 1ed9f11cc、21c7045c0、0d6d58708 | **D7 三项源码通过**。ConversationSection/PersonaFields 的跟随外观、固定角色和编辑值由 Host voiceContext 解析。chat 的 message-format 和通知续发保留代码、链接与已确认段。mimi-gateway-typing 在获准入场后通知 wechat-typing，仅面向有效接收方，每 5 秒续期，至多 120 秒，结束撤销。分片 41、44、45、78 和模拟微信重放覆盖。未扩为分条策略、响应档位或快速前台。 | O11/O28 微信显示、输入状态、长轮、断线与图片，RL-5 角色设置。 |
| MI-14 · 011fa8e85 | **源码通过**。[已有设计](mimi-main-session-20261203/session-archive-state.md)明确已绑定用 Core archivedAt。shell/mimi-archive 与任务入口经 Host session-files 等待输出、写盘。session-catalog 经存储 worker 按批对齐别名和迟到导入。未绑定草稿保留本地值，缺失或损坏不猜，墓碑与旧窗口补丁不反转已提交状态。临时文件重开、跨项目与双写冲突 7 文件 51 过，另跑分片 29、76、84。 | RL-5/7 候选双窗归档、恢复和重启复看。 |

### MI-7 控制矩阵与 0.14 复核

| 观察到的状态 | 授权和实际效果 |
| --- | --- |
| 原生排队 | 有排队版本时可按原输入排后续消息，按版本修改或撤回未执行项。执行前重查，换版即过期，保留其他任务和附件。 |
| 原生运行 | 原任务、会话、首次尝试和启动输入均需匹配。未获 runId 不宣告修正，有 runId 才交给带 expectedRunId 的 steer。结果是已排入修正，消费仍看后续事件。已捕获的运行变更即过期。 |
| 等待用户决定 | 可追加、取消，审批或问答仍走原授权入口。已结束或尝试改变后不能用旧凭据继续操作。 |
| 外部运行 | `external-runtime-lifecycle.ts` 按 runtimeEpoch 和 runId 复核，支持追加、取消，不宣告修正。只停止原运行，保留已接受的下一条输入。 |
| 明确指定 executionTarget | `pet-immediate-turn.ts` 签发、执行前均限查看和符合条件的取消。新目标追加与改写缺少同等的目标授权检查，不沿用普通原生权限。失效配置、能力缺失、切换连接和旧占位无静默替代。 |

从原生运行切到外部配置时，外部输入在原轮后排队。显式原生在默认外部配置下仍走原生。外部失败不转发给原生，迟到停止不影响后继。对应 pet-dispatch-external-runtime、pet-execution-targets、external-runtime-service 及重启回放。B02 J5 的启动、重连、停止与已领取规则结算单独验，不用轮次排队结果推断退出已完成。

### O04 / R05

**本地补修通过，主状态由未改验。** `9bd3bca56` 和 `7f4afccf0` 已有切换、显示器和移动形态工作徽标。这里的移动指桌面角色随指针移动。PetDesktopWindow 的 bubble 变体统计 needs-action，经 preload 的 pet:bubble-attention 和 mimi-bubble-host 的发送者检查到 companion host。MimiCompanionWindow / CompanionBubbles 以待处理会话和未读完成合计显示，点开工作列表再到指定请求。

`petWidgetActivity.ts` 原先会让更晚的任务摘要盖过待决项。目录行在与不在分别失败，17 过 2 败。`1eacbd0a3` 在两条路径优先保留未解决请求及 routeGeneration，一会话一项，不允许按完成提醒消掉，解决后恢复任务摘要。覆盖运行、等待、完成和取消，5 文件 116 过。`58ce94842` 再经真实 React 组件和替身 API 验证无目录行时的徽标和点击。仅将活动计算换回 B02，29 过 1 败，错误值为运行 1、待处理 0。现行版本 30 过，运行 0、待处理 1，展开后点击返回正确会话、请求和代次。分片 70–72、103 还覆盖互斥、隐藏恢复、导航与模拟显示器变更。物理热拔插、全屏 ⌘⇧Esc、输入焦点、切换时带待批和截图保护并 O29 / RL-7。

## 隔离与复验

Bun 1.4.5 和 Node 26.13.1。原树预置 node_modules 为共享链接。保留原状，在本树忽略目录 `artifacts/b05a-2lheg78w` 用受控文件清单建立独立源码副本和本地索引，按 `git diff --name-only -z 57ac61ccf` 校验同步分支源码。索引只为分片发现文件，不是附加工作树。所有构建、检查和测试在该副本运行。通过 `env -i`、仓外临时 HOME、TMPDIR、XDG 目录、独立 Bun 缓存和受控 PATH 启动。用冻结锁安装，禁安装脚本，副本内 Electron 的可执行路径指向不可启动应用的占位程序，测试使用 Electron Mock。未复用其他 checkout 的 dist。未改锁文件、CI 或共享依赖。

以下命令归并列出。测试均在上述隔离环境执行。每次 guarded_suite 是一个独立受保护进程，结果按列出顺序计，各组与分片有重叠。

```sh
bun install --frozen-lockfile --ignore-scripts
bun run build
bun run test --list
export CODESHELL_E2E_MOCK_KEYCHAIN=1
for part in 1 3 5 7 16 19 20 26 27 29 30 32 33 34 35 36 41 44 45 49 50 52 69 70 71 72 75 76 77 78 81 84 103; do
  bun run test --shard "$part"
done

d=packages/desktop/src
m=$d/main
p=$m/pet
r=$d/renderer
h=$d/host/composition
c=packages/core/src
function guarded_suite { node scripts/run-bun-test-shard.mjs --timeout 30000 "$@"; }
guarded_suite $r/streamRunOwnership.test.ts $m/output-journal-recovery.test.ts $r/{types,types.turn-diff,transcriptsReducer,streamCoalescer}.test.ts $m/external-runtime-state.test.ts
guarded_suite $c/logging/logger-{rotation,home}.test.ts $c/engine/engine-sid-isolation.test.ts
guarded_suite $c/engine/engine-sid-isolation.test.ts $c/logging/logger-{home,rotation}.test.ts
guarded_suite $r/app/useHostSubscriptions.test.tsx $r/automation/foldTranscript.test.ts $r/{transcriptHydration,transcripts}.test.ts
guarded_suite $m/desktop-shutdown.test.ts $m/task-inbox/task-projection-storage.test.ts $p/pet-rule-schedule.test.ts $h/mimi-rule-scheduler.test.ts $p/pet-follow-up-rules.test.ts $m/task-inbox/{task-inbox-actions,task-inbox-projector,task-inbox-sources}.test.ts tests/architecture-budgets.test.ts
guarded_suite $m/updater-{lifecycle,feed,signature,no-manifest,package-config}.test.ts $m/window-state-store.test.ts
guarded_suite $c/engine/{engine.output-journal,run-stream,engine.background-output}.test.ts $c/session/output-journal{,-contention,-persistent-identity,-state-lease,-legacy-base}.test.ts
guarded_suite $p/{pet-dispatch-service,session-turn-scheduler,pet-dispatch-worker-lifecycle}.test.ts
guarded_suite tests/mimi-{chat,bound-session,restart-transcript}-replay.test.ts
guarded_suite $p/pet-{dispatch-attachments,dispatch-inputs,dispatch-replay,dispatch-external-runtime,closure-inbox,immediate-turn,long-task-coordinator,work-delegation-host}.test.ts
guarded_suite $p/{pet-immediate-turn,pet-execution-targets,pet-work-delegation-host,pet-long-task-coordinator,pet-runtime-control-worker}.test.ts tests/mimi-restart-transcript-replay.test.ts tests/architecture-budgets.test.ts
guarded_suite $r/pet/petWidgetActivity.test.ts $r/pet/live2d/MimiCompanionWindow.test.tsx $p/{mimi-bubble-host,pet-bubble-surface,pet-state-aggregator}.test.ts
guarded_suite $m/session-catalog-{ipc,store,old-reader-snapshot}.test.ts $p/{pet-session-archive,pet-auto-archive}.test.ts $r/archiveAllSessions.test.ts $h/session-files.test.ts
guarded_suite $p/{pet-notice-rule-list,pet-proactive-heartbeat,pet-notice-router,pet-notice-external-stream,pet-mimi-notice-tools}.test.ts $m/external-runtime-mimi-tools.test.ts packages/chat/src/{message-format,mimi-wechat-replay,wechat-typing}.test.ts
guarded_suite packages/desktop/scripts/mimi-multidisplay-geometry.test.mjs
node scripts/run-isolated-node-smoke.mjs --test packages/desktop/scripts/mimi-worker-steer.test.mjs
guarded_suite $m/panel-app-protocol.test.ts $m/updater-lifecycle.test.ts
guarded_suite $p/{pet-dispatch-service,session-turn-scheduler,pet-dispatch-worker-lifecycle}.test.ts $p/{pet-immediate-turn,pet-execution-targets}.test.ts $r/{streamRunOwnership,pet/petWidgetActivity}.test.ts $r/pet/PetChatHost.interaction.test.tsx tests/architecture-budgets.test.ts
bun run typecheck
bun run lint
bun run lint:engine-bypass
bun run lint:test-shards
```

- 33 个相关 CI 分片取每片最后一次外层报告，1,094 个文件、11,585 过、0 败、73 跳过。与受控文件逐一比对，含 main/pet 全部 125 个测试文件、三套 Mimi 重放及 100 输入 100 回复。分片 44 默认跳过独立进程专用的 71 个 Panel 和 1 个更新器用例，已用仓库指定的两个外层入口单跑通过。分片 81 另跳过 1 个 Windows ACL 用例，留 Windows。跳过未冲抵，未把内层或重跑重复相加。
- B02 定向依次 254、7、7、133、115、31、117 过。其后 Mimi 依次 115、24、157、136、116、51、161、9 过，stdio worker 1 过。两个隔离入口 2 过，最终受影响集合含预算 9 文件 220 过。以上各次有效绿测均 0 败。多屏几何脚本最初用 Node 加载 bun:test 失败 1 次，改用 guarded Bun 后 9 过，分片 103 同过。
- 独立构建成功。待分片结束再运行 `bun run typecheck` 重建并检查 12 个工作区，全部通过。Desktop 配置排除测试，另用 TypeScript 编译器按同配置检查 6 个测试文件的新增行，诊断 0。
- 改动的 11 个包内文件经 `bun run eslint` 检查为 0 错误、0 警告。全仓 lint 有一次与分片 76 并行时遇到 ENOENT，tests/helpers/host-process-fixture.ts 在扫描后移除了自己的短期 fixture.mjs。串行复跑 0 错误、82 警告。engine-bypass 通过，分片检查覆盖 2,962 个文件，最大 57。变更范围 `bun run prettier --check` 有 2 个旧文件未过。与 57ac61ccf 逐文件比较格式化差异，pet-dispatch-service.test.ts 和 session-turn-scheduler.ts 忽略行号后增删文本逐字相同，未顺手重排历史代码。
- 在分支核对 `git diff --check 4b7b8e95f...57ac61ccf`、`git diff --check 57ac61ccf` 和暂存差异。以上是本地运行，无远端必需检查或发行结论。

## 销账边界

N 的 11 个代码目标均有生产入口和回归。MI-5 的精确注册与消费已由真实子进程及本地模型替身验证。其他 10 项的候选窗口、设备、正式驱动、账号和真实授权按表并回已有门禁，含 MI-6、MI-14 已在旧版本验证的场景。本次新提交仍在隔离分支。O04/R05 由未查转为验收，不另立一组。O11 与 O28 合并实测，保留阶段一、跟进、最近会话、插件、断线、长轮和自动续办。根清单保留候选复看和待合入要求。总数沿用 B02 口径，92 − 11 = 81，未核 76 − 11 = 65。详见[总台账本批增量](post-014-batch-audit.md#b05a-桌面-mimi-与-b02-独立复核--2026-12-15)。
