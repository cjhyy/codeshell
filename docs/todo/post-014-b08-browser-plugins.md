# 0.14 后 B08 浏览器与插件独立交接

2026-12-15，工作树 `.worktrees/drive-codex-2o5ts4ht`，分支 `codex/desktop/post014-browser-plugins-2o5ts4ht`。本轮单会话完成核查、实现和复核。建议按源码口径销账 **N39、N40、N41、N42、N46、N47、N48、N49**。PL-3 的结论依赖本分支调度修复。其余七项沿用已落地的实现。候选验收见文末。

## 输入与提交

先读本树 AGENTS.md、CODESHELL.md、[首次组合交接](post-014-combined-01.md)、[批次台账](post-014-batch-audit.md)、[0.12 路线 §5.2、§5.3、D12、D13](roadmap-0.12.0-20261203.md)、[原生插件更新方案](codeshell-native-plugins-update-plan-20261126.md)、现行插件指南和架构第 06、08、16 章。主目录的 1.0 路线 A.3、DK-16、CR-14 仅作只读交叉核对。旧问题表与交付状态冲突时，逐项查本树生产入口和调用结果。

- 原隔离树干净。开始和交接前执行 `git fetch origin main` 都得到 `e30110322546a847055ce9be9bcdabc0c1114126`。从该对象新建无跟踪任务分支，`git merge --ff-only c22db501cc1b02cc6dcbb6206b8e0dfc965a80b8`。主线未漂移。到 D `0bf4954d65d5d70616eb24515c59a217492a00fd` 的左右计数为 0 / 94。根包和 Desktop 仍为 `0.13.0-rc.1`。
- A `455f8d0add3b32864e3c27fc3dde876ff92db078`、B `3880e04db2d18c51c707d1c8025441a4db31d35c`、C `d51a551c731e9a19540306d18e1350655453fe32` 都是候选祖先。A/B 共基 `57ac61ccf`，AB/C 共基 D。`git merge-base --all e4d6b4704 c22db501c` 仅有 `e4d6b4704c52c415538936f71aa9b1b3bdb03538`。三点差异共 9 文件，+251 / −9。
- `ea1835ddf86ebb11a9c361b769348f0a394d2d8d` 只改第 5 组后台输出测试。
- `60afcef639d4300c6e0f8d4522e94a2cb41a1659` 修复 Desktop 插件自动化并加 Host 回归。
- `a230f3888294125e008390b729a3d1ffe991b3c5` 更新[原生插件指南](../native-plugins.md)的三类 Host API、默认组合换代及回退开关，校正[第 08 章](../architecture/08-desktop-main.md)的授权时长、分区与定时接管。第 1 节为历史进程图，保留原始语境。

## 三路合并后增量复审

将首次组合交接与其余 8 个实现或测试文件逐项比对。没有发现需要回退的组合改动。以下保留原结论，不另计本批增量。

| 原键 | 复审路径与本次证据 | 保留边界 |
| --- | --- | --- |
| N133 FE-12 | Coding `git/worktree/subagent.ts`、`crud.test.ts`。状态读取阶段改分支、改 HEAD、改未用树均保留。检查未跟踪和忽略文件，终检后仅最终非强制 Git 删除使用 `-c core.fsmonitor=false`。监视器不能在 Git 内部状态复查时再次换头。临时 Git、真实 Engine 配脚本模型、恢复、失败、取消、独立提交及 Host 交付均复验。 | 对其他独立写入者没有跨进程原子保证。硬崩溃残留仍须人工核查。 |
| N135 FE-14 / O22 | Coding `git/turn-diff-source.ts` 仅在 Windows 转换 Git 输出的前三个路径。Desktop `main/turn-diff-source.test.ts`、`renderer/messages/fileChangeAggregator.ts`、`shared/turn-diff-source.ts`、`renderer/app/usePanelBuckets.subagent.test.tsx`。临时链接树中 `lib\same.txt` 与 `lib/same.txt` 冷读保持两份补丁。盘符与 UNC 的斜杠卡片保留原始来源，拒绝相似前缀和两类上跳。核对 Host 交付、分页与来源变化。 | 沿用八条有证据范围。无历史身份或交付收据不补造，未提交内容不冒充已交付提交。Windows 仅字符串和组件。 |
| N136 FE-15 / O26 | Core 模型追踪存储、Server HTTP、Desktop 交互与冷 worker 均通过。旧事件只有生命周期也能分页，26 条同时间记录跨两页，执行、请求和付费用量分别展示。 | 打包界面与配对设备仍另验。 |
| N120 OT-2 / D17 | `engine/turn-model.ts` 以五个方法限定依赖，无 Engine 门面导入。前后用同一 TS ESNext 转译，输出字节一致。分组 5 导入边界、Host 队列、Web、V2、脚本模型与冷进程覆盖独立单轮参数、后续配置、失败、取消、排队及重开。 | 保留原三路结算与显式重试。未知结果不自动重发，不重复计算移动端共测。没有重跑外部代理真机链路。 |

### 第 5 组先红后绿

在 `packages/core/src/engine/engine.background-output.test.ts` 中令合成提供方阻塞真实子任务。启动真实 `AgentHeartbeatPinger`，测试周期 5 ms，先断言队列仅有对应子任务的进度，且不可唤醒。释放子任务后，旧的长度等于 1 的条件立即误判，显式后台和自动超时两例均在 `assertLateOutput` 读到 `undefined`，原文件 2 过 2 败。三处等待都改为匹配最初启动的子任务 ID、`kind=result` 和 `delivery=idle-drain`。保留原输出、唤醒、续跑断言和超时，未改生产心跳或主引擎。该文件与导入边界 6 过，分组 5 全过。复现了可导致误判的时序，不能反推每次历史偶发失败的具体起因。

## B08 逐项结论

| 增量 | 生产路径 | 本次核查及结论 |
| --- | --- | --- |
| N39 CT-1 | #553 `66581f684`，内置 `browser-runtime/dispatch.ts`、`built-in-handoff.ts`、`browser-driver/automation-host.ts` | 三个旧 shared 文件 `tab-control`、`tab-control-shared`、`browser-source` 和无生产引用的测试钩子已退役。源与构建后 `prompt/sections/browser.md` 相同，说明内置页和接管。授权、调度、工作区回归通过。 |
| N40 CT-2 | #572 `6766b178c`，`computer-use/desktop-setup.ts` 注册停止快捷键并安装输入控制，`browser-driver/input-control.ts` 接入共享闸门 | 聚焦面板让位，隐藏页和观察独立，停止后恢复不会放行旧输入。核对会话、窗口、标签、临时授权过期、跨轮授权、撤销、重新选中和子目标退出。仅模拟输入活动与快捷键。 |
| N41 CT-3 | #645 对应交付 `d1f20014b`、`84c9cc219`，`host/composition/automation-worker.ts`、`automation-handoff.ts`、`NativeAutomationClient`、`AutomationBrowsers`、`browserTakeovers`、`main/index.ts` 通知路由 | 有会话的独立任务在需要人工验证的快照或接管请求后揭示同一窗口，在下次模型调用前等待。临时回环网页与替身租约、通知接收器实测一次通知、错会话和错令牌拒绝、等待时零点击、并发两次交还只恢复一次，读新页一次。关窗、取消、调度断连都不续跑。分组 76 另验触发去重和未知结果不重跑。无接管卡的上传等仍报告阻塞，已有会话续跑沿原链路。 |
| N42 CT-5 | #554 `fa22ec076`，`main/shell/workbench-window.ts`、`browser-runtime/automation-partition.ts` | 扩展和原生通信宿主已退役。两种旧启动参数在 Electron 替身中各调用一次 `app.exit(0)`。D12 留到 0.13 的主动迁移器已由 `0f076e42e` 删除。按任务哈希分区，只有 `-imported` 目录的 `codeshell-automation-storage-v1` 普通文件内容为 `complete` 才复用。部分导入报错且原数据未改。未访问旧资料，未改其他用途的 Playwright 依赖。 |
| N46 PL-1 | #534 `85833d2e9`，`pluginHookIntegrity`、`loadPluginHooks`、`pluginContent`、CLI `plugin-hook-diagnostics`、Desktop 详情 | 对临时旧式插件执行构建后 CLI 本地安装和强制更新，缺失脚本从 `first.js` 变为 `next.js`，两次都显示未知事件和不支持的类型。详情读取到三种原因，组件覆盖没有可运行 Hook 的情况。脚本后来补入与声明审批按现有契约分开。 |
| N47 PL-3 | 见下表和调度修复 | H1、N2、PN 逐项查生产路径，补齐 H1 调度端后可销本批源码。DK-16 两个界面入口已存在。 |
| N48 PL-4 | #576 `a62358712`，TUI `plugin` 命令、Core 创作入口、`packages/coding/plugin-authoring/` | 构建后 CLI 跑 `init`、`validate`、`dev`、`test-hook`。保留非空目录，错误声明明确失败，`publish-policy` 回放要求确认，`work-clock` 本地调试、坏编辑、代码与声明换代、退出均通过。`definePlugin`、作者指南和写作 skill 随包提供。 |
| N49 PL-5 | #563 `4641ef382`，`SettingsPage` → `NativePluginSettings` → 用户设置，`desktop-worker-environment` → `composeWorkerModuleEnv` | 默认开启，显式关闭清除 worker 的 `CODE_SHELL_NATIVE_PLUGINS`，关闭或无 worker 时不发状态查询。组件实测开关双向写用户作用域、读取失败重试与保存失败反馈。构建后 stdio worker 验证仅 Host 请求时启动已批准插件。第 06、16 章已载明重启生效、审批保留与进程权限。 |

### PL-3 逐项生产接线

核查基于本地历史。#747、#748 有合并节点 `ef2971c39`、`3370c9d0b`。#749–755 和 #645 按对应功能提交、祖先关系及本树可执行入口核对，不推断远端 PR 或 CI 状态。Core 的 `plugin-sdk.ts`、`plugin-runtime/child-main.ts` 和 `worker-integration.ts` 提供进程、声明与会话上下文。Desktop 的 `worker-host-runtime.ts` 把 `desktop/capability` 交给 `AgentBridge` 的专用处理器。面板调用仍走会话的 Panel 桥。

| 能力 | 已纳入的实现 | 实测 |
| --- | --- | --- |
| H1 `notifications` | `ea505b8d7`，`native-plugin-host-capabilities.ts` | 临时插件子进程、通知替身验证允许、撤回、换代、无效参数和限流。成功只表示接受，系统未送达时仍有应用内回退。 |
| H1 `external` | `cd890fd43`，`external-host-action.ts` | 确认具体 HTTPS 目标或工作区真实路径。无会话、取消、拒绝、路径替换、撤权都不能产生桌面动作。打开和显示操作仅记录到内存。 |
| H1 `automations` | `c9eafc8bb`、`7fcc4910c`，`automation-host-action.ts`，本次 `60afcef63` | 创建即使在完全访问模式也要求显式确认。按会话确定范围，默认只读，重放去重，摘要不泄露提示词，过期和撤销拒绝。 |
| N2 `tools.call` | `7fd629868`、`320a509d5`，`core-services.ts` 与当前工具执行器 | 临时子进程从所属会话嵌套调用，继续经过 Hook 与审批，保留授权来源。 |
| N2 `llm` | `95959e66f` | 合成模型单独授权、限流、用量归触发会话。 |
| N2 `sessions.read` | `4e3ea4590` | 会话读取需独立授权，限定所属工作区。 |
| N2 `events` | `6745f6481` | worker 观察者按序只读投递生命周期事件，受当前授权约束。 |
| N2 `session.inject` | `abf95650f`、`81d528bf1` | AgentServer 与真实本地 Engine 验证插件归因、记录与唤醒分离、跨会话检查和打开期间撤权。 |
| PN `panels` 与 `panel:<app-id>` | `42345a79b`，`panel-host-action.ts` → `AgentBridge` → `panel-app-bridge-agent-tools.ts` | 列举/打开与工具调用分别授权。真实脚本插件覆盖精确写工具确认。另用私有 Marketplace worker 与模拟 guest 串联，授权后调用成功，陈旧摘要、失效文档、声明变化和撤权拒绝，错误 guest 回复无效，工具错误回传且释放待处理调用。 |

**DK-16 与 #565。** `0f076e42e` 已含 `NativePluginCapabilities` 和 `NativePluginCompanionPanel`。详情通过 preload `native-plugins-api`、`plugin-library-ipc`、Host `marketplace-worker` 传安装键、作用域、能力和预期摘要。临时 React 组件用确认和提示替身验证拒绝不写、授予、撤回、未知能力不可授、旧摘要失败后保留原状态。配套面板区分缺失、不可用、读取失败、未启用和可开，管理按 app ID，打开传项目及面板描述符，失败有提示。通过构建后 TUI 的同一审批入口，5 个 Core 和 5 个 Host 声明逐个授予、重读、撤回、重读。面板另装另批，不合并审批。`ee54b20eb` 默认支持晚批准与新声明换代，忙会话在轮次边界采用新组合。关闭换代开关仍立即响应撤销。第 97 组覆盖失败、熔断、重启和进程回收。未按旧文案重复造界面。

### 调度缺陷与回归

- **红**。原 Main 动态加载 `native-plugin-automations.ts` 并调用进程内 `automation-service`。生产只有 `main/task-inbox/task-storage-worker.ts` 所在存储线程的 `attachCronStorage` 绑定调度器。同进程注入可成功却没有业务端口调用。分离真实存储线程，以临时批准插件和会话发送合法创建请求，得到 `OPERATION_FAILED`，端口调用为空。先加 `host/automation/host-scheduler.test.ts` 回归，旧调度端报 `Unknown automation operation`，5 过 1 败。
- **绿**。随 `NativeAutomationClient.bind` 装入并随断连注销调用端。沿现有 `automation/command` → `desktop-host/utility.ts` → `HostScheduler` → `storage-owner.ts`，传递受限的 `nativePlugin` 请求。用单次请求的随机授权标识回查原 worker，连接关闭时取消。持久会话读取后复验调用方，写前复核许可、截止时间、用户开关和插件摘要授权。沿用原会话范围、幂等键、写入策略及摘要过滤。没有第二个调度器、公共 Core API 变更或新增 renderer 权限。
- **复验**。调度回归 6 过，连同相邻存储用例 16 过，完整分组 76 通过。临时测试使用真实 `NativeAutomationClient`、消息端口、`HostScheduler` 和独立 Worker，替代 Electron 与业务转发适配层。两次同 ID 创建加一次列表共进入 Host 三次，只写一条任务。撤权后拒绝，未启动任务。持久回归与临时跨线程验证分别记录。测试切换临时数据根时必须重建缓存的项目存储，已在用例前后对称处理。

## 隔离、命令与统计

macOS arm64，Bun 1.4.5、Node 26.13.1。原树预置的依赖链接保持原状。用 `git checkout-index --all --prefix=…` 导出仓外快照，私有 HOME、TMPDIR、应用根、独立依赖和包缓存副本。快照单独建索引，按任务树跟踪清单执行 `git update-index --add -z --stdin`，两边 `git ls-files -sz` 逐字节比较，并核对 `git write-tree`。输入树 `3960b7d7c96c69561ecad21197e7f792c59d5ac2`，交接前 10,824 项树 `6c260ec91d2ff4c46ae174e96b1a68e6d9dd3bdc` 一致。临时探针放在测试副本，验证后移出，未提交进仓库。

清空继承环境，审核进程入口，通常用外层 Seatbelt 禁用真实用户目录、非回环网络和真实应用启动，仅放行受控路径及系统工具。模型、外部运行时、Electron、通知和外链使用本地替身。构建与大分组串行。以下命令在相同隔离条件下执行，分组按实际 workflow 选择。

```sh
bun install --frozen-lockfile --ignore-scripts
bun run build
for n in 5 30 31 38 39 76 77 95 96 97
do
  bun run test --shard "$n"
done
node scripts/run-isolated-node-smoke.mjs scripts/smoke-native-plugin-authoring.mjs
node scripts/run-isolated-node-smoke.mjs --test packages/desktop/scripts/execution-history-worker.test.mjs
bun run typecheck
bun run lint:baseline
bun run lint:test-shards
bun run lint:workflow-test-paths
bun run lint:engine-bypass
git diff --check e4d6b4704 HEAD
git diff --check c22db501c HEAD
```

| 完整分组 | 文件 | 最终通过 |
| --- | ---: | ---: |
| 5 | 48 | 244 |
| 30、31 | 48、34 | 485、330 |
| 38、39 | 29、31 | 343、327 |
| 76、77 | 57、36 | 608、432 |
| 95、96、97 | 45、8、4 | 365、85、107 |
| **合计** | **340** | **3,326，0 败，0 跳过** |

定向测试统一前缀为 `node scripts/run-bun-test-shard.mjs --timeout 30000`，按下列文件分次运行。425 项按最终逐例结果计，不重复相加红测、复跑和分组内的回归。

| 文件或筛选 | 通过 |
| --- | ---: |
| Coding `git/worktree/{crud,diff,query,slug}.test.ts` | 42 |
| Coding `integration/{engine.workspace-cwd,session-manager.workspace-resume}.test.ts` | 10 + 6 |
| Desktop `main/review-service.test.ts`、Coding `tools/drive-agent-git-changes.test.ts` | 57 + 1 单独复验 |
| Core `engine/turn-loop-abort`、Server `mobile-remote/turn-queue`、Desktop `main/mobile-remote/{session-v2-input,turn-queue-host}` | 95 |
| Desktop `handle-client-event.test.ts` 加 `-t 'turn model\|a phone effort'`（正则二选一），Web `useRemoteApp.turnQueue.test.tsx` | 2 + 12 |
| Core `model-traces/store`、Server `model-trace-http`、Desktop `ModelTracesView.interaction` | 64 |
| `tests/plugin-{load-hooks,command-hook}.test.ts` | 21 |
| Desktop `main/{automation-service,capability-modules-env,plugins-service,reviewed-local-plugins}` 及 `preload/plugin-hook-approval.contract` | 41 |
| Core 与 Web `browser-takeover`、Desktop `main/browser-host/index` | 15 |
| Core `protocol/{server.session-message.integration,chat-session-manager.lifecycle}`、`index.exports` | 27 |
| `tests/{architecture-budgets,package-boundaries,engine-bypass-guard}.test.ts` | 28 |
| `tests/module-lifetime-worker.test.ts` | 4 |

另有 Node 冷历史测试 1 过，作者 CLI smoke 通过。经守护测试入口运行的临时探针 11 项通过，分为调度跨线程 1、浏览器及分区 5、旧启动参数与插件及面板桥 3、React 组件 2。另用临时目录执行构建后的 `node packages/tui/dist/cli/main.js plugin install <本地目录>`、`plugin update legacy --force` 和 `runPluginCommand` 检查诊断、授予与撤回。探针和 CLI 不并入完整分组。

- 安装 946 包，构建和 12 工作区 typecheck 通过。私有 bin 初缺 `bunx`，补上指向同一私有 Bun 的入口后重跑，基线 81 条既有警告，改动的 6 个 TS 文件单独 ESLint 和 Prettier 通过。分片覆盖 2,968 文件，最大 57 / 60，工作流 239 条字面路径全部存在。架构与引擎入口检查通过。
- 初次隔离策略拦截系统卷信息查询、模型选择和设置重试夹具。复核后仅开放系统查询和私有测试目录中已读过的合成脚本。第 97 组初跑 105 过 2 败，外层沙箱下系统 `ps` 不可用。复跑仅允许查询本轮临时 PID 记录，校验插件进程标记并回传真实父进程 ID 和命令行，107 过。首跑残留仅终止核实属于本轮的测试子进程。
- 嵌套 `sandbox-exec` 连运行 `true` 都报 `sandbox_apply: Operation not permitted`。工作树两文件首跑 14 过 2 败，Review 与归因首跑 57 过 1 败。对需要产品 Seatbelt 的合成模型用例，改用临时 `--preload` 检查子进程、临时 cwd 与固定脚本，禁用外部请求，保留实际 Git 和产品生成的沙箱。Engine 工作树文件全 10 过，恢复文件常规隔离全 6 过，Review 失败项以 `-t 'sandboxed wait_for_exit'` 单独通过。未改原断言与超时。单项复验未选择的 42 项已在首跑覆盖，手机冷启动筛选另有 70 项未选，组件临时探针过滤旧示例 1 项。
- 未运行第 6 分片、含不确定外部入口的整组、`e2e-external-session-acceptance.mjs`、Electron E2E 或打包安装。没有启动真实 Claude、Codex、外部代理、真实桌面与浏览器，没有访问真实用户资料、使用真实凭证、投递真实通知或打开外链。此次没有远端 CI 结果。

## 交给集成与候选验收

1. 集成者按本分支基点和提交顺序复验，重点复查 `automation/command` 的唯一存储写入者、原 worker 授权回查和重连取消。临时探针使用了消息端口和业务转发适配器，完整 Electron 监督器、真实系统投递与正式包冷启动仍待候选。没有需要其他组先改的公共接口。
2. B14 / RL-7 保留 O05/R03 弹窗导航与外链来源，O29/CUA 与 O04 同场验多屏、遮挡、全屏停止、原生表单及物理输入。CT-3 验真实窗口揭示、通知点击、交还与不重放。RL-5/7 保留 Windows Git、PID 回收与开关，三平台正式插件包、真实安装配套面板、系统权限、熔断与升级。不得以本地模拟抵扣。
3. DK-16 对应 A.3 P1/P2 的入口已有，未另计新主键。无工具上下文仍不能调用需确认的动作或面板，保留 `SESSION_REQUIRED`。可选 CR-14 的 Hook 上下文与审计、通用目录、签名分发、进程沙箱、其他宿主、浏览器包和统一审批均不在本批。未恢复 D12、D13 已撤销或延期的功能。
4. 本次 A/B/C 清单未包含另一分支 B06a 数据。只交付上述八个增量 ID 和原项范围复核，不推算最新全局数量。未改 TODO.md、总台账、CI、锁文件和其他并行组文件。保留本地分支供集成，不推送、不合入主线。
