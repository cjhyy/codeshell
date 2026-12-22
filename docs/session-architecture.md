# 会话系统目标架构

> 2026-12-22 确定。这是目标，不是现状；现状与差距见下文。约束写在 [CODESHELL.md](../CODESHELL.md) 的 “Session system” 一节，本文说明完整目标、差距和迁移顺序。

**整个会话系统只有一套，所有客户端只是不同的操作界面。** 设计参考 Codex App Server。

```mermaid
flowchart TB
    subgraph UI["表现层"]
        D["桌面端 Electron"]
        M["手机端 React Native"]
        W["Web"]
        T["TUI"]
    end
    D & M & W & T --> SDK["统一 Session Client SDK"]
    SDK --> Transport["IPC / WebSocket / 本地调用"]
    Transport --> API
    subgraph Host["统一 Session Service"]
        API["统一会话 API"]
        API --> Lifecycle["生命周期管理"]
        API --> Execution["执行与队列管理"]
        API --> Approval["审批管理"]
        API --> State["状态管理"]
        API --> Sync["事件订阅与同步"]
        API --> Recovery["断线恢复与幂等"]
        API --> Config["模型与会话配置"]
    end
    Host --> Storage["统一会话存储"]
    Host --> Runtime["统一 Runtime 接口"]
    Runtime --> Native["Native Agent"]
    Runtime --> Codex["Codex"]
    Runtime --> Claude["Claude"]
    Runtime --> Other["其他 Agent"]
```

## 目标

1. **生命周期**：创建、打开、恢复、重命名、归档、删除、分叉都由 Session Service 管理。
2. **执行控制**：发送、追加、排队、取消排队、中断、重试、审批、模型切换、权限切换走同一套业务逻辑。同一会话的并发操作由服务端裁决。
3. **状态**：Host 是会话业务状态的唯一权威。客户端只保留服务端状态的本地投影，以及草稿、滚动位置等界面状态，不自行推断业务终态。
4. **数据与同步**：共用数据模型、历史、实时事件、增量同步、断线恢复、去重和回执。消息"已接收、已持久化、执行中、执行完成"是四件不同的事，要分别表达。
5. **客户端 SDK**：桌面、手机、Web、TUI 共用 Session Client。平台差异只出现在界面、通信传输、身份认证、设备权限和本地存储适配层。
6. **Runtime**：Native、Codex、Claude 等通过 Runtime Adapter 接入，生命周期和事件语义一致，功能差异用能力声明表达。
7. **去重**：逐步收敛 Desktop、Mobile、Server 中重复的会话编排、状态判断、异常处理、恢复和执行控制。各端必要的安全校验保留。
8. **跨端一致**：任何端执行操作后，其他有权限的端得到一致的最终状态。

## 快聊：在某个会话里聊

2026-12-22 用户定：快聊和 `/btw` 一样，是在某个会话里顺便聊，不是另一个独立会话。

- **必须属于一个主会话。** 服务端记录归属，任何有权限的端都能从主会话打开同一个快聊。不再提供脱离会话的空白快聊；主会话还没有内容时，快聊仍属于它，只是没有可带的上下文。
- **带主会话的上下文，不改主会话。** 快聊的问答不写进主会话记录，也不进入主会话后续的模型上下文。
- **不打断主会话。** 主会话正在运行时也能聊。两边各有自己的提交顺序，停止一边不影响另一边。
- **生命周期跟随主会话。** 项目、工作目录、模型和权限由服务端从主会话继承。快聊不单独出现在会话列表里，删除主会话时一并删除。

存储上仍可以用隐藏的临时会话保存快聊，但这是 Session Service 的内部实现，客户端只表达"在会话 X 里快聊"。

## 现状与差距

核对基线：任务分支 `codex/session-v2/write-side`。

| 方面 | 已经统一 | 还没统一 |
|---|---|---|
| 客户端 SDK | 桌面、Web Hub、手机和桌面云端页面都用 `packages/session-client`，手机经 `packages/web` 接入 | TUI 没有接入，在 `packages/tui/src/cli/commands/repl.ts` 里自建 Engine 和进程内 `AgentClient` |
| 历史与同步 | `session-v2/*` 的列表、打开、订阅、增量和按需详情，实现在 `packages/host/src/services/session-*` | 手机上的 CLI 房间仍走 `room.*`、`ccRoom.*` 旧消息 |
| 发送 | `submitInput` 与持久回执，三个入口共用 `session-input-submission.ts`，见[写入侧说明](todo/session-v2-write-side-20261222.md) | 新会话首次发送、目标输入仍走 `agent/run` 或 `external/send` |
| 快聊 | 历史走 `session-v2/*`；默认带主会话的上下文，不进会话列表 | 归属关系只在桌面界面里（`ownerBucket`）；创建、模型和权限继承、清理由渲染层编排；允许不属于任何会话的空白快聊；只有桌面能用；发送走 `agent/run` |
| 追加、停止 | 同一会话按到达顺序交接，停止可以指明轮次 | 仍是 `agent/*`、`external/*` 和手机 `run.stop` 几套命令，没有进入 `session-v2/*` |
| 排队 | 无 | 桌面在渲染层（`renderer/queuedInput.ts`），手机在主进程（`mobile-remote/turn-queue-host.ts`），两边互相看不到 |
| 审批 | 待审批计数和提问随会话状态下发 | 桌面主进程、外部运行时、Server 的手机审批和房间审批各有一套处理 |
| 生命周期 | 重命名、置顶等元数据走 `updateMeta` | 桌面删除和归档走 `sessions:delete`、`sessions:setArchived`，Hub 自有删除流程，分叉走 `agent/forkSession` |
| 模型与权限 | `updateSettings` 持久保存，Host 解析生效值 | 手机仍有 `model.set`、`permission.setMode` |
| Runtime | 外部运行时有统一的会话接口和描述（`packages/coding/src/external-runtimes`） | 原生引擎不在这层接口之后，客户端要自己区分 `agent/*` 和 `external/*` |

## 迁移顺序

每一步都要能单独交付：先让服务端具备能力，再把各端切过去，最后在同一步里删掉旧路径。

1. **发送收尾**：首次发送、目标输入并入 `submitInput`；快聊改为主会话下的操作，由 Host 创建、继承设置和清理，发送走同一套提交流程。
2. **中间模型和 Runtime 接口**：先定义统一的会话操作（发送、追加、停止、重试）和结果，再让原生、Codex、Claude 各自实现同一个 Runtime Adapter。追加、停止、重试成为 `session-v2/*` 方法，客户端不再区分引擎。
3. **队列归 Host**：排队、取消、调整由 Host 持久保存并广播，删除桌面和手机的本地队列。
4. **审批归 Host**：一处裁决，先到先得，结果广播给所有端。各引擎的审批请求由 Adapter 转成同一种格式。
5. **生命周期归 Host**：创建、归档、删除、分叉走同一个服务，删除时一并清理历史行（对应 TODO 的 B-41）。
6. **TUI 和 CLI 房间接入 Session Client**，删除剩余旧协议。

第 2 步依赖第 1 步的提交流程，第 3、4 步依赖第 2 步的接口。每一步开工前先写设计说明，放在 `docs/todo/`。

### 中间模型的分工

- **Session Service 只认统一的操作和结果**，不出现按引擎名称写的分支。
- **怎么做到由 Adapter 负责。** 例如追加：原生引擎和 Codex（`turn/steer`）能插入当前轮，Claude 要等下一轮。Adapter 返回“已插入”或“需排队”，排队本身由 Host 统一处理。桌面目前只在回答目标提问时用到 Codex 的插入能力，普通追加仍按下一轮处理，第 2 步要补上。
- **做不到的要明说。** Adapter 声明能力，不支持的操作返回明确结果，不能假装成功。客户端按能力和结果显示，不按引擎名称判断。

## 验收

必须覆盖：跨端发送、停止、审批、排队、同时操作、断线重连、进程重启、历史恢复、Runtime 切换。

**最重要的一条**：以后新增一个客户端（例如 iPad），开发者只需要写界面、接入通信和认证、调用 Session Client SDK，不需要重新实现任何会话管理业务逻辑。
