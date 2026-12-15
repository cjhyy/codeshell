# B06b · Goal 输入持久化与冷启动控制

2026-12-15，在 `drive-codex-2p4ljo5j` 的 `codex/core/post014-goal-durability-2p4ljo5j` 上复核。以下设计和实测分别记账。源码验收不代替正式候选、真实设备和外部模型验收。

## G 的独立复审

抓取主线为 `e30110322546a847055ce9be9bcdabc0c1114126`。从此建分支后只快进至 `82355a1a4d99598cbb22328a8d755d57e8470829`。祖先 `0bf4954d65d5d70616eb24515c59a217492a00fd` 比主线多 94 个提交。版本仍是 0.13.0-rc.1，未发布。

收尾复查时共享的 origin/main 已漂移。该引用的本地 reflog 在 2026-12-15 14:20:39（UTC+8）记录变为 `405a25d0fc6442b1bae1f9c1be366d63dfaa685c`。它比最初抓取点前进 57 个提交，仍是 G 的祖先，距 G 114 个提交。本树未推送，未跟随引用重建起点或引入其他输入。前述 94 个提交仍按原始 e30110322 计算。

- `6055d31ba` 经 `acd1e8495` 成为 `d2ebe756e` 第一父侧，第二父是 `a051299a1`。重算合并无手工差量。逐父核对 utility.ts 的 focusDigestOperation 和活动查询第四参。范围只取隔离补修、合并处及 d2ebe756e...82355a1a4 的 33 文件。未重验全部继承项目。
- 进程守卫在装载和调用前复核 Node 路径、脚本字节，业务调用还要本进程及 Main 回执。只执行底层 spawn 被 spy 截获的 Node 测试，1 过。旧 Electron 启动风险和无效记录保留。自动摘要从主轮实际摘要条件开始，取消可立即关闭，迟到结果不发成功边界。实时状态按会话、runId、尝试号匹配，冷读不恢复活动提示。含分页 IPC 和实时归属的四文件 146 过。第 6 组每例使用独立真实日志并恢复原位置。
- M3 原生和托管外部均保留最终锁内版本条件、目录及代次约束，外部摘要区分空值、版本和省略，供应商不接收写条件。外部最终竞争和重试 7 过，手机命令 47 过。另在原生已有一轮的会话复现被拒目标出现在冷读和下一次实际请求，结果及持久回执都误报 1 轮。修复 `1bd01c7b2` 沿用待准入记录，保留原输入登记、冲突和精确回执。未准入不借上轮计数或费用。新意图用新身份和新基准，同文只进入模型历史一次。四文件 50 过。原生 V2 收件仍不证明目标已生效。

## TG-6 / O01 设计

沿[现行路线](roadmap-0.12.0-20261203.md#L456)核对[11 月实测](goal-control-fixes-20261111.md#2026-11-11-cc-后本地整改)和 [12 月准入设计](../superpowers/plans/2026-12-06-synthetic-input-admission.md)。G 已含 `99ac4c19d`。真实 gate 原 8 例通过。一次编辑留下两个独立尝试，第二次才有准入和 journal 输入。暂停留一条尝试，没有准入、输入帧和模型调用。继续审查预览、实时回显、终态、崩溃与模型上下文。

### 状态与提交边界

1. 领取通知或显式入队 → 在会话锁内按 runId 登记本次尝试。输入事件 ID 等于物理 runId。clientMessageId 只负责防重和查原结果。没有可证实的投递 ID 时不跨轮推测同一性。原始 JSONL 始终追加，旧无标志记录保留原义。
2. 待准入 → 启动钩子、Goal 权威版本和 Stop 检查。原始输入仅本次准备可见，不能先发会话摘要、用户回显、正式输入帧，也不能成为后继模型消息或首条标题依据。未通过时保存本轮终态和可用回执，通知按原领取规则恢复。
3. 待准入 → 交给执行循环。以指向前序待准入事件的 run_input_admitted 为提交记录。持久会话在发布输入前同步该记录，journal 以相同 runId 写一帧，再放行显式回显。这里的消费是本地接纳进入对话，不能证明远端模型已执行。后续模型失败保留已接纳历史，通知是否被实际接收仍由原投递证据判断。
4. 同目标被编辑 → 原 promise 和领取权仅允许一次重排，重新读取 Goal 和上下文，生成新 runId。保持原队首检查、取消代次、显式继续优先和单次预算。带 clientMessageId 的终态不作为新尝试，显式新意图须新身份。

| 故障或兼容情况 | 恢复判据 |
| --- | --- |
| 连续编辑、暂停、等用户、删除、替换、Stop | 最多两次尝试，未交给循环时零可消费输入。保留 hold 或取消原因。有效异步回答照旧进入自己的运行 |
| 崩溃在准入前，或提交写入失败 | 没有可读标记时冷读、真实 resumeForRun 缓存、上下文选段都排除尝试。已登记且缺终态的同 ID 返回 replay_incomplete，不自行重放 |
| 标记已写，日志写入失败或进程被杀 | transcript 为消费依据。journal 缺页不能推断成功，不补造终态或发起新请求。捕获的写错按既有 outputRecoveryIncomplete 隔离。不同文件之间没有原子事务 |
| 普通同文两次、两次合法注入、旧记录、分叉 | 每条按自己的 ID 和标记独立投影。复制时重映射引用。普通用户、独立禁用 Goal 的运行保持原行为 |

设计提交只确定边界。下一提交先做失败断言，再修生产路径并复验真实文件、冷加载和调用次数。不改通用缓存或失效规则。

### TG-6 源码复验

`ca82a3832`。新 gate 先跑 7 例 3 败。删除沿用 ID 和版本但变成 terminal，最后一次 onSteerReady 暂停仍能进入循环，首条被 hold 的输入已经发回显并进预览。现于 updateSessionRunState 同一写锁内重核准备版本、终态、Stop 和运行所有权，追加并同步准入，随后才发布 journal 和显式回显。标题也排除未准入事件。未更改 SessionManager、缓存实现或通知重排次数。Engine 从 4979 行变为 4977 行。

八文件 125 过、691 断言。检查原 gate、连续编辑、替换、清除、暂停、Stop、显式抢占、通知恢复、异步回答、写标记失败、正常同文和合法重复注入。隔离子进程在准入前以 71、在本地提供方入口以 72 退出。父进程读取实际文件并验证同 ID 不重放，另检查稳定窗口后的真实缓存命中和后继提供方请求。第 6 组 337 过，架构 6 过，Core 编译通过。

## TG-7 / O02 设计

对照[冷启动设计](../superpowers/plans/2026-12-06-cold-goal-control-admission.md)和 G 已含的 `9b629ad17`。先跑真实 handleClientEvent → AgentBridge → WorkerBridgeCore → AgentServer → SessionManager 链路，替换进程传输与供应商。原 16 例通过。缓冲 stdin 超过手机实际 10 秒，放行后仍暂停、版本 1、调用 0 次。另发明确新请求才进入版本 2 和一次调用。因此旧超时后写入在 G 已不能复现。以下覆盖剩余竞态。

1. 待处理。以当前桥、单次随机票、内部请求 ID、方法、会话、首次发送所选 Worker 代次、完整参数摘要绑定一项操作。摘要含版本和操作值，按实际 JSON 顺序计算。桌面请求外层 ID 仅关联回复。手机预算仍 10 秒，工作台沿用 20 秒。冷盘写沿用同一认领，恢复必须有 Worker。
2. 接受。Worker 对收到的参数独立计算摘要，按私有通道认领。Host 在同一同步执行段核对票、代次、摘要、授权，授权回调之后再次检查票仍在、未使用、墙钟和单调钟均未到期，再一次性置为已接受。此时承诺允许执行，不提前报告写成。之前的超时、撤权、换代或同会话无条件 Stop 撤销待恢复票。带旧轮条件的 Stop 不撤销新意图。
3. 执行。Worker 认领往返也归入启动取消范围。返回后仍需期限内、未取消且连接可用，才同步进入原 handler。写入点由现行版本 CAS 决定。修改与删除必须有完整目标版本，clear 若给出版本也必须执行条件检查。已接受且进入同步保存的操作可能跨过截止点，不能回溯宣称没执行。冷启动后的排队和失败回滚仍按最新版本与原取消屏障处理。
4. 结果。已接受后等待超时只提示待核对，仅读回 Goal，不自动再次发写请求。按内部请求去重，重复帧和回包不能抢先发布错误或启动第二轮。用户显式新意图另行关联，旧基准由 CAS 拦截。

| 失败或兼容路径 | 处理和恢复 |
| --- | --- |
| 过期、认领前撤权、错误会话、参数或代次、旧票重连 | 不能获得认领。Host 重建时无旧票。释放等待后重新读取 |
| 认领回包滞留、Stop、关闭 | Worker 不派发过期或取消的启动。已开始的运行沿用正常 Stop，不将已接受改判为未接受 |
| 写前竞争、保存阻塞、写后丢包 | 最终 CAS 失败保留竞争者。保存已开始可完成，丢包显示未确认。刷新以磁盘或活动会话为准 |
| 旧客户端与能力不匹配 | 保留传统直连 API 与无版本旧 clear、活动轮 extend 的语义。私有 envelope 无摘要认领能力时关闭写入口，不降级重发。无版本新意图没有跨重启幂等承诺 |

此处仅为设计。验收要求是实际分发、最后写入、刷新与模型调用都可观察。

### TG-7 源码复验

`897db5169`。改动限 Goal 专用准入、AgentServer、AgentBridge、原生工作台入口、冷盘分发及其独立测试。手机通用分发、终端与客户端不改。

- 先跑 `red7`，两项均败。缓冲帧的版本 8 被改成当前的 1，旧 Worker 竟开始恢复。独立认领还错误地接受了授权回调中关闭、回调中到期、旧协议无摘要、摘要不同、冷盘版本被改写这五种请求。Host 重建和单票只用一次原已生效。
- Host 给第一份发送的请求绑定 SHA-256。Worker 按收到的参数重新计算并在私有认领中回传，摘要不是客户端签名。Host 在授权回调返回后再次检查所有权、当前代次和双时钟。无条件 Stop 从两个入口撤销未接受的恢复票。Worker 用原有 trackRunStart 跨过认领往返，同一 AgentServer 在截止前按 token 和内部请求 ID 忽略重复帧，避免第二个错误回包抢先结束等待。窗口上限 1024，满时拒绝新控制，不驱逐仍有效的记录。原 Host 并发票上限仍为 128。
- 最终 `agent-bridge-offline-goal.mjs` 两条独立子进程路径均走真实手机分发，保留各自原 20 秒测试上限。原路径在 10 秒未获接受后断言未执行，再交付过期帧，重读暂停和版本 1，显式新请求才启动一次。新增路径逐个核对更新内容、版本、缺摘要、撤权、两入口 Stop、重建 AgentServer 与 Manager 并换代、认领返回途中 Stop、认领回包已过期。均保留版本 1 和零调用。旧轮定向 Stop 不影响新请求。带版本 clear 在无 Worker 和有 Worker 两路均不能删除不匹配目标。
- 保存前由独立写者改到版本 2，旧请求 CAS 失败。新请求在期限内被接受，保存回调中把隔离子进程墙钟推进 11 秒，真实写盘后立即恢复。丢弃写入成功回包，重复交付同一 stdin 帧。手机等待真实 10 秒后只显示待核对。两次迟到回包无新增响应，手动一次 goal.get 读到版本 3、未暂停，本地提供方恰好调用一次。第 60 组另测 Web hook 的失联、重连、快照失败、旧主机和迟到结果。
- 认领是在 Host 将 accepted 置为 true 的瞬间。版本条件是该项请求的一部分，最终生效仍由保存时的 CAS 判定。等待预算从原生授权后建立内部传输票算起，不包含用户设备到 Host 的链路或之前的目录授权耗时。原客户端 requestId 只负责外层回包。对于再次独立到达 Host 的更新、删除，新建的请求仍须通过版本条件。旧无版本 clear 和 extend 没有跨新请求的持久去重能力。未引入新的自动重发机制。

### 两条路径的补充故障验证

`b9c980f7c` 在准入标记成功后让输入 journal 写入抛错。实际状态为 outputRecoveryIncomplete，冷读 journal 报 incomplete，transcript 只有一个已接纳输入，回执为 model_error，重查同一 clientMessageId 不再调用模型。定向 1 过、9 断言。这一边界的恢复不能靠重试原输入补日志。

### 补查直接读 JSONL 的入口

`7a5c642d9`。在复核冷读时沿会话详情、桌面折叠和外部运行时接续又找到两处缺口。此前的 Engine gate 与缓存命中只证明核心模型路径。下列补修沿用同一标记，未改通用会话恢复缓存或其失效机制。

- `redCold` 在同一真实文件追加普通用户、准入成功、未准入注入和条件冲突四条同文记录。会话详情与桌面各多两个 ID，手机历史多一个空气泡和一个被拒输入，两种预览都读到被拒内容。修复后再追加合法标记，只有它引用的输入变为可见，前缀字节未变。另验提前、截断和无关标记。八文件 160 过。
- `redHandoff` 在外部运行时接续文本中看到两份 SYSTEM NOTE。现经与会话详情相同的投影后，接纳的一份与普通同文均保留，被拒目标不传入下一上下文。四文件 65 过。未向外部运行时发送请求。
- 完整集合按顺序检查每个 ID。预览从文件尾逆序读，必须先遇到匹配的提交记录。桌面累计尾页只索引本页后续标记，保持原读取上限。原始审计事件仍可查，未修改原文件、推断旧身份或用文本匹配。

## 环境和命令

在本树忽略目录 `artifacts` 下以 G 的 git archive 建独立验证副本并初始化本地索引。依赖从独立缓存副本冻结安装，复制本树增量并逐文件 cmp。没有沿用工作树的 node_modules 链接，没有修改共享依赖、锁文件和 CI。Bun 1.4.5，Node 26.13.1。验证子进程经本树 `artifacts/run` 清空继承环境，固定 HOME、TMPDIR、XDG、Bun 缓存，在 macOS sandbox-exec 内限制文件、可执行路径和网络。仅回环与本地 socket 可达，独立子进程还在导入 Core 前装网络守卫。git 使用独立索引和目录上界。

SHELL 指向本树 C 替身，SHA-256 为 `0b417f3731dad6dd646ba7a776f8b0faee15612b222df7420f9ec9d245a20cc5`。它只识别固定退出、存活、release-shell 等待与回环监听模板，不解释命令文本。外部代理程序和钥匙串入口不可执行，替身路径指向 false。未启动登录 shell、旧外部验收脚本、实际代理 CLI、用户应用、真实模型或账号。没有另派代理或切换模型。环境未提供可独立核验的精确模型子型号。

以下命令从保留的本树根执行。可信副本在 `artifacts/verify`。分次命令、退出码、原始输出见 `artifacts/logs/{index,exit,各运行名}`，本地留存，不入库。红例在对应修复前跑，最终源码上相同用例应通过。重负载各组顺序运行。命令按目的归类，各分片按最后一次运行列出。

```bash
git merge-base --is-ancestor 6055d31ba 82355a1a4
git merge-base --is-ancestor a051299a1 82355a1a4
git show --remerge-diff d2ebe756e
git diff --name-only d2ebe756e...82355a1a4
git rev-list --count e30110322..0bf4954d6
git reflog show -3 --date=iso-strict refs/remotes/origin/main
git rev-list --left-right --count 82355a1a4...405a25d0f
artifacts/run bun install --frozen-lockfile --ignore-scripts --backend clonefile
cmp bun.lock artifacts/verify/bun.lock
artifacts/sync
artifacts/run bun run build
artifacts/run node scripts/run-isolated-node-smoke.mjs --test packages/desktop/scripts/external-queue-process-guard.test.mjs
artifacts/run bun run --cwd packages/core build
run_guarded() {
  artifacts/run node scripts/run-bun-test-shard.mjs --timeout 30000 "$@"
}
run_guarded tests/engine-goal-startup-controls.test.ts
run_guarded packages/desktop/src/main/agent-bridge.nochild.test.ts
run_guarded packages/core/src/engine/engine.auto-compaction-goal.test.ts \
  packages/desktop/src/renderer/{AppCompactSession.test.tsx,streamRunOwnership.test.ts} \
  packages/desktop/src/main/output-journal-recovery.test.ts
run_guarded -t 'external mobile Goal|reserved external replacement' packages/desktop/src/main/external-runtime-service.test.ts
run_guarded packages/desktop/src/main/mobile-remote/external-runtime-commands.test.ts
run_guarded -t 'failed conditional' packages/core/src/protocol/chat-session-model.test.ts
run_guarded packages/core/src/{protocol/chat-session-model,session/session-manager.goal-controls,engine/run-finalize,engine/run-session-open}.test.ts
run_guarded -t 'real startup admission|held first injection' tests/engine-goal-startup-controls.test.ts
run_guarded tests/engine-goal-startup-controls.test.ts \
  packages/core/src/protocol/{chat-session-model,chat-session-goal-resume}.test.ts \
  packages/core/src/engine/{run-goal,run-finalize,run-stream}.test.ts \
  packages/core/src/protocol/server.askuser-async.test.ts tests/transcript.test.ts
run_guarded -t 'Goal acceptance rechecks|Goal admission races' packages/desktop/src/main/agent-bridge.nochild.test.ts
run_guarded -t 'journal failure after admission' tests/engine-goal-startup-controls.test.ts
run_guarded -t 'cold Goal history and both previews' packages/desktop/src/main/transcript-reader.test.ts
run_guarded -t 'runtime change forwards only Goal' packages/desktop/src/main/external-runtime-handoff.test.ts
run_guarded packages/desktop/src/main/transcript-reader.test.ts packages/core/src/session/transcript.test.ts \
  packages/server/src/{disk-session-list,hub/indexed-session-list,hub/session-management,mobile-remote/mobile-client-event-validator}.test.ts \
  packages/core/src/protocol/server.query-session.test.ts tests/transcript.test.ts
run_guarded packages/desktop/src/main/{skill-inventory.integration,external-runtime-handoff,transcript-reader,transcript-reader.turn-diff}.test.ts
artifacts/run bun run test --list
for n in 6 19 20 25 5 51 98 32 60 30 26
do
  artifacts/run bun run test --shard "$n"
done
run_guarded tests/architecture-budgets.test.ts
artifacts/run bun run lint:engine-bypass
artifacts/run bun run lint:test-shards
artifacts/run bun run lint:workflow-test-paths
artifacts/run bun run typecheck
artifacts/run bun run typecheck:tests
artifacts/run bun run --cwd packages/desktop build:main
artifacts/run bun run lint
artifacts/run bunx eslint $(git diff --name-only 82355a1a4 -- packages tests | grep '\.ts$')
git diff --name-only 82355a1a4 -- packages tests | while read -r file
do
  cmp "$file" "artifacts/verify/$file" || exit 1
done
git diff --check 82355a1a4
```

## 失败记录和证据限度

- 首轮隔离中，受限的父目录同步、磁盘卷查询、FIFO 创建和临时 Git 工作区发现影响了用例。核验路径后只放开所需祖先目录本身、系统卷查询和 mkfifo，临时 Git 设置向上查找边界。子进程卷 ID 与父进程不一致曾造成 cursor_invalid，改为传入父进程实际验证的卷 ID。首轮同文测试没有解除自设暂停，补上明确清除后再测合法注入。冷 Worker 测试最初缺少真实磁盘 clear 回调，接回同一 SessionManager。
- 第 51 组首次 364 过、8 败，探针找不到隔离的 bunx，原断言取不到 stdout。使用已核验 Bun 的 bunx 入口后 372 过，加入 journal 写错回归后 373 过。第 30 组首次 476 过、1 败，临时项目的绑定解析沿目录向上找到了本工作树的 .git 文件。在隔离进程中用真实 resolvePanelAppBindingProjectPath 比较，屏蔽外层 .git 的存在性探测后，解析从外层工作树回到临时项目本身。定向原用例通过。完整第 30 组复验 477 过。未改 Panel、插件、Git 发现代码或相应测试。第 26 组回环 TLS 使用固定的 OpenSSL 3.6.2 生成临时测试证书。
- 第 98 组沿用原 30 秒。G 上次的 51.156 秒超时与 23.181 秒独占通过只能说明耗时不同。本次首次 413 过，除 FIFO 外还有 40.741 秒大日志和 35.281 秒保留策略超时。复跑 415 过，大日志 60.614 秒仍超时。单测诊断 `run_guarded --preload ./diagnose.ts -t 'token-heavy' packages/core/src/session/output-journal-performance.test.ts` 实测总计 60.818 秒，其中 442 次 openSync 合计 58.183 秒，最慢 886 毫秒，432 次 fsyncSync 合计 47.84 毫秒。此观测只定位该次阻塞操作，未证明索引、其他进程或底层文件系统是根因。将隔离 TMPDIR 置于本树 local.noindex 后，两次完整分片各 416 过，该例 29.652 秒、27.481 秒。末次标准与密集分页各读回 13,534 帧，摘要一致，分别 296.5 和 200.1 毫秒。未改大日志用例、实现、预算和分组。仍有超时风险。

## 本地门禁结果

按实际脚本每个分片取最后一次，均为 guarded runner 完整报告，零失败、零跳过。合计 487 个文件、4,965 例、31,042 次断言。阶段性验证按改动顺序执行，未将各阶段定向用例再次计入。第 5、6、19、20、25、51 组覆盖相应实现提交。冷读补修分阶段验证 98、32、60、30、26 以及上面的八文件和四文件。并未对每个中间提交重复整套分片。

| 分片 | 文件 | 通过 | 断言 | 耗时（秒） |
| --- | --- | --- | --- | --- |
| 5 | 48 | 247 | 2318 | 141.80 |
| 6 | 48 | 337 | 1801 | 117.92 |
| 19 | 48 | 294 | 1230 | 22.14 |
| 20 | 33 | 242 | 948 | 8.17 |
| 25 | 48 | 379 | 1620 | 40.40 |
| 26 | 48 | 859 | 6366 | 133.91 |
| 30 | 47 | 477 | 1820 | 34.71 |
| 32 | 26 | 432 | 4971 | 75.67 |
| 51 | 48 | 373 | 1773 | 68.44 |
| 60 | 45 | 909 | 5524 | 36.68 |
| 98 | 48 | 416 | 2671 | 80.64 |

- 根构建、12 个工作区类型检查、typecheck:tests 和桌面 Main 构建通过。全包 ESLint 0 错误、82 条警告，改动的 TypeScript 文件定向 ESLint 无输出。
- 架构 6 过、31 断言。Engine 调用边界通过。分片覆盖 2,966 个测试文件，最大进程 57 个。239 条工作流测试路径均存在。
- `python3 artifacts/report.py` 检查祖先与增量范围、台账历史与算术、相关链接、锁文件、25 个源码与测试文件和独立副本的字节、各完整分片结果及 `git diff --check 82355a1a4`。本树 `artifacts/verified.json` 留存文件及日志哈希。此本地证据索引没有随产品发布。

## 后续组合与验收

本地源码与隔离测试覆盖 TG-6 和 TG-7。保留 G 的 71 组跟进、56 组未核为上一期快照。本批减两组后分别为 69 和 54。O01/O02 与 N65/N66 同指，M3 维持原状态。未带入其他在途成果。组合时按以下位置复查。

- B09a 若修改恢复失效，在 `SessionManager.resumeForRun → TranscriptRunCache.read → Transcript.toMessagesWithIndex` 核对刚落盘的标记和稳定窗口命中。用 `tests/engine-goal-startup-controls.test.ts` 的两个进程退出用例和 `transcript-reader.test.ts` 的真实尾页用例复验。没有在本批实现通用缓存失效，也没有该处待接的第二套数据源。
- B04 组合后，从现有 `handle-client-event.ts` 的原生 Goal 分支及 `injectAndAwaitResult` 进入 `AgentBridge.prepareInboundLine`，保留授权回调、私有 envelope 和原请求关联。工作台另一入口在 `desktop-host/main-renderer-ingress.ts`。无条件 Stop 须在两个入口都到达 revokePendingGoalResume，再经 Core 的 cancelRunStarts 处理等待中的认领。不要把 scoped Stop 扩成整会话撤销。未改手机通用分发、终端或 apps/mobile。
- 跨分支合并 `engine.ts` 时保留 prepare 阶段捕获的 preparedGoal 和进入循环前的 commitRunInput。run-goal.ts 负责锁内条件，run-stream.ts 负责输出和回显，run-finalize.ts 负责失败计量。ChatSession 保持原有一次有界重排。组合后再看 Engine 5000 行上限，当前剩 23 行。
- RL-5、RL-7 在同一正式候选、真实桌面 Worker 和真机复核。特别覆盖系统挂起与重连、跨版本 Worker、真实任务中暂停编辑和 Stop、异常退出后的重载、保存成功但回包丢失后只读核对。完整 Electron、实际移动设备、真实外部提供方、签名安装、远端 CI 及发布均不在本批证据内。
