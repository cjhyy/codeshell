# CodeShell 原生插件平台：更新方案

状态：Draft（2026-11-26）
依据：[技术方案](codeshell-native-plugins-design-20261125.md)。本文写怎么从现在的代码走到那份方案：分几期、每期改哪些文件、怎么验收、出问题怎么退。
章节引用里的“方案 6.2”指技术方案的第 6.2 节。

## 0. 怎么读

- 每一期都能单独合并、单独发布，合并后主干可用。
- P1 写到函数级，确认后可以直接动手。后面各期写到文件和职责；每期开工时再写任务级的步骤（先写哪个失败的测试、改哪几行），不在这里预先展开。
- 每期末尾的“开工第一天要核实”是技术方案里标了未核实的点，核实结果可能调整该期的做法。

## 1. 总览

| 阶段  | 内容                                                           | 做完后能做什么                                                                                                         | 依赖                | 规模   |
| ----- | -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ------------------- | ------ |
| P1    | 信任加固：旧记录不再免审，审批覆盖整个目录                     | 现有插件的 hook 和 MCP 不会在未审批或被改动后执行                                                                      | 无                  | 中     |
| N1    | 清单 v2、统一审批、插件进程、基础 `ctx`                        | 写一个带 hook、工具、preset、提示词片段、上下文、后台逻辑的原生插件。只改代码的更新即时生效；装卸和改声明要重启 worker | P1                  | 大     |
| G1    | 组合换代                                                       | 安装、更新、批准、停用都不需要重启 worker                                                                              | N1                  | 中     |
| H1    | 宿主能力目录、`ctx.host`、首批能力                             | 插件能发通知、打开链接、管理自动化                                                                                     | N1                  | 中     |
| N2    | 核心能力：模型、嵌套工具调用、会话注入与读取、事件             | 插件能主动做事；可以经嵌套调用使用内置浏览器工具                                                                       | N1                  | 中     |
| PN    | 面板能力、配套面板                                             | 插件调面板工具，插件页关联配套面板                                                                                     | H1                  | 小     |
| B0–B2 | 浏览器包（按浏览器设计），登记 `browser` 能力                  | 插件、外部 Agent、内置 Agent 共用一个浏览器服务                                                                        | H1                  | 大     |
| E     | 创作体验：`plugin init / validate / dev / test-hook`、写作指引 | 好写、好调、好测                                                                                                       | N1，G1 之后体验完整 | 中     |
| S     | 插件进程进沙箱（可选）                                         | 插件对文件和网络的访问受限                                                                                             | N1，以及第 16 章 W3 | 中     |
| X     | 其他引擎宿主：TUI、自动化、无界面服务（可选）                  | 这些场景也加载原生插件                                                                                                 | G1                  | 小到中 |

```mermaid
flowchart LR
    P1["P1 信任加固"] --> N1["N1 插件进程与基础 ctx"]
    N1 --> G1["G1 组合换代"]
    N1 --> H1["H1 宿主能力"]
    N1 --> N2["N2 核心能力"]
    H1 --> PN["PN 面板"]
    H1 --> B0["B0 浏览器 Host 底座其余部分"]
    B0 --> B1["B1 浏览器薄后端"] --> B2["B2 浏览器包"]
    N1 --> E["E 创作体验"]
    G1 -.-> E
    N1 -.-> S["S 沙箱"]
    G1 -.-> X["X 其他宿主"]
```

建议顺序：P1 → N1 → G1 → N2 → H1 → PN → E，浏览器线（B0–B2）在 H1 之后按它自己的节奏排。G1 排在 N2 和 H1 前面，是因为后两期都在不断加声明，没有换代的话每次调试都要重启 worker。

### 现状到目标的差距

| 技术方案的要求                 | 现在                                                             | 哪一期补 |
| ------------------------------ | ---------------------------------------------------------------- | -------- |
| 没有审批记录的可执行内容不执行 | 旧记录判为 `legacy`，照常执行                                    | P1       |
| 审批绑定整个目录               | 只绑定声明文件                                                   | P1       |
| 运行的是校验过的快照           | 直接从安装目录读                                                 | N1       |
| 插件代码在独立进程             | 没有原生插件；命令 hook 每次起进程                               | N1       |
| `ctx` 的贡献类接口             | 只有内置模块能填组合的槽位                                       | N1       |
| 只改代码即时生效               | 不适用                                                           | N1       |
| 改声明不重启 worker            | 组合在 worker 启动时编译一次，闭包持有                           | G1       |
| 宿主能力目录                   | `packages/host` 只有按请求名分发，没有能力定义、调用方身份和授权 | H1       |
| 核心能力                       | 零件都在，没有面向插件的入口                                     | N2       |
| 面板能力                       | 面板桥只在工具上下文里                                           | PN       |
| `browser` 能力                 | 浏览器是主仓里的固定实现                                         | B0–B2    |

## 2. 各期共同遵守的约定

### 开关

| 开关                                | 作用                                                                                | 引入 |
| ----------------------------------- | ----------------------------------------------------------------------------------- | ---- |
| 功能开关 `native_plugins`           | 用户级。关闭时桌面端不给 worker 设置下面的环境变量。N1 验收前默认关闭，之后默认打开 | N1   |
| `CODE_SHELL_NATIVE_PLUGINS=host`    | worker 看到它才创建插件运行时。面板任务的 worker、自动化的 worker 清掉这个变量      | N1   |
| `CODE_SHELL_CAPABILITY_ACCESS=host` | worker 看到它才安装宿主能力客户端。同上                                             | H1   |

三个都沿用仓库里现成的写法（`CODE_SHELL_OPERATION_BATCH_ACCESS=host` 一类的变量，以及 `optimization_lab` 开关）。

### 行数上限

- `packages/core/src/engine/engine.ts` 离上限只有几十行，**各期都不改它**。需要引擎配合的地方，从工厂、会话管理器或工具上下文入手。
- `packages/core/src/protocol/server.ts` 只加一个回调的调用点，逻辑放到新文件。
- `packages/desktop/src/main/agent-bridge.ts` 已经贴着上限。给 worker 加环境变量时，把现有的 `CODE_SHELL_CAPABILITY_MODULES` 那一项改成展开一个辅助函数的返回值，净增零行，辅助函数放在 `capability-modules-env.ts`。
- 新文件不超过默认上限 1500 行，超了就拆。

### 测试放哪里

| 代码                                | 测试归属                                                                                                   |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| P1 的改动                           | 全部并进现有测试文件，不新增文件                                                                           |
| `packages/core/src/plugins/native/` | core 的 plugins 独立进程。这个进程离预算只剩十个文件左右，新增控制在五个以内                               |
| `packages/core/src/plugin-runtime/` | **新增一个 CI 步骤**单独跑这个目录，并在 core-rest 分片的忽略列表里加上它                                  |
| 真实子进程的端到端验收              | `scripts/native-plugin-process.test.mjs`，用 Node 自带的测试运行器，归入现有的“根目录脚本测试”步骤         |
| `packages/host` 的新代码            | 跟现有的 `runtime.test.ts` 同一分片                                                                        |
| desktop 的改动                      | 分片已到上限，**全部并进现有测试文件**（`worker-host-runtime.test.ts`、`host-action-dispatch.test.ts` 等） |
| 会话管理器的改动                    | core 的 session 独立进程已满，并进现有的 `chat-session-manager.*.test.ts`                                  |

测试夹具放 `tests/fixtures/native-plugins/`，每个夹具是一个最小的插件目录。

### 每期提交前

1. `bun test ./packages/core/src/plugins`（路径前要带 `./`，否则会被当成过滤器遍历全仓）。
2. 改了 core 之后先重建 core，再跑下游包的测试。
3. 全仓契约测试：`index.exports`、`ipc-contract`、`architecture-budgets`、`composition-golden`。
4. `bun run lint:test-shards`。
5. 动到会话或协议代码时，补跑本地分片不包含的那几个独立 CI 步骤。
6. 只对改过的文件跑 prettier，不跑全仓格式化。
7. 仓库是公开的：文档、提交信息、PR 描述里不带本机的用量和使用数据。

### 不变量

- 组合基线快照不重新生成。给模块加的修订号字段只在有值时输出，内置模块没有这个字段。
- 第三方插件的代码不被 worker、Host、主进程导入。任何一期都不为图省事破这一条。

## 3. P1：信任加固

目标：现有的命令 hook 和插件 MCP，在没有审批或内容被改动时不执行。与原生插件无关，可以马上做。

### 3.1 旧记录改为待审批

不批量改写 `installed_plugins.json`，只改判定：

- `pluginHookApprovalState`（`plugins/pluginHookIntegrity.ts`）：记录没有 `hookDigest` 且当前有可执行 hook → 返回 `pending`。
- `pluginMcpApprovalState`（`plugins/pluginMcpIntegrity.ts`）：记录没有 `mcpDigest` 且当前有可运行的 MCP 服务 → 返回 `pending`。
- 从 `PluginHookApprovalState`、`PluginMcpApprovalState` 两个类型里**删掉 `"legacy"`**，让编译器找出所有消费方。`PluginHookIntegrity`、`PluginMcpIntegrity` 里的 `"legacy"` 保留，只用于界面说明“这条记录早于审批机制”。

`approvePluginHooks` / `approvePluginMcp` 本来就会给缺摘要的记录补写，用户点一次“批准”即完成迁移，不需要迁移脚本。

必须一起改的消费方：

| 文件                                                                              | 改动                                                                                          |
| --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `core/src/plugins/loadPluginHooks.ts`                                             | `PluginHookSource.approval` 的类型去掉 `legacy`                                               |
| `core/src/hooks/configured-tool-hooks.ts:89`                                      | 独立操作审查路径。只接受 `approved`                                                           |
| `core/src/hooks/register-configured-hooks.ts`、`tool-system/session-tool-host.ts` | 外部运行时的工具宿主。不用改，它经 `loadPluginHooks` 加载，判定函数收紧后自动生效；补一条测试 |
| `core/src/links/operation-hook-plans.ts:170`                                      | 只接受 `approved`；带 `legacy` 的旧计划校验失败即可                                           |
| `core/src/plugins/installer/loadPluginMcp.ts`                                     | 不用改条件，判定函数不再返回 `legacy`；确认一遍                                               |
| `desktop/src/preload/types.d.ts`                                                  | 两个审批类型去掉 `legacy`                                                                     |
| `desktop/src/renderer/extensions/PluginDetailView.tsx`、`pluginPresentation.ts`   | 去掉 `legacy` 分支；待审批文案补一句“旧版安装，需要确认一次”                                  |
| `desktop/src/renderer/settings/AdvancedSections.tsx`、`McpSection.tsx`            | 同上                                                                                          |
| `tui/src/cli/commands/builtin/plugin-handler.ts`                                  | 列表和提示里的 `legacy` 文案                                                                  |

desktop 里还有几处出现 `"legacy"` 字样的文件（工作区指示、远程连接、输出历史等），含义不同，改完类型后由编译器确认它们不受影响。

### 3.2 审批覆盖整个目录

新增 `core/src/plugins/pluginTreeDigest.ts`，把 `installer/preview.ts` 里的 `digestProjection` 抽成共用实现。需要同步版本，因为 `loadPluginHooks` 是同步的。`preview.ts` 改为调用它。

规则：

- 摘要域 `codeshell-plugin-tree-v1`。按相对路径排序，逐项写入路径、类型、内容。
- 符号链接只记录链接目标字符串，不跟随。
- 跳过 `.code-shell-installed.json`（带时间戳）和 `.git/`。**不跳过** `node_modules`、`__pycache__`：跳过的路径等于不受审批保护的可执行路径。
- 文件数和总字节数各设一个硬上限，超过即返回哨兵值，按未通过处理。

`PluginInstallEntry`（`plugins/types.ts`）加两个字段：`contentDigest`、`approvedContentDigest`，含义见方案 10.2。

判定顺序，hook 和 MCP 共用同一个内容闸门，声明各自批准：

```
无可执行内容                                        → none
contentDigest 缺失                                  → pending   （旧记录，包含按旧规则批准过的）
当前目录摘要 ≠ contentDigest                        → changed
声明摘要（hookDigest / mcpDigest）不匹配            → changed
approvedContentDigest ≠ contentDigest，或声明未批准 → pending
其余                                                → approved
```

写入点：

- 在 `pluginHookInstallRecord` 旁新增 `pluginContentInstallRecord`，在 `plugins/pluginInstaller.ts:441`、`installer/install.ts:68`、`installer/update.ts:73` 三处一并写入。环境变量名的改写要先于写记录，摘要取到的才是改写后的字节。市场安装路径已经是这个顺序（`pluginInstaller.ts:421` 在前）；本地安装路径的改写在 `installer/projectPluginSource.ts:191`，实现时确认它同样在前。
- `approvePluginHooks` / `approvePluginMcp`：当前目录摘要与 `contentDigest` 不一致时拒绝（沿用现有“安装后被改动，请重装或更新”的报错）；一致则写 `approvedContentDigest`。撤销时删除它。
- 更新时，目录摘要与上次批准的相同则沿用批准；不同则回到 `pending`。

**这会让所有带 hook 或 MCP 的插件重新审批一次。** 3.1 本来就要求旧记录重新审批，两件事放进同一个版本，用户只经历一轮。发版说明里要写。

两个必须处理的副作用：

1. **运行时写进安装目录。** Python 脚本会生成 `__pycache__`，摘要变成 `changed`。在 `plugins/pluginCommandHook.ts` 的子进程环境里加 `PYTHONDONTWRITEBYTECODE=1`；文档写明插件状态只能写到数据目录。
2. **重算开销。** 每次建引擎和每次重载 hook 都会走到这里。加进程内缓存：对目录做一次只取文件状态的遍历，用相对路径、大小、修改时间、状态变更时间、索引节点号算指纹；指纹没变且最近一次修改早于两秒就复用摘要。只做内存缓存，不落盘。

### 3.3 引用文件存在性检查

在安装、更新和新增的校验入口执行：

- 复用 `plugins/pluginHookCommand.ts` 已有的分词逻辑，取出以插件根目录变量开头、其余部分是字面量的词，检查对应文件是否在安装目录内存在。只认字面路径，动态拼出来的不猜。
- 结果作为 `missingFiles` 挂到每条命令的快照上，不进摘要。
- 安装不因此失败，返回警告。运行时该条 hook 不注册，界面标为“脚本缺失”。

### 3.4 被忽略的 hook 要可见

`parseHooksDefinition` 在跳过时记录原始事件名和原因（事件不支持，或类型不支持）。显示在三处：安装结果、插件详情页、hook 列表命令。不影响摘要和审批状态。

### 3.5 测试

全部并进现有文件：`pluginHookIntegrity.test.ts`、`pluginHookApproval.test.ts`、`pluginMcpApproval.test.ts`、`loadPluginHooks.test.ts`、`installer/loadPluginMcp.test.ts`、`installer/update.test.ts`、`installer/preview.test.ts`，以及 `links/operation-hook-plans.test.ts`（它同时覆盖 `configured-tool-hooks`）。

必须有的用例：

- 旧记录带 hook → `pending`，不注册；批准后注册。
- 旧记录不带 hook → `none`，不出现审批提示。
- 批准后改动 hook 引用的脚本 → `changed`，不注册。
- 批准后只改 `.code-shell-installed.json` → 仍为 `approved`。
- 操作审查路径对旧记录不产生命令描述符；外部运行时的工具宿主对旧记录不注册 hook。
- 更新后目录内容相同 → 沿用批准；不同 → `pending`。
- 目录超过上限 → 不执行。
- 目录里有指向外部的符号链接 → 摘要稳定，且不读取链接指向的内容。
- 预览用的摘要与安装后记录的摘要对同一目录结果一致。

### 3.6 验收、回退、不做

- 验收：装一个带命令 hook 的旧记录插件，升级后 hook 不触发并出现待审批；批准后触发；改一个脚本字节后不触发并显示已改动。
- 回退：直接回滚这一个版本。新增字段都是可选的，旧版本读到会忽略。
- 不做：不展示“改动了哪些文件”的明细；不动 skill、agent、命令文件的信任模型。
- 顺带确认：TUI 里批准之后，当前会话的 hook 是否需要主动重载。小改动可以一起做。

文档同步：`CODESHELL.md` 里关于插件 hook 的说明。

### 3.7 实施记录（2026-11-26，3.1 与 3.2）

在工作树 `codeshell-plugin-trust`、分支 `feat/plugin-trust-gate` 上完成，未提交。与上文不同的地方：

| 上文的写法                                                   | 实际做法                                                                                  | 原因                                                                                                                                                                                                                |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 把 `installer/preview.ts` 的 `digestProjection` 抽成共用实现 | 没有动 `preview.ts`，目录摘要是独立的新模块 `plugins/pluginTreeDigest.ts`                 | 预览用的是异步实现和它自己的一次性令牌，没有任何功能依赖“预览摘要等于安装摘要”                                                                                                                                      |
| 条目按相对路径排序                                           | 按字符编码顺序排序，不用 `localeCompare`                                                  | 实测 Bun 和 Node 的 `localeCompare` 对同一组文件名排出的顺序不同，而这个摘要要在 TUI（Bun）和桌面端（Node）之间通用                                                                                                 |
| 跳过 `.code-shell-installed.json` 和 `.git/`                 | 另外跳过根目录的 `.cs-meta.json`，这三项只跳过根目录那一层；任意层级的 `.DS_Store` 也跳过 | 从 git 源做本地安装时，`.cs-meta.json` 会在安装记录写完之后被再次改写，而且它带安装时间，不跳过的话重装相同内容也会变成新内容。`.DS_Store` 是访达在用户打开目录时写的，不跳过的话看一眼插件目录就会让它变成“已改动” |
| 撤销时删除 `approvedContentDigest`                           | 撤销只删除该类（hook 或 MCP）自己的批准，内容批准保留                                     | 内容批准由 hook 和 MCP 共用，撤销一类不应该连带停掉另一类；没有该类自己的批准时它什么都不放行                                                                                                                       |
| 判定顺序里“`contentDigest` 缺失”排在声明摘要之前             | 声明摘要对不上先判为已改动，再看记录是否缺失                                              | 旧记录的 `hooks.json` 被改过时应当显示已改动，而不是先显示待审批、点批准时才报错                                                                                                                                    |

另外做了的：

- 内容格式上每个字段都带长度前缀，文件内容或文件名无法冒充相邻条目的边界。
- 打开文件时加了非阻塞标志并核对文件身份，文件在列目录之后被换成管道或别的文件时按“读取过程中有变化”处理。
- 进程内缓存用纳秒级的修改时间、状态变更时间、索引节点号判断是否有变化；最近两秒内动过的目录不缓存。
- `tests/plugin-load-hooks.test.ts` 等六处手写旧式安装记录的测试和两个桌面端 e2e 夹具改成已批准状态。

实测开销（本机，macOS）：

| 场景                                                    | 耗时            |
| ------------------------------------------------------- | --------------- |
| 393 个文件、约 10 MB 的插件，进程内第一次（读全部内容） | 约 140–210 毫秒 |
| 同上，之后每次（只看文件状态）                          | 约 5–8 毫秒     |
| 3000 个文件、约 12 MB，第一次                           | 约 0.7 秒       |
| 同上，之后每次                                          | 约 20 毫秒      |

只有带可执行 hook 或可运行 MCP 的插件才会被计算，纯 skill 插件不受影响。本机在安装时还会多一次性的开销：刚写出来的文件第一次被打开时很慢（3000 个文件约 7 秒，直接 `readFileSync` 也一样），是系统对新文件的扫描，与摘要代码无关。

已知限制，留给后续决定：

- **运行时往安装目录写文件的插件会变成“已改动”，而且不能原地重新批准，只能重装。** 首次运行时在插件目录里装依赖的插件属于这一类。命令 hook 已经加了 `PYTHONDONTWRITEBYTECODE=1` 避免最常见的一种；插件的 MCP 服务没有加。要彻底解决需要一个“信任当前内容”的显式操作，本期没有做。
- 缓存只在进程内，每次启动 worker 都要把带可执行内容的插件完整读一遍。大插件多的话可以把缓存落盘，本期没有做。
- 两个桌面端 e2e 夹具（`e2e-pet-packaged.mjs`、`e2e-pet-runtime.mjs`）改了但没有跑，它们需要打包后的应用。

## 4. N1：插件进程与基础 `ctx`

目标：方案第 5、6、10、11 节，除去核心能力和宿主能力。做完后，一个原生插件可以注册 hook、工具、preset、提示词片段、动态上下文和后台逻辑。

本期的生效规则：只改代码的更新原地替换；停用和撤销立即隔断；新装、卸载、声明变化需要重启 worker（G1 去掉这一条）。

### 4.1 新增文件

| 文件                                            | 职责                                                                                                                                                                                                                                                 |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `core/src/plugins/native/manifest.ts`           | 清单 v2 的解析和规范化；命名规则（方案 5.3）；`apiVersion` 兼容判断                                                                                                                                                                                  |
| `core/src/plugins/native/surface.ts`            | 把清单里的贡献和能力整理成审批用的快照；两份快照求差异；事件到“能看到什么、能改变什么”的对照表（方案 6.6）                                                                                                                                           |
| `core/src/plugins/native/state.ts`              | 由安装记录、清单、宿主类型得出方案 10.1 的状态                                                                                                                                                                                                       |
| `core/src/plugins/native/approval.ts`           | `approvePlugin`：一次批准所有可执行部分，写入授予的能力和审批快照；`revokePlugin`；`reviewPlugin`                                                                                                                                                    |
| `core/src/plugins/native/snapshot.ts`           | 运行快照（放在 `~/.code-shell/plugin-runtime/`）：复制、原子改名、对快照重算摘要并比对、回收旧快照                                                                                                                                                   |
| `core/src/plugin-runtime/protocol.ts`           | 进程间消息的类型定义（方案 6.10）；接口版本常量                                                                                                                                                                                                      |
| `core/src/plugin-runtime/child-main.ts`         | 插件进程的入口脚本：建立通道、导入插件入口、分发调用、探活应答、通道断开即退出                                                                                                                                                                       |
| `core/src/plugin-runtime/child-context.ts`      | 插件进程内的 `ctx` 实现：记录注册、异步上下文携带调用编号、把标准输出改道为日志                                                                                                                                                                      |
| `core/src/plugin-runtime/process.ts`            | worker 侧对一个插件进程的启动、监管、超时、强制结束、重启退避、空闲回收；收集它的输出写入该插件的滚动日志。进程号文件的写入和 worker 启动时的回收也在这里。写法参照 `sources/documents/worker.ts`（启动参数）和 `operations/child-ledger.ts`（通道） |
| `core/src/plugin-runtime/module-adapter.ts`     | 由声明生成只含引擎贡献的模块；转发桩；失败策略；熔断计数；隔断后的固定返回；提醒前加插件名；多个插件的改写串联（方案 6.12）                                                                                                                          |
| `core/src/plugin-runtime/runtime.ts`            | 插件运行时：算出应当运行的插件集合（按安装顺序排列）、并行加载、核对声明、试编译（冲突时后装的不加载）、原地替换、对外提供状态查询                                                                                                                   |
| `core/src/plugin-runtime/worker-integration.ts` | 把运行时接到 worker 启动流程和设置重载信号上，让 `agent-server-stdio.ts` 只多几行                                                                                                                                                                    |
| `core/src/plugin-runtime/bridge-module.ts`      | 内置的桥接模块：以协议查询的形式提供运行状态和“重启某个插件进程”。它是固定的内置模块，各代之间不变                                                                                                                                                   |
| `core/src/plugin-sdk.ts`                        | 作者用的类型和 `definePlugin`。不导入 core 的其他模块，编译产物只有几行                                                                                                                                                                              |

### 4.2 修改文件

| 文件                                                                                                     | 改动                                                                                                                                                             |
| -------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `core/src/plugins/installer/types.ts`                                                                    | 附加清单从固定 v1 改为 v1、v2 两种；安装目录里的规范化清单同步加字段                                                                                             |
| `core/src/plugins/installer/normalizeManifest.ts`                                                        | 接受 v2 字段；继续拒绝声明面板                                                                                                                                   |
| `core/src/plugins/installer/uninstall.ts`                                                                | 卸载时清理该插件的运行快照；数据目录保留                                                                                                                         |
| `core/src/plugins/types.ts`                                                                              | 安装记录加 `approvedSurface`、`grants`                                                                                                                           |
| `core/src/plugins/installedPlugins.ts`                                                                   | 安装记录是按字段白名单读写的，新字段不加进白名单会在下一次写入时被丢掉。P1 实施时确认过                                                                          |
| `core/src/composition/types.ts`                                                                          | 模块来源加 `"plugin"`；模块可带修订号                                                                                                                            |
| `core/src/composition/compiler.ts`                                                                       | 编译选项加“插件模块”列表；对这类模块禁止协议贡献、激活函数、私有服务、默认 preset、覆盖内置 preset；不出“只有引擎贡献”的诊断                                     |
| `core/src/composition/snapshot.ts`                                                                       | 快照里的模块项在有修订号时输出它                                                                                                                                 |
| `core/src/cli/agent-server-stdio.ts`                                                                     | 环境变量开启时创建运行时；启动时先回收上次留下的插件进程，等首轮加载（上限十秒）后把插件模块并入编译；把设置重载信号交给运行时；退出流程里先结束插件进程再关会话 |
| `core/src/protocol/server.ts`                                                                            | 配置处理里，重载设置时调用一个可选回调。两行                                                                                                                     |
| `core/src/hooks/registry.ts`、`hooks/events.ts`                                                          | 处理函数可以只读地拿到本次事件到目前为止的合并结果，供原生插件之间串联改写。现有处理函数的行为不变                                                               |
| `core/src/contracts.ts`                                                                                  | 加 `pluginApi: 1` 及其字面量类型检查                                                                                                                             |
| `core/src/settings/feature-flags.ts`                                                                     | 加 `native_plugins`，默认关闭                                                                                                                                    |
| `core/package.json`                                                                                      | 导出 `./plugin`（作者工具包）和 `./bin/plugin-process`（子进程入口）                                                                                             |
| `core/src/index.ts`、`index.internal.ts`、`index.exports.test.ts`                                        | 导出宿主界面要用的列表、审批、状态查询函数。对外导出是逐项钉死的，新增导出要同步改 `index.exports.test.ts` 里的清单                                              |
| `desktop/src/main/capability-modules-env.ts`                                                             | 新增辅助函数，返回模块列表和原生插件开关两个环境变量                                                                                                             |
| `desktop/src/main/agent-bridge.ts`                                                                       | 改用上面的辅助函数，净增零行                                                                                                                                     |
| `server/src/headless-worker-env.ts`                                                                      | 无界面 worker（面板任务、无界面服务的会话与自动化）要清掉的环境变量列表里加上原生插件开关                                                                        |
| `desktop/src/shared/plugin-library.ts`、`host/composition/marketplace-worker.ts`、`marketplace.ts`       | 新增操作：审阅、批准、撤销。它们改的是安装记录，在市场线程里执行                                                                                                 |
| `desktop/src/preload/index.ts`、`types.d.ts`                                                             | 对应的渲染进程接口                                                                                                                                               |
| `desktop/src/renderer/extensions/PluginDetailView.tsx`、`pluginPresentation.ts`、`i18n/ns/extensions.ts` | 原生插件一节：审批界面（方案 10.3）；状态、最后错误、日志尾部、重启进程（经 worker 的协议查询取得）；需要重启 worker 时的提示                                    |
| `tui/src/cli/commands/builtin/plugin-handler.ts`                                                         | `plugin approve` 走统一审批；列表显示原生插件的状态。TUI 本期不运行原生插件，状态显示为“此宿主不加载”                                                            |
| `.github/workflows/ci.yml`、`scripts/check-test-shards.ts`                                               | 新增 `plugin-runtime` 目录的测试步骤和忽略项                                                                                                                     |

### 4.3 测试

- `plugins/native/`：清单解析与命名、状态判定、统一审批（含差异快照和授予能力）、快照的原子性与摘要校验。
- `plugin-runtime/`：用一个内存里的假通道测适配器和运行时：声明超出清单被拒、名字冲突被拒、preset 放行规则越界被拒、hook 超时按失败策略、`onError: "deny"`、连续失败熔断、隔断后的固定返回、原地替换时在途调用落在旧进程上而新调用落在新进程上。多个插件：按安装顺序逐个执行、两个插件改写同一份参数时后一个看到前一个的结果、同名插件后装的被拒绝、preset 扩展的目标不存在时跳过。合并结果的读取并入现有的 hook 注册表测试文件。
- 组合：插件模块带来的修订号进入摘要；基线快照测试不变。
- 端到端（Node 测试运行器，真实子进程）：夹具插件 `hello`（hook 加工具）、`crashy`（调用时退出进程）、`spin`（处理函数里同步死循环）、`undeclared`（注册了清单外的工具）、`noisy`（往标准输出乱写）。另加两条：worker 被强杀时空闲的插件进程自己退出；worker 被强杀时卡在 `spin` 里的插件进程在下次 worker 启动时被回收。

### 4.4 验收

1. 打开开关，装 `hello`，批准，重启 worker：会话里能看到它的工具，它的 `pre_tool_use` 能拒绝一次工具调用。
2. 会话运行中手动结束插件进程：会话不受影响，下一次调用自动拉起。
3. `spin`：hook 在超时后按失败处理，插件进程被结束，这一轮继续跑完；连续触发后进入熔断并通知。
4. 改 `hello` 的处理函数并更新、批准：不重启 worker，下一次调用就是新行为。
5. `undeclared`：不加载，插件页显示超出声明的那一项。
6. 未批准的插件：没有对应进程。批准后改动安装目录里一个字节：下次启动不加载，状态为已改动。
7. 关闭开关：没有任何原生插件相关的进程和行为。

### 4.5 回退与不做

- 回退：关掉功能开关即回到没有原生插件的状态。新增的记录字段都是可选的。
- 不做：核心能力和宿主能力（调用一律返回未授权）；换代；TUI 和其他宿主；声明缓存（每次启动都跑一遍 `setup`）；开发模式。

### 4.6 分两步做

N1 分成两次提交，第一次做完就能用，第二次补运维上的东西。

|              | N1a：能加载、能审批、能调用                                                                                                                                                        | N1b：运维完善                                                  |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| 插件能做的事 | hook、工具、preset、提示词片段、动态上下文、后台逻辑                                                                                                                               | 不变                                                           |
| 生效方式     | 新装、更新、批准之后重启 worker 生效；停用和撤销立即生效                                                                                                                           | 只改代码的更新不用重启 worker（原地替换）                      |
| 进程监管     | 启动超时、调用超时、取消、探活后强制结束、崩溃后下次调用重启、残留进程回收、退出时先结束插件进程                                                                                   | 空闲回收、熔断与通知、旧快照回收                               |
| 审批         | 一个“批准此插件”动作覆盖命令 hook、MCP 和原生入口；界面列出它监听的事件和注册的工具                                                                                                | 更新时显示与上次批准的差异                                     |
| 运行状态     | 日志文件；插件页显示静态信息和审批状态                                                                                                                                             | 插件页显示进程状态、最后一次错误、日志尾部、重启进程           |
| 涉及的新文件 | `plugins/native/{manifest,state,approval,snapshot}.ts`、`plugin-runtime/{protocol,child-main,child-context,process,module-adapter,runtime,worker-integration}.ts`、`plugin-sdk.ts` | `plugins/native/surface.ts`、`plugin-runtime/bridge-module.ts` |

4.4 的验收第 4 条（改代码不重启）属于 N1b，其余属于 N1a。P1 里后置的 3.3、3.4 排在 N1b 之后。

用户期望的插件形态对应到各期：hook、工具、preset 在 N1a；核心能力（调模型、调工具、写会话）在 N2；宿主能力（通知、打开链接、自动化）在 H1；面板在 PN。

### 4.7 开工第一天要核实

- 子进程通道在 macOS 开发环境已验证可用，整条流程有原型（方案 11.3、11.4）。Windows、Linux 和打包后的应用还要各验一次，不可用就改用额外的管道。这决定 `process.ts` 和 `child-main.ts` 的写法，先验再铺开。
- 打包后的桌面应用里，子进程入口脚本的路径怎么解析（按 worker 自己的模块位置取相对路径），以及它是否在需要解包的范围内。
- 桌面端现在有没有给用户的“重启 worker”入口。没有就在插件页加一个，带“有会话在运行”的提醒。

### 4.8 实施记录（2026-11-26，N1a 与 N1b）

与 P1 前半一起在工作树 `codeshell-plugin-trust`、分支 `feat/plugin-trust-gate` 上完成，提交 `c980447e4`，加一个覆盖率修复 `90244851f`，PR #434（CI 18 项在 `90244851f` 上全绿，2026-11-26 以 merge commit `e46b5bdc1` 合入 main）。CI 第一轮挂了 builtin 覆盖率门禁（新模块被内置工具加载、却没跑它们自己的测试，均值 41.95% 低于 42%；把它们的测试加进统计后本地 44.22%）和一次 Hub 自动化集成测试超时（同一份代码重跑 1.37 秒通过，未解释）。与 4.1、4.2 不同的地方：

| 上文的写法                                         | 实际做法                                                                                              | 原因                                                                                          |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `plugins/native/surface.ts`、`state.ts` 单独成文件 | 审批快照与差异放在 `manifest.ts`，状态判定放在 `approval.ts`（`inspectNativePlugin`）                 | 都很短，拆开反而要来回导入                                                                    |
| `plugin-runtime/child-context.ts`                  | `ctx` 直接写在 `child-main.ts`，并以 `plugin-sdk.ts` 的 `PluginContext` 为类型约束                    | 子进程入口只有一个文件更容易保证“不导入 core 的其余部分”；类型约束保证 SDK 与实现不走样       |
| `plugin-runtime/bridge-module.ts`                  | 状态查询模块在 `worker-integration.ts` 里生成，查询名和回复类型在不带依赖的 `queries.ts`              | 宿主只需要名字，不必把运行时拖进来                                                            |
| 安装记录加 `approvedSurface`、`grants`             | 加 `approvedNativeDigest`、`approvedNativeSurface`                                                    | API 1 不授予任何核心或宿主能力，`grants` 没有内容可写                                         |
| `core/package.json` 导出 `./bin/plugin-process`    | 只导出 `./plugin`；子进程入口按 `process.ts` 自身位置取同目录的 `child-main.js`                       | worker 和入口总在同一个包里；打包后的路径解析仍待验证（见下）                                 |
| `index.internal.ts` 导出审批和状态查询             | 放在公开入口 `index.ts`，与 hook、MCP 的审批函数并列；`index.exports.test.ts` 钉住 SDK 入口和新增名字 | 桌面端和 TUI 本来就从公开入口取审批函数                                                       |
| 运行时测试用内存里的假通道                         | 运行时和进程测试用真实子进程；只有模块适配器用假调用                                                  | 真实子进程在 Bun 1.4.5 下稳定（两遍、无残留进程），能覆盖超时、探活、强杀等假通道测不到的路径 |
| 宿主没有“重启 worker”入口就在插件页加一个          | 没有加；需要重启时提示“重启应用”                                                                      | 牵涉会话保护，单独做                                                                          |

计划外另做的：

- 子代理的 hook 和动态上下文带上父会话（hook 数据里的 `parentSessionId`、上下文的 `session.parentId`），某项目停用插件对其中的子代理同样有效；插件收到的 `cwd` 是顶层会话的目录。
- 残留进程回收额外核对进程的父进程：同一个 HOME 下的第二个 worker 启动时不会结束前一个仍在运行的 worker 的插件。
- 运行时关闭后，迟到的调用直接拒绝，不会再拉起进程；声明了后台逻辑的插件崩溃后自动重启，不等下一次调用。
- 卸载时删除该插件的运行快照和日志，数据目录保留。
- 桌面端只新增两个 IPC 通道：`plugins:approval`（批准、撤销）和 `plugins:native`（状态、重启、日志），预加载方法放在 `preload/native-plugins-api.ts`。原生 IPC 通道数有上限且在收缩，四个合成两个。运行状态只问已在运行的 worker，不为看状态而启动 worker；worker 启动早于开关打开时显示“需要重启”。
- `core/src/index.ts` 的导出预算按惯例加 2（附说明）：统一审批与审阅一条、worker 状态查询名与类型一条；`plugin-runtime` 登记在 `CORE_LAYERS` 里与 `composition` 同层。
- TUI：`/plugin approve|revoke` 统一审批，`/plugin native list|review` 查看声明与差异；输出里说明此宿主不加载原生插件。
- CI：`plugin-runtime` 目录单独一步（真实子进程、探活超时短，放在共享进程里容易被拖慢）；`core-rest` 加对应忽略项。

验证：

本机（macOS，Bun 1.4.5），按 CI 分区跑 `bun run test --shard <n>`：

| 范围                                                                                                                        | 结果                                                                                                                                                                                                                 |
| --------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 构建、全部 12 个 workspace 类型检查                                                                                         | 通过                                                                                                                                                                                                                 |
| `lint`（0 错误，警告数与基线相同）、`lint:baseline`、`lint:test-shards`（覆盖 2743 个测试文件）、`lint:workflow-test-paths` | 通过                                                                                                                                                                                                                 |
| 原生插件运行时                                                                                                              | 68/68（真实子进程，跑两遍，无残留进程）                                                                                                                                                                              |
| core plugins / engine 上下文与缓存 / core session                                                                           | 436/436、267/267、652/652 与 7/7                                                                                                                                                                                     |
| core-engine / rest-server                                                                                                   | 2649/2649、2456/2456                                                                                                                                                                                                 |
| core-rest / rest                                                                                                            | 第一轮挂 5 个：4 个是本次改动漏改的全仓约束（`CONTRACTS` 钉死表；`architecture-budgets` 的分层登记、IPC 通道数、导出预算），1 个是面板检查的并发计数在负载下少 1（单独跑 5/5 通过）。修好后重跑 3734/3734、3918/3918 |
| desktop                                                                                                                     | 7486 通过、1 失败：`panel-background-services.integration.test.ts`，未改动的 main 在本机同样失败（它复制本机的 `node`，这台机器的 Homebrew node 依赖 `libnode.141.dylib`），与本次无关                               |
| 端到端（构建产物里的 worker）                                                                                               | 开关开：插件在自己的进程里运行，工具进入组合，状态查询能看到，worker 退出后进程和进程号文件都消失；开关关：什么都不加载                                                                                              |

教训：只跑针对性测试不够，`contracts.test.ts`、`tests/architecture-budgets.test.ts`、`index.exports.test.ts` 这类全仓约束要在开 PR 前单独跑。

已知限制与未验证：

- Windows、Linux 上未手动验证（Linux 由 CI 跑测试）；打包后的应用里 `child-main.js` 的路径和 asar 下的 `fork` 未验证。
- 4.4 的验收清单没有在真实桌面应用里手动走一遍；端到端只覆盖到“构建产物里的 worker 加载插件、查询状态、退出时插件进程消失”。
- N1 发布时，新装、声明变化和晚批准的插件需要重启应用。G1 的行为见下节。
- 插件进程不受限（API 1 不是沙箱），核心能力和宿主能力的调用一律拒绝。
- 渲染进程的通用 `agent/query` 通道也能发出三个状态查询（渲染进程本就可信）；Host 入口和云端策略按类型白名单拒绝它们。

## 5. G1：组合换代

目标：方案第 7 节。做完后装、卸、更新、批准、停用都不需要重启 worker。

G1 已在工作分支实现。新会话采用已批准的最新声明，已有会话到安全点后重建引擎。旧版后台逻辑先退出，旧进程在最后一个引擎释放后退出，最长保留三十分钟。撤销批准会立即隔断调用。将 `CODE_SHELL_NATIVE_PLUGIN_GENERATIONS=0` 传给 worker 可恢复启动时固定声明集的行为，撤权仍生效。

### 5.1 改动

| 文件                                            | 改动                                                                                                                                                                               |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `core/src/composition/holder.ts`（新）          | 组合持有者：当前值、替换、订阅                                                                                                                                                     |
| `core/src/plugin-runtime/runtime.ts`            | 刷新：比较应有集合与现有实例；声明没变走原地替换；声明变了或集合变了就试编译新一代并替换持有者；旧实例标为“被取代”或“被隔断”；后台逻辑的交接；旧进程的收尾（方案 7.4）             |
| `core/src/plugin-runtime/worker-integration.ts` | 启动改为不阻塞：先用基础组合就绪，首个会话创建前等首轮加载；创建新会话时对安装记录做一次文件状态比对                                                                               |
| `core/src/cli/agent-server-stdio.ts`            | 引擎工厂读持有者的当前值                                                                                                                                                           |
| `core/src/protocol/chat-session-manager.ts`     | 构造选项加“引擎是否过期”的判断函数；把空闲清理的条件抽成一个函数；`getOrCreate` 里对过期且满足条件的会话先卸载再重建；每分钟清理对过期会话不看空闲时长；提供“停在旧一代的会话”列表 |
| 桌面端插件页                                    | 显示“还有几个会话在使用旧版本”；去掉“需要重启 worker”的提示                                                                                                                        |

引擎不改：过期与否由会话管理器用引擎已有的 `getComposition()` 取摘要来比。

### 5.2 测试

- 并进现有的会话管理器测试：过期且空闲的会话在下一轮开始前被重建；忙的、有待审批的、有后台任务的、快速对话不动；重新编译出相同摘要时没有任何会话被卸载。
- 运行时：声明变化产生新一代；编译冲突保留旧代并报告；隔断立即生效；旧进程在没有引擎引用后结束、到时限强制结束；后台逻辑同一时刻只有一份在跑。
- 端到端：会话 A 空闲、会话 B 正在跑一个长工具调用时更新插件并改了声明：新建的会话 C 立即看到新工具，A 的下一轮看到新工具，B 这一轮结束后切换。

### 5.3 验收

- 装一个插件并批准，不重启 worker，新会话里立即可用。
- 停用一个插件，正在运行的会话里它的 hook 立即不再生效。
- 用模型请求边界里记录的组合摘要，能看出每一轮跑在哪一代上。

### 5.4 回退与风险

- 回退：留一个环境变量关掉刷新，行为退回 N1（重启 worker 生效）。
- 风险：切换会清掉会话内的临时授权。只在声明变化时发生，发版说明里写明。
- 不做：TUI 的换代（TUI 接入时一并考虑）。

## 6. H1：宿主能力

目标：方案第 8 节的目录、传输、`ctx.host`，以及通知、外部链接、自动化三项能力。目录和第一个提供方一起交付，不做没有使用方的空框架。

### 6.1 改动

| 文件                                                      | 改动                                                                                                             |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `host/src/capabilities/types.ts`（新）                    | 能力定义、方法定义、提供方、调用上下文、错误码                                                                   |
| `host/src/capabilities/catalog.ts`（新）                  | 目录：登记、查询、调用。调用链上的第 ④ 到 ⑦ 步（方案 8.2）：存在性、授权复查、参数校验、限额、结果校验、审计     |
| `host/src/capabilities/service.ts`（新）                  | 包成一个 `HostService`，认领 `desktop/capability` 请求，处理 `describe` 和 `call`                                |
| `host/src/index.ts`                                       | 导出                                                                                                             |
| `core/src/host-capabilities/authority-client.ts`（新）    | worker 侧的请求客户端，写法照 `automation/desktop-authority-client.ts`                                           |
| `core/src/plugin-runtime/host-gate.ts`（新）              | 调用链上的第 ① 到 ③ 步：授权、会话要求、需要确认时走会话的审批通道                                               |
| `core/src/plugin-runtime/child-context.ts`、`protocol.ts` | `ctx.host.kind / has / use`；`host.call` 消息                                                                    |
| `core/src/plugins/native/approval.ts`、桌面端审批界面     | 宿主能力逐项勾选，写入授予记录                                                                                   |
| `desktop/src/main/host-capabilities/`（新目录）           | 三个提供方：通知（经现有的通知投递）、外部链接（经现有的打开与显示）、自动化（复用现有的创建路径）；统一登记入口 |
| `desktop/src/main/worker-host-runtime.ts`                 | 路由表加 `desktop/capability`，交给目录服务                                                                      |
| `desktop/src/main/capability-modules-env.ts`              | 环境变量加宿主能力开关                                                                                           |

无界面服务不需要改：它不认识这个请求，会按现有机制立即答复不支持。

### 6.2 测试与验收

- 目录：未登记的能力、未授权的调用方、参数不合结构、超限额、需要会话而没有会话，各返回对应错误码；撤销授权后下一次调用即被拒。
- 闸门：`confirm` 方法在不同权限模式下的表现（完全访问直接通过，不能交互的模式拒绝，其余弹确认）；后台调用 `confirm` 方法被拒。
- 验收：夹具插件在 `on_stop` 里发一条通知；在工具里打开一个链接时出现确认卡片，拒绝后工具得到明确的错误；在插件页取消“通知”授权后，同一个插件的 `has("notifications")` 为假、调用被拒，其余功能正常。

### 6.3 开工第一天要核实

- 在 hook 里（没有工具上下文）怎么取得会话的审批通道。现有的委托审批函数挂在工具上下文上；需要从会话的引擎拿到同一条路径，且不能往 `engine.ts` 里加代码。
- 0.12 的宿主请求拦截目前在主进程的 AgentBridge 里。目录先落在那里；AgentBridge 按第 17 章迁进 Host 进程时，目录随它走，通知和外部链接改经 Host 到主进程的反向调用。

### 6.4 不做

- Cookie 和凭据连接。
- 外部命令行入口和调用者令牌（随浏览器线）。
- 把 Mimi 的现有宿主动作迁进目录（第 16 章步骤 1.7 的范围）。
- 把面板宿主接口迁到目录。

## 7. N2：核心能力

目标：方案 6.9。

| 文件                                                      | 改动                                                                                                                                                                            |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `core/src/plugin-runtime/core-services.ts`（新）          | 五项能力在 worker 侧的实现和授权检查：模型调用（用现有的按标签解析配置加建客户端，凭据不出 worker）、嵌套工具调用（用工具上下文里现成的嵌套调用函数）、会话注入、会话读取、事件 |
| `core/src/plugin-runtime/module-adapter.ts`               | 工具桩在调用期间登记该次调用的嵌套调用函数，供 `tools.call` 使用，调用结束即注销                                                                                                |
| `core/src/plugin-runtime/worker-integration.ts`           | 把会话管理器、设置、模型池交给核心服务                                                                                                                                          |
| `core/src/plugin-runtime/child-context.ts`、`protocol.ts` | `ctx.core.*`；`core.call` 消息；事件订阅                                                                                                                                        |
| 审批界面                                                  | 核心能力逐项勾选                                                                                                                                                                |

测试与验收：

- 未声明的能力被拒；在工具执行期之外调用 `tools.call` 被拒。
- 嵌套工具调用照常经过权限检查和 hook：插件工具调用 `Bash` 时仍然会询问用户。
- 插件发起的模型调用，用量记在触发它的会话上并标明来源；超过每分钟上限被拒。
- 插件工具经 `tools.call` 调内置的 `browser_navigate`，审批表现与模型直接调用一致。
- 注入到会话的内容在界面上标明来源插件。

开工第一天要核实：

- 用量归属所需的记账接口是否够用。
- “辅助模型”的选取规则，照宿主里现有的写法统一成一个函数。
- 事件订阅需要一个协议观察者，加在 N1 的桥接模块上；确认它不影响组合基线（基线测试只编译 coding 和 pet）。

## 8. PN：面板

| 改动                                                                              | 说明                                                  |
| --------------------------------------------------------------------------------- | ----------------------------------------------------- |
| `core/src/plugin-runtime/host-gate.ts` 增加两类本地提供方：`panels`、`panel:<id>` | 走 worker 里现有的面板桥，不经过 `desktop/capability` |
| 清单的 `companionPanel` 在插件页显示配套面板的安装状态和入口                      | 只是关联                                              |
| 审批界面在宿主能力一栏列出面板项                                                  |                                                       |

验收：夹具插件的工具调用一个已安装面板的只读工具并拿到结果；面板未安装时得到明确错误；调用非只读工具时出现确认。

开工第一天要核实：面板桥在工具上下文之外（hook 里）怎么取得。

## 9. B0–B2：浏览器

按 [Browser Panel Runtime 设计](browser-panel-runtime-design.md) 的 P0–P2 实施，本文只列与本方案相交的部分：

| 阶段 | 对应浏览器设计 | 与本方案相交的改动                                                                                                                                   |
| ---- | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| B0   | P0 的其余部分  | 能力目录和调用方身份已在 H1 做完，这里补：常驻受信服务、命令行入口、宿主入口与调用者令牌、生命周期转发、宿主侧审批桥。目录增加“外部调用方”这一类身份 |
| B1   | P1             | 无                                                                                                                                                   |
| B2   | P2             | 面板清单 v3 加 `provides`；浏览器包的服务登记为 `browser` 能力；内置 `browser_*` 工具改成适配层                                                      |

验收在浏览器设计第 12 节的基础上加一条：同一个标签页，内置 Agent、外部 Agent、插件三方操作时归属和写锁一致。

## 10. E：创作体验

- 命令行：`plugin init`（生成清单和入口骨架）、`plugin validate`（清单、命名、声明与 `contributes` 一致性）、`plugin dev <目录>`（监视、重装、自动批准这一个显式指定的本地目录、触发刷新；插件进程带调试端口，日志输出到终端）、`plugin test-hook`（用录制的事件调用一个 hook）。
- 写作指引：一个 skill 加一份作者文档，放在 coding 包里。
- 示例插件：仓库里放两个，一个策略类（拦截），一个工具类（带后台逻辑）。同时作为端到端测试的夹具。

`plugin dev` 在 G1 之后体验才完整：改声明也能在一秒内生效。

## 11. 可选阶段

### S：插件进程进沙箱

复用 core 里给 Bash 用的沙箱后端。只读挂载快照目录，读写数据目录，网络策略按清单声明。按第 16 章 5.2 的两步走：先只观察并记录“假如在沙箱里会不会被拒”，一个版本后再强制。依赖 W3 执行服务的进度；在它落地前可以先做只观察的那一步。

### X：其他引擎宿主

插件进程由“有引擎的进程”启动，所以机制可以直接复用：

- TUI：在组合编译处接入运行时。运行时是 Bun，需要先验证插件进程用 Bun 启动的兼容性。
- 自动化和记忆整理：它们的引擎在宿主侧创建。接入时关闭后台逻辑，避免同一个插件的后台逻辑在两处各跑一份。
- 无界面服务：与桌面端 worker 相同，打开环境变量即可。

## 12. 文档同步

| 文档                                                         | 改什么                                                                                         | 随哪一期        |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- | --------------- |
| `CODESHELL.md`                                               | 插件 hook 的审批说明                                                                           | P1              |
| `CODESHELL.md`                                               | 新增一条规则：第三方插件代码不被 worker、Host、主进程导入；新代码放哪里                        | N1              |
| `docs/architecture/16-platform-consolidation.md` 1.4、6.1    | 插件现状；原生部分作为统一清单的一个组成部分；说明“能力模块不对外开放”继续成立及原因；变更记录 | N1              |
| `docs/architecture/16-platform-consolidation.md` 4.4、决定 8 | 能力目录就是“公共能力机制”，`desktop/capability` 是类型化宿主请求之前的通用通道                | H1              |
| `docs/todo/browser-panel-runtime-design.md` 第 7、12 节      | P0 的拆分：目录与身份已由本方案提供；`provides` 字段                                           | H1、B2          |
| `docs/architecture/06-capability-packages.md`                | 区分能力模块与原生插件                                                                         | N1              |
| 新增作者文档                                                 | 清单、`ctx` 参考、限制、示例                                                                   | N1 起，随各期补 |
| `docs/panel-apps.md`                                         | `provides`                                                                                     | B2              |

## 13. 风险

| 风险                                                 | 出现在 | 缓解                                                                                                                                                            |
| ---------------------------------------------------- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 用户升级后看到一批重新审批的提示                     | P1     | 一个版本内只经历一轮；发版说明；文案说明原因                                                                                                                    |
| 目录摘要的重算拖慢建引擎                             | P1     | 进程内的文件状态指纹缓存；大小上限                                                                                                                              |
| 子进程通道在 Windows、Linux 或打包后不可用           | N1     | macOS 开发环境已验证；其余平台开工时先验，备选是额外管道                                                                                                        |
| 插件进程残留                                         | N1     | 通道断开即自杀；worker 正常退出时先按进程组结束插件进程；卡在同步死循环里的收不到断开（已实测），靠进程号文件在下次 worker 启动时回收；端到端测试覆盖这两种情况 |
| 每个插件一个进程，内存占用                           | N1     | 空闲时每个进程实际占用约 14 MB（方案 11.3）；按需启动、空闲回收、堆上限；插件页显示占用                                                                         |
| 每次工具调用多一次进程间往返                         | N1     | 实测一次往返约 0.01 毫秒，比现有命令 hook 每次起进程低三个数量级（方案 11.3）；验收时用真实实现再量一次                                                         |
| 换代清掉会话内临时授权，用户被重复询问               | G1     | 只在声明变化时发生；摘要相同不动作；发版说明                                                                                                                    |
| 会话长期停在旧一代                                   | G1     | 插件页可见；旧进程有保留时限                                                                                                                                    |
| 新的宿主请求在旧宿主上                               | H1     | 不认识的 `desktop/*` 请求会被立即答复不支持，插件侧表现为能力不可用                                                                                             |
| 插件借模型调用消耗额度                               | N2     | 声明加授权；用量归属到会话并标明来源；每分钟上限                                                                                                                |
| 测试分片超预算                                       | 各期   | 按第 2 节的归属表；新增文件数受控                                                                                                                               |
| 贴着行数上限的三个文件                               | 各期   | 按第 2 节的做法，逻辑放新文件                                                                                                                                   |
| 与第 16 章并行的批次改到同一处（宿主请求、策略引擎） | H1、B0 | 目录按 `HostService` 的现有形态写；类型化请求和策略引擎落地时作为被迁移方，不抢先定义它们的接口                                                                 |

## 14. 开工前的决定

技术方案第 14 节列了全部决定。影响开工的两项已在 2026-11-26 确认：

1. **插件代码运行在每个原生插件各自的子进程里。** N1 第一天先在 Windows、Linux 和打包后的应用上验证通道和入口脚本的路径。
2. **按旧规则批准的插件不做迁移。** 旧批准不再有效，要用就重新批准，或卸载后重装。P1 不需要迁移脚本，也不需要专门的过渡界面。

P1 没有待定项，可以开工。

2026-11-26 另定：先让插件可用。P1 拆成两段，3.1 和 3.2 是原生插件审批闸门的前置，先做；3.3（引用文件存在性检查）和 3.4（被忽略的 hook 可见）不挡路，放到 N1 之后。第一个“插件可用”的版本是 N1 做完的时候。

2026-11-27 定：**多个插件都生效，按安装顺序链式处理。** 插件之间不做隔离。只注册工具、不声明自己预设的插件，它的工具进入所有预设，也包括别的插件自带的预设；钩子按安装顺序链式执行，前一个的改写是后一个的输入，权限决定取最严；上下文和消息全部追加。插件自己声明的范围（自带预设、点名扩展、`allExcept` 里的排除）按声明生效。

2026-11-27 又定：**审批只针对下载下来的版本，本地改动不检查**（用户原话：“插件改就改了 只要下载下来是正常的就行 本地的插件 本来也要一直改”）。

- 安装、从 git/npm/压缩包更新时，记录整个目录的指纹并要求批准；与批准过的版本逐字节相同则沿用。
- 从本地目录安装或更新的插件沿用批准。
- 批准之后，本地改了插件代码、hooks.json、MCP 配置、原生清单，都不影响审批，改了就按新的跑。原生插件在重启插件或 worker 重启时用上改动。
- “已改动”状态取消，只为整目录检查加的 `PYTHONDONTWRITEBYTECODE` 也去掉。
- 这些改动做在 PR #436。
