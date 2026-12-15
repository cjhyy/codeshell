# 0.14 后组合 03 · B09b+c 与手机 B04/M3/Panel 隔离合并记录

2026-12-15，分支 `codex/integration/post014-combined03-2spqdl6b`，仅本地提交，未推送、未开 PR。

## 合并链

| 步骤 | 提交 | 核对 |
| --- | --- | --- |
| 起点 A | `094dc2d0d787bc4dcad01d441c4749b7553d21c1` | 含精简清单与隔离修复 |
| 合入 B（B09b 存储 + B09c 插件重放） | `7e45c3fb350dab36f33fce06374465bcc57dbb54` | 双亲 A、`6e56ff4db9495d58a18f8d43c4a9bbb631c1a1f9`；接手时 49 份暂存的树 `5f93d3e43` 与 `git merge-tree A B` 相同，文件集等于 merge-base `058c58c64`..B |
| 合入 C（手机 B04、M3、Panel 隔离） | `9845fddb540b9a60c1ba0128324ccfed2bbd6ad0` | `--no-ff`，第二亲 `39ff0e7e89be1e30c23f1440888b6fceb439217d`；122 文件，等于 merge-base `82355a1a4`..C，与 A、B 增量零重叠，暂存树等于 merge-tree 结果 `17b98de10` |

A、B、C 均为 HEAD 祖先。未带入远程 main 或其他在途分支。

## 定向验证（组合树）

环境：Bun 1.4.5、Node 26.13.1；本树独立 `bun install --frozen-lockfile --ignore-scripts`（946 包，缓存为私有写时复制副本），本树内构建 link/core/host/pet/optimization-lab/coding/browser-devtools/web/server/tui/chat。所有测试走 `scripts/run-bun-test-shard.mjs`，每组独立 `/private/tmp` 下的 HOME、TMPDIR、CODE_SHELL_HOME、CODE_SHELL_TEST_HOME，`env -i` 清空继承环境。

| 组 | 范围 | 结果 |
| --- | --- | --- |
| PL-3 路由 | `native-plugin-host-capabilities.test.ts` | 7 过 |
| PL-3 Host | `worker-host-runtime`、`host-scheduler` | 42 过 |
| 存储 | 输出日志争用/存储、transcript 缓存、turn-diff、bounded-file、`core/src/context` | 292 过 |
| 输出日志性能预算 | `output-journal-performance.test.ts` | 5 过（预算未改） |
| 插件/面板/Profile/设置 | B 改动的 10 个测试文件 | 167 过 |
| Goal 准入/恢复 | `core/src/goal`、Goal RPC/冷恢复/清除/控制/读取、run-goal、goal 生命周期 | 181 过 |
| 手机与 V2 | subagent-control、codex-session-agent、desktop-host main、handle-client-event、pty-ownership、desktop-web http-api、session-v2-read | 189 过 |
| M3 | `tests/phone-goal/combined.test.ts`（子进程 16 场景） | 1 过（内层 16 过） |
| Panel 隔离 | `project-panel-ipc.test.ts` | 6 过 |
| 类型 | core/host/server 等构建（tsc）、desktop typecheck、server typecheck | 通过 |
| 其他 | `git diff --check A..HEAD` | 通过 |

测试后本树 `git status` 干净，临时目录不在任何 `.git` 内。

## 结论

- **N47 PL-3 可销账**：旧限流帧在窗口外与 Worker 退出后重放，模拟创建 0 次；满表释放后合法新请求（含同截止秒整窗口）全部接纳，撤回项不被挤出或复活。
- **MO-4/5/7 回归在组合树上成立**：C 的 Desktop/Server/Core 侧测试与 M3 全过，A/B 未触及这些文件。是否销账仍按 [B04 交接](post-014-mobile-b04.md) 的未覆盖项（真机键盘/挂起/网络切换、外部 CLI 原生控制、RL-8 签名与上架）。
- 未发现可复现的集成缺陷，本次无代码修复。

## 存储余项（未改）

- PF-5 跨包写者（Desktop/Server/Chat/Host 等 rename 调用点）与“检查大小后仍读到 EOF”的独立入口，见 [B09b](post-014-b09b-storage.md) 第 84、103 行，需各包分别核对。
- J1 输出日志所有权：无独立可复现缺陷，未改；绕过写锁的连续并发篡改未证明事务隔离（[B09c](post-014-b09c-plugin-replay.md)）。
- N10 IN-11、N86 PF-11 仍留 B13。

## 未覆盖

- `apps/mobile/tests` 中依赖 `react-dom/client` 的 2 个文件（native-terminal、paired-display-wiring）因本树未安装手机独立 npm 依赖未运行；其余 2 个文件 21 过。手机代码不受 A/B 影响，以 C 交接的结果为准。
- 未跑全仓分片、lint 基线、Web/手机类型检查、真实模型/CLI/调度/登录/Electron 验收；D15 跨仓与 B09c 外的后续分支增量不在本次范围。

## 续作（2026-12-15，同一工作树）

### 手机缺测已补齐

- 本树 `apps/mobile` 用原 `package-lock.json` 执行 `npm ci --ignore-scripts --no-audit --no-fund --prefer-offline`，缓存为私有写时复制副本，锁文件未变，`node_modules` 内无指向树外的绝对链接。
- 守护 runner：`native-terminal`、`paired-display-wiring` 19 过；整组 `apps/mobile/tests` 25 文件 161 过。手机 `tsc --noEmit` 与 Web typecheck 通过。
- 这些属于代码层回归，不等于生产验收；真机、签名包与上架仍按 B04 未覆盖项。

### PF-5 有界读小批（B09b 第 103 行所列入口）

先写红测，再修。新增测试工具 `growPastLimitAfterStat`（`tests/helpers/grow-open-file.ts`）：在最后一次大小检查后把文件追加到超过上限，用空格保持 JSON/Markdown 合法，使"读到 EOF"表现为成功而不是解析失败。修复前 6 个入口全部读完超限内容（红测成功返回），修复后都在上限加 1 字节处停止，并沿用原有错误。

| 入口 | 结论 | 提交 |
| --- | --- | --- |
| Chat `delivery-queue` 局部 `readBoundedRegularFile` | 缺陷，已修；拒绝时仍报 `is not a bounded regular file` | `898895cd1` |
| Desktop `project-store` 同名函数 | 缺陷，已修；`readRecentsSafely` 继续吞错返回空 | `898895cd1` |
| CronStore 非严格读取 | 缺陷，已修；仍跟随链接，仍记警告返回空。严格分支原已有界（同测试覆盖） | `b8d8a44ed` |
| preview `listSkills` | 缺陷，已修；改为打开后 fstat，非普通文件仍跳过，超限仍报 `exceeds` | `b8d8a44ed` |
| preview `assertCcMcpPreviewComplete` | 缺陷，已修；`O_NOFOLLOW`，读错仍归为 `invalid plugin .mcp.json` | `b8d8a44ed` |
| `installFromNpm.verifyExtractedPackage` | 缺陷，已修；缺失、格式错误的报错不变 | `b8d8a44ed` |

Core 复用 `utils/bounded-file.ts`，新增内部函数 `readHandleTextWithin`，`readBoundedHandleText` 改为调用它；未扩展包导出。Chat、Desktop 不依赖 Core 内部工具，各自加了一个小循环。

验证：Core `automation`、`plugins/installer`、bounded-file、面板注册表、主题、包快照 492 过；Chat 队列 31 过；Desktop project-store 29 过。core/chat/desktop 类型检查、变更文件 eslint、`git diff --check` 通过；已重建 core dist。Chat 两个文件在 HEAD 就不符合 prettier，只格式化了新增代码。

剩余：`loadPluginMcp.readJson`（先 statSync 后 readFileSync）是同一模式，但不在本批清单内，未改；其他 PF-5 跨包写者与 D15 不在范围内。

## 续作二：PF-5 第二小批（2026-12-15）

前批复核：`581dcd514..ec980f4d3` 改过的 12 个 TS 文件 eslint 0 错，`git diff --check` 通过；10 个文件符合 prettier，Chat 两个文件的格式差异在基线就有，新增代码没有引入新的差异。

先写红测再修。增长夹具新增 `meter.readBytes`，统计实际从目标文件读出的字节数；新增 `tests/helpers/staged-file-faults.ts`，用于固定 UUID 占住临时名，以及在写完后替换暂存文件。

| 入口 | 复现（修复前） | 修复 | 提交 |
| --- | --- | --- | --- |
| `loadPluginMcp.readContainedPluginJson`（mcp-servers.json、.mcp.json） | 大小检查后增长到超过 1 MiB 仍被解析 | fstat 已打开的描述符，再用 `readBoundedDescriptor` 读到上限加 1 字节；正好 1 MiB 可读，1 MiB+1 返回空 | `9ab6c318f` |
| Desktop `readBoundedJson` | 超限内容被读完并成功解析 | 读到上限加 1 字节即拒绝，实际读取 ≤ 上限+1 | `0e8c4f75a` |
| Desktop `writeOwnerJsonAtomic` | 临时名被占用时删掉了他人文件；写完后被换掉的暂存件被发布；发布后仍删除临时名 | 独占创建并记录 inode，替换前核对身份，只清理自己的 inode，发布后不再动临时名；`replaceFile` 回调和失败时原文件不变的行为保留 | `0e8c4f75a` |
| Chat `notification-progress.load` | 先读完 2,097,179 字节再按长度拒绝 | 共用内部 `owner-file.readHandleTextWithin` | `f75b1ebc9` |
| Chat `notification-progress.save`、`delivery-queue.persist` | 临时名被占用时删掉了他人文件；被换掉的暂存件被发布 | 共用内部 `owner-file.publishOwnerFile`（不导出）；字节格式、0600 权限、写入顺序和发布后的附件清理都不变 | `f75b1ebc9` |

已有保障（未改）：rename 或 replaceFile 失败时原内容不变，自己的暂存件会被清掉（Desktop 修复前已通过）；delivery-queue 附件暂存只在独占写成功后才进入清理列表。

验证：core 安装器、插件 MCP 审批、native、automation、bounded-file 及前批增长测试 711 过；Chat 整包 319 过；Desktop `pet/` 2012 过，加上 project-store 共 36 过。core/chat/desktop 类型检查、变更文件 eslint、`git diff --check` 通过；core 与 chat 构建产物已重建。

边界：身份核对与 rename 之间仍存在路径层面的竞态，不是原子的比较并交换；附件写到一半失败留下的孤儿文件由启动时清理处理。Host、Server、其他存储与 D15 未动。

## 续作三：PF-5 Desktop 写入批（2026-12-15）

六个 Desktop 写入点改用 Main 内部的 `packages/desktop/src/main/staged-file.ts`：以 O_EXCL|O_NOFOLLOW 独占创建，记录 dev/ino，rename/link 前核对身份，只清理自己创建的 inode，发布后不再动临时名。0600 权限、同步/异步接口、目录锁、fsync、`beforeCommit` 只调用一次、硬链接独占命名、终端历史代际检查与 rename 之间不插入 await，这些行为都保持不变。

| 提交 | 范围 |
| --- | --- |
| `9e41385f88eb63bff5a029cee9181af946d067ba` | settings-service，新增 staged-file 与故障夹具 |
| `dcd49797336b049590381a89b6f04f9d3ef2ab40` | project-runtime-store、recents-store |
| `7278aea8606fa423e18af9a4000ce37bf8b3be4d` | session-catalog 旧版备份与 v0.12 可读快照 |
| `06d2f63b5a592f594fa0e75a46623601bc302f22` | profiles-service 两条导出路径 |
| `78d2640d9ef4af2bb41ec07b6659d56dd7fc7eff` | terminal-history-store，临时名改为 `${file}.${pid}.${seq}.${uuid}.tmp` |

验证：原代码上 10 个红测（把 HEAD 的生产文件换回去后再次确认）；修复后 13 个文件 205 过（Desktop 各存储、settings crossproc、pty-ownership、pet bounded-json-store、Chat notification-progress 与 delivery-queue）。Desktop 类型检查、eslint 0 错 0 警告、prettier、`git diff --check`、`lint:test-shards` 通过。

边界：

- 旧快照：v0.12 可读快照仍按原有的独占硬链接命名，现在只链接本次暂存的 inode；v0.12 读取端对新字段整行拒绝的行为不变，本批没有改快照格式或旧读取端。
- 终端：中途中断留下的半写临时文件仍由已有的 60 s 以上过期清扫处理，本批没有新增清扫。
- 身份核对到 rename 之间仍有路径层面的竞态，不是 CAS。主会话目录走 Core `mutateJsonFile`，不在本批。

### 复核：写入/fsync 后 close 也失败

`stageFileSync` 在 fstat、写入或 fsync 失败后直接调用 `closeSync`。如果 close 也抛错，原错误会被覆盖，`discard()` 也被跳过，自己的暂存文件留在磁盘上。异步版用 `handle.close().catch(() => undefined)`，本来就正确。

新增 `staged-file.test.ts`，7 项：同步/异步 × 写入失败/fsync 失败后 close 又失败；fstat 失败后 close 又失败；只有 close 失败；以及失败前临时名被他人换掉时不删他人文件。HEAD 原代码上同步 3 项红（报出的是 EBADF，而不是 ENOSPC/EIO），异步全部通过。修复是在同步的两个失败分支改用 `closeAfterFailure`，吞掉第二个错误，随后照常 discard 并抛出原错误；只 close 一次，清理仍只删自己的 inode。

提交 `503efd10d229e6e8949cc3eec05cb78ecfb4ff99`。验证：新测 7 过；上批 13 个文件加新测共 14 个文件 212 过；Desktop 类型检查、两个文件的 eslint 与 prettier、`git diff --check`、`lint:test-shards`（2,973 个文件）通过。

剩余：fstat 失败时同步和异步都不删除临时文件，因为拿不到 inode 就无法确认归属，与已有行为一致，所以留给过期清扫。

## D15 落地方案与第一步实测

依据：[B09a 的 D15 小节](post-014-b09a-cache-tui.md)和[路线](roadmap-0.12.0-20261203.md)第 515–520 行。本节及第一步都没有改权限、审批、白名单、审核快照或旧安装，也没有新增字段。

### 来源：配套仓 manifest 历史

以下由协调者在配套仓 codeshell-panel-apps 中用 `git show <rev>:apps/job-hunt-hq/.codeshell-panel/panel.json` 对照得出。本工作树没有进入配套仓。这些是本地源码和标签信息，不能证明实际发行、安装或用户已授权。

| 版本 | 提交 | manifest blob | agent.tools |
| --- | --- | --- | --- |
| 0.9.0 | `f466ccd845b7458c5e62d233536ba8c684bc44c8` | `8dbdf5365268be756dd69fb670fa8ea24342b53a` | 9 项，正是 Host 现有白名单 |
| 1.25.0 | `1ed6a0e2b1ef10d732560027c60dd5907db8344c` | `be85b4f17b60b74cc0ada1687c48baa2bf198e66` | 14 项：原 9 项 + report_execution_trace、complete_execution_trace、save_channel_verification、save_jd_intake_results、update_application_progress |
| 4.1.0 | `4929f80e0e2ae14945fe0533df3bd948f29ccf6e` | — | 移除 save_workflow_progress，保留 update_application_progress |
| 4.2.1（标签 job-hunt-hq-v4.2.1） | `754315421cd4169dc67443c467026af728493687` | `d9e794de4c4aab1bd3089c02d76da000371c8476` | 16 项，与 5.1.0 相同 |
| 5.1.0 | `38ce5fd1bd7effc84bf8b97d4d25c12f6d135cd2` | `1d843ddb04329f1dbf4b037fa2ba47bb96d439e2` | 16 项 = 原 9 项中除 save_workflow_progress 外的 8 项 + complete_execution_trace、save_channel_verification、save_jd_intake_results、update_application_progress、save_interview_question_bank_items、save_interview_practice_review、save_mock_interview_session、save_resume_qa_answer |

- 各版都只有 get_job_search_context 是只读。
- save_workflow_progress（会话工作流，必填 status、current_step）与 update_application_progress（求职投递进度，必填 job_id、status）在 1.25.0 中同时存在，**不是改名**。前者在 4.1.0 被移除。
- 1.25.0 与 5.1.0 深比较 inputSchema：8 个重叠项中 get_job_search_context、save_candidate_context、save_job_opportunities、save_interview_question_set、save_resume_draft 有变化（含描述等，不一定破坏兼容），其余 3 项不变。

上一版本文中"由用户提供"、"save_workflow_progress 是删除还是改名待配套方说明"、"旧安装是否声明这 9 个名字未知"等说法已由上表取代。

### 仓内接线（按代码阅读）

- 白名单写在 `packages/core/src/tool-system/builtin/index.ts` Panel 工具的 `external.argsPatterns`：`panel-app:job-hunt-hq` 和 9 个精确名字；`external-tool-exposure.reviewed.json` 有对应条目和 contractFingerprint。审核只认名字，不认 inputSchema、readOnly 或包版本。
- argsPatterns 只在外部运行时的 `session-tool-host.ts:argsMatch` 中执行。CodeShell 自己的会话走 defaultPermissionRules：list/open/tools 允许，invoke 需询问。
- 调用链：Core Panel 工具 → `panel-bridge.ts` 的 `PanelHostBridge.invoke`（已有可选 `nativePlugin` 参数）→ Desktop `agent-bridge.ts:requestPanelHost` 构造 `AgentPanelHostRequest` → 渲染层 `renderer/panels/AgentPanelHost.ts:resolveAgentPanelHostRequest`（按渲染端注册表再过滤一次）→ preload `invokePanelAppAgentTool` → Main `panel-app-bridge-agent-tools.ts:panelInvokeAgentTool`。最后一环按当前绑定 guest 的 manifest 查声明（未声明即拒绝）并按其 inputSchema 严格校验参数。
- `AgentPanelHostRequest` 与 `PanelAppAgentToolInvocation` 都不携带"外部宿主按哪份审核放行"的信息。桥接层只对 `nativePlugin` 做了"调用方携带声明，与当前声明深比较"的检查。

### 第一步：现状实测（提交 `4270579768af09f9cdeffb2508bfc002c857be9c`）

新增 `packages/desktop/tests/panel-app-agent-tool-scope.scenarios.ts`，由现有隔离夹具 `packages/desktop/tests/panel-app-main.test.ts` 的 PanelAppBridge 组调用，入口仍是 `packages/desktop/src/main/panel-app-protocol.test.ts`。没有新增 mock.module 文件，也没有改生产代码。

- **真实部分**：Core 的 `createSessionToolHost` + `FIRST_PHASE_EXPOSURE` + 内置 Panel 工具（经 `@cjhyy/code-shell-core/extension`，core dist 晚于 tool-system 最后改动）；Desktop 的 `PanelAppBridge` 与 `panel-apps:invoke-agent-tool` 处理器；受控 guest 记录收到的请求。
- **替换部分**：worker → Main → 渲染层的传输。测试里的适配函数只复现 `resolveAgentPanelHostRequest` 的成功/失败结果映射，**没有执行渲染端注册表过滤**。审批由测试内的 approvalBackend 给出，不是用户授权。
- **工具名与读写性**按上表；inputSchema 全部为合成，只有 save_workflow_progress、update_application_progress 的必填字段来自协调方的对照。5 个变化项用两套合成 schema 表示"1.25.0 与 5.1.0 不同"。

| 场景 | 结果 |
| --- | --- |
| 18 个历史名字逐个经外部宿主调用，各版本依次加载（0.9.0 → 1.25.0 → 4.2.1 → 5.1.0 → 降级回 0.9.0） | 外部宿主每版都放行同样 9 个名字到桥接；送达 guest 的依次为 9/9/8/8，降级后恢复 9。被丢掉的是 save_workflow_progress（桥接报"is not declared"） |
| 5.1.0 下调用 save_workflow_progress 及相似名（update_workflow_progress、save_workflow_progres、save_application_progress），参数用 update_application_progress 的形状；直接调 update_application_progress；相似 id `panel-app:job-hunt-hq-pro` | 无一送达 guest。只有 save_workflow_progress 过了外部宿主，被桥接以"未声明"拒绝，没有被映射到后继名 |
| 审批拒绝；项目解绑 | 审批拒绝时不到桥接（"Permission denied by user"）；解绑时桥接报"no longer bound"；两者都没有送达 guest。恢复绑定后又是 8 项 |
| 参数形状随版本变化（save_candidate_context） | 1.25.0 只接受旧形状，5.1.0 只接受新形状，降级后又只接受旧形状；被拒的报"Invalid Panel App tool input" |

已有用例覆盖、本步未重复的：未声明工具拒绝、参数严格校验与大小上限、其他 guest 冒充响应、在途调用遇撤权立即失败、未绑定时 get-context 失败（同一夹具）；外部宿主拒绝其他面板 id、不可在运行时扩大 exposure、动作锚定（`packages/core/src/tool-system/external-tool-exposure*.test.ts`、`session-tool-host.arguments.test.ts`）。

实测：spawner 入口 1 过；内层 75 项（新增 4 项）。两次变异检查（把 5.1.0 期望改成 9；把桥接分层期望改错）都让对应 D15 用例失败，改回后通过。scenarios 文件 eslint、prettier、单独 tsc（临时 tsconfig 放在私有临时目录）通过；Desktop typecheck、`tests/architecture-budgets.test.ts` 6 过、`lint:test-shards`、`git diff --check` 通过。没有重跑存储测试。

**确定的行为（不是本步引入，交协调者判断）**：

1. 外部可达范围完全由"名字白名单 ∩ 当前加载的声明"决定，与版本无关。降级到 0.9.0 时 save_workflow_progress 自动恢复可用，不需要重新审核。
2. 5 个 schema 有变化的同名工具在 5.1.0 下仍按名字放行，按新 schema 校验参数。审核时看到的是哪一版 schema，宿主无从得知。
3. save_workflow_progress 在 4.1.0 之后的版本里会先过外部宿主的审批（`ask`），再在桥接被拒。用户可能为一个必然失败的调用被问一次。已由下文“第 3 条修复”处理（实测还发现渲染层会先打开面板再报“不可用”）。

### 第 3 条修复：已移除的工具不再先弹审批

提交：`b4777643ba8f6f793ad35b5499d05340125b2842`（测试数据移到 `packages/desktop/tests/job-hunt-hq-manifest-history.ts`，断言不变），`0ea49ff3b546c4d5f43997dbd9ec3e750167e88f`（修复与测试）。

**生产审批路径（按代码确认）**：Desktop 的外部运行时一律是 hosted 模式。Core 外部宿主和 `externalRuntimeApprovalOptions` 跑在 Desktop Host 进程；需要询问时，Host 经已有端口方法 `native/codexCard` 与 `approval/request` 回到 Main，由 `shell/hosted-external-runtime.ts` 传入的 `services.requestApproval` 弹窗；执行再经 `tool/execute` 回到 Main 的 Panel 桥接。全权限模式在 Host 侧自动批准，不会走到 `approval/request`。Main 内没有本地 lifecycle 路径（唯一的 `new ExternalRuntimeLifecycle` 在 `host/composition/external-runtime-lifecycle.ts`）。

**改动**（没有新的 IPC 通道、端口方法、公共导出或 package）：

- `panel-host-routing.ts:dispatchPanelHostRequest`：从 `AgentBridge.requestPanelHost` 原样搬出 owner 路由、20 s 超时、无 owner 时 invoke 失败、发送异常；新增两个内部选项：`ownerOnly`（无 owner 时不广播，直接结束）和 `signal`（撤回请求，迟到的应答被忽略）；结束时附带内部 outcome（answered / no_owner / timed_out / cancelled / window_closed / dispatch_failed），不发给渲染层。响应投递和窗口关闭收尾一并搬出。
- `panel-host-bridge.ts`：`panelBridgeForSession` 的对象构造原样搬出；`readPanelToolDeclaration` 把 owner 对 `tools` 的应答（渲染层 `resolveAgentPanelHostRequest` 直接返回当前 `entry.agentTools`，不打开面板）归为 declared / undeclared / unavailable。
- `AgentBridge.panelToolDeclarationForSession`：只发 owner、可撤回的只读查询。`agent-bridge.ts` 从 2978 行降到 2888 行。
- `external-runtime-panel-approval.ts:askWithCurrentPanelDeclaration`：包在 Main 的 `requestApproval` 外，只处理 `toolName === "Panel"` 且 `action === "invoke"` 的请求。询问前查一次，未声明、无 owner、查询失败、超时、撤回、运行时已失效都直接拒绝且不弹窗；用户批准后再查一次，声明须与询问时的快照深度一致，否则拒绝。每个请求有自己的快照。拒绝原因经已有的 failure 字段（unavailable / timed_out / cancelled）回到模型，不会被说成“用户拒绝”或空目录。
- `bindHostedExternalRuntime` 新增可选参数，由 `shell/external-runtime.ts` 传入上述查询；不传时与旧版完全相同。

**没有改**：外部暴露白名单与审核快照、默认权限规则、原生插件审批、原生会话、Panel 桥接执行前的声明与输入复核。查询结果只能拒绝，不产生任何授权；5.1.0 的 8 个新增工具在外部宿主一层仍被拒。

**测试** `packages/desktop/src/main/external-runtime-panel-approval.test.ts`，11 项：

- **真实部分**：Core 外部宿主 + `FIRST_PHASE_EXPOSURE`、Host 侧 `externalRuntimeApprovalOptions`、Main 侧 `askWithCurrentPanelDeclaration`、`dispatchPanelHostRequest`、`createPanelHostBridge`、`readPanelToolDeclaration`、渲染层 `resolveAgentPanelHostRequest` 与真实 Panel 注册表。
- **替换部分**：Host↔Main 端口（直接调用）、Electron 窗口传输（一个假窗口）、Main 的弹窗路由（计数器）、Panel guest（渲染层 `invoke` 回调计数）。`AgentBridge.panelToolDeclarationForSession` 本身没有执行，测试里用的是与它相同的三行组合。

| 场景 | 结果 |
| --- | --- |
| 18 个历史名字 × 0.9.0 → 1.25.0 → 4.2.1 → 5.1.0 → 0.9.0 | 审批、guest、打开面板次数依次 9/9/8/8/9；5.1.0 下 save_workflow_progress 审批 0 次、打开 0 次、guest 0 次，报 "is not declared"；声明查询只针对 9 个已审核名字；全部走 owner 路由；没有残留请求 |
| 不传查询（旧 Host 兼容） | 保持旧行为：先问 1 次，再报不可用 |
| 有效工具，用户拒绝 | 审批 1 次，guest 0 次，不打开面板，不做批准后的复查 |
| 无 owner | 审批 0 次，没有广播查询，原因说明需要 owner 窗口；普通 `tools` 发现仍然广播并返回 16 项 |
| 查询超时 | 审批 0 次，报 timed_out 和 "panel host timed out"；迟到的应答不会再弹窗 |
| 查询中运行时被撤销 / 请求被撤回 | 审批 0 次；撤回后没有残留请求，迟到应答被忽略 |
| 查询中 owner 窗口关闭 | 审批 0 次，报窗口已关闭 |
| 面板不可用 | 报“读取声明失败…is unavailable”，不当作未声明或空目录 |
| 审批等待中换代（1.25.0 → 5.1.0） | schema 变化的项报 "changed while waiting for approval"；被移除的项报 "is not declared"；guest 0 次 |
| 两个并行请求，等待中换代 | schema 变化的那个被拒，schema 未变的照常送达；互不串扰 |
| open 动作、相似面板 id、未审核新工具 | 不触发查询、不弹窗 |

**实测**：

- 新测 11 过。三组变异各自改完即还原：
  - 模拟 HEAD 接线（不做核验）：9 项失败。旧行为是"弹审批 + 打开面板 + 失败"，渲染层在查声明之前就打开了面板。
  - 去掉 `ownerOnly`：无 owner 用例失败。
  - 去掉批准后复查：换代和并行两项失败。
- 回归：panel-host-routing、panel-host-owner、external-runtime-tool-context、external-runtime-approvals、panel-app-window-bridge、external-runtime-directory、AgentPanelHost、panel-app-protocol（内层 75 项，上一批 9/9/8/8/9 保留）、operation-batch-acceptance，共 10 个文件 115 过；useHostSubscriptions（会拉起引用 panel-host-routing 的 stream-restart 夹具）81 过；architecture-budgets 通过。
- 静态检查：Desktop typecheck 通过；两个 tests/ 文件用私有临时 tsconfig 单独检查，0 错；改动文件 eslint 0 错。prettier：新文件与 panel-host-routing 已格式化；agent-bridge.ts 在 HEAD 就有 67 行格式差异，本次没有新增。`lint:test-shards`（2,974 个文件）、`git diff --check` 通过。

**范围与剩余限制**：

- 只覆盖 Desktop hosted 外部运行时的 `approval/request`。ACP 自身的权限请求（acpApprovalBackend）、rooms（`host/rooms/codex-session-agent.ts`）、automation 等其他审批入口没有改。
- 预检和批准后复查都只针对 owner 窗口里渲染层注册表的声明。从批准后复查到实际执行之间，仍由 Main Panel 桥接按当前绑定的 guest 声明和输入严格校验兜底；这一段没有比对审批时的声明快照，要做需要在调用请求里携带快照（类似 `nativePlugin.declaration`），属于下面的版本绑定步骤。
- 这次一致性检查只在单次请求内有效，不是审核记录。
- 每次需要询问的 Panel 调用会多出一次（批准后两次）发给 owner 窗口的只读查询，最长受原有 20 s 超时约束。
- 未在真实 Electron 窗口和真实 Host 进程中运行，未装机。

### 下一步最小实现（版本绑定）的接线位置

目标：外部宿主只在"当前加载的声明"与"审核时的声明"一致时放行；不一致时按未审核处理。不扩大任何现有授权。

1. **审核数据**：`external-tool-exposure.reviewed.json` 的 Panel 条目与 `builtin/index.ts` 的 argsPatterns，为 9 个名字各绑定 0.9.0 manifest（blob `8dbdf536…`）中的声明摘要。比对逻辑必须在同一改动里上线，不预先加空字段。
2. **携带审核声明**：照搬桥接已有的 `nativePlugin.declaration` 深比较模式。外部宿主经 `PanelHostBridge.invoke`（`panel-bridge.ts:65`）→ `agent-bridge.ts:requestPanelHost` → `AgentPanelHostRequest` → `PanelAppAgentToolInvocation` 传入已审核的声明摘要；`panelInvokeAgentTool` 在第 86 行查到声明后比较，不一致就拒绝。内部会话不传，行为不变。
3. **测试**：上述 scenarios 的期望会变为 0.9.0 = 9；1.25.0 中 schema 改变的项被拒；4.2.1/5.1.0 只剩 schema 未变的 3 项；降级回 0.9.0 恢复 9。新 schema 进入审核前一律不放行。

真实外部依赖：

- 实际发行与安装记录：哪些版本真正发出、用户装的是哪版、是否 pinned。源码标签不能证明这一点。
- 每个新增工具的读写性与数据影响说明，供逐项审核。
- 持久审核仍需按具体声明决定。已移除的工具在需要审批时会被提前拦截，见上文。

### 批准后到执行前换代：按次绑定审批声明（2026-12-15）

提交：`b54354fb01d69bd3115b6174b6154833fe5cf339`（Core 透传）、`5160e4b6a9660f691d8a85fb2851e66372b2ce04`（执行处复核）、`cf2a8d0004758ecba7e8574d08b5d7b6b21f56f4`（接线与端到端测试）。

**缺口**：上一条只在审批前后各查一次声明。批准后复查通过、请求发到 guest 之前，同名工具的 inputSchema 或 readOnly 变了，旧批准仍会用于新工具。下面的端到端测试在去掉任一环节时都能复现：被换代的工具照样执行。

**链路与单次请求身份**：`approval/request` 和 `tool/execute` 之间没有共享 id（后者的 `id` 只是执行计数）。唯一可靠的单次关联在 Core `ToolExecutor` 里：同一次调用先拿审批结果、再构造这次调用的 ctx。绑定沿这条线逐跳传递，没有按 session 或工具名建表：

1. Main `askWithCurrentPanelDeclaration`：批准且复查一致后，返回 `{ ...decision, binding: { kind: "panel-tool", panelId, tool } }`，`tool` 只取四个字段（name/description/inputSchema/readOnly）。
2. Host `externalRuntimeApprovalOptions` 和 Core `rememberSessionApprovals` 原样透传（JSON 端口）。
3. Core：`ApprovalResult` 增加可选字段 `binding`，`ToolContext` 增加 `approvalBinding`。executor 中这次调用自己的审批弹窗结果写入局部变量，只放进这次调用的 ctx，并且总是显式赋值，不会从会话 ctx 继承。命中会话缓存或无需询问的调用拿不到绑定。
4. Host `delegateExternalMainTools`：有绑定时把 `approvalBinding` 加入 `tool/execute` 请求；没有绑定时请求形状不变。
5. Main `createExternalMainToolDispatch` → `bindApprovedPanelTool`：只允许调用绑定里那一个 panel/tool，并改走 `createPanelHostBridge().invokeApproved`。如果工具不是 Panel、绑定格式不对、或桥接不支持 `invokeApproved`，直接拒绝（"cannot be checked by this host; it was not run"），不会降级成不复核执行。
6. `AgentPanelHostRequest.approvedDeclaration` → 渲染层 `panelAppAgentToolInvocation`（App.tsx 只把面板派发处的对象字面量换成这个函数）→ `PanelAppAgentToolInvocation.approvedDeclaration`。
7. Main `panelInvokeAgentTool`：查到当前声明后、发送 guest 请求前做深比较，不一致就抛出 "changed after it was approved; it was not run. Ask again."，guest 收不到请求。

绑定只用来收窄，不授予任何权限。模型、面板、渲染层都无法凭它获得批准：渲染层能伪造的只有"更严格"的结果；把字段丢掉，效果等同于旧路径（见下面的限制）。

**测试**（`external-runtime-panel-approval.test.ts` 新增 2 项，scope scenarios 新增 1 项）：

- 子进程夹具 `__fixtures__/agent-bridge-panel-approval.mjs`，不含 mock.module，复用 native-bridge-services。真实组件：AgentBridge（owner 路由、`panelBridgeForSession`、`panelToolDeclarationForSession`、`panel:agent-response` 入口）、Core 外部 SessionToolHost、Host 审批选项与 delegate、Main 审批包装、`toolRequest` 校验、`createExternalMainToolDispatch` + 生产用的 `externalRuntimeToolContextForSession`、渲染层 `resolveAgentPanelHostRequest`、真实 `panelInvokeAgentTool`。替换的只有：端口（JSON 往返）、窗口 IPC、用户弹窗计数、guest。结果：
  - 按版本 审批/执行 = 0.9.0 9/9、1.25.0 9/9、4.2.1 8/8、5.1.0 8/8、降级 0.9.0 9/9。
  - 复查之后、执行之前换代：声明不变则执行；inputSchema 增加可选字段（入参仍合法）或 readOnly 翻转，都拒绝，guest 0 次。
  - 同名工具两次并发调用：第 1 次批准后在派发处挂起，此时换代，第 2 次按新声明批准并执行；放行第 1 次后被拒绝，两次绑定没有串用。
  - 无需询问的路径：无绑定，换代后照旧执行（与原行为一致）。
  - 拒绝审批：不执行；已移除的工具：不弹窗、不执行。全部 owner 路由，结束时没有挂起的调用。
- `bindApprovedPanelTool` 单测：非 Panel、绑定格式不对、无桥接、桥接不支持 `invokeApproved` 都拒绝；调用其他 panel 或工具不执行。
- 真实 PanelAppBridge 场景：携带的声明与当前声明在 readOnly、inputSchema、description 任一项不同或格式不对时拒绝；相同或不携带时照旧送达。HEAD 上先跑为红，修复后转绿。
- 变异（每次改完即还原）：去掉 Host 转发、去掉 `panelInvokeAgentTool` 的比对、把 Core dist 中的 `approvalBinding` 置空，端到端测试都变红，被换代的工具被执行。
- 回归：Desktop 13 个文件 160 过（含 panel-app-protocol、agent-bridge.nochild、external-runtime-port/directory/approvals/tool-context/tool-profile/withdrawal、panel-host-*、AgentPanelHost）；Core executor/permission/session-tool-host 33 个文件 598 过；architecture-budgets 6 过；`lint:test-shards` 2,974 个文件。Core/Desktop typecheck 通过，测试文件另用私有 tsconfig 检查 0 错；改动文件 eslint 0 错，`git diff --check` 通过。prettier 只格式化了新夹具；executor.ts、panel-app-bridge-agent-tools.ts、App.tsx、agent-panels.ts 在 HEAD 就有格式差异，差异行数本次没有变化。Core dist 已重建。

**限制**：

- 依赖渲染层转发 `approvedDeclaration`。渲染层是受信的宿主代码，本来就能直接发起调用；如果旧渲染层不转发这个字段，就退回上一条的行为（Main 审批前后各查一次 + 桥接严格校验入参），不会扩大授权。
- 用户选择"本会话/本项目总是允许"之后，后续调用命中缓存，没有绑定，行为与以前一样。
- 只覆盖 Panel App（`panel-app:`）的 guest 执行。ACP 自身审批、rooms、automation 等其他入口没有改。
- 没有在真实 Electron 窗口和真实 Host 进程里运行，未装机。

### RC1 四版真实工具声明回放

在 `ede7157f0` 的独立副本里，从配套仓上表的四个提交读取 `apps/job-hunt-hq/.codeshell-panel/panel.json`，逐一核对 Git blob、面板 ID 和版本。发行说明所列四个面板的文件与[固定提交](https://github.com/cjhyy/codeshell-panel-apps/tree/69e7596c561e3d8a2a0036e82ee681e16d675fff/apps)一致。

在原 AgentBridge 夹具的版本切换场景中使用真实声明，按各版必填字段生成合成输入。每版逐一调用 18 个历史名称，从 0.9.0 升到 1.25.0、4.2.1、5.1.0，再降到 0.9.0。共 90 次尝试，逐名核对审批和送达清单，两者数量依次均为 9、9、8、8、9。原测试和附加回放合计 14 项通过，没有跳过。

窗口、传输、用户选择和面板执行端仍使用替身。此次验证覆盖声明和路由，未安装历史面板、未执行真实业务写入，也未改变允许调用的工具或持久审核策略。回放使用的配套仓内容未打入发行包。

## RC1 跨包文件读取复核

在 `ad49e9ca7` 上按调用方的处理方式核对。限制读取量可以复用一个循环，文件缺失、内容损坏和读取期间文件变化的处理要由业务决定。

| 入口 | 需要保留的行为 |
| --- | --- |
| Core 定时任务 | 文件缺失可返回空列表。严格模式拒绝链接、超限和无效记录。旧版容错模式保留跟随链接和读取失败时记录警告、返回空列表的行为。两种模式都限制实际读取量。 |
| 操作记录、授权登记 | 操作记录在读取前后检查文件身份和变化。授权登记区分缺失与损坏，异常时不能当成首次使用。 |
| 模型跟踪、会话画像引用 | 模型跟踪允许跳过不可用的记录，超限时可保留元数据。画像引用扫描跳过无效条目，但打开后长度变化会中断，以免遗漏引用。 |
| 插件、最近项目 | 安装与预览保留具体错误。MCP 配置不可用时不生成对应服务。最近项目读取失败返回空列表。 |
| Chat 与 Mimi | 通知进度缺失表示没有保存的进度，格式或大小不合要求时上报错误。收件队列和宠物状态保留各自的文件大小和格式检查。 |
| 房间与面板 | 房间清单按打开的文件描述符读取。书签和面板数据缺失可初始化为空，格式损坏或超限时报错。保留写入前的租约与身份检查。 |

仓库守护入口分六组运行，17 个测试文件共 219 项通过，零失败、零跳过。Core 存储与引用 54 项，插件 37 项，Desktop 41 项，Chat 42 项，Host 21 项，Server 24 项。核对与改名之间仍有时间窗口。本次没有更改持久授权、已审核的工具范围或旧文件格式。
