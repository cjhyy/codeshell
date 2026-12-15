# FE-14 · 审查目标与任务提交范围核查

2026-12-15，分支 `codex/desktop/post014-diff-2k8i8lq6`。旧清单第 70 行在集成基线对应 `TODO.md` 第 135 行。逐项对照[原问题的八条验收](review-diff-worktree-scope-bug-20261110.md)。

**建议保留 FE-14 的独立后台 Shell 子项。** 原生工作树 Agent 和 DriveAgent 的固定范围可从交付卡片和审查面板恢复。独立后台 Shell 的回执缺少 Git 起止点，第 2、5 条在这个场景还需 Core 提供可信交接。旧轮次缺少的 Git 信息在面板标明未记录。

## 对照与已有能力

开发前检查分支、工作树和状态，隔离目录干净。`git fetch origin main` 后 `origin/main` 为 `e30110322546a847055ce9be9bcdabc0c1114126`，与预期一致。从该提交建分支，按 `--ff-only` 前进到本地 0.14 集成基线 `0bf4954d65d5d70616eb24515c59a217492a00fd`，左右独有提交数为 0 和 94。Desktop 包号仍为 `0.13.0-rc.1`。以下源码路径相对 `packages/`。

- `c9936c981` 的 `coding/src/git/worktree/subagent.ts` 已在创建时记录原生子任务的起点，恢复沿用工作树身份。结束时核对真实根、主仓库和分支，再取提交与脏状态。`core/src/engine/subagent-spawner.ts` 和 `core/src/session/session-manager.ts` 已校验父子关系、保存和读取交付，子会话保留最近 64 条。
- `7580e484e`、`712d614ec` 的 DriveAgent 在 `coding/src/tools/drive-agent.ts` 记录本次运行前的 `gitBaseline.head`，通过 `drive-agent-git-changes.ts` 在清理前捕获终点。`core/src/tool-system/builtin/background-job-history.ts` 按所属 Session、任务 ID、开始时间和完成状态恢复，历史上限为 500 条。`AgentMessageView.tsx`、`DriveAgentTaskView.tsx` 已传递选择器，本批复用两处入口。
- `64275fd6f` 的 `desktop/src/main/desktop-host/workspace-reads.ts` 已将 `review/diff` 置于 Session 授权与工作区版本复核下。`6099e79b8` 已显式报告提交被 Git 回收。`fb6501230` 已移除特定目录的隐式删除过滤。本批保留这些行为。
- `desktop/src/renderer/messages-reducer/turnDiff.ts` 已按原轮次归并、拒绝旧快照并提示遗漏。`86159d368` 已区分外部改动目录。本批保留来源跳转和撤销语义，仅对文件名点击和审查证据做调整。

## 八项验证

| 条目 | 结论与实测 |
| --- | --- |
| 1 目标与范围 | `main/review-service.ts`、`main/git-services.ts` 返回实际 Git 顶层、检出分支、完整提交或 `EMPTY`、`INDEX`、`WORKTREE`。单提交取首父，分支取实际合并基点，基点不可用时报错。`UnifiedDiffViewer.tsx` 在空结果仍显示目标。真实 Git 覆盖子目录挂载、未出生分支、分离 HEAD、合并提交、无基点、读中换分支。主目标与交付工作树不同时显示两者，另列实际授权读取仓库。任务工作树排序在前和主目录属于另一个仓库都已测。 |
| 2 可信交付 | 原生 Agent 和 DriveAgent 已有执行端身份。本批在 `TaskDeliveryReview.tsx` 提供“完整任务改动”，标明任务提交范围和交付时未提交提示。真实 `BackgroundShellManager` 在独立工作树提交两次，单独的完成通知不能授权。测试再通过任务注册表持久化固定范围，Host 才能读到两次改动。独立 Shell 的接线见下。 |
| 3 授权 | 只提交原生子会话与交付 ID 或 DriveAgent 任务 ID 与开始时间，分页只带过滤条件。Main 拒绝注入的根目录和提交，按当前授权挂载仓库的共同主仓库匹配，在已授权顶层读 Git。真实 `review/diff` 路由拒绝运行中、其他 Session、错代、历史授权和伪造参数。另测授权仓库无交集。正文中的路径不起作用，父 Session 仍绑定 main。 |
| 4 快照与交互 | `fileChangeAggregator.ts` 保留捕获目录和完整性。`FilesChangedCard.tsx` 显示本轮覆盖数、工具预览、已知缺失和 Shell 风险。点击文件名只选择该路径本轮补丁，单独图标保留原来源操作。无快照时禁用文件名，旧记录只有路径时不查询实时 Git。`ReviewPanel.tsx` 分开标明本轮、全部未提交、单个提交、分支比较和任务入口。两棵树同名文件、2/3 覆盖、列表外遗漏与无意打开源码或完成预览的回归通过。 |
| 5 干净树与恢复 | 主仓库和候选均干净，候选末次仅 README。单提交只含文档，完整任务结果与 `git diff <base> <head>` 一致。推进分支、移除临时任务树、重建 Session 服务、重载页面后仍能重读固定范围。仅在成功后按 Session 本地保存上次选择器，点击时重新授权，未保存路径、补丁或凭据。历史过期、授权撤销或提交回收后明确失败。独立 Shell 缺少可恢复起点。 |
| 6 切换与竞态 | `ReviewPanel.workspace.test.tsx` 和 `TaskDeliveryReview.test.tsx` 验证切换会话、工作区、交付、同名文件列表和延迟响应。新目标清空旧提交、过滤和统计。相同任务翻页时保留身份和总数，旧补丁立即消失，加载期显示 0，失败清除旧结果。浏览器选中单提交后切换会话，只收到新会话的全部未提交请求。 |
| 7 大量删除 | `getTaskGitRangeDiff` 先取完整 NUL 分隔清单，按删除状态和路径字面子串筛选，再取每页 64 项，校验重命名两端、清单与补丁段数。默认全部，显示总数、删除、匹配、本页、排除数及条件。临时 Git 仓库产生 7,076 项，6,676 个删除，未筛补丁超过 32 MiB。删除末页 20 项，排除指定目录后 7 页读全 400 个不同路径。另测方括号路径、重命名、空匹配、单页超限后逐文件读取。单文件仍超过 32 MiB 时明确报错，可继续看相邻文件。 |
| 8 回归 | `main/review-service.test.ts` 的临时 Git、Shell、注册表及 Host 用例与卡片、面板、离线浏览器用例覆盖原问题。浏览器检查真实点击、翻页、刷新、重载、切换及 480 px 窄窗，未访问用户仓库或外部服务。未将受控注册表交接计作外部 CLI 端到端运行。 |

## 验证记录

使用 Bun 1.4.5，测试全部通过仓库隔离入口。临时仓库自行创建工作树，删除、分支回收及 GC 用例仅操作临时仓库。基线先跑审查服务和 Git 36 通过、卡片和面板 41 通过，均 0 失败。未改动的 DriveAgent、原生工作树和 Shell 检查计入下列合计，基线重复用例不重复计数。

先补测试复现。审查服务 15 通过、3 失败，分别缺少目标、无基点退到最后提交、容忍多余字段。多余字段原来被忽略，未观察到越权读取。卡片与面板 35 通过、4 失败。遗漏标识 22 通过、1 失败。大清单、任务目标提示、超大页、空筛选、多挂载、同任务加载中保留身份各 0 通过、1 失败。任务组件测试首次另有 1 次导出缺失加载错误，导出后才核实行为失败。最终这些失败全部转绿。

| 检查 | 通过 | 失败 | 备注 |
| --- | ---: | ---: | --- |
| Desktop 审查服务、Git、独立审查 | 47 | 0 | 含真实 Host 路由 |
| Session 工作区定向检查 | 3 | 0 | 其余 30 项按名称过滤 |
| 文件卡片、聚合、轮次与运行能力 | 85 | 0 | |
| 交付、面板和审查交互 | 53 | 0 | |
| Diff 渲染、解析和快照 | 23 | 0 | |
| DriveAgent 工作树和 Git 归因 | 30 | 0 | |
| 原生 Agent 及工作区 | 8 | 0 | 含沙箱内提交 |
| 后台 Shell 等待及回执 | 14 | 0 | |
| **Bun 合计** | **263** | **0** | Desktop 211，Coding 与 Core 52 |
| 离线 Chrome 交互 | 1 | 0 | 每次读取新建 Bun 进程，10 次 Diff 读取 |

依赖构建 10/10，Desktop 两个 TypeScript 配置及四份变更测试的附加语义检查均通过。13 份代码和测试文件 ESLint 零警告、Prettier 通过。自审检查授权边界、旧查询和旧统计、文件来源、固定提交、空及超限结果，`git diff --check` 无输出。

复跑命令在仓库根目录执行。Chrome 路径由环境变量指向本机已有浏览器。以下检查只针对本组。

```bash
bun install --frozen-lockfile --ignore-scripts
for pkg in link core host pet optimization-lab coding browser-devtools web server chat; do
  bun run --cwd "packages/$pkg" build || exit 1
done
bun run --cwd packages/desktop typecheck
D=packages/desktop/src
R=$D/renderer
files=($D/main/{git-services,review-service,review-service.test}.ts $D/shared/review.ts
  $R/diff/UnifiedDiffViewer.tsx $R/panels/{ReviewPanel,ReviewPanel.workspace.test}.tsx
  $R/messages/{FilesChangedCard,TaskDeliveryReview,TaskDeliveryReview.test,externalFileTargets.test}.tsx
  $R/messages/{fileChangeAggregator.ts,TaskDeliveryReview.browser.fixture.mjs})
bun run eslint --max-warnings=0 "${files[@]}"
bun run prettier --check "${files[@]}"
run_guarded() { node scripts/run-bun-test-shard.mjs --timeout 30000 "$@"; }
run_guarded $D/main/{review-service,desktop-services.review-diff,independent-review}.test.ts
run_guarded $D/main/session-workspace-service.test.ts -t 'Review|after Make primary|root_removed|authorized worktree'
run_guarded $R/messages/{externalFileTargets.test.tsx,FilesChangedCard.test.tsx,fileChangeAggregator.test.ts,fileChangeAggregator.count.test.ts} $R/{types.turn-diff.test.ts,RuntimeCapabilities.boundary.test.tsx}
run_guarded $R/{messages/{TaskDeliveryReview,AgentMessageView},cc-room/DriveAgentTaskView,panels/{ReviewPanel.workspace,useReviewAvailability,useReviewPrompt}}.test.tsx
run_guarded $R/diff/{UnifiedDiffViewer.header-only.test.tsx,UnifiedDiffViewer.review.test.ts,reviewScope.test.ts,reviewSnapshot.test.ts,parseUnifiedDiff.test.ts}
run_guarded packages/coding/src/tools/drive-agent-{worktree,git-changes}.test.ts
run_guarded packages/coding/src/integration/engine.workspace-cwd.test.ts
run_guarded packages/core/src/tool-system/builtin/background-wait.test.ts
CODESHELL_TEST_CHROMIUM="$CODESHELL_TEST_CHROMIUM" node scripts/run-isolated-node-smoke.mjs $R/messages/TaskDeliveryReview.browser.fixture.mjs
git diff --check
```

## 剩余接线与实机条件

1. **FE-14 第 2、5 条，独立后台 Shell。** `core/src/runtime/background-shell.ts` 中的 `BgShell`、`spawnBackground`、`finalize`、`settleWait`、`enqueueExitNotification` 及 `waitSnapshot` 没有记录 Git 起止点。实测观察型退出回执有执行引用、命令目录和退出码。命令可切目录，且共享树可能有其他写入者。从正文、目录、时间、当前 HEAD 或最近一次提交均无法恢复归属。执行端需在启动前由 Coding 工作树能力核对任务独占身份，存储主仓库、实际根、分支和当时提交。成功退出时再验绑定并记录终点及脏状态，同时覆盖普通通知和仅观察路径。按所属 Session、执行引用及代次持久化。共享目录、失败、取消、身份改变或不可证实时不发交付。
2. `core/src/tool-system/builtin/agent-notifications.ts` 的 `ResultPayload`、`background-work.ts` 的 Shell 投影和回执持久层需带可核验的交付引用。届时在 `desktop/src/shared/review.ts` 加 Shell 选择器，`desktop/src/main/review-service.ts` 按所有者和代次读取并复用现有授权匹配，`desktop/src/renderer/panels/BackgroundShellPanel.tsx` 仅对有交付的任务接入 `TaskDeliveryReview`。在 `background-wait.test.ts`、`review-service.test.ts` 及交付浏览器用例验证两种通知、重启、错代、跨会话、撤权、失败、换目录、共享树和末次仅文档。当前未添加无数据来源的按钮。
3. **历史快照。** `turn_diff` 有捕获目录与完整性，`renderer/app/usePanelBuckets.ts` 的 `codeshell:review-files` 只传文件列表和补丁。旧快照无法补出当时的分支和提交。若要展示轮次 Git 身份，需由执行端在捕获时记录、随事件持久化并在面板参数中透传，只作展示。补测重放、跨工作树和旧版本缺字段。当前明确提示未记录。
4. 实测基于临时同规模 Git 数据和本机离线无头 Chrome。浏览器测试将页面接口接到真实审查服务，Host 授权由单独的路由用例验证。打包 Electron 的原生窗口、真实外部 CLI 和历史候选原件尚未验证。浏览器打包出现 IIFE 下 `import.meta` 提示，Pierre 使用主线程，另有 Node 加载器弃用警告。未执行装机、对外发布或全仓检查。
