# Mimi 工作台：最近会话（含 Claude Code / Codex）设计

日期：2026-12-02 · 状态：已与用户确认，按此实现

## 目标

用户同时使用 Claude Code 命令行、Codex 桌面端和 CodeShell，希望在 Mimi 工作台一处看到三者最近的进度。

## 已确认的决定

1. 工作台右栏保留两个视图，各管一件事，同一件事只出现一次：
   - **工作总览**：实时，只放 CodeShell 能确定状态的事（Mimi 委派、CodeShell 会话，包括 CodeShell 里跑的 Codex / Claude Code）。
   - **最近会话**：替代原来的「会话动态」。三种来源（CodeShell、Claude Code、Codex）按最近活跃排序。
2. 不再常驻跟读外部会话文件。原先的跟读每 15 秒全量扫描、每个活跃会话每秒轮询，没人看也一直在跑；删除。
3. 最近会话只在需要时读：打开视图、切回窗口、点刷新时读一次；视图可见时每 2 分钟自动刷新一次；视图不可见不读。
4. 平时不花模型费用。「整理」按钮点了才调用一次后台任务模型，把列表里的会话合起来写一份进度汇总；再点就更新。
5. Claude Code 和 Codex 两个来源标签就是原来设置页里的显示开关（`pet.showExternalClaudeSessions` / `pet.showExternalCodexSessions`），在工作台上也能切换；设置页里的开关和项目级覆盖保留。
6. 点一行：Claude Code / Codex 会话进对应的 Room（原有导航），Codex 另有「在 Codex 中打开」（`codex://threads/<id>`）；CodeShell 会话进原会话。

## 数据

读取在 Desktop Host 的 activity history worker 里进行，界面线程只收结果。

| 来源 | 列表 | 标题 | 状态 | 最新一条记录 |
| --- | --- | --- | --- | --- |
| Claude Code | `~/.claude/projects/*/*.jsonl` 按修改时间 | 第一条用户消息 | `claude agents --json`：在跑 / 等你批准 / 等你输入 / 空闲；拿不到就不显示 | 读文件结尾，取最后一条用户或助手文字 |
| Codex | `~/.codex/sessions/**/rollout-*.jsonl` 按修改时间 | `~/.codex/session_index.jsonl` 的线程名，没有就用第一条用户消息 | 结尾最后一个回合未结束且最近有写入时显示「在跑」，否则不显示 | 同上 |
| CodeShell | 工作台现有投影 | 会话标题 | 投影状态 | 投影里的说明 |

去重和过滤只看结构化字段：

- Claude Code 只保留 `entrypoint` 不以 `sdk-` 开头的会话（命令行、IDE）。CodeShell 外部运行时、DriveAgent、CC Room 都通过 `claude -p` 运行，`entrypoint` 是 `sdk-cli`，不会重复出现。
- Codex 去掉 `session_meta.originator` 为 `codeshell`（CodeShell 外部运行时与模型发现）和 `codex_exec`（`codex exec`，包括 DriveAgent / CC Room）的会话。
- 时间范围：24 小时 / 3 天 / 7 天，都是滚动窗口，默认 24 小时，三种来源用同一个窗口；每个来源最多 30 条，CodeShell 自己的运行先过滤再计数。按日历日切（从零点算）会让凌晨还在干活时几乎看不到会话，所以不用。
- 原有可见性规则不变：全局开关决定未登记目录，项目级覆盖决定该项目下的会话。

Codex 桌面端的「未读」只存在 Codex 的内部数据库里，本版不读。

## 整理

- 输入：当前列表里可见的行（来源、标题、项目、状态、最后活跃时间、最新一条记录，每行截断），最多 40 行。
- 模型：后台任务模型（`defaults.auxText`），没配时按现有规则回退到默认文本模型。
- 输出：按项目分组的简短中文要点，写明已完成、进行中、在等用户的事。结果保存在 Host 内存里，再次打开工作台仍能看到，标注生成时间和覆盖的会话数。

## 接口

不新增主进程 IPC 通道，全部走 Desktop Host 工作台端口的业务方法：

- `mimi/recentSessions`：参数 `{ sinceDays: 1 | 3 | 7 }`，返回各来源状态和外部会话行。
- `mimi/recentSummary`：参数 `{ generate: false }` 读上次结果；`{ generate: true, rows }` 生成新结果。

## 工作总览需要接住的原「会话动态」功能

- 计数改为顶部筛选标签：待我处理、进行中、待跟进。
- 深链接：`focusPending` 打开工作总览并展开待我处理；`selectedLongTaskId` 展开对应的委派行。
- 待处理行展开后可「问 Mimi」。
- 已完成组提供「清除已完成」和「恢复已隐藏」；已结束的长程任务可在已完成组里清理。

## 实现中补充的决定

- **Claude Code 会话找不到的根因**：新版 Claude Code 的会话文件第一行是 `{"type":"mode",...}`，没有 `cwd`，原有发现逻辑只看第一行就放弃，CC Room 列表也受影响。现在跳过开头最多 8 条既无 `cwd` 也无消息内容的元数据行；`cwd` 出现在消息内容之后仍然拒绝。
- **标题**：Claude Code 跳过 CLI 自己写入的命令回显（`<local-command-stdout>` 等）和压缩摘要（`isCompactSummary`），去掉粘贴包装标签；Codex 以目标开头的会话用目标原文作标题，其余 `<codex_internal_context>` 块去掉。
- **最新一条记录**：跳过子代理、压缩摘要、元数据记录和 CLI 回显。
- **原收件箱的两项功能保留在工作总览**：展开 CodeShell 会话行可看最新结果全文，运行中的会话可打开「有结果时提醒我」。最近会话里只有已结束的 CodeShell 会话可以归档（与原规则一致）。
- **视图**：最近会话工具栏两行（来源和操作一行，范围、分组和搜索一行），窄屏不挤掉列表。

## 不做

- 实时跟读、自动整理、读 Codex 内部数据库。
- 对外部会话的审批、回复、打断。
- 手机上的工作台。

## 验证

- Host：最近会话读取（Claude / Codex 夹具、`agents --json` 替身、过滤和去重、范围和上限）、整理的输入裁剪与模型失败处理。
- 界面：两个视图切换、来源标签写设置、自动刷新只在可见时进行、整理按钮、行跳转。
- 全仓：类型检查、lint、架构预算、IPC 契约、测试分片检查。
