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
