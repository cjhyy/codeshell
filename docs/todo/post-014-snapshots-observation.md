# 0.14 后续核查 · 本轮补丁来源与无模型执行观测

2026-12-15，本地独占工作树 `.worktrees/drive-codex-2mfzsuud`，分支 `codex/desktop/post014-diff-snapshots-2mfzsuud`。供总表维护者核对，未改总表或总台账。

| 项目 | 可销账范围 | 仍有边界 |
| --- | --- | --- |
| FE-12 | 原生子 Agent 独立工作树、续跑与异常保全的源码和本地回归通过 | 不迁移旧分支。硬中断可能留锁和检出 |
| TG-5 | 后台 Bash 缺少策略时拒绝受理，普通及外部 Bash 兼容性通过 | 未连接外部 CLI |
| FE-14 / O22 | [八条验收](review-diff-worktree-scope-bug-20261110.md)在可核实的本轮文件快照、现有 Git 范围和有凭据的任务交付内，源码可销账 | 老快照没有当时身份，无法回填。普通共享 Shell、无凭据任务和未提交内容没有完整提交范围。实机仍待验 |
| B12 FE-15 / O26 | 无模型调用执行的生命周期、授权分页、耗时、原因和时间线可在源码及离线环境销账 | 未重跑打包 Electron 和真实配对设备 |
| lint | 已修实际门禁失败，保留原基线与规则 | 全仓仍有 81 个已知警告 |

## 集成起点与分步提交

先读本树 AGENTS.md 和 CODESHELL.md，检查分支、状态和 worktree。初始树干净。执行 `git fetch origin main` 后 FETCH_HEAD 和 origin/main 均为 `e30110322546a847055ce9be9bcdabc0c1114126`，无漂移。从 FETCH_HEAD 新建分支后 `git merge --ff-only ec59f68d9f6207a57e4bf135a2c288266905d2b2`。未改其他 checkout，未推送、开 PR、合并主线、装机或发版。Desktop 仍是 `0.13.0-rc.1`。

`git merge-base 57ac61ccf 0d3d19cd9` 得 `0bf4954d65d5d70616eb24515c59a217492a00fd`，与抓取主线左右独有 0 / 94。B02 与 FE-14 是 `d43c1075e` 的两个父提交。指定起点相对主线为 0 / 123，94 是共同基线的计数。独立核对 `git diff d43c1075e...ec59f68d9` 的 8 个后续提交、19 个文件、增加 958 行和删除 94 行。对照[集成复核](post-014-worktree-integration.md)、[审查面板](post-014-fe14-audit.md)、[独立 Shell](post-014-fe14-shell.md)和[路线图 FE-12 至 FE-15](roadmap-0.12.0-20261203.md#L649)。

| 提交 | 内容 |
| --- | --- |
| `7904d8a29` | 原生子任务在读完 Git 状态后重新核对所属检出、分支与完整提交，补 3 个真实竞态回归 |
| `4f5871161` | Web 终端脚本 settle 的两次赋值改为顺序语句 |
| `199673d06` | 执行期来源、保存与重放、文件卡片与审查参数、真实生产者和浏览器验证 |
| `5a18c6c14` | Desktop 与 Web 执行生命周期跟随当前筛选，补取消、授权交叉分页和冷 worker 验证 |

## 19 个文件的复核与 FE-12、TG-5

- **一次审批与兼容性**。Core 的 `tool-system/{executor,permission,context}.ts`、`builtin/bash.ts` 和 `engine/run-tooling.ts` 以 pre-tool hook 处理后的本次调用为准。隔离选项只在具备能力的原生运行副本中公布，显式核准只绑定本次调用，拒绝仍优先，不复用或产生普通命令的持久许可。外部普通 Bash 可用，注入隔离字段时拒绝。普通前台路径和三种后台行为保留。无 `background_behavior` 时，无论是否指定隔离都不建树、不启动、不让出当前轮。核对 `run-tooling.visibility.test.ts`、`background-wait.test.ts` 及外部工具声明 61 / 61。
- **受理与关停**。Core `runtime/background-shell.ts` 在准备、运行、采集阶段共用一次受理的完成信号。重复关停都等资源释放。取消、启动失败和晚到的采集不得发布成功回执。Coding 的 `git/worktree/{crud,background-shell}.ts` 为专属检出保留锁归属，失败回滚不碰父目录，按库及登记原因释放自己的锁。只读检查与 Git 操作之间仍有时间窗口，硬停后的锁不据超时推断可删。
- **原生隔离与本轮修复**。Coding 的 `git/worktree/subagent.ts` 用父提交和子任务独立引用，恢复核对原路径、分支和仓库，隐藏及忽略文件不能当空树处理。对照 `crud.test.ts` 和 `integration/engine.workspace-cwd.test.ts`。新增临时仓库用 Git 的 fsmonitor 在读取 status 期间切到同提交另一分支、移动 HEAD、换掉原未使用树的分支。原版 3 项失败，可能签出失效交付或误删已换分支的检出。现在签发和撤销前都复核，失配保留检出。该检查不承诺跨进程事务。
- **回执身份**。Desktop 的 `main/cc-room/background-work-ipc.ts` 与对应测试、`main/__tests__/shell-delivery-fixture.ts`、`main/review-service.test.ts` 和 `main/task-inbox/task-inbox-sources.ts` 逐项核对。实时链接须匹配持久化的当前会话代次、workRef、shellId 和 startedAt。列表投影不增加权限，其他会话、旧代、篡改端点和撤权不获得交付。其余 1 个文件是上轮集成记录，文中硬中断等既有证据不计入本轮通过数。

## FE-14 的采集和消费

1. `core/src/engine/engine.ts` 只把已有工作区能力和运行授权接入 `file-history-hook.ts`。Write、Edit 与 Coding 声明的补丁或笔记本目标在首次读取文件前取样，结算或刷新产生新快照后复核。按回执顺序发布，对累计补丁检查前次、此次编辑前后身份一致。初次历史重放、普通流式增量不触发 Git。Core 不引入 Git 实现。
2. `core/src/engine/turn-diff-source.ts` 核对会话代次、当前项目与根、信任、配置有效性和 Host 的授权解析。先拒绝跨根，末次读后再核授权。旧会话的 Host 授权指向持久主目录，合成运行标识按实际检出生成，两者分别核对。缺授权不调用采集能力。单次观察等待上限为 1.5 秒，读取抛错、超时和授权失效只降低来源可信度，保留对话及原补丁。
3. `coding/src/git/turn-diff-source.ts` 从获准活动目录异步执行 Git，核实顶层、共同库、管理目录、分支或 detached 和完整提交。嵌套仓库、路径重定向和无法证明的登记不冒用外层身份。实测复制链接树的 .git 文件后 rev-parse 仍返回原提交，增加反向登记核对后该用例从误报分支变为无法核实。快照的 `captureSource` 为 `git` 且范围固定为 `turn-files`，或为 `unavailable` 带原因。一次提交观察没有 base/head。
4. `core/src/session/turn-diff.ts` 兼容 v1 旁文件，文件状态更新先清旧来源，异步确认只写回最近快照。挂起中断不能继承错误身份。事件写入 transcript 并进入输出日志。Desktop `main/transcript-reader.ts` 与 `renderer/messages-reducer/turnDiff.ts` 共用 `shared/turn-diff-source.ts` 的字段和路径校验。丢弃额外端点，旧事件仍能读补丁。缺字段、正文和当前 Git 状态都不会触发历史补采。
5. `fileChangeAggregator` → `FilesChangedCard` / 弹窗 → `codeshell:review-files` 的 files、diff、可选 capture → `usePanelBuckets` → `SessionPanelDock` → `PanelArea` / `PanelRegistry` → `ReviewPanel`。卡片与面板共用 `TurnSnapshotOrigin`，只标识所选补丁，混合工具预览不借用来源。采集元数据不传给 Host 作为 Git 选择器，也不参与授权、打开文件、撤销或工作区切换。未改 renderer/types.ts 或 ChatSession。

### 八项结论

| 项 | 本地源码结论及复验证据 |
| --- | --- |
| 1 目标与范围 | 新快照显示采集工作树、不同的共同仓库、分支或 detached、完整 commit 和首次修改前至最后采集的文件差异。会话目录不同时并列提示。非 Git、跨根、换分支或推进提交、撤权、证据异常和历史缺失各有提示。交付仍显示经验证的 base/head，普通 Git 查询显示实际范围及适用端点。旧轮缺失身份永久保留为未知 |
| 2 可信交接 | 原生子 Agent、DriveAgent 和显式隔离后台 Bash 仅从持久交付引用进入固定提交范围。普通共享 Shell、没有新提交、失败或无回执均不推算起止点 |
| 3 授权 | Host 按 Session、项目和现有仓库重新核准及读后复查。来源只显示。越权、错代、伪造选择器、撤权不获得额外读取 |
| 4 区分范围 | 本轮、全部未提交、单次提交、分支比较和任务交付的范围分开。卡片提示部分覆盖、工具预览及 Shell 或后台可能遗漏。同名文件按原路径，点文件名只看原轮补丁 |
| 5 恢复 | 临时 Git 先提交代码再只改文档，干净树、后续推进、移除临时检出后仍按固定端点读。独立进程冷读本轮记录后点击仍看到原分支、原提交与原补丁。提交被回收或授权丢失不能承诺可恢复 |
| 6 切换 | 更换 Session、工作树、选择器和筛选时旧结果、提交、统计不串入，过期异步结果被丢弃。新卡片清除旧来源。交付翻页仍保留该任务身份 |
| 7 大量删除 | 临时 Git 7,076 项，6,676 个历史工件删除，过滤后 400 个不同路径分 7 页。显示总数、排除和本页数。保留超限回退及单文件超限提示 |
| 8 回归 | 真实本地 Git、真实 Engine、脚本模型、Host 路由、持久化、实时和冷读、卡片与面板点击均有覆盖。外部交接用受控记录。打包界面、实机和历史候选原件仍待验 |

## FE-15 / O26 执行观测

对照[执行观测复核](execution-observation-review-20261026.md)和[路线图第 653 行的 #638](roadmap-0.12.0-20261203.md#L653)，本地对应合并提交 `94174d4fc`。原有事件查询能直接读取无请求的执行，发现两处筛选脱节。Desktop 改了会话仍读初始会话，Web 的生命周期请求没有传会话。复现时 Desktop 断言失败，Web 等待当前会话请求超时。现在 `ModelTracesView` 使用当前 query 的 sessionId、traceId，`ModelTraceExplorer` 传入与本页查询相同的 sessionId。组件按筛选键重新挂载，丢掉旧页、旧时间线和迟到结果。

- **写入**。Core 的 `engine/model-trace-scope.ts` 中 `withEngineRunTrace` 保存开始时间和最终 reason，抛错时区分取消和失败。以真实作用域中止且不发起模型调用，另开 Store 从磁盘读到一条 cancelled，起止时间在实测区间，调用数组、模型请求及模型会话计数均为空或零。没有把异常正文当成原因，也没有补造 token 或费用。
- **读取**。`ModelTraceStore.executionEvents` 直接读取 `.model-traces/events`，列表取 lifecycle，时间线按 traceId 取 lifecycle、tool、approval。检查身份、保留期、会话与可见性后分页。游标包含补齐 16 位的开始时间和 trace、event 两个完整哈希。历史事件没有 runId 时用 traceId 标识。界面只在有合法终止时间时显示 endedAt 减 startedAt。
- **项目范围**。Server `model-trace-http.ts` 和 `model-trace-history.ts` 经认证的 `/api/v1/model-traces/executions/events` 使用服务端确定的项目。无认证或读中撤权返回 401，注入根目录或无效游标返回 400。新交叉用例每个 trace 混入同会话其他库、同库其他会话和未知归属，另给其他库仅限 Panel 的前缀授权。三个同时间戳执行以 limit 1 分三页，无重漏，逐个进入时间线只见本项目本会话，均为 cancelled、37 ms。
- **Desktop**。入口经 `preload/model-trace-api`、`main/model-trace-ipc`、Host 的 activity-history 路由及 ActivityHistoryWorker 读盘。原生窗口按已有主框架信任边界访问本机历史，会话筛选只影响查询条件，不增加项目权限。配对 Web 走上述服务端范围。旧格式夹具 27 条无请求事件共用时间戳和事件 ID，当前会话 26 条，真实 Node worker 读 25 条后关闭，冷建 worker 读出最后 1 条。26 个 trace 唯一，另一会话不可混入，精确时间线、错误正文隔离和零请求计数均通过。
- **离线交互**。Desktop 验证换会话、改 trace 和 17 ms 取消记录。Web 中英各测 1280、390、320 三种宽度，验证 14 ms 记录及筛选重置。补充本地联合夹具用无头 Chrome 渲染实际 ExecutionLifecycleHistory，经实际 preload 函数、IPC 处理器及真实 worker 读旧文件。模拟窗口和 IPC 传输，子框架被拒。列表、重启后下一页、时间线、返回、上一页依次得到 25、1、1、1、25 条，耗时与每条记录相符，未展示费用或用量。

## 验证口径与复跑

Bun 1.4.5、Node 26.13.1。使用仓外临时 HOME、TMPDIR 和私有 Bun 缓存，仓内独立冻结依赖。预置跨树依赖链接留存于本树忽略目录 `out/2mfzsuud-links`，未写共享依赖。原有空 `packages/arena` 会被包边界扫描当作包，原样保留。用 `git ls-files -z --cached --others --exclude-standard` 文件清单生成独立副本 `out/2mfzsuud-source`，再次冻结安装。文档提交前对清单内 10,806 个条目逐一比较内容或链接目标，差异 0。类型检查、包边界所在的 52 组、55 组末次复验和部分定向测试使用该副本。未改 CI、测试超时、锁文件、基线或格式门禁。

### 关键命令

以下命令在隔离环境从仓根执行。测试只用临时真实 Git、脚本模型、模拟账号、受控 Host 和本地夹具。浏览器使用本机已有 Chrome 的无头模式。证据路径由运行方指向本次新建的临时目录。

```bash
bun install --frozen-lockfile --ignore-scripts
bun run build
bun run typecheck
bun run lint:baseline
bun run lint:engine-bypass
bun run lint:test-shards
bun run lint:workflow-test-paths
bun run scripts/update-external-tool-review.ts --check
node --check packages/web/scripts/test-remote-terminal-browser.mjs
node scripts/run-isolated-node-smoke.mjs packages/web/scripts/test-remote-terminal-browser.mjs --evidence "$S/terminal"
node scripts/run-isolated-node-smoke.mjs packages/desktop/src/renderer/messages/TaskDeliveryReview.browser.fixture.mjs
node scripts/run-isolated-node-smoke.mjs --test packages/desktop/scripts/execution-history-worker.test.mjs
node scripts/run-isolated-node-smoke.mjs out/obs-browser.mjs
node scripts/run-isolated-node-smoke.mjs out/2mfzsuud-obs-worker-browser.mjs
node scripts/run-bun-test-shard.mjs --timeout 30000 tests/architecture-budgets.test.ts tests/engine-bypass-guard.test.ts
node scripts/run-bun-test-shard.mjs --timeout 30000 packages/desktop/src/main/{turn-diff-source,transcript-reader.turn-diff}.test.ts packages/desktop/src/renderer/types.turn-diff.test.ts packages/core/src/engine/file-history-hook.execution.test.ts
git diff --check ec59f68d9 HEAD
```

两个 out 脚本仅保留在本地。前者在隔离进程内设置 CODESHELL_TRACE_WEB_QA_DIR 为其临时 HOME 下的 qa，然后直接导入 `packages/web/scripts/test-model-traces-browser.mjs`，防止默认输出目录碰到旧证据。后者是补充的组件到 worker 联合验证。持久回归在仓内对应测试文件，不依赖这两个脚本。

### 红绿记录与定向结果

- **集成**。守护 runner 的 Coding CRUD 23、Core 后台等待和 Bash 及可见性 65、真实 Engine 子任务工作树和恢复 16、Desktop 回执与审查服务 72，合计 176 通过。正常、失败、取消、撤权、重绑、持久化失败和锁变化均有用例。
- **终端**。修复前 `bun run lint:baseline` 退出 1，ESLint 定位 `packages/web/scripts/test-remote-terminal-browser.mjs:229:23` 的 no-unused-expressions 从 0 到 1。仅将逗号表达式换为顺序赋值，保留 100 ms 采样和连续静止 1,000 ms 条件，手势未改。脚本语法、离线 22 种布局、remoteAppSync 与桌面终端 46 项均通过。原生终端测试直接跑和尝试 NODE_PATH 均因缺 react-dom/client 无法加载，改用本树忽略目录中的隔离副本和本树 Web 依赖，5 项通过。没有编辑手机端文件。打包夹具提示缺 expo/tsconfig.base，未做 Expo 或设备验收。
- **快照**。先修正测试提供者的 ToolSearch 探测，确认生产事件 5 项失败。生产端接通后还剩 1 项冷读失败，随后修通投影。另复现并修复旧会话活动根误拒和复制链接误认。核心文件历史与快照 43 项、卡片和审查 77 项、面板传递 39 项、最终生产者与重放及授权 36 项均通过。包括日志逐帧读取、100 字节与 1 MiB 载入、同名文件、detached、非 Git、嵌套、跨根、采集中换同提交分支、撤权、重放不再探测及读取故障。浏览器夹具由真实 Engine 写入，随后提交、换分支、改同名文件，另起进程读取 transcript。最初用 body 文本读取异步渲染的补丁不可靠，改为等待实际补丁元素。最终卡片与面板显示原身份，事件 diff 与原补丁相等，点击未触发额外 Git 请求或打开文件。连同交付刷新和重开共 24 次 Host 读。该浏览器夹具直接把事件传给面板，实际 Dock 链路另由组件回归覆盖。
- **观测**。Engine 与 Store 28 项，HTTP、API、IPC、授权和 worker 原 21 项外加 1 项交叉授权，Desktop 交互 30 项，共 80 项通过。Node 真实 worker 和两组无头浏览器另计。定向项与下方 CI 分组重叠，不累加。
- **静态检查**。构建及 12 个工作区 typecheck 通过。实际 lint:baseline 复跑通过，81 个已知警告。36 个代码及夹具文件分批 ESLint 零警告，34 个 Prettier 通过。`engine.ts` 与 `index.capability.ts` 原有格式差异按修改前后对比，未扩大重排。额外用 TS 编译器检查通常不在包检查内的测试，新增诊断 0。既有诊断按同一选项对照，engine.model-traces 8 → 8，ModelTracesView.interaction 4 → 3，model-trace-http 31 → 31。架构预算与 Engine 入口定向 7 项、入口扫描、分片覆盖 2,965 个文件且最大 57 / 60、工作流 239 条路径和 git diff --check 均通过。

- **Desktop Node 套件**。隔离 runner 不接受额外的并发控制参数，改按文件顺序执行 `node scripts/run-isolated-node-smoke.mjs --test packages/desktop/scripts/<名称>.test.mjs`。activity-history-worker 3 项、execution-history-worker 1 项、session-transcript-cache 27 项、review-draft-response-gate 37 项、review-operation-diagnostics 14 项，共 **82 通过，0 失败，0 跳过**。其中已含上文真实 worker 冷重启用例。

### 受影响的本地 CI 分组

按 `scripts/run-unit-tests.ts` 从当前工作流解析分组，逐组执行 `bun run test --shard <编号>`。无单独 Git 索引的源码副本按原树 `localTestPlan` 展开的完整文件参数调用同一守护 runner，使用原 30,000 ms 参数。只计算每组末次完整报告。6、30、55 组对最终改动重跑。没有改工作流或通过扩大超时取得通过。

共 **23 组，10,108 通过，0 失败，7 跳过**，各组文件计数合计 942。定向复跑和 Node 套件没有计入这个合计。

| 分组 | 编号 | 通过 | 失败 | 跳过 |
| --- | --- | ---: | ---: | ---: |
| Core Engine | 5, 6, 8, 10 | 1,772 | 0 | 3 |
| Core 其他 | 17, 21, 99 | 970 | 0 | 0 |
| Desktop | 25, 28, 29, 30, 31, 36, 39, 40, 73, 77 | 3,711 | 0 | 0 |
| Coding、Host 和仓级检查 | 46, 47, 50, 52 | 2,233 | 0 | 4 |
| Server、Web | 55, 60 | 1,422 | 0 | 0 |

跳过项为第 10 组真实模型续跑相关 3 项，第 46 组真实外部 CLI 3 项，第 47 组 Linux 专用目录句柄检查 1 项。本地没有用脚本结果替代这些实测。Chrome 终端留有 Expo 基础配置警告，审查夹具有 IIFE 下 import.meta 与 Node 加载器弃用警告，未验证打包后 Pierre worker 性能。

## 交接与实机门槛

1. 在获准的打包 Electron 上，以原生主窗口、实际 preload、Host 和工作区授权，从父会话 main 切到独立检出，分别检查卡片与停靠面板。做同名文件、换分支、撤权、关闭应用后冷重开，确认快照只读原补丁，切换 Git 范围必须重新核准。用真实受控后台任务检查已提交和残留脏文件、失败和取消分支。对支持的平台另测 Windows 路径、链接工作树、真实沙箱和硬中断留锁。
2. 在相同获准环境从会话入口进入无模型执行历史，走真实主窗口、配对项目和设备，测试同时间戳翻页、撤权和重启，确认耗时、取消原因、时间线和零模型计数。对触屏终端须另做设备手势和原生滚动验证。
3. 未操作真实服务、用户窗口、外部模型或账号，未做旧历史回写、真实历史候选原件比对、发布包或远端全 CI。工作树和提交均留本地。范围外的并行分支、版本、总表和总台账未变动。
