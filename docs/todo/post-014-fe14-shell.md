# FE-14 独立复审与后台 Shell

接续[上次审查的剩余接线与实机条件](post-014-fe14-audit.md#剩余接线与实机条件)，对照[原八项验收](review-diff-worktree-scope-bug-20261110.md)。本批只针对本地候选。

## 开工设计

- 普通 Bash 的工作目录可能共享，命令还能切换目录。原生 Agent 与 DriveAgent 已有各自的执行凭据，均不能借给 Shell。新增可选的后台 Bash 参数 `isolation: "worktree"`，仅原生、受信且获本次明确审批的运行可用。无能力、审批拒绝、身份不符或创建失败时拒绝启动，不退回原目录。
- Core 为每次执行签发随机 work_ref，并绑定 Shell ID、Session、开始代次及该 Session 的存储目录。经 Host 的 resolve_session_run 原路复核授权。Coding 用已有创建和校验设施新建带专属锁的干净检出，固定起点。沙箱沿用运行策略，写入范围按隔离子任务设置。任务完成保留工作树，正常收尾只解除自己的锁。
- 普通通知与仅观察均等进程组和输出关闭。成功且无取消时，Coding 复核持有者、真实根、仓库、分支、提交祖先关系、终点与脏状态。Core 再核对同一执行和授权，将有界回执原子写入所属 Session 后才公开引用。失败、撤权、换树、失锁、落盘失败等只保留实际执行结果。历史不补猜，命令、输出、时间和路径提示均不能产生归属。
- Desktop 只用 Session 和执行选择器查回执，重新检查信任和现有工作区权限，读取同仓库固定提交范围。工作树范围不证明每个写入者，也不包含树外操作或未提交内容。恢复时不重绑 Session，不把旧进程输出或控制权转给复用编号的进程。

## 独立复审

在独占工作树核对分支、状态、工作树列表和 `git fetch origin main`。远端跟踪分支仍为 `e30110322546a847055ce9be9bcdabc0c1114126`。从它新建任务分支，再用 `git merge --ff-only c14c08e80` 到达候选。复审的两个端点为 `0bf4954d65d5d70616eb24515c59a217492a00fd` 和 `c14c08e80af406908d9f340cf29703b32189b436`。前者是后者的直接父提交和 merge-base，和 origin/main 的左右独有提交数为 0、94。保留本地集成候选，未改动本地 main。这里没有正式发行结论。

逐一检查 `git diff 0bf4954d6...c14c08e80` 的 14 个文件。以下路径以 Desktop 源码为准，另有一份交接文档。

| 位置 | 复核结论 |
| --- | --- |
| `main/git-services.ts`、`main/review-service.ts`、`main/review-service.test.ts`、`shared/review.ts` | 固定范围从受权仓库读取两个已记录的提交。重开、干净任务、后续提交、检出删除、对象回收、同仓多挂载和错误 Session 有测试。旧补丁对 Git 清单条数和补丁段数的假设有反例，见下。 |
| `renderer/diff/UnifiedDiffViewer.tsx`、`renderer/messages/TaskDeliveryReview.tsx`、对应的 `TaskDeliveryReview.test.tsx` 与 `TaskDeliveryReview.browser.fixture.mjs` | 选择器与 Session 一起决定展示实例。换目标、翻页、读取失败时，旧补丁不能冒充新结果。上次目标只保存选择器。重新读取仍走 Host。 |
| `renderer/messages/FilesChangedCard.tsx`、`externalFileTargets.test.tsx`、`fileChangeAggregator.ts` | 文件名点击只选该路径的轮次补丁。缺补丁禁用，来源另有入口。快照有目录与覆盖提示，可区分两棵树同名文件。 |
| `renderer/panels/ReviewPanel.tsx`、`ReviewPanel.workspace.test.tsx`、[上一批记录](post-014-fe14-audit.md) | 切换会清空提交、文件筛选和统计，过期结果被丢弃。原生 Agent、DriveAgent 已有执行记录。轮次捕获缺 Git 身份和普通后台 Shell 缺交付是基线已有的限制。上批通过任务注册表补入范围的测试只证明读取能力。 |

### 单独修复的分页缺陷

首次修复后审查服务与 Git 49 项、相关卡片与面板 82 项通过。随后扩展了父子路径跨页测试。这些定向结果与最终回归重叠，不另计入合计。

- `2828000726d15fddcfc41710ad5095ff8c638e94`。真实 Git 的类型变更在清单是一条 T，补丁是删除和新增两段。旧检查拒绝整页。文件被目录替换时，字面路径也会选中子文件，导致仅看删除失败。两条测试先失败，再按 Git 清单计数并在必要时排除未请求的子路径，两个反例转绿。面板保留两段、计一个文件。
- `bf56c16492b734451f8fbb4f8a6dabb843071dd2`。扩大为旧文件及 68 个子文件后，第一页混合父路径和部分子路径，原实现多选下一页、显示 0。只在清单多读且存在父子重叠时拆开读取，保留 Git 顺序、重命名路径对和整页 32 MiB 上限。64 + 5 两页连接后与原始 Git 补丁相同，比较时去掉首尾空白。包含大清单和超大页的四条定向测试全部通过。

## 后台 Shell 实现

实现及测试提交为 `5867dd2ee7014219e7821eba38353ba35921bdf7`。

原生 Bash 可显式请求下列参数。现有 `continue`、`wait_for_exit`、`observe_only` 均可用。普通后台 Shell、前台命令和服务端口保持原有使用方式，隔离请求不支持前台或服务端口。

```json
{
  "command": "echo change > answer.ts && git add answer.ts && git commit -m change",
  "run_in_background": true,
  "background_behavior": "observe_only",
  "isolation": "worktree"
}
```

1. **准入与执行身份。** `core/src/tool-system/builtin/bash.ts` 通过既有委托审批要求当次明确同意，覆盖全权限模式。Engine 的 `background-shell-workspace.ts` 从 Session 工作区能力取得工厂，检查 Session 初始代次、当前项目、主根、工作区、权限模式及配置。Desktop 经 AgentServer 的 `WorkspaceBridge.resolve`、`resolve_session_run` 和 Host 的 `resolveSessionRunWorkspace` 重查信任，缺少所需能力或授权即停止。无桥接的原生宿主须显式提供可信项目和审批。Core 负责调度和身份校验，没有加 Git 子进程或导入 Coding。
2. **专属检出。** `coding/src/index.capability.ts` 注册 `git/worktree/background-shell.ts`。系统为每次执行生成随机 work_ref，绑定 Session、Shell ID 和开始代次。以执行身份摘要创建独立的分支引用目录及 `checkoutOnly` 工作树，Git 添加时直接带锁。复用子任务沙箱的提交写入路径和工作树核对能力，拒绝复用已有目录。Desktop 不能把仍在保留期的树切为活动工作区。开始前验证干净、起点一致。收尾验证目录和 Git 管理目录身份、主仓库、唯一注册、分支、锁、提交祖先关系、固定终点和未提交状态，异步授权前后重复核对。正常收尾解除本次锁，保留工作树及提交。
3. **结束与保存。** `BackgroundShellManager.spawnTask` 和 `finishTask` 统一处理两种通知。子进程关闭、退出成功、进程组已结束且持有者仍匹配才能发布。取消、失败、无新提交、仅树外改动、失锁、切树、授权变化、采集超时和写入失败都不生成交付。若有已提交部分同时有脏文件，显示未提交警告。普通退出通知、仅观察回执、`WaitBackground` 和 `listBackgroundWorkForUI` 透传引用。Session 目录下的 `shell-deliveries.json` 独立于可消费的通知，原子更新、最多 64 条且不超过 1 MiB，不存命令、输出或补丁。校验和检测损坏，不能抵抗有权改写本地存储的用户。
4. **审查与恢复。** `backgroundWork:list` 只为当前 Session 返回历史引用，跨会话列表去掉其他所有者的引用。历史行没有旧输出或终止按钮。`BackgroundShellPanel` 和 `TaskDeliveryReview` 用 `shell-delivery`、workRef、startedAt 和分页参数调用 `review/diff`，不收调用方指定的仓库、分支或提交。Host 通过 SessionManager 查所属 Session 代次及成功记录，按当前信任和授权仓库匹配，在 Git 读取后再次核对。引用保留后，即使通知已消耗、原检出不在，只要提交对象仍存在且当前仍获授权，仍可读取同一范围。全程没有自动切换 Session 工作树。

范围只证明获准的专属工作树在两个固定提交之间的净差异。Git 工作树锁防止误用和移除，无法排除其他本地程序直接写入，也无法证明每个提交的实际作者。命令能离开工作树，树外及未提交内容都不算在该范围内。进程硬中断或 Git 创建途中中断可能留下锁和检出，没有做破坏性自动回收。旧快照、无凭据的历史 Shell、已淘汰记录和 Git 已回收的对象均不补猜。

## 八项验收现状

| 原项 | 本次证据与边界 |
| --- | --- |
| 1 目标与范围 | Git 视图及任务入口显示工作树、分支和端点，另提示会话目标与获准读取仓库。历史轮次缺少当时的分支和提交，仍明示未记录。这部分展示保留缺口。 |
| 2 后台任务交付 | 原生 Agent、DriveAgent 继续使用各自记录。新增原生后台 Bash 经审批创建专属工作树的生产入口，成功后可选“完整任务改动”。普通共享目录不签发范围。 |
| 3 授权 | 同仓其他 Session、错误引用、任务或 Session 代次不符、多余路径参数、撤权、旧窗口、读取期间移除挂载均拒绝。返回原会话仍是 main。 |
| 4 卡片与快照 | 文件名只选本轮补丁，缺失和来源有独立表达。实际点击 b.ts、a.ts 时分别只有一个补丁，没有打开源文件或额外 Git 请求。提交范围、单个提交和未提交另列。 |
| 5 干净树与恢复 | 两种通知均通过真实两次提交，末次只改 README。重新加载通知、消耗普通通知或冷读 WaitBackground、推进分支并删除临时检出后，仍读到原先两个文件和准确的起止提交。 |
| 6 切换与迟到响应 | 组件测试覆盖切换目标、过期响应、同名筛选、失败和翻页统计。浏览器切换会话后旧弹窗及最近目标消失。授权等待中解锁不能发布。 |
| 7 海量工件 | 临时 Git 清单 7,076 条，删除 6,676 条，排除后 400 个路径分七页读全，删除尾页 20 条。筛选、空结果、超限提示、逐文件读取、类型变更及父子跨页均已验证。 |
| 8 回归 | 真实本机 Git、Shell、Seatbelt 和无头 Chrome 通过下列用例。模型回复、审批决定、Electron 窗口和外部 CLI 由夹具模拟。未运行历史候选原件、打包 Electron 或真实账号。 |

## 实测记录

### 先失败后修复

- 只有 `isolation` 参数而没有能力时，原 Bash 会按普通方式运行，拒绝启动测试先红。两种通知的生产入口最初都拿不到交付，接上 Core 和 Coding 后 Host 又拒绝未知选择器。补完读取和组件后，两个正向用例都通过。
- 先用损坏记录、异步授权期间解除 Git 锁、同 ID 的 Session 状态换代、Git 读取期间授权根切换、全会话列表暴露外部引用分别复现失败。修复包括记录完整性校验、授权后再验检出、绑定 Session 创建代次、重新解析可读仓库及在 IPC 去掉其他所有者的引用。
- 临时 Git 另测了普通共享目录、在专属检出启动后切往树外、仅未提交、提交后仍有未跟踪文件、无共同祖先、换分支、失锁、拒批、撤权、会话改绑、失败和取消。取消发生在准备阶段或收尾取样时也不会发布。另测普通非 Git Shell、64 条保留边界、重复引用、缺字段、损坏及超限读取。
- 架构检查最初拦住 Engine 行数、Core 依赖分层和测试夹具的 Coding 入口。提取工作区准备模块、把存储放在 Session 层、改用 Coding 的公开能力入口后复验通过。没有改架构预算、豁免、分片清单或 CI。

### 运行范围与数据来源

`main/__tests__/shell-delivery-fixture.ts` 用脚本化的模型回复和审批后端，执行真正的 Engine、工具注册表、Bash、Git 和后台进程。启动时的 Host 授权回调由夹具控制，AgentServer 桥接请求和 Desktop 工作区解析另有测试。普通通知持久化重载后通过消费路径读取，仅观察通知由真实 WaitBackground 工具冷读。再经 Desktop Host 的 `workspaceReads` 调用 `review/diff`，与同一仓库 `git diff <base> <head>` 对照。测试清理只涉及临时目录及临时仓库的检出。

本机 Chrome 使用隔离 HOME、无头窗口和封闭的页面路由。浏览器夹具模拟 Electron 窗口及 preload，后台列表调用真实 IPC 处理函数，每次审查都启动新进程读 Host。共 24 次 Host 读取，验证 67 个文件的 64 + 3 分页、排除 65 个删除、刷新、重载、480 px 窄窗，以及两个真实 Shell 的历史列表、完整任务、最近目标和切换。浏览器打包有 IIFE 下的 `import.meta` 提示，Pierre 使用主线程，Node 报加载器弃用提示。Web 构建另有 Rollup 注释与包体积提示。没有连接实际外部 CLI 服务、安装客户端或运行打包的 Electron。

### 检查清单

使用 Bun 1.4.5。每个隔离测试分组取最后一次完整结果，定向红绿复跑不累加。共 16 组、574 通过、0 失败、0 跳过。没有跑全部单元测试。

| 分组 | 通过数 | 内容 |
| --- | ---: | --- |
| Core | 169 | 等待 19、通知与控制 31、Bash 34、后台运行时 44、协议 34、导出 7 |
| Coding | 98 | DriveAgent 30、工作区运行与恢复 14、工作树 54 |
| Desktop | 279 | Git 与审查服务 66、IPC 和工作区 45、卡片与聚合 85、任务和面板 60、Diff 23 |
| 架构 | 28 | 行数、分层和 Engine 入口 7，工作区包边界 21 |

- 初始构建依赖 10/10。另在同一隔离工作树的源码快照运行根 `bun run typecheck`，11 个包构建和元包生成完成，12 个工作区类型检查全部通过。工作树内 Core、Coding 和 Desktop 单独类型检查通过。用 TypeScript 编译器 API 加入 Bun 测试类型，额外检查 5 个变更测试文件，语义诊断为 0。
- `bun run lint:test-shards` 覆盖 2,963 份测试文件，最大分片 57/60。`bun run lint:engine-bypass` 通过。36 个变更代码及测试文件 ESLint 零警告，全仓 lint 0 错误、82 警告，告警文件与变更集无交集。
- 36 份文件的 Prettier 全文件检查未通过，30 份通过。其余为 Coding 的 `crud.ts`、`index.capability.ts`，Core 的 `engine.ts`、`server.ts`、`session-manager.ts`，Desktop 的 `preload/index.ts`。用相同配置分别格式化候选基线和本次源码到内存，比对每个文件相对于格式化版本的增删行，六份均与基线一致。未大范围改格式。`git diff --check` 和暂存区检查通过。
- 工作树预置的跨目录依赖链接仅在本目录改名保留，另装冻结依赖。`packages/arena` 没有跟踪文件或 package.json，原地包边界测试遍历该目录时 12 项报 ENOENT。保留目录，在本工作树的忽略目录 `out/fe14-tree` 复制 Git 跟踪源码和本次文件，独立冻结安装和构建后，原包边界测试全部 21 项通过。按字节比对快照和暂存的 36 份代码，内容相同。未给空目录补假清单。

### 可复验命令

以下复验脚本以已提交的任务分支为起点，使用独占工作树和仓库外 TMPDIR。源码快照使用单独的冻结安装，避免并行清理正在被其他测试读取的 dist。浏览器可执行文件由本机环境指定。Prettier 会报告上文六处文件。

```bash
git merge-base 0bf4954d6 c14c08e80
git diff 0bf4954d6...c14c08e80
bun install --frozen-lockfile --ignore-scripts
for pkg in link core host pet optimization-lab coding browser-devtools web server chat; do
  bun run --cwd "packages/$pkg" build || exit 1
done
C=packages/core/src
K=packages/coding/src
D=packages/desktop/src
R=$D/renderer
run_guarded() { node scripts/run-bun-test-shard.mjs --timeout 30000 "$@"; }
run_guarded $C/tool-system/builtin/background-wait.test.ts
run_guarded $C/tool-system/builtin/{agent-notifications.persistence,agent-notifications.phase0,background-work.control}.test.ts
run_guarded $C/tool-system/builtin/{background-shell-tools,bash.shell-env,bash.multi-root-sandbox,bash.exit-diagnostics}.test.ts
run_guarded $C/runtime/background-shell*.test.ts
run_guarded $C/protocol/{server.workspace-bridge,server.backgroundwork,server.bg-shell-wakeup}.test.ts
run_guarded $C/index.exports.test.ts
run_guarded $K/tools/drive-agent-{worktree,git-changes}.test.ts
run_guarded $K/integration/{engine.workspace-cwd,session-manager.workspace-resume}.test.ts
run_guarded $K/git/worktree/{crud,query,slug,diff}.test.ts $K/tools/worktree.test.ts
run_guarded $D/main/{review-service,desktop-services.review-diff,independent-review}.test.ts
run_guarded $D/main/{cc-room/background-work-ipc,session-workspace-service,session-run-workspace}.test.ts
run_guarded $R/messages/{externalFileTargets.test.tsx,FilesChangedCard.test.tsx,fileChangeAggregator.test.ts,fileChangeAggregator.count.test.ts} $R/{types.turn-diff.test.ts,RuntimeCapabilities.boundary.test.tsx}
run_guarded $R/{messages/{TaskDeliveryReview,AgentMessageView},cc-room/DriveAgentTaskView,panels/{BackgroundShellPanel,ReviewPanel.workspace,useReviewAvailability,useReviewPrompt}}.test.tsx
run_guarded $R/diff/{UnifiedDiffViewer.header-only.test.tsx,UnifiedDiffViewer.review.test.ts,reviewScope.test.ts,reviewSnapshot.test.ts,parseUnifiedDiff.test.ts}
run_guarded tests/{architecture-budgets,engine-bypass-guard}.test.ts
for pkg in core coding desktop; do bun run --cwd "packages/$pkg" typecheck || exit 1; done
bun run lint:engine-bypass
bun run lint:test-shards
bun run lint
files=$(git diff --name-only c14c08e80 HEAD -- packages)
bun run eslint --max-warnings=0 $files
bun run prettier --check $files
CODESHELL_TEST_CHROMIUM="$CODESHELL_TEST_CHROMIUM" node scripts/run-isolated-node-smoke.mjs $R/messages/TaskDeliveryReview.browser.fixture.mjs
# 使用全新的源码快照目录，保留原地的预置目录
mkdir -p out
snapshot=$(mktemp -d "$PWD/out/fe14-check-XXXXXXXX")
git ls-files -z | tar -cf - --null -T - | tar -xf - -C "$snapshot"
(cd "$snapshot" && bun install --frozen-lockfile --ignore-scripts && bun run typecheck && run_guarded tests/package-boundaries.test.ts)
git diff --check c14c08e80 HEAD
```
