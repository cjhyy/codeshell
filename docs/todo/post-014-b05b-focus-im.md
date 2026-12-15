# B05b · 桌面 Mimi 复审、IM 与 Focus

2026-12-15 · 接 [B05a](post-014-b05a-mimi.md) 与[分批台账](post-014-batch-audit.md#b05b-后)。本树源码复验通过，仍待集成和最终候选验收。F1、真实微信、实际驱动、物理屏幕及发布门禁保持开放。

## 起点和复审方法

- 读取 AGENTS.md、CODESHELL.md，确认新树干净、分支名未占用。在本树 fetch 后 `origin/main` 为 `e30110322546a847055ce9be9bcdabc0c1114126`，与指定主线一致。由此建 `codex/desktop/post014-focus-im-2m3jz5al`，仅快进到 `7eb8eaed567e21d3cbf4c7df2a29d794b0be07b4`。主线与 `0bf4954d65d5d70616eb24515c59a217492a00fd` 左右差 0/94。根包仍为 `0.13.0-rc.1`。
- 先求 `git merge-base 57ac61ccf 7eb8eaed5`，得 `57ac61ccf7b43eb447807fddf124aa823170e4aa`。仅按 `git diff 57ac61ccf...7eb8eaed5` 复核 B05a 的 14 文件、+553/−42。3 个文档核对统计与门禁，5 个生产文件和 6 个测试文件按下表跟到调用方。另读依赖入口以辨别已有实现。B02 的 J3–J7 未当作本次重做的变更，O20/J1 的持续阻塞及接管来源仍交 B07 / HO-11。
- 以下 PASS 只覆盖当前代码、合成记录、进程或组件夹具。核对原提交使用 Git 祖先关系、现调用路径和测试。没有依据 PR 标题、包号或历次通过数推断当前候选通过。

## B05a 独立复核

**O03 初审未过，补修后 PASS。** B05a 已处理 Goal 中途回答、Stop 后而终态前的迟到原生请求、撤回占位后只到终稿等情形。新反例为 Stop 后先到 `turn_complete`，再到同一 run 的下一步请求、增量和两次相同终稿，有无重发 B 各测一次。另测终态夹在草稿和迟到增量之间。单文件 19 过、2 败。此前 `previous.completed` 让回放绕过封口，且结束事件清空步骤位置。`e3e9cb61c` 在 renderer/types.ts 保留已停步骤位置，终态后仅有明确 runId 的同轮回放沿用封口。终稿在 Stop 前只出现一次，保持完成态，B 的活动指针不变。无范围的旧事件仍可开始新轮。单文件 21 过，含日志恢复、思考、工具和重发的 7 文件 257 过。

| 复核项 | 本树结果和可重复观察 | 仍需的候选证据 |
| --- | --- | --- |
| IN-3 | PASS。驱动锁与构建校验对应原厂通用包，动作由 companion 编排。目标输入等待绘制有 180 ms 上限。分片 41、50、69–71、103 覆盖动作、超时和构建约束 | O29，真实驱动、连选、打字、Space |
| MI-4 | PASS。pet-manager-turn-scheduler 先登记用户等待，后到汇报让位。pet-closure-inbox 仅在相同路由和唯一指向下领取，拒绝、取消和重启按回执结算。分片 1、33、52 与重放组 | O11/O28，双完成和微信连发、单次送达 |
| MI-5 | PASS。只认已提交、同会话和输入的注入，忽略子代理、过期及就绪前的注入。控制回包丢失或撤回期间已消费时等原轮结算，不重投。没有消费证据才按原 ID 重排。调度两层断言加本地 stdio worker 1 过 | 合入后核对候选精确消费。B06 的其他重启和队列场景独立保留 |
| MI-6 | PASS。两套独立 Provider 同时挂载 PetChatHost 与 PetDesktopWindow，排队、重复合并、重载和重叠快照后各一条，首轮结束前即可见。分片 41 | RL-5/7，候选实体双窗 |
| MI-7 | PASS。pet-immediate-controls 和 pet-immediate-turn 在签发与执行时复查任务、会话、尝试、原输入、版本或 runId。运行未绑定时不提供修正，已绑定走 expectedRunId，换轮拒绝。排队按版本改撤，外部按代次追加或取消，显式目标仅查看和受限取消。回执不明不二次启动。分片 1、26、33、52 | O11/O28，实际权限和切换、微信单条确认 |
| MI-8 | PASS。companion host 的主进程取样补渲染悬停迟报，分片 70、71 验指针与穿透交接 | O04/O29，卡顿和跨屏 |
| MI-9 | PASS。气泡输入焦点让出置顶并暂停 moveTop，关闭或失焦后恢复。分片 33、70 | O04/O29，真输入与全屏 |
| MI-10 | PASS。重要性分流、两倍估时按任务和尝试去重、企业域名传递及绑定规则行均有入口。分片 33、34、75，另测规则与心跳 | G1–G7，真实绑定和更换 Host |
| MI-11 | PASS。外部经理权限与工作会话分开。Notices 等工具依角色开放，RequestMimiDelivery 复核绑定、收件方与附件，本地拒绝零次、允许一次。分片 1、26、75 与通知组 | D18、O11/O28，真授权、撤权及平台送达 |
| MI-12 | PASS。角色预设、编辑与 voiceContext 相连。纯文本保留代码和链接，重试续发已确认段之后的内容。typing 在准入后才启动，续期、上限和结束撤销有覆盖。分片 41、44、45、78 | D7，角色设置和微信长轮、断线、图片、输入状态 |
| MI-14 | PASS。已绑定归档以 Core archivedAt 为准。等待写盘、别名、迟到导入、墓碑、旧窗口补丁、重开和冲突，7 文件 51 过，分片 29、76、84 | RL-5/7，双窗归档、恢复与中断重启 |
| O04 / R05 | PASS，保持验。移动指桌面角色移动形态。有无目录行都优先待处理请求，更新的任务摘要不再覆盖，同会话一项，解决后还原。组件展开与点击回到指定会话、requestId 和 routeGeneration。分片 35、41、70–72、103 和组件定向组 | 与 O29 同验带待批切换、物理热拔插、全屏停止、焦点和截图保护 |

11 个 N 主键维持源码完成，O03 为旧表已修项，O04 为旧表待验。没有因本次复核重复扣数。详见 [B05a 原控制矩阵与历史问题](post-014-b05a-mimi.md)。

## OT-1 · D16

[路线 D16 与 OT-1](roadmap-0.12.0-20261203.md)同时保有原问题和 #582 的历史回执。`e1b99e155` 是已抓取主线的祖先。本次重新核对 packages/chat 的实现、当前回归和本地包。新增 `2f38ead24` 锁定默认值和归档恢复。未发现需再改生产路径的残差。

| 条件 | 证据与结论 |
| --- | --- |
| 有限重试和死信 | delivery-queue 默认第 12 次失败归档。UnroutableDeliveryError 首败归档。两组新用例均校验次数、原消息、已缓存附件字节、重开和同 ID 不重投。另测持久化失败、同目标顺序与去重。保留有上限，至多 256 项、元数据 8 MiB、附件 512 MiB，存在淘汰及无法保留附件的标记 |
| 钉钉 | dingtalk 的机器人回调先 await dispatchSafely。SDK 替身测拒收时无 SUCCESS，重试受理后一次确认。只证明接收，不推断下游实际送达 |
| 媒体下载 | 复跑现有 media.test.ts，含解析结果与连接、重定向、跨来源凭据、大小和本地自托管 HTTP 夹具。未访问真实平台，未把 #582 的历史跨运行时数据算作本次结果 |
| 独立 CLI | 源清单和本次 bun pm pack 的 tar 清单均无 bin 或独立 CLI 导出。包内 85 项，无 dist/cli，库和适配器入口仍在。未发布包 |

三个测试文件共 44 过、0 败，分片 45 通过。OT-2、手机队列与真实 IM 验收按原门禁接续。

## FE-1 / O31 · 先核决定

[旧设计](task-center-focus-design.md)和 #650（`3e0048e2f`）只用于查沿革。对照 12 月 8 日的 mimi-follow-threads、12 月 9 日 Focus 交接及子目录、12 月 10 日路线 X11、X19、DK-12 和附录 A.1，再查 #804（`19584242d`）、#805（`7ad15e69b`）及候选。以上三个 PR 对应提交均能从本次主线追溯。只读补充稿不复制入库。

| 确认范围 | 入口与验法 |
| --- | --- |
| 整理只有 Focus 一套 | focus-ipc、focus-wiring、focus-organize、focus-log-state 和 FocusPane 接按事与日报。程序决定读哪些增量、构造引用、校验结果和写日志。无工具问答写记录。重名命中、无效引用、固定或排除、并入、移动、删除、结束与重开用合成日志复核。分片 31、41、76 |
| 日报、周报、笔记、来源 | 按天读取、复制及失败重试。周报手动选择本周或上周，无记录不提问，并发加入已有请求，重写显示最新行。FocusDetail 的用户编辑带版本，冲突显示新值。Mimi 仅有 list/get/day/week 读取，不能写私人笔记。记录按来源打开会话，已知丢失或缺目录的原生行禁跳。分片 31、33、41、76 |
| 后台边界与预算 | 手动或用户开启每日自动，默认关、22:30。空增量不调模型，运行中加入已有任务，跨实例以租约保护。每次最多 3 批，每批最多 20 段、7 天，每批最多补问一次，即至多 6 个问题。沿用双 API 候选时至多 12 次尝试，同模型跳过。固定模型或外部链不跨渠道回退。日志满暂停定时整理，保留手动入口。无自动周报、微信推送或第二套整理 |
| 决策边界 | 旧活动页 Focus、按事项用量和旧模型摘要已取消，验收清单不建界面。D48 的外部来源删除后可点、删除后回带、已删名称、旧导入超限和手动加入的自动化会话口径保持现状，未作新产品决定 |

## DK-12 · 红测、补修与复验

最早一组 5 文件 127 过、12 败，涉及扫描撤回、可见性在途变化、冷读、两条漏答及七条设置错误断言。旧测试沿用了错误的提示或游标预期时，先按已定要求改断言，再验证原实现失败。下表各组有交集。

| 项目 | 起点已有与复现 | 修复、实测和边界 |
| --- | --- | --- |
| F4 历史线程 | 原 client 记住失败后永久拒绝请求。模拟 error、exit 和启动失败有 3 败，连同 F5 目录组为 7 过、4 败。主动终止本测试自己的真实 Node 线程，2 过、1 败 | `5a91ee673` 先摘除旧线程，拒绝在途操作，下一次消费才重建，首读前恢复最近已接收的项目根。旧代消息、错误与退出均忽略，关闭不再重建或悬挂。写入可能已提交，故不自动重放。Focus、最近会话和活动共用新线程，模拟 9 过，真实线程 3 过。`5d9624c63` 仅收窄所需的事件接口，消除夹具对完整 Worker 返回类型的依赖 |
| F5 超时和撤回 | Supervisor 已有 120 秒超时、主动撤回和 Host 的授权失效机制。目录与 history 读未接取消，已撤回的真实线程用例 2 过、1 败 | `04159a753` 将 signal 传到目录翻页，在前后检查。共享 permit 传到线程，在读取入口、逐文件、发现及返回前检查。停止整次扫描，撤销不伪装成单来源失败。计时器替身执行真实超时回调和主动 abort，各只撤自己一次。目录、摘要及 Host 组 44 过，超时与预算组 33 过，真实线程 3 过。协作取消会等待已开始的单页或同步系统调用返回，不结束其他用户的线程 |
| F6 项目与排队 | 候选已有 `d3ad3a142` 等保护（本次主线尚无该提交），首份列表前最近会话返回等待，目录和摘要不读外部记录。校正了误导性测试说明。增删和多根上报不全，7 过、1 败。另复现在途关闭后仍能返回旧内容 | `741882a84` 监听本地存储与 Host 注册表提交，重读主根和其他根，退出退订。列表失败不发假空表，删除最后一个项目才报空。外部活动快照按端口接收次序更新，不排在历史写入队列后，保留写入和清退屏障。摘要返回前重查范围，变化则丢弃本次结果。5 文件 108 过，Node 3 过 |
| F7 补问与游标 | 漏答时旧实现把标题占位当作已整理，后一天还可越过缺口。新测旧记录、补问仍漏和跨批重试失败 | `d5c4d23d0` 只推进每个会话连续获答的前缀，未答保留旧行或标题，积压数保留缺口，同会话后续留给下次，其他会话可前进。重开日志、重复、保存失败及丢回执均有覆盖。4 文件 151 过。自审另见同批后一天记录虽暂缓却覆盖旧日报，40 过、1 败。`2b904b662` 同时暂缓涉及该记录的日报，重试后再推进，3 文件 127 过 |
| F7 冷读积压 | `d28611ecf` 的已读提示仅在内存，重启后 200 个新近仅更新记账信息的空闲文件可挡住更早有效内容。两种外部格式 41 过、2 败 | `a6c55bc53` 分页补足有效名额，按来源最多 200 个产生新段的会话，按消息时间推进。250 个 Claude 夹具中越过 200 个已处理会话找到余下 50 个，另越过 201 个 Codex 空闲会话找到旧记录，含重试组 86 过。独立探测上限 5,200，超过时标记截断。保留时间精度余量、尾读与分页边界，不能保证单次读完整个无界历史 |
| F9 设置 | 缺模型、选择已失效和读设置失败应分开。普通合并读取会忽略损坏层，另用临时目录内不完整 JSON 复现 19 过、1 败 | `5f1c94566` 严格校验用户层，再按原规则取有效设置。每个问题复用设置快照，失败不重试到其他模型。定时配置也严格读取，手动、定时、周报及中英文提示区分 settings-unreadable。文件不改、零模型启动、读失败不缓存，5 文件 76 过 |

## 复验记录

原树的 node_modules 指向别树，未复用或改写。在本树忽略的 artifacts 内从基点归档复制源码，建立独立索引，按本树差量同步，分片发现所需的受控文件与基点一致。Bun 1.4.5、Node 26.13.1。独立克隆本地缓存，冻结锁、忽略安装脚本、clonefile，安装 946 个依赖。私有 HOME、平台配置和仓外真实 TMPDIR，空环境、模拟钥匙串、Electron 替身，不启动桌面应用。除指定 Git fetch 外未访问外部服务。只用临时数据、本地回环、替身和本测试的子进程。

以下为在构建后的独立副本中执行的复验入口。先完成生成声明的构建，再执行读取 dist 的命令。单元文件均经 guarded runner，Node 线程另走隔离脚本。

```bash
bun install --frozen-lockfile --ignore-scripts --backend clonefile
bun run build
bun run typecheck
bun run typecheck:workspaces
bun run lint
bun run lint:engine-bypass
bun run lint:test-shards
bun run test --list
for shard in 1 3 25 26 27 29 31 33 34 35 41 44 45 49 50 52 69 70 71 72 75 76 78 81 84 103
do
  bun run test --shard "$shard" || exit 1
done
d=packages/desktop/src
m=$d/main
p=$m/pet
f=$m/focus
r=$d/renderer
h=$d/host/composition
function guarded_suite { node scripts/run-bun-test-shard.mjs --timeout 30000 "$@"; }
guarded_suite $r/streamRunOwnership.test.ts $m/output-journal-recovery.test.ts $r/{types,types.turn-diff,transcriptsReducer,streamCoalescer}.test.ts $m/external-runtime-state.test.ts
guarded_suite $p/{pet-dispatch-service,session-turn-scheduler,pet-dispatch-worker-lifecycle,pet-immediate-turn,pet-execution-targets}.test.ts $r/{streamRunOwnership,pet/petWidgetActivity}.test.ts $r/pet/PetChatHost.interaction.test.tsx tests/architecture-budgets.test.ts
guarded_suite $m/session-catalog-{ipc,store,old-reader-snapshot}.test.ts $p/{pet-session-archive,pet-auto-archive}.test.ts $r/archiveAllSessions.test.ts $h/session-files.test.ts
guarded_suite $p/{pet-notice-rule-list,pet-proactive-heartbeat,pet-notice-router,pet-notice-external-stream,pet-mimi-notice-tools,pet-closure-inbox}.test.ts $m/external-runtime-mimi-tools.test.ts packages/chat/src/{message-format,mimi-wechat-replay,wechat-typing}.test.ts
guarded_suite tests/mimi-{chat,bound-session,restart-transcript}-replay.test.ts
guarded_suite packages/chat/src/{delivery-queue,dingtalk,media}.test.ts
guarded_suite $m/activity-history-worker.test.ts $m/desktop-host/{main,business-calls}.test.ts $p/external-session-visibility.test.ts $h/{focus-digests,focus-native-sessions,mimi-recent-sessions,mimi-projection}.test.ts $f/focus-{organize,organize-prompt,wiring,week,organize-settings}.test.ts $h/focus-log*.test.ts $p/pet-proactive.test.ts $r/pet/focus/focusText.test.ts tests/architecture-budgets.test.ts
guarded_suite $m/panel-app-protocol.test.ts $m/updater-lifecycle.test.ts
node scripts/run-isolated-node-smoke.mjs --test packages/desktop/scripts/mimi-worker-steer.test.mjs
node scripts/run-isolated-node-smoke.mjs --test packages/desktop/scripts/activity-history-worker.test.mjs
(cd packages/chat && bun pm pack --ignore-scripts --destination "$TMPDIR")
```

- 定向 Bun 各组按上方顺序为 257、223、51、168、24、44、372、2 过，零败。最后一次 DK-12 合跑由 17 文件 371 过扩至含 business-calls 的 18 文件 372 过。Node 本地 stdio 1 过、真实 history 线程 3 过。各轮相互重叠，不累计进分片。
- 26 个真实 CI 分片在本地跑，逐片取最后结果，报告 9,114 项，9,041 过、0 败、73 跳过。44 片的 72 项为需专门进程的 Panel 与 updater 夹具，另跑隔离入口 2 过。81 片的 1 项需 Windows ACL。未据此宣称远端 CI 或 Windows 通过。
- 前置问题单列。最初使用回环占位源未命中缓存，改用独立缓存原键后安装成功。声明就绪前 O03 首跑缺 session-v2 模块，0 过、1 加载错误，构建后才计红绿。41 在 F9 提示未齐时 470 过、2 败，补齐后 472 过。额外系统沙箱限制了本地进程检查，27、70、103 分别为 408/1、324/1、78/10（过/败），保留隔离 HOME 和 guarded runner，解除额外进程限制后均过。76 两次 586/16，临时目录别名不符合命令夹具的真实路径约束，改用同一目录的物理路径并恢复额外沙箱后 602 过。没有修改守卫、CI 或夹具授权条件。

| 分片 | 通过数，按列出的分片顺序 |
| --- | --- |
| 1、3、25、26、27、29 | 160、8、375、850、409、543 |
| 31、33、34、35、41、44 | 329、646、297、522、472、212 |
| 45、49、50、52、69、70、71、72 | 363、508、513、453、5、325、65、7 |
| 75、76、78、81、84、103 | 953、602、69、254、13、88 |

- 最终根 typecheck、工作区检查、构建、架构预算 6 项、engine-bypass 和 test-shards 通过。分片清单覆盖 2,962 文件，最大进程 57/60。ESLint 本批 30 个代码和测试文件零诊断，整仓 0 错误、82 警告。
- 另用 TypeScript API 读取包配置，显式纳入 11 个变更测试文件及 bun-types，与起点源码逐行核对。chat 0 条，desktop 起点 22 条，最终 17 条，均能匹配旧行。余项在 desktop-host/main 的旧控制消息和只读数组、external-session-visibility 的 Map 推断、pet-proactive 的异步联合类型、streamRunOwnership 的旧工具结果。默认配置排除这些测试，未改旁支旧夹具。Prettier 整组检查仍报 4 文件，delivery-queue.test、activity-history-worker-client、activity-history-worker、desktop-host/utility 的格式差异均在基点已存在，按格式化前后差异逐行核对无新增，其余 26 文件通过。
- 在任务树核对 `git diff --check 57ac61ccf...7eb8eaed5`、`git diff --check 7eb8eaed5` 和 `git diff --cached --check`。10 个代码与测试提交共 30 文件、+788/−141，另有本交接、根清单与分批台账。未改锁、依赖清单、CI 或其他工作树。

## 接续与去向

1. **集成**。先核对起点 `7eb8eaed5`，按本树提交次序接续至交接提交，避免遗漏 O03、F7 的自审补修和 F4 接口收窄。B05a 的 11 项只扣一次。N119、N124 移入源码历史后，按 N 加独立 O20 为 79 组跟进、64 组未核。O31 仍为验。参见[快照](post-014-batch-audit.md#b05b-后)。
2. **RL-5 / RL-7**。在最终包核对按事与日报、来源跳转、两窗编辑冲突及保存失败、冷启补整理、无增量零调用、手动周报。F1 由用户在有真实外部运行时的候选亲验整理、周报和 Focus 只读工具。按表合并 O04/O29、O11/O28 及 G1–G7。保留真实权限、微信、物理显示器、更新与截图证据。本轮未装机、未联系外部账号、未运行真实代理或付费模型。
3. **其余反馈**。F2 隐藏问答瘦身归 DK-14。F3 通知隐藏会话清扫另跟通知链。F8 缩小批次、F10–F12 文本与日志卫生和清理、F14 压缩、F15 质量选项为后续优化。F13 测试缺口与 F16 辅助模型单价仍需核实。F17 归 Mimi 维护与 CI。F18、F19 交审批记录与 DK-5，F20 交后台工作，F21 交 CI 稳定性。未将这些项、D48 或其他在途分支算作已完成。
