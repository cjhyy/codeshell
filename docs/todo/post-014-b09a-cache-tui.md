# 0.14 后 B09a · 缓存、命令行与 B08 复核

2026-12-15。分支 `codex/perf/post014-cache-tui-2oz57ehc`，工作树 `.worktrees/drive-codex-2oz57ehc`。建议本批新增销账 **N78 PF-1、N79 PF-2、N81 PF-4、N137 FE-16**，按源码和本地夹具验收。**N82 PF-5 保留**。B08 八项沿用原 ID，N47 依赖本次补丁。N80 PF-3 和 N83 PF-6 仅交叉复验。ME、PF-8、PF-10、PF-11 留给另批，不推算全局余数。

## 输入与集成顺序

已读 AGENTS.md、CODESHELL.md、[B08](post-014-b08-browser-plugins.md)、[组合交接](post-014-combined-01.md)、[批次台账](post-014-batch-audit.md)和[路线 §5.7、D15、FE-16](roadmap-0.12.0-20261203.md)。以下编号与合入信息均按本地历史，未推送或查询远端 PR 检查。

- 在独占清洁工作树从抓取的 `origin/main`（`e30110322546a847055ce9be9bcdabc0c1114126`）建分支，随后仅快进到 `7098ebe761e1f37ce1f9b32d8ee52546b4a896bf`。主线是本地集成 `0bf4954d65d5d70616eb24515c59a217492a00fd` 的共同基点，后者多 94 个提交。包号仍为 0.13.0-rc.1，未发布。
- 交接前再次抓取，主线前进 57 个提交到 `405a25d0fc6442b1bae1f9c1be366d63dfaa685c`。它仍是 0bf4954d6 和 7098ebe76 的祖先，分别相差 37 和 119 个提交。主线新增涉及 AgentBridge 的变动已包含在指定输入，无需重放，未变基。
- `merge-base(c22db501cc1b02cc6dcbb6206b8e0dfc965a80b8, 7098ebe76)` 是前者。逐个审阅增量 9 文件（+384 / −39），含第 5 组测试、Host 的 commands、storage-owner、host-scheduler 测试、Main 的 main-automation 与 native-plugin-host-capabilities，以及原生插件指南、第 08 章和 B08 交接。没有改总表、总台账、CI、锁文件或并行组代码。

| 本批提交 | 独立变化 |
| --- | --- |
| `bd6f02da35035140a84521447bece2d0e816a166` | B08 插件自动化撤回、断开与锁内复验 |
| `94dd476c79cdbb7f4d6d8e7e721e245110bace47` | PF-2 补跨进程截断、恢复、同 ID 重建回归 |
| `2ab360a9e083f69282f201684b39ae16be80fd1a` | PF-4 切换列表订阅及可见选择范围 |
| `02da174d7248f659c2fa39f2534ff094339dbdaf` | FE-16 保留 run 前的顶层推理强度 |
| `451b0444c6d40515e7184663e3e4c69c4b4adda7` | PF-5 原生插件声明的有界读 |
| `ba40f4338e0709a0e8c39d60ae1be4d5492d4721` | PF-5 设置文件增长后禁止覆盖 |

## B08 复核

第 5 组 `engine.background-output.test.ts` 用真实 `AgentHeartbeatPinger`（5 ms）在子任务阻塞时观察同一子任务的 progress，验证 `hasWakeableResults` 仍为假。三处等待均要求所属子任务的 result、idle-drain 投递，保留旧输出在下一轮启动后仍可恢复的校验。未改通用 Engine 或第 6 组。

| 既有主键 | 本轮生产路径与证据 |
| --- | --- |
| N39 CT-1 | `browser-runtime/dispatch.ts`、`built-in-handoff.ts`、`browser-driver/automation-host.ts` 仍走内置页。旧 shared 的 tab-control、tab-control-shared、browser-source 已退役。分片 30、31 覆盖选页、会话和工作区边界。 |
| N40 CT-2 | `computer-use/desktop-setup.ts` 安装停止快捷键和 `browser-driver/input-control.ts` 的输入控制。模拟聚焦、让位、停止、旧信号、观察和后台页，未发送系统输入。 |
| N41 CT-3 | `host/composition/automation-worker.ts` → `AutomationHandoff` → `NativeAutomationClient` → `AutomationBrowsers` 与接管回执。分片 76 核对同一回执等待、通知一次、交还后新快照一次，关闭或错配不续跑，未支持操作继续失败。 |
| N42 CT-5 | `shell/workbench-window.ts` 对旧扩展和原生通信启动参数直接退出。迁移器已退役。临时 `automation-partition.ts` 探针验证按任务隔离，半成品标记被拒绝且原样保留，只有 complete 才复用导入分区。 |
| N46 PL-1 | `pluginHookIntegrity` → `loadPluginHooks` → `pluginContent` 和 CLI 诊断、Desktop 详情。复查缺脚本、未知事件、不支持的类型以及审批隔离。安装更新、命令 Hook 与预加载审批测试使用本地夹具。 |
| N47 PL-3 | H1 通知与打开动作由 Main 复核，自动化见下。N2 的 `core-services.ts`、模型和会话读取器、worker 事件观察者分别验证工具审批、用量、作用域及只读事件。PN 经 `panel-host-action.ts`、AgentBridge 和 `panel-app-bridge-agent-tools.ts` 区分 panels 与逐应用调用授权。DK-16 的能力和配套面板入口沿用原交接，未重做系统界面验收。 |
| N48 PL-4 | TUI plugin 命令、Core 创作接口和 `coding/plugin-authoring`。构建后作者 smoke 用临时 starter、publish-policy 和 work-clock 覆盖 init、validate、test-hook、dev，含非空目录拒绝、坏编辑与声明换代。 |
| N49 PL-5 | `NativePluginSettings` 写用户设置，`desktop-worker-environment` → `composeWorkerModuleEnv` → `agent-server-stdio.ts`。默认开启，显式关闭清掉启动标志，关闭或无 Worker 不查询运行状态。重启生效与既有审批保留沿用原契约。 |

### N47 补丁必须随集成带入

1. `preparePluginAutomationCall` 对具体计划强制显式确认，全访问也要确认。原 Worker 发送后取消只结束本地等待。Main 仍可能执行，存储端等待锁后也会越过截止时间。首轮 `runtime.test.ts`、`worker-host-runtime.test.ts`、`host-scheduler.test.ts` 三项定向为 0 过 3 败。真实子进程持有同一目录锁至到期后，旧实现成功创建 blocked。
2. 继续复查 `desktop-host/main-worker.ts`，退出到再启动之间代号不递增。补测退出与 Host 断开后的旧帧，显式取消通过，另两项失败，分别出现两次和一次模拟写入。修复后上述五项 5 过 0 败，按名称过滤 75 项。Worker 的 AbortSignal 随私有能力调用转发，取消发无 id 的撤回通知。AgentBridge 在退出、启动异常和终止时撤回在途调用。Main 对失败或撤回的 id 保留至原截止时间，最多 512 条，窗口至多 4 秒。
3. `NativeAutomationClient.bind` 合并连接和单次调用的取消信号，沿已有 `automation/command`、监督器和 `HostBusinessCalls` 撤回许可。`HostScheduler` 转发给独立存储线程。生产只有 `attachCronStorage` 绑定调度器。读取持久会话后回查 Worker，锁内写前再次查时限、开关、安装键、摘要与授权，再原子领取许可。成功重放由会话和请求 id 的 creationKey 去重。已领取并落盘的写入不承诺回滚，断开时未知结果需重读。
4. 另用真实私有路由、默认能力加载、消息端口、业务转发适配器及独立存储 Worker 联测。7 次业务调用覆盖同 id 创建两次、列表、换代、撤回、撤权和断连，撤回重放未重入，离线拒绝，摘要无提示词，最终恰好一个只读任务，实际调度执行零次。Electron、浏览器与通知均为替身。
5. 加跑真实 AgentBridge 构造器和订阅入口，注入本地 Worker 驱动，在调度在途时直接调用生产 onExit 回调，代号未变时仍验证业务 signal 已取消且共享许可为 −1。切代后重放原 id、断连后重放原 id 都未再进入业务端。这一轮 8 次业务调用，仍只有一个只读任务。连分区探针 2 过、36 次断言。

## B09a 逐项证据

### N78 PF-1

#559 `c570885c5` 的实际入口为 Server `panels/http.ts` 注入 `management.runtimePanel`，`runtime.currentPanel/authorized` 每次检查所有者、范围、根目录、启用状态和修订。Core `panel-apps/installer.ts` 的 `inspectRuntimePanelApp` 读取选中包，`inspectInstalledPanelAppSource` 只在物理文件树身份一致时复用已校验副本，返回独立克隆，上限 64。Server 复用最多 32 个修订，键含摘要、安装来源、路径、时间、绑定、禁用和项目 pin，异步检查前后重读 pin。兼容性实时计算。

临时项目中两种 projectPackages 设置分别交错运行 48 对 `snapshot(id)` 和 `runtimePanel(id)`，每次核对启用、权限、修订。另一管理实例将权限从 storage 改为 context.workspace，下一次热读看到新权限且修订与全量一致。分片 89、91 覆盖解绑、全局禁用、卸载、更新、恢复旧包、陈旧 pin 与授权撤回。保留原实现。

### N79 PF-2

#561 `a96c9a4fd`、`4a87a35af` 的 `prepareNextRun/resumeForRun` 只在原生完整回放复用当前 SessionManager 的只读模板，其他进程通过磁盘变化使其失效。按准确路径，最多 4 份、单份 16 MiB、总计 32 MiB、每份 5 万事件。dev、ino、mode、大小、mtimeNs 和 ctimeNs 在稳定 2 秒后才可直接命中，否则复查字节。仅完整换行且前缀相同才增量解析，返回事件与模板隔离。普通审计恢复和归档后上下文按各自边界读取，状态租约内 `committed-replay.ts` 重验已提交的前序，缓存不替代输入凭据。

原有覆盖进程追加、原位替换、换 inode、截断 UTF-8 行与不同根的同名会话。补测预热后由子进程截断为零，缺已提交边界时接纳返回可重试且状态和历史无新写。原子恢复后旧键有效，移开目录并同 ID 重建后只识别新键，保留的原文件字节一致。首次运行即通过，未改恢复逻辑。

### 可复算样本

最后一次构建后，同机同一临时安装，交错交换先后顺序，按升序取第 24/46 或第 10/19 个样本，单位 ms。数值用于本机正确性与操作对照，无 CI 速度阈值。

| 对照 | 每侧次数 | 全量 p50 / p95 | 热读 p50 / p95 |
| --- | ---: | ---: | ---: |
| PF-1 共享安装 | 48 | 10.26 / 14.47 | 4.03 / 6.01 |
| PF-1 项目包 | 48 | 16.17 / 23.97 | 5.78 / 9.59 |
| PF-2 原生会话 | 20 | 13.28 / 15.55 | 8.03 / 9.82 |

PF-2 样本先写 12,000 条合成消息，预热后追加一条，准备下一次读取并等待 2.3 秒。1,389,681 字节，普通 resume 与 resumeForRun 逐条核对 12,001 个 id 和正文、文件字节及独立缓存模板复用。三项共 497 次断言。先前构建上三组中位数分别为 12.53 → 5.14、14.43 → 4.91、12.44 → 7.24 ms，方向一致。最后一轮连同 Host 与分区探针 5 过 0 败、532 次断言。

### N81 PF-4

#540 `6d0124b6a` 已使 App 仅订阅条数，主列表订阅内容，行级记忆化。实际发现查看子代理时仍订阅主聊天。React Profiler 对照固定三条历史，尾部更新 12 次。旧实现子代理列表提交从 2 增至 14，定向 2 过 1 败。现在 `App.tsx` 从限频注册表快照截取可见条目，`ChatMessageList.tsx` 和条数订阅在子代理视图脱离主聊天，选择和流式目标也使用可见条目。主视图尾行更新 12 次、历史行 0 次，子代理视图中主聊天的流式块引发提交 0 次。连同 App.external-turn 共 9 过。切换、状态和可见条数变化仍应刷新。

### N137 FE-16

使用构建后 `packages/tui/dist/cli/main.js`、临时 Git 项目、130×48 非登录 PTY、回环脚本服务。每轮先只发送首块，确认终端已显示且没有尾块后再解除等待。屏幕从 PTY 输出离线回放。以 emoji 双列宽核对每轮首段出现一次且尾段尚未出现，完成后输入和正文各出现一次。旧版单列宽回放会在 emoji 行尾残留上次画面的一个字符，实际请求和原始提交行均为 AB😀。所有命令均用假数据。

| 项目 | 调用和结果 |
| --- | --- |
| run --effort，#606 `7f0f31611` | `cli/main.ts` 的 Commander 子命令原先吞掉 run 前的选项，实际请求第四次缺 low。回归 2 过 1 败，修复为子命令优先再取根选项。六次独立进程实收 high（显式）、low（已保存）、字段缺省（目录默认）、low（run 前）、medium（子命令覆盖）、high（顶层简写），退出均为 0。辅助标题请求另计。 |
| /hooks，#608 `e6d30d1fd` | `utility-commands.ts` 在首次提交前、会话建立后共查三次，显示工作区、会话和工作区清单各一项，主请求数未增加，未执行 Hook。 |
| /voice，#609 `f7ff3d6db` | `useVoiceInput` 和 `voice/index.ts`，录音替身仅生成 16 kHz 单声道 16 位 PCM WAV。三次开始，两次上传，第一次保留 Draft 并插入 SYNTHETIC，追加感叹号手动发送。录音取消不上传，上传后取消丢弃迟到结果。 |
| Vim，#610 `ad4f88916` | `CommandInput`、`TextInput` 和 `vim-mode.ts`。输入 A😀B，Esc 后执行 0lvdp 和 :send，模型收到 AB😀，关闭后 FOLLOWUP 正常。 |
| 流式，#611 `dce235059` | `git-commands.ts`、`more-commands.ts`、`init/index.ts` → `runCommandTurn` → App 的预留轮次。/review --staged 仅发送暂存区标记，屏幕只显示短命令，首段可见，终稿一份。/autofix-pr 42 读取假 gh 固定评论，/init、/security-review、/commit 均到达脚本模型。临时 Git 的提交主题与终稿一致，Git 回执单列。8 轮主请求均分两段，未连接真实代理或服务。 |

### 已完成范围复验

- N80 PF-3（#538）。`coding/src/cc-orchestrator/codex-session-history.ts` 的 `readCodexRecentHistory` 调用 `findCodexRolloutFile` 和 `codexRolloutLines`。缓存按会话根和线程分组，至多 32 项，超 8192 个目录与候选不保留，重验目录、文件身份和元数据中的 cwd，分块读取。仅对临时合成 rollout 运行同名历史测试。
- N83 PF-6（#560、D11）。Server 的 `hub/files.ts`、`panels/process-files.ts`、`panels/resources/http.ts` 共用 `http-authorized-download.ts:streamAuthorizedDownload`。首验后 250 ms 窗口复用，空闲也续验，待决暂停新字节，拒绝关闭流。分片 55 含突发数据与空闲续验及撤权测试。已放行的传输仍有原授权窗口。

## N82 PF-5 下一批执行清单

按路线第 515–519 行与 D15 分项。路线中的约 45 份原子写与 10 份读取是历史估计，不能拿当前调用数相减。下列路径除特别说明均在 `packages/core/src`。IN-1 按本批给定集成树处理，后续在集成后同一基线上复查调用方。

| 类别 | 本轮结论 | 下批改动、验收和依赖 |
| --- | --- | --- |
| 共用原子写 | `cfff2d3bb` 和 `216d40098` 已提供 `utils/file-mutex.ts:writeFileAtomic`，生产直接调用 24 处。支持数字 mode 或 mode、exclusive、createParent，同目录 pid 和 UUID 临时名、wx、独占硬链接或替换，Windows 有限重试。没有 flush 选项。 | 先按方法列出文件发布、目录换代、故障恢复三种用途。分片 23 验 mode、独占冲突、临时文件清理与失败保旧。目录安装、隔离或回滚的 rename 不纳入文件替换。 |
| 异步注册表 | `panel-apps/registry.ts:writeRegistryUnlocked` 在发布后 chmod，`themes/installer.ts:writeRegistry` 在发布前 chmod，清理失败处理也不同。 | 两域分别评审异步共用实现，保留父目录/目标类型检查、锁、大小上限和发布顺序。用双写者、目标链接、临时名冲突、chmod 和 rename 失败验证可见字节、权限和返回错误。先明确跨平台语义，避免同步 I/O 阻塞服务。 |
| 持久化与提交检查 | `profile/store.ts:saveWorkspaceProfile` 临近 rename 执行 beforeCommit。`session/run-input-commit.ts:stageRunInput` 在状态租约内以 0600、wx、flush 写入，`recoverRunInput` 按状态提交和事件键补发。 | 共用接口满足写前撤权、持久化、暂存名和清理约束后再分域迁移。先做锁中撤权、落盘失败、状态提交前后中断、恢复一次、重复输入键和原证据保留。与会话存储维护者对齐，勿机械替换。 |
| 有界读取，本批已修两处 | `e71379f4d` 的 `utils/bounded-file.ts:readBoundedRegularFile` 本树现有 10 个生产调用文件、12 个调用点。拒绝链接和特殊文件，打开后检查，最多读上限加一。原 `plugins/native/manifest.ts:readBounded` 只读初始长度，会认可合法前缀。原 `settings/manager.ts` 在 fstat 后 readFileSync 到 EOF，越限的合法 JSON 可被改写。 | 两个真实临时文件在打开检查后各增长一字节。1 MiB 声明定向组合从 27 过 1 败变为 28 过，保留缺失与大小诊断。4 MiB 设置从 8 过 1 败到含 YAML 的 16 过，普通加载跳过无效层，严格修改拒写且原字节保留。 |
| 有界读取，保留专用契约 | `session/turn-diff.ts:readBounded` 还拒绝低于上限的增长。`plugins/pluginHookIntegrity.ts:readBoundedRegularFile` 约束固定路径及安装目录，区分缺失和错误。`settings/hook-provenance.ts:readSettingsHookSnapshot` 还绑定父级、文件身份与来源。 | 需要复用时先拆出描述符读循环，保留外层身份和来源复验。测半读增长、换 inode、父级链接、命名管道、Hook 审批摘要和错误提示，不直接接普通字节读取器。 |
| 日志 stamp | `8cad109e4`（#688）已由 `session/output-journal-file-stamp.ts` 统一 stats 和 descriptor，7 个直接文件覆盖日志、头、存储、恢复、迁移、修复和手动修复，格式为 dev/ino/size/mtimeNs/ctimeNs。 | 保持旧收据格式。`transcript-archive-audit.ts:transcriptAuditStamp` 与 `transcript-run-cache.ts:stamp` 另含 mode，可单独合并六字段函数，先验证 chmod、同长换写、时间回拨、旧归档边界和接纳重读。Desktop `desktop-logger.ts:dayStamp` 按当地日分文件，记录 t 用 UTC，跨午夜和时区需分别验证。 |
| TCP 子项已有交付 | `cli/agent-server-tcp.ts` 曾随 `2110f7258` 演进，`feab1bd95` 已删除 264 行，同步移除 `scripts/check-no-engine-bypass.sh` 例外。当前生产代码、脚本和包入口无引用。 | 保留 stdio 与 Host 入口，复验 engine-bypass 和包边界即可，无需新 TCP 兼容层。 |

### D15 面板声明单列，仍需外部配套

1. **现状**　`tool-system/builtin/index.ts` 的 Panel 工具仍在 external.argsPatterns 固定 `panel-app:job-hunt-hq` 和九个精确工具名，`external-tool-exposure.reviewed.json` 保存对应审核数据。默认 list/open/tools 允许，invoke 仍需询问，且受 Desktop 和非子代理可用性约束。Desktop 的推荐列表只负责发现。未读取业务数据或外部仓库。
2. **已有通用审核**　`tool-system/external-tool-exposure.ts` 用 createExternalToolReviewSnapshot 与 assertExternalToolReviewSnapshot 比对声明及契约指纹，deriveExternalToolExposure 只采纳审核匹配项，intersectExternalToolExposure 对请求取交集。`session-tool-host.ts:argsMatch` 只匹配自有原始值和完整字段，执行前复核当前策略。`panel-apps/manifest.ts` 已有 v2 agent.tools（最多 16 个，含输入模式和只读标志）。该目录与原生插件的 panel: 授权均不能直接授予外部 invoke。
3. **仓内先做**　设计可选逐工具声明，声明只提出请求。审核记录绑定 app id、安装包摘要、工具名、输入模式摘要、读写性和作用域。安装、更新及选版显示差异并逐项确认，运行时与声明、当前绑定、当前审核、Host 策略取交集。保留 `panel-app-bridge-agent-tools.ts:panelInvokeAgentTool` 的实际 guest、文档和参数校验。旧版保留现有精确例外，未审核新应用只可发现和打开，不允许自报即放行。
4. **配套后再收尾**　需面板维护方提供支持该声明的新版本、审核样例和旧版回滚夹具。先测旧装升级、拒绝、回滚、撤权、禁用、解绑、卸载、改名或模式变更、错误 guest、数组冒充字符串、相似 id 和额外工具全拒。新旧路径达到权限等价且旧装可继续使用后，再单独评审移出 core 业务常量和更新审核快照。本轮未改白名单、审批、旧安装或外部仓库。

## 本地验证记录

macOS arm64，Bun 1.4.5、Node 26.13.1。独占目录中的源码索引复制到临时目录，单独的 HOME、TMPDIR、应用数据、Git 项目和依赖缓存。入口树 `7e38833a1f6c0eaf53e290ecaf6bd15c0f52bc6b`，最后代码树 `ba26f5a159bad14194b9e725ab55d471f5b58b45`，逐路径同步并比对索引和树哈希。临时探针只在副本中使用。依赖安装 `bun install --frozen-lockfile --ignore-scripts` 共 946 包，另跑 Node 版本检查，未触发 Desktop 原生安装。原树和副本的 bun.lock 一致。未使用共享 node_modules 执行检查。

- `bun run build`、`bun run typecheck`（含重建）、`bun run typecheck:tests`、`bun run lint`、`bun run lint:baseline`、`lint:engine-bypass`、`lint:test-shards`、`lint:workflow-test-paths` 通过。ESLint 81 个已有警告、无新增。覆盖 2,968 个测试文件，最大进程 57 文件，工作流 239 条字面路径存在。守护 runner 自检及 55 个 Link 合约快照通过。
- 完整分片用 `bun run test --shard <索引>` 逐个执行。下表按各分片最后一轮记数，合计 **5,204 过、0 败、0 跳过**。分阶段完成，未声称整个 CI 在最终文档提交上重跑。没有运行分片 6。

| 索引 | 各自通过数 |
| --- | --- |
| 5、22、23 | 244、451、385 |
| 25、30、31 | 375、488、330 |
| 55、57、58 | 481、296、118 |
| 76、89、91 | 608、76、115 |
| 95、96、97、98、99 | 365、86、107、413、266 |

另用 `node scripts/run-bun-test-shard.mjs --timeout 30000` 补充验证，以下为执行次数，可能与上表重叠，**261 过、0 败**。只有面板按名称过滤 95 项。红绿阶段的过滤、临时探针、PTY 及作者 CLI 不加到分片数。

| 范围 | 通过 |
| --- | ---: |
| rollout 历史、Core 导出、external-tool-exposure 两组、session-tool-host 参数、审核与策略 | 69 |
| architecture-budgets、engine-bypass-guard、package-boundaries | 28 |
| plugin-command-hook、plugin-load-hooks、Desktop 自动化服务、Worker 环境、插件详情和审阅、preload 审批、scheduler-unique | 67 |
| Core 与 Web 接管、browser-host、input-gate、desktop-host/main 和 computer-use-control | 53 + 9 |
| 最后一次构建后 management、runtime 的撤权与恢复定向 | 18 |
| stdio 工厂及 Agent 浏览器注册 | 17 |

### 首轮问题与重跑条件

- 第 5 组首个方向注入用例在模型前超时，终止该次临时测试进程，未取得完整报告。隔离环境补齐临时卷身份读取所用的 `diskutil info -plist` 后完整通过。30 首轮 485 过 1 败，缺临时 FIFO 的 mkfifo。57 首轮 294 过 2 败，回环 TLS 夹具缺 openssl。补齐后按原命令重跑。
- 98 首轮 411 过 2 败。高负载时日志分页和保留故障用例耗时 58.29、41.68 秒。相同 30 秒预算复跑分别 22.83、12.93 秒。两次各自的标准与稠密分页均保留 13,534 帧，摘要一致，分别 27 页和 9 页。机器争用下仍有超时风险，没有修改预算或断言。
- 架构补测首轮 27 过 1 败，放行隔离依赖中确切的 esbuild 0.24.2 后通过。浏览器与控制首轮 58 过 4 败，涉及临时 Unix 套接字及系统 ps。拆出纯控制测试，只在隔离 HOME 和守护 runner 下查测试自身及已退子进程，快捷键全部注入替身。97 用限定到夹具 PID、父进程和令牌的查询校验两个临时孤儿回收。真实模型、账号、浏览器和操作系统动作均未用于验收。
- 非登录 PTY 中只允许脚本服务的确切回环源，录音和 gh 调用都核对私有替身与参数。调试时辅助标题及后台请求需额外脚本响应，最终以补齐这两类响应后的运行计数。未运行旧外部会话验收脚本，未用真实插件、终端会话、麦克风或付费服务。

## 集成和候选门槛

先带入 N47 修复，再按上表顺序集成并重跑受影响分片。已提交源码的检查不能替代合并候选的远端 CI。Electron 实例、跨窗口真实监督器重连、系统停止快捷键、通知送达、真实浏览器交接、正式安装包冷启动、麦克风与系统授权弹窗、各终端的字符宽度和其他操作系统仍需独立授权环境验证。没有实际运行计划任务。PF-5 后续按上节分别执行，业务面板跨仓版本未核验。总表与总台账由集成者按主键去重。
