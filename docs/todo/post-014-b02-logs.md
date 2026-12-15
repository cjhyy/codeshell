# B02 日志与退出核查、B01 独立复核

2026-12-15，隔离分支 `codex/desktop/post014-logs-2kq4d1cq`。对应[总台账](post-014-batch-audit.md)。从已抓取的 `origin/main e30110322` 建分支，仅快进至 `4b7b8e95fd237ab7cb917781c776d52f0149a712`。集成基线 `0bf4954d65d5d70616eb24515c59a217492a00fd` 比该远端多 94 个提交。0.14 是工作称呼，包号仍为 0.13.0-rc.1，未发布。

本地结论为 O03 补修后通过，J1 归属保护和 J2 通过，J3–J7 五项均复现了可修的缺口，修后通过。J1 的历史接管和持续阻塞仍归 B07。没有使用真实用户日志、会话、更新服务、装机或真机，也没有做发布候选验收。

## B01 独立复核

审查差异固定为 `git diff 0bf4954d6...4b7b8e95f`，18 个文件。根据变更检查生产调用和测试，不归因于未观察的历史事件。

| ID | 核实与判定 | 反例或对照 |
| --- | --- | --- |
| O03 | **初审有缺口，04f183880 后 PASS**。Desktop Main 的 `answerRunningGoal → recordGoalReply` 给回答独立操作 ID，外层运行继续。运行信封给后续输出加原请求身份，旧日志只从校验过的帧补回答的 runId。用户锚点随新回答移动，保留累计用量。 | 有无原客户端 ID、无新请求起点的连续文字和思考、工具起止、重复回声、隐藏输入、原轮终态和每页两帧的旧日志 IPC 重放均通过。新增两个反例见下文。 |
| J1 | **本次修复 PASS，历史原因未定**。Engine 用 `createRunOutputJournalPolicy` 固定父写目录身份，失败先检查运行代次，写状态前和锁内再核实目录，成功后才改共享内存。 | 真实 SessionManager 换轮后旧父写拒绝，接手方能重开并追加终态。同 ID 复制替换不改状态及日志，删除不重建。对照为当前所有者的损坏、吞掉写失败的模型回调以及父轮已换但同一目录的子日志截断，均仍能识别并保留恢复屏障。Core 8 文件 117 过。 |
| J2 | **PASS**。预加载 `cancelSessionRun` 只在外部 Host 明确 handled 后返回 undefined，其他走原生 RPC。`useRunController.stop` 对已提交轮等确认，以 bucket、launch、忙碌起点与流状态防迟到覆盖。 | Hook 切走 A 再确认只结束 A，真实终态先到不追加停止，新启动先到不清新忙碌。拒绝、错误包、明确未停和畸形结果均保留运行并允许重试。重复点击合并，打断重发失败保留队列且不强推旧轮，清队列后新输入可继续。启动前撤销不发 RPC。原 8 文件 154 过，加入 J4 测试后 157 过。 |

### O03 可复现顺序

运行 A 输出问题，用户回答，A 继续输出一段文字。工具开始事件分别放在 Stop 之前和 Stop 加立即重发 B 之后，再送达 A 的工具结果和两段迟到文字。原实现按旧 assistant ID 把迟到文字拼回工具前，工具迟到时还会落到停止标记后。新增用例在 B01 上 249 过、2 败。第一次修改只认紧邻停止标记的消息，隐藏注入对照失败，250 过、1 败。

`renderer/types.ts` 现在只在原回答与停止标记之间查找最后一个文字、工具或思考段。分段后新建已结束的行，迟到工具先封口，真实结果仍可更新。隐藏注入不切断文字，B 的指针和活动行不变。加入迟到思考和封口断言后 7 文件 251 过。外部运行时服务另跑 280 过。此反例证实 B01 的边界遗漏，未据此断言所有工具顺序问题都始于 B01。

## B02 逐项证据

### J3 · 共享日志目录，70d471c3d

- 预加载已把日志固定到隔离目录。原有 `logger-rotation`、`logger-home`、`engine-sid-isolation` 三例均绿，但 `setLogsDir(null)` 使后续套件随 CODE_SHELL_HOME 漂移。分别在同进程后续测试切换到另一个合成目录，三例均红。另用同一 logger 先后写两个未创建的目录，第二个无文件。合计 3 过、4 败。
- `logging/logger.ts` 的 setter 返回原始覆盖值，能区分原为 null 的动态默认与显式固定路径。仅 logger-home 在验证动态默认时短暂传 null，三套夹具在 finally 中按原值恢复，HOME、CODE_SHELL_HOME 和 sid 按原状态还原。logger 按实际路径记忆目录初始化，切换路径时重新检查。验证两处落盘内容、动态默认和后续套件仍指向预加载目录，正反顺序各 7 过。未据此断言曾写过真实 HOME。

### J4 · 重放改动文件聚合，786042c2b

- `messages-reducer/turnEndEvents.ts` 原先构造卡片时直接写 `changed_files.renderer.aggregated`，同一段 Edit 冷折叠两次写两条，重连快照重放写一条。实时订阅、冷折叠、重连三路都检查一张有效卡及增删行数。Hook 文件 79 过、2 败。
- 现在 reducer 只生成聚合卡。实时 `useHostSubscriptions` 在主轮终态同步提交后才检查是否新生成卡，保留文件数量和增删总数，不再复制路径列表。重复序号被过滤。实时一条，冷折叠和重连均零条，81 过，扩测 287 过。范围是聚合事件，后台任务收件与归属诊断、Diff 面板和 `turnDiff.ts` 未改。

### J5 · 退出顺序与在途请求，445df0a45、ef14ffad4、8960b54b3

- `shell/task-inbox.ts` 传入 Host command，实际走 `host-task-inbox-service.ts`。Host 的 `TaskRefreshSchedule` 管理刷新计时和 claim。`index.ts` 原来先调收件箱 dispose，但 stop 未等待，仍可能在迟到读取后提交、重试或发快照。原 `shell/shutdown.ts` 先发起 Host dispose，才由 Mimi 停跟进，停止 RPC 也只挂错误回调。实际关停前后顺序有缺口，无法从这些测试确定某次历史退出的唯一原因。
- `desktop-shutdown.ts` 在保存、操作处理及账号收尾之后，Host 销毁之前并行等待两个停止动作。早期保存被取消时两个服务均未停，下一次退出仍可提交。停止阶段保留已成功动作，失败汇总原因并进入现有重试或仍然退出选择。重复退出共用一次流程。没有改动不可逆阶段禁止恢复半关闭服务的边界。
- 收件箱先撤订阅、阻止新调度，等待已发请求及队列，再向 Host 发 stop，不再提交已撤回的观察。Mimi 先解除电源监听，合并启动与重连，等待在途启动和协调请求。Host 的 `mimi-rule-scheduler.ts` 等已领取的处理与规则回写完成。停机后到达的唤醒不再领取，保留给下次启动。失败的停止可以重新请求。
- 原四文件 56 过，首轮补测 56 过、5 败，修后 61 过。用实际 Host 调度器、消息端口和临时规则表暂停已领取的通知，确认 stop 必须等回写。再测重连连发，61 过、1 败，修后 62 过。复审另证实一个读取拒绝时 `Promise.all` 提前返回，磁盘观察迟于 stop。单文件 24 过、1 败，改为等两路都结算并报告关停中的错误后 25 过。此时四文件 63 过，扩测 114 过。
- 最后核对按单条任务刷新时的报错。`readOne` 在关停期间失败，批次已撤回，错误无法进入快照，单文件 25 过、1 败。现在统一收集全量及单条读取错误，撤回时通过原有 `onError` 报告，多条时合并，避免重新提交。修后单文件 26 过，四文件 64 过，扩测 115 过。没有运行打包 Electron，原生退出对话框及强退仍归 O06 / RL-7。

### J6 · 更新进度，ac427de25

- `main/updater.ts` 的 set 每次都写日志。隔离 Electron 模拟进程产生初始 0、1,000 个细粒度进度和 30 个在 99 / 100 间回摆的事件。原有 1,031 条进度日志。仅加限量后又测到前轮先触发 error、后返回 Promise 拒绝，会把下一轮 13% 改回错误。原更新守护用例与窗口状态五例合跑 6 过。补测后更新守护用例两次均 0 过、1 败。
- 按 10 个百分点分档，首次进入更高档时记一次，倒退、同档和重复不补写，非进度状态重置档位。每个事件照常更新状态并向存活窗口广播，错误与下载完成照常记录。用独立下载标识阻止前次 Promise 拒绝覆盖新轮。夹具观测 1,031 次广播、11 条进度日志，第二轮从 0 重新记，完成后不再接受进度。外层 1 过，更新相关 5 文件 18 过。未发起真实更新。

### J7 · 窗口状态临时文件，af27f4c38

- `window-state-store.ts` 在 B01 已串行写入、独占创建并同目录 rename，原 30 次并发快照验证通过。首次故障夹具挂错文件系统模块，5 过、6 败，含等待超时，作废。改为拦截生产代码实际导入的 `node:fs/promises`，验证旧目标在提交前保持完整、下一次写不被前次异常阻断。受控子进程在 rename 前以 77 退出，旧文件可读且残留临时文件，下次保存保持残留字节不变。
- 有效红测 7 过、4 败。原 finally 在 wx 碰撞、改名失败后原路径被替换、成功后原名被重新占用时都会误删另一个文件，短暂 EBUSY 又会留下本次失败写入。现在独占打开成功后从句柄取身份，关闭后提交，仅异常时检查文件类型、设备号、inode 和创建时间，再清理本次文件。短暂忙碌等最多重试两次，重试前重新核实。未遍历目录或按后缀删除。修后 11 过，另加部分写入与重试间替换后 13 过。
- 硬中断来不及执行清理，持续 I/O 故障或无从确认文件身份时仍可能留存。路径核验与删除是独立系统调用，未声称可抵抗恶意并发换名。现场残留来源未证实，没有读取、重写或清理历史用户文件。

## 台账抽核

对固定集成版本的 TODO 重新计算内容哈希，与总台账一致。98 个顶层 N 逐行相符，第 90 行单列 RTC，第 93 行并入 MO-1。49 个 O 的同、交、替、独为 24、16、2、7，N 有对应 38、独有 60，71 对双向关联无差异。22 个子项独立计数，B02 后成 6、部 4、修 0、未 12。O20 因 J1 仍为部，跟进仍为 98 − 6 − 1 + 1 = 92 组。原工作区未提交的 O 原文未重新读取，O 的抽核只覆盖台账内部一致性。

保留未跟进边界。HO-11 已在根清单追踪 Mimi 恢复，需 B07 取得脱敏的首次失败、接管代次、目录身份、日志尾游标和首次重开覆盖结果。O11 与 O28 不重复计数，PA-5 注册实现不覆盖 O36 其余授权和端到端验证。6 个有实现证据的 N 未逐一在新候选验收，原表 76 个未核项和其他批次均未销项。

## 复验命令与口径

macOS，Bun 1.4.5、Node 26.13.1。只在本次隔离工作树构建。安装遇到一个依赖包下载停滞，在隔离缓存按锁文件 SHA-512 校验对应 tarball 后重跑成功，锁文件未变。所有测试在仓外的临时 HOME、缓存和临时目录下，用受保护的 runner 执行。下面是从仓库根运行的 zsh 脚本。

```zsh
t=$(mktemp -d /private/tmp/post014-b02.XXXXXXXX) || exit 1
export HOME="$t/home" TMPDIR="$t/tmp" BUN_INSTALL_CACHE_DIR="$t/cache" BUN_INSTALL="$t/bun"
export XDG_CACHE_HOME="$t/xdg-cache" XDG_CONFIG_HOME="$t/config" XDG_DATA_HOME="$t/data"
export npm_config_cache="$t/npm" GIT_CEILING_DIRECTORIES="$TMPDIR"
mkdir -p "$HOME" "$TMPDIR" "$BUN_INSTALL" "$BUN_INSTALL_CACHE_DIR" "$XDG_CACHE_HOME"
bun install --frozen-lockfile --ignore-scripts
bun run build
guarded_suite() { node scripts/run-bun-test-shard.mjs --timeout 30000 "$@"; }
c=packages/core/src
d=packages/desktop/src
r=$d/renderer
m=$d/main
j3=($c/logging/logger-{rotation,home}.test.ts $c/engine/engine-sid-isolation.test.ts)
j1=($c/engine/{engine.output-journal,run-stream}.test.ts $c/engine/engine.background-output.test.ts $c/session/output-journal{,-contention,-persistent-identity,-state-lease,-legacy-base}.test.ts)
j2=($r/app/useRunController.{launch,externalGoal,queue}.test.tsx $d/preload/{external-runtime-session-state,external-runtime-cancel,desktop-host-client}.test.ts $r/{app/useHostSubscriptions.test.tsx,stopRouting.test.ts})
o3=($r/streamRunOwnership.test.ts $m/output-journal-recovery.test.ts $r/{types,types.turn-diff,transcriptsReducer,streamCoalescer}.test.ts $m/external-runtime-state.test.ts)
j4=($r/app/useHostSubscriptions.test.tsx $r/automation/foldTranscript.test.ts $r/{transcriptHydration,transcripts,types,transcriptsReducer}.test.ts $m/output-journal-recovery.test.ts)
j5=($m/desktop-shutdown.test.ts $m/task-inbox/task-projection-storage.test.ts $m/pet/pet-rule-schedule.test.ts $d/host/composition/mimi-rule-scheduler.test.ts)
j6=($m/updater-{lifecycle,feed,signature,no-manifest,package-config}.test.ts)
j7=$m/window-state-store.test.ts
```

先在对应修复前的源码上运行新增测试，再用相同命令复跑。J6 的实际用例在 `packages/desktop/tests/updater-lifecycle.test.ts`，由 src 下的外层测试在独立进程运行，按外层计一次。红测与下列重复试跑均不累加。

```zsh
guarded_suite $o3
guarded_suite $j3
guarded_suite $c/engine/engine-sid-isolation.test.ts $c/logging/logger-{home,rotation}.test.ts
guarded_suite $r/app/useHostSubscriptions.test.tsx
guarded_suite $j4
guarded_suite $j5
guarded_suite $m/desktop-shutdown.test.ts
guarded_suite $m/{updater-lifecycle,window-state-store}.test.ts
guarded_suite $m/updater-lifecycle.test.ts
guarded_suite "$j7"
```

最终定向组按文件去重，11 组、54 个文件，共 **1,157 通过、0 失败、0 跳过**。J2 与 J4 共用的订阅文件只计在 J2 组。分片、重复验证和嵌套测试均不再相加。

```zsh
guarded_suite $m/external-runtime-service.test.ts  # 280
guarded_suite $o3  # 251
guarded_suite $j1  # 117
guarded_suite $j2  # 157
guarded_suite $m/pet/{pet-external-runtime,session-turn-scheduler,pet-dispatch-external-runtime,bound-session-runner,session-bridge-wiring,session-conversation-bridge}.test.ts  # 144
guarded_suite $r/app/{NativeOutputHistoryRecovery,useRunController.recovery}.test.tsx  # 2
guarded_suite tests/mimi-bound-session-replay.test.ts  # 1
guarded_suite $r/automation/foldTranscript.test.ts $r/{transcriptHydration,transcripts}.test.ts  # 52
guarded_suite $j3  # 7
guarded_suite $j5 $m/pet/pet-follow-up-rules.test.ts $m/task-inbox/{task-inbox-actions,task-inbox-projector,task-inbox-sources}.test.ts tests/architecture-budgets.test.ts  # 115
guarded_suite $j6 "$j7"  # 31
```

```zsh
bun run typecheck
bun run typecheck:workspaces
git diff --name-only 4b7b8e95f -- packages | xargs bun run eslint
bun run lint
bun run lint:engine-bypass
bun run lint:test-shards
bun run test --list
for part in 5 16 26 30 35 75 76 77 81; do bun run test --shard "$part"; done
git diff --check 4b7b8e95f
```

- 构建、含重建的类型检查及最后一次工作区复验均通过，类型检查覆盖 12 包。全仓 lint 为 0 错误、82 警告，均在改动范围外。26 个变更源码与测试文件单独 ESLint 为 0 错误、0 警告。引擎边界检查、分片归属检查和差异空白检查通过。分片清单覆盖 2,962 个文件，单进程最多 57 个。
- 额外执行 `git diff --name-only 4b7b8e95f -- packages | xargs bun run prettier --check`，24 文件通过，`main/index.ts` 和 `main/window-state-store.test.ts` 全文件格式检查未过。用 `prettier --stdin-filepath` 分别格式化 B01 和当前内容，对比所有格式化增删行，两者逐行一致。未改无关行。
- 实跑 9 个相关分片，按上面脚本顺序分别通过 243、332、850、475、516、953、596、429、252 例。最后补修后重跑了 26、81，按最后结果统计。共 401 个不同文件，**4,646 通过、0 失败、1 跳过**。第 81 片跳过 Windows 父目录 ACL 用例，未在 Windows 复验。这里只报告选定分片，整仓 CI 与正式候选验收仍待后续。
