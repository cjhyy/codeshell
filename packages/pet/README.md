# @cjhyy/code-shell-pet

CodeShell 的 Mimi（项目工作状态助理 / 桌面 Pet）领域能力包。它只依赖
`@cjhyy/code-shell-core/extension`，由宿主显式加载，不把 Pet 字面量和产品规则重新写回
core。

## 为什么单独成包

Mimi 与普通 Work Session 的职责不同：

- Mimi 负责澄清、汇总、路由和跨 Workspace 协调；
- Work Session 负责读文件、运行工具和完成执行任务；
- Desktop 负责窗口、导航、磁盘会话目录和具体 UI。

因此 Pet 包只拥有可跨宿主复用的领域规则和投影协议。Electron 窗口、React 组件、磁盘目录
扫描等宿主能力留在 `packages/desktop`；通用引擎、工具系统和协议生命周期留在
`packages/core`。

## 模块边界

| 模块                                      | 职责                                                                 |
| ----------------------------------------- | -------------------------------------------------------------------- |
| `capability.ts`                           | 唯一组合根：注册行为 profile、DelegateWork、投影 observer 和参数校验 |
| `profile.ts`                              | Mimi 的系统边界、允许工具和单轮委托服务                              |
| `delegation.ts` / `delegate-work.ts`      | Workspace、可复用 Session 与结构化委托工具                           |
| `run-params.ts`                           | 宿主输入的有界校验、规范化和 fail-closed 快照                        |
| `gateway.ts` / `host-actions.ts`          | 渠道只读发现与当前会话回复，不接收任意 target                        |
| `outbound-message.ts`                     | 使用宿主不透明目标的主动消息请求；工具接受不等于发送成功             |
| `follow-ups.ts`                           | 读取/处理 Desktop 同一份“需要跟进”，不建立第二套 Todo                |
| `sessions-tool.ts` / `session-control.ts` | Session 渐进读取与精确归档选择器                                     |
| `current-time.ts`                         | 宿主时间原子能力，不让 Mimi 猜 epoch 或调用 shell                    |
| `team.ts`                                 | 历史兼容的数字人团队纯数据契约；Pet runtime 不消费                   |
| `session-index.ts`                        | Work Session 的纯状态机与安全摘要                                    |
| `pending-decision-index.ts`               | 跨 Session 待决策读模型，不持有 resolver 或原始问题正文              |
| `projection-extension.ts`                 | 把 core 的通用生命周期事件投影为 Pet snapshot/delta                  |
| `protocol.ts` / `types.ts`                | Pet 专属 wire shape 和领域类型                                       |
| `long-task.ts`                            | 长程任务状态机、事件协议、恢复提示和有界经理上下文                   |

这种拆分让状态机、输入边界和协议适配可以分别测试，也让 Desktop 以后更换呈现方式时不必改
Mimi 的安全规则。

## Mimi 每次提问会读什么

- 原生 Mimi 用 `harness-base` 和自己的管理规则，执行会话使用的命令行指南留在执行会话中。
  `PET_ALLOWED_TOOL_NAMES` 限制工具权限，`PET_DEFERRED_TOOL_NAMES` 只控制哪些说明延迟加载。
  常用工具直接提供完整参数，通知设置、定时提醒、跨渠道发送、归档等按需读取。外部管理器
  使用原有的独立审核清单。
- 模型用 `ToolSearch` 的 `select:工具名` 选择一个或多个工具。返回原生引用时直接调用，
  返回文本定义时通过 `CallTool` 提交。加载不会改变宿主授权。未提供发现工具时沿用完整
  的可用工具列表。原生引擎恢复旧版会话时更新声明，压缩后重新按需加载，避免把临时选择
  永久加入每轮请求。固定工具说明改版时，随 `toolCacheRevision` 升级一次已有会话的工具
  快照，之后继续复用。该版本不跟随用户消息、记忆、设备或实时权限变化。宿主在每次调用时
  仍会校验权限。
- 会话目录默认提供标题、状态、最近活动和可复用的标识。用 `Sessions` 的
  `describe` 查看某个会话的请求和结果，用 `search` 搜索原文。用户明确选中的会话
  可以直接带入本次提问。读取权限与继续执行权限分别校验。
- 原生引擎默认预览最多 8 条任务，等待处理和进行中的任务优先。
  `TaskInbox` 从宿主为本次提问提供的快照中按关键词搜索、分页或按 `task_key` 查详情。
  快照最多有 100 条记录，`truncated` 和 `staleSources` 标明缺失和过期风险。
  外部管理器沿用原有工具清单和宿主提供的数据范围。
- 主人使用原生 Mimi 时，个人记忆索引作为系统提示后的第一条临时消息。宿主为当前会话
  和模型线路保留一份快照，手机与桌面连续聊天复用同一批条目、顺序和快照总数。
  复用窗口从上次读取起算。优先使用模型目录明确声明的缓存策略，未单独声明时，已识别的
  OpenAI 直连和 OpenRouter 官方接口对 GPT-5 系列（5.6 起）和 GPT-6 系列使用 30 分钟。
  其他或无法确认的线路按 5 分钟兜底。这个窗口只控制本地索引，服务端实际命中看用量回执。
  闲置满窗口、切换会话或线路、清空上下文、成功调用 NewContext、主会话历史经压缩变短
  或重启记忆服务后，在下一次读取时重新选择。子任务和微压缩不会刷新索引。
- 快照只缓存标识和版本。冷启动先选用户手动保存的内容，再选 Mimi 保存和自动提取的内容，
  每组按更新时间排序。最多 16 条，转义后的 JSON 最多 640 个 UTF-16 码元。已更正或删除的
  条目在下次请求中撤下旧文，不重排或补位。其他增删改不会改变这份索引。
- 与当前问题匹配的原文及快照后新增或更正的手动、Mimi 记忆，在本轮输入前最多补两条，
  优先直接匹配。索引和补充消息仅用于模型请求，不写入会话记录或工作笔记检查点。
  实际对话、工具调用及回执仍按原规则保存。
  需要完整事实或准确标识时，`RecallMemory` 可按关键词查整库，或省略关键词逐页读取，
  每页最多四条。宿主在读取前后都核对主人身份和当前会话。增删改仍走 `Memory` 和宿主回执。
- 同一次回答里的多步调用可以共用 `Focus`、`TaskInbox` 和 `RecallMemory` 结果。
  下一次提问时，原生引擎移除旧调用和结果，需要时重新查。恢复工作笔记时也遵守这条规则。
  这些工具的进度文案在本地生成，无需再把查询结果交给模型摘要。
- 旧记忆窗口被新索引替代，历史里仅有输入标识不同的重复任务关联折叠为一份。
  这些投影不改写历史对话、原始回执和记忆库。外部管理器和内部通知仍用内联记忆窗口。

## 公共入口

Pet 保持为一个 npm 包，不把 projection 和能力工厂继续拆成多个独立发布单元。新代码
应按职责使用两个最小子入口：

```ts
import { createPetCapability } from "@cjhyy/code-shell-pet/capability";
import {
  PET_PROJECTION_DELTA_METHOD,
  type PetProjectionDelta,
  type PetProjectionSnapshotResult,
} from "@cjhyy/code-shell-pet/protocol";
```

| 入口                               | 稳定职责                                    | 不包含                                        |
| ---------------------------------- | ------------------------------------------- | --------------------------------------------- |
| `@cjhyy/code-shell-pet/capability` | 宿主组合用的 `createPetCapability`          | prompt、工具实现、状态机                      |
| `@cjhyy/code-shell-pet/protocol`   | snapshot/delta 方法名和投影 wire types      | `SessionIndex`、pending 状态机、observer 实现 |
| `@cjhyy/code-shell-pet/team`       | 仅历史兼容；新消费方应使用 Desktop 共享契约 | Pet runtime 或 core 扩展逻辑                  |

根入口 `@cjhyy/code-shell-pet` 为现有 Desktop 和动态 capability loader 保持兼容；它不会被
移除，但新消费方不应为了一个协议类型或团队 parser 依赖整个兼容 barrel。包不提供通配
deep import，未列出的源码模块均为内部实现。

## 必须保持的约束

- Mimi 不能获得 Workspace 执行工具；执行工作只能通过 `DelegateWork`。
- Workspace 和可复用 Session 必须来自宿主本轮提供的闭集。
- Pet 不接收、保存或路由数字人 / 数字人团队 id；数字人工作归项目 Session。
- `pet` Session 不得出现在普通 Work Session 列表或待决策列表。
- 投影不得包含 resolver、工具参数、原始 AskUser 正文、命令或凭证。
- 畸形宿主输入必须隐藏委托能力或返回错误，不能降级为不受限执行。
- Pet 包不得运行时依赖 Desktop、TUI、Server、Web 或其他产品包。
- `DelegateWork` 的启动回执不等于完成；只有真实 Work Session 终态才能关闭长程任务。
- `GatewayReply`、`SendMessage` 和其他宿主动作只登记请求；成功/失败措辞只能来自宿主执行回执。
- Mimi 管理回合最多执行 6 个模型工具轮次；参数纠错耗尽预算后停止，执行任务仍交给 Work Session。
- “需要跟进”只有一个 canonical service 和 durable state；不得重新增加独立 Todo store/tool/UI。

## 长程任务宿主契约

`long-task.ts` 只定义可移植的领域状态机。Desktop 当前负责把它接到真实运行时：

- 每次委派先原子写入 `pet/long-tasks.json`，再启动 Work Session；
- Work Session 默认运行普通回合；只有显式启用 Goal 的任务使用 core Goal 模式持续执行，Pet 不复制第二套执行循环；
- 顶层 stream event 提供 checkpoint 和可信的 `goal_progress(met/exhausted)` 终态，Pet projection 提供待审批/断线状态；
- 暂停会停止当前 turn；启用 Goal 时同时持久化其 paused 状态，恢复/重试继续同一 durable Session；
- 进程重启后，未观察到终态的任务进入 `interrupted`，用户可从原 Session 恢复；
- 终态先写入去重的工作记忆，再确认交付；中途崩溃会在启动时安全重放；
- 每个 Mimi turn 只注入有界 `longTasks` 摘要，不回灌完整 transcript 或工具参数。

## 验证

```bash
bun test packages/pet/src
bun run --cwd packages/pet build
bunx eslint packages/pet/src --max-warnings=0
```

`build` 会先清空 `dist/`，避免删除或重命名源码后把陈旧产物发布出去。

`engine.chat-replay.test.ts` 用脚本替换 LLM，保留真实 Engine 历史、Sessions/FollowUps
读取、委托校验和宿主请求记录，回放多轮续聊、错误项目纠正、列表参数纠正、重复错误上限，
以及报时转发、记忆、远程遥控和会话完成通知等历史输入。
这类测试不连接微信或真实模型，也不执行宿主副作用；它验证接线与状态契约，不能代替真实
模型的语言理解评估。修改 core 后先构建 core，因为这些集成测试从公开包入口加载它。
