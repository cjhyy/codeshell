# B12 原生子 Agent 工作树、后台 Shell 与 Diff 合并复核

2026-12-15 · 本地任务分支 `codex/integration/post014-review-worktrees-2lmyjzye` · 工作树 `.worktrees/drive-codex-2lmyjzye`。对照[总表](post-014-batch-audit.md)、[路线图](roadmap-0.12.0-20261203.md) 第 649 行 FE-12、[Diff 八项验收](review-diff-worktree-scope-bug-20261110.md)、[界面复核](post-014-fe14-audit.md)、[Shell 接线](post-014-fe14-shell.md)和 [B02 记录](post-014-b02-logs.md)。本文只给总表维护者提供结论，不修改总表。

| 目标 | 本地判定 | 依据与保留条件 |
| --- | --- | --- |
| B12 / FE-12 | 路线图所列功能可销账 | 原生子会话从父树当前提交启动，独立编辑、提交、按原 ID 续跑，错分支或缺树拒绝。已补权限范围和异常保全。未跑远端 CI，未迁移旧分支。 |
| B12 / FE-14 与 O22 | 专属 Shell 交付、三个分页反例可销账。八条整体保留第 1 条的历史身份缺口 | 当前 Git 和有凭据任务能展示真实目标及固定范围。仅含补丁的轮次快照没有可验证的当时分支和提交，界面明确显示未记录。共享命令和未签发的旧任务也不能补出交付。第 2–8 条在下述本地范围通过。 |
| B06 / TG-5 | 保持已完成 | 后台 Bash 无 `background_behavior` 时仍返回明确错误，有无 `isolation` 均不启动、建树或让出当前轮。未改变前台及已有三种后台策略。 |

## 输入与合并

起始工作区干净，已核对 `git status -sb`、`git worktree list --porcelain`、各对象的 `git rev-parse` 和 `git merge-base 57ac61ccf 0d3d19cd9`。执行 `git fetch origin main` 后主线没有漂移。

| 对象 | SHA |
| --- | --- |
| origin/main | `e30110322546a847055ce9be9bcdabc0c1114126` |
| 共同集成基线 | `0bf4954d65d5d70616eb24515c59a217492a00fd` |
| B02，含 B01 | `57ac61ccf7b43eb447807fddf124aa823170e4aa` |
| FE-14 界面起点 | `c14c08e80af406908d9f340cf29703b32189b436` |
| FE-14 固定输入 | `0d3d19cd900c9d8118ebd8c3bc8b6f667f824188` |
| 双亲合并 | `d43c1075ea4ab6fe74077f9d21c78faed208cfa6` |
| 最后代码提交 | `8f8b40d5b6f62e55bfd235062ee30e4638b35c8f` |

`git rev-list --left-right --count origin/main...0bf4954d6` 得到 0 / 94。包号仍为 `0.13.0-rc.1`，0.14 指本地集成进度，未发布。以 `git switch --no-track -c codex/integration/post014-review-worktrees-2lmyjzye origin/main` 建任务分支，`git merge --ff-only 57ac61ccf` 后只执行 `git merge --no-ff --no-commit 0d3d19cd9`。两个输入相对共同祖先分别涉及 43 和 44 个文件，合并共 86 个。审查双向暂存差异后，对树 `008a9465b137594289cfc30deda76a688869e0a8` 运行 19 组定向回归，累计 1,160 次通过，0 失败、0 跳过。分组间有重复文件，未计作互不重复的用例。核对树与双亲后在本分支提交。

唯一交集为 `packages/core/src/session/session-manager.ts`。B01 的 `updateSessionRunState` 仍把预提交复核传给 `mergeSessionState`，运行 ID 比较与落盘锁内的目录身份复核都保留。FE-14 添加的 `listShellDeliveries` 和 `readShellDelivery` 独立读回执。没有整文件选边。

- `run-stream.ts` 的旧父写不能污染新轮、同 ID 复制替换目录或重建已删会话。当前所有者真损坏、写失败被回调吞掉、原目录中独立子输出在父换轮后发生截断仍会阻止假恢复。历史接管和持续阻塞仍归 B07。
- B02 的 Goal 回答、Stop 确认与迟到工具顺序、旧日志分页恢复、文件卡片重放去重和日志目录覆盖均复测。新鲜实时卡片才产生统计，回放不会重报。退出、任务收件箱、更新广播和窗口落盘走既有分组，未在此分支继续改动这些模块。

## 固定范围与实测缺陷

独立审查 `git diff c14c08e80...0d3d19cd9` 共 37 文件，1,956 行新增、47 行删除。另沿调用链检查已有的原生 Agent、DriveAgent、工作区授权、Host、预加载和渲染消费。以下各修复均有先失败的回归。定向通过数与 CI 分组重叠。

| 本批提交 | 反例及修复 | 对应复测 |
| --- | --- | --- |
| `0d370b4b9` | 两例。普通询问模式叠加二次委托审批，记住的 Bash 同意可串到建树或反向授权。将命令与保留检出的用途合成一次当次明确审批，保留拒绝、钩子约束和中断告警。全权限也要批准，建树同意不读写普通允许缓存。 | 75 通过 |
| `51c93a539` | 三例。准备、运行、采集期间并发调用会话或全局关闭，后到者可提前返回。每次预留共享同一完成信号，释放后再返回。 | 69 通过 |
| `5a4591509` | 三例。Git 已登记后钩子失败、取消仍留锁，并发释放会重复解锁。按路径、分支和专属锁原因确认后只释放一次，保留文件，用户另加的锁不动。 | 15 通过 |
| `77d279695` | CI 8 和工具可见性对照。共享 Bash 定义新增字段使外部工具审核指纹失配，整个 Bash 被排除。只在具备能力的原生运行副本展示隔离参数，外部普通调用仍可执行，注入隔离请求被拒。未更新审核白名单。 | 29 通过，61 项声明一致 |
| `98ed259aa` | 五例。子分支原先授权了同级 ref 目录，本地配置可隐藏未跟踪改动，忽略文件和失败钩子写入可能被当作空树删除，任务根还可被链接重定向。新建原生树使用独立 ref 和 reflog 子目录，显式检查未跟踪与子模块状态，丢弃前也查忽略文件，拒绝重定向，失败保留现场。 | 20 通过 |
| `c1d9a7b37` | 补原生模型持续失败、取消、续跑中换分支或缺树、两类交付共存及 Shell 回执写失败的组合测试。模拟提供者在写入后持续报错，覆盖流式回退重试。 | CI 29、47 |
| `8f8b40d5b` | 两例。同名 Session 换代时 Host 已拒绝旧 Diff，但 worker 的完成行仍带旧入口。列表只返回与当前代次持久回执的 Shell ID、workRef、开始时间一致的引用。实时投影补齐该可选类型。 | 3 通过，含正常所有者对照 |

## 交付、隔离与恢复证据

1. **原生 Agent**。原有隔离能力由 Coding 创建，Core 在子会话保存父 ID、工作树和续跑范围。父本身是链接树时，子树起点包含父已提交内容，未带入父脏文件、`.worktreeinclude` 或依赖链接。脚本模型经真实 Engine 写 `child`，重开后由 `AgentSendInput` 追加为 `childfollowup`。切到其他分支、HEAD 分离、移走树或连同分支消失均拒绝恢复，未降级到父树。模型失败或父取消保留已写文件，未生成交付。干净且从未使用的树可按原契约撤销。独立 Seatbelt 正向用例能在子分支提交。
2. **后台 Bash**。普通命令继续使用既有目录。仅受信原生父运行在显式选择后台、策略和 `isolation: "worktree"` 且本次获准时建专属检出。无能力、前台隔离、服务端口混用、拒绝或授权改变均不能借用父树。AgentServer 的 `resolve_session_run` 与 Desktop 工作区解析另有桥接回归。收尾核对进程组、管道、退出结果、会话代次、授权、仓库与管理目录、唯一检出、分支、专属锁、祖先及稳定端点。退出 9、无新提交、改在树外、换分支、失锁、非后继、取消、撤权、重绑均无交付。提交后仍脏会显示提示，只展示提交部分。
3. **受理与释放**。临时仓库中指定不存在的执行文件，实际启动失败，释放恰好一次，未执行命令，检出保留。两个真实 Engine 并发建树，重复关闭 A 后再放行 B，Git 锁数依次为 2、1、0，回执数分别为 0、1。另在受理后损坏 `shell-deliveries.json`，进程和提交成功，损坏原文保留，等待、通知与列表没有可用交付，锁已释放。取消或重复关停只等待本次持有者，不删树。
4. **列表与查询**。正常通知 `continue` 可重载后消费，`observe_only` 不主动唤醒，重开后由真实 `WaitBackground` 查询。`wait_for_exit` 用 Seatbelt 完成提交。独立历史按 Session 存储，最多 64 条且上限 1 MiB，不保留命令、输出或补丁。旧行不提供进程控制。预加载调用 `backgroundWork:list`，面板从 `TaskDeliveryReview` 发出 `review/diff`，Host 校验当前窗口、信任、仓库和选择器，异步读取后复核。错误会话、错代、附加任意路径或端点、授权丢失均拒绝。消费通知、后推分支并移除**临时夹具**检出后，仍能读回两次提交的固定范围，包括只改 README 的末次提交之前的代码。
5. **同一父会话**。脚本提供者依次请求原生子 Agent 和后台 Shell，真实父会话用两套选择器分别取回 1 个和 2 个文件。两个根不同，父 HEAD 与状态不变，子会话直接请求任一交付均被拒。DriveAgent 走其独立交付记录，复测工作树行为、固定范围及授权，未运行真实外部 CLI。
6. **FileChanged 与完整 Diff**。轮次文件点击只选补丁，缺失及不完整快照明确提示。提交范围、最近单提交、全部未提交分别查询。换会话、目标或筛选时清掉旧选择和统计，迟到结果不能回填。真实 Git 复测 `282800072` 的类型变更一条清单两段补丁、文件变目录时只选删除，以及 `bf56c1649` 的父路径与 68 子路径跨页。64 + 5 项拼接与 Git 输出一致。保留整页 32 MiB 限制及逐文件回退。新建 7,076 文件夹具，6,676 项删除，删除尾页 20 项，排除后七页读全 400 个不同路径，未筛补丁超过 32 MiB。
7. **硬中断**。临时 worker 的后台命令提交后另写脏文件并短暂等待。只对该夹具 worker 发 SIGKILL。两个独立新进程立即及约 4.5 秒后读盘，孤儿数 1 → 0，交付数均为 0，首次等待不可用。父 HEAD 未变，子提交、脏文件和 Git 锁都仍在。PID 消失不会解锁。进程硬停或 Git 登记中断仍可能遗留锁和目录，不能凭超时推断可清理。

## 复验命令与口径

在独占工作树中，测试用仓外新建的临时 HOME 和 TMPDIR，guarded runner 再分配临时 CodeShell 状态。Bun 1.4.5，Node 26.13.1。本树预置依赖链接已在本树忽略目录 `out/2lmyjzye-links` 保留，独立安装 946 个包，未改锁文件和共享依赖。构建和读取产物的测试先后运行。以下命令分别在已完成依赖隔离的工作树中执行。

```bash
scratch=$(mktemp -d /private/tmp/worktree-review.XXXXXXXX)
mkdir -p "$scratch/home" "$scratch/tmp"
export HOME="$scratch/home" TMPDIR="$scratch/tmp"
export GIT_CEILING_DIRECTORIES="$TMPDIR"
bun install --frozen-lockfile --ignore-scripts
bun run build
bun run lint
bun run lint:baseline
bun run lint:engine-bypass
bun run lint:test-shards
bun run lint:workflow-test-paths
bun run scripts/update-external-tool-review.ts --check
bun run eslint --max-warnings=0 $(git diff --name-only d43c1075e 8f8b40d5b -- packages)
bun run prettier --check $(git diff --name-only d43c1075e 8f8b40d5b -- packages)
for n in 5 6 7 8 9 10 16 19 20 21 26 27 28 29 30 31 34 35 36 37 39 40 44 46 47 50 51 75 76 77 81 98
do
  bun run test --shard "$n"
done
CODESHELL_TEST_CHROMIUM="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  node scripts/run-isolated-node-smoke.mjs packages/desktop/src/renderer/messages/TaskDeliveryReview.browser.fixture.mjs
git diff --check 0bf4954d6 HEAD
git merge-base --is-ancestor 57ac61ccf7b43eb447807fddf124aa823170e4aa HEAD
git merge-base --is-ancestor 0d3d19cd900c9d8118ebd8c3bc8b6f667f824188 HEAD
```

重点定向复测可用以下命令。每次限定一个进程的测试文件集合，真实模型开关保持关闭。

```bash
guarded_suite() {
  node scripts/run-bun-test-shard.mjs --timeout 30000 "$@"
}
C=packages/core/src
K=packages/coding/src
D=packages/desktop/src
R=$D/renderer
guarded_suite $C/engine/{engine.output-journal,run-stream,engine.background-output}.test.ts \
  $C/session/output-journal{,-contention,-persistent-identity,-state-lease,-legacy-base}.test.ts
guarded_suite $C/logging/logger-{rotation,home}.test.ts $C/engine/engine-sid-isolation.test.ts
guarded_suite $C/runtime/background-shell*.test.ts
guarded_suite $C/tool-system/builtin/{background-wait,background-shell-tools,bash.shell-env,bash.multi-root-sandbox,bash.exit-diagnostics}.test.ts
guarded_suite $C/engine/subagent*.test.ts $C/tool-system/builtin/agent.continuation-lifecycle.test.ts
guarded_suite $C/protocol/{server.workspace-bridge,server.backgroundwork,server.bg-shell-wakeup}.test.ts
guarded_suite $K/git/worktree/{crud,query,slug,diff}.test.ts $K/tools/worktree.test.ts
guarded_suite $K/integration/{engine.workspace-cwd,session-manager.workspace-resume}.test.ts
guarded_suite $K/tools/drive-agent-{worktree,git-changes}.test.ts
guarded_suite $D/main/{review-service,desktop-services.review-diff,independent-review}.test.ts
guarded_suite $D/main/{cc-room/background-work-ipc,session-workspace-service,session-run-workspace}.test.ts
guarded_suite $R/messages/{externalFileTargets.test.tsx,FilesChangedCard.test.tsx,fileChangeAggregator.test.ts,fileChangeAggregator.count.test.ts} $R/types.turn-diff.test.ts
guarded_suite $R/{messages/{TaskDeliveryReview,AgentMessageView},cc-room/DriveAgentTaskView,panels/{BackgroundShellPanel,ReviewPanel.workspace,useReviewAvailability,useReviewPrompt}}.test.tsx
```

- 两个额外进程实验经 `node scripts/run-isolated-node-smoke.mjs <临时脚本>` 运行。脚本在 runner 的 HOME 里初始化空仓库，使用本树 `main/__tests__/shell-delivery-fixture.ts` 的 `launchShell`。并发组以临时文件控制完成顺序，启动失败用 `spawnTask` 指向不存在的可执行文件。硬停组在提交和脏文件都可见后才中断自己启动的 worker，随后两次新建进程调用 `reapOrphansFromPidfiles`、`waitSnapshot` 与 `listShellDeliveries`。脚本和测试数据只在临时环境使用。
- 工作树预置的空 `packages/arena` 无跟踪文件，直接运行包边界为 9 过、12 败，均涉及缺失清单。原目录保留。在本树的全新忽略目录用 `git ls-files -z | tar -cf - --null -T - | tar -xf - -C "$snap"` 生成代码快照。对照 `git ls-files -sz` 对每个文件内容或符号链接目标重新计算 Git blob ID。树 `6d399c635b40ab6e5aa6ec5c14225fb99bbf8c16` 的 10,798 个对象全部相同，快照无 arena，独立冻结安装。运行 `bun run typecheck`，11 个依赖包及元数据构建成功，12 个工作区通过。再用 `node scripts/run-bun-test-shard.mjs --timeout 30000 tests/package-boundaries.test.ts` 得到 21 过。快照没有 Git 索引，第 52 组使用工作树内按 CI 配置展开的原始 `workflowProcesses(...)[52].args` 传给同一 guarded runner，未调整文件、超时或断言。
- 架构预算和 Engine 创建边界通过。2,963 个测试文件纳入预算，每进程最多 57 / 60 个文件，239 个工作流字面路径均存在。另用 TypeScript 编译器逐一检查新增或改动的 18 份源文件和测试的语义诊断，均为空。Desktop 含移动配置的原有类型检查通过，没有改动移动代码。
- 本机离线 Chromium 两次通过交付卡片、筛选、分页、刷新、冷重开、窄窗和两类 Shell 通知，每次 24 次 Host 读取。浏览器夹具使用本地接口适配，另由 Host 方法和 IPC 回归验证授权。保留 IIFE 下 `import.meta` 和 Node 加载器警告。打包版 Electron 的全链路仍待实机验证。

## 分组结果

按工作流实际分片，覆盖两输入及本批改动的测试文件，并加入相关生命周期和边界分组。统计只取每个分片最后一次完整运行的顶层汇总，不加定向回归、嵌套套件或重试次数。

| 组别 | 分片编号 | 文件数 | 通过 | 条件跳过 |
| --- | --- | ---: | ---: | ---: |
| Core 引擎、工具、日志及协议 | 5–10、16、19–21 | 399 | 3,344 | 3 |
| Desktop 工作台、Host、卡片、Diff 及关联服务 | 26–31、34–37、39、40、44、75–77、81 | 705 | 7,843 | 73 |
| Coding、DriveAgent、架构与根测试 | 46、47、50–52 | 240 | 2,592 | 4 |
| Core Session 所有权及恢复 | 98 | 48 | 412 | 0 |
| **合计** | **33 组，最终 0 失败** | **1,392** | **14,191** | **80** |

第 5 组并行时记忆提取次数实测 2，预期 1，手动压缩耗时 35.94 秒超时。原命令重跑 243 过，提取一次，压缩 18.45 秒。第 51 组首次有一项临时 ws 硬链接路径检查拒绝私有副本，原命令重跑 362 过。第 98 组的日志性能用例在并行时三次耗时 44.96、39.90、31.23 秒，超出 30 秒。单独按原命令重跑 412 过，性能用例 12.86 秒，8,141,439 字节的日志按 27 页与 9 页读取，各 13,534 帧，SHA-256 相同。 这些波动仍记录为风险。跳过项包含真实模型、外部代理、独立 Panel 夹具及平台条件用例，均未强行开启。

已核对 `git diff --check` 及上列两次祖先检查，B02 与 FE-14 固定输入均保留。

## 未通过项与边界

- `bun run lint` 0 错、82 警告，本次相对合并点变更的 18 份代码和测试文件单独 ESLint 为 0 错、0 警告。**全仓 `lint:baseline` 失败**。`packages/web/scripts/test-remote-terminal-browser.mjs:229` 的 `@typescript-eslint/no-unused-expressions` 从允许 0 条变为实测 1 条。该脚本与 `scripts/lint-baseline.json` 在共同基线、两个输入和当前提交的 Git 对象分别一致，短号为 `9bd4c44d9`、`381a53421`。属于范围外的既有问题，未修改脚本或门禁。
- 附加 `prettier --check` 报 4 个文件。`crud.ts`、`executor.ts`、`permission.ts`、`task-inbox-sources.ts` 与合并点逐一用相同配置格式化到内存，去除行号后比较零上下文差异，每份待格式化的增删行完全一致。保留既有格式，避免混入无关重排。
- 新建原生分支的授权范围已缩小。旧分支沿用原路径和目录布局，未重写历史引用。Seatbelt 能完成提交，Git 写入目录集合已做路径对照。临时目录本身在系统允许的临时写入根内，不能据此证明任意本地程序不可写父目录。Git 锁约束工作树管理操作，不证明提交作者，也不排斥同机程序直接改文件。普通关停依赖能力返回、管道关闭和 Git 解锁成功。底层不响应、锁被替换、存储失效或硬中断都不能承诺自动回收。
- 旧轮次未采集的分支与 base/head、无凭据任务、已淘汰回执、被 Git 回收的对象都不回推。历史完整性校验无法抵御可以重写本地会话存储的主体。若要补第 1 条新轮次展示，需要在采集时记录 Git 身份并随事件和重放传递，调用方传来的路径不能用作授权。
- 只在本机用临时 Git、模拟模型与审批、离线浏览器和仓内夹具。未验证历史原仓库、真实账号、真实外部代理、打包 Electron、其他操作系统与远端 PR 门禁。未向主线或原分支写入，未推送、开 PR、装机或发布。
