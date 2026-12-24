# 外部引擎编排与 Mimi 业务移出桌面包

对应 [TODO](../TODO.md) 的 R-7。只改代码归属和依赖方向，不改协议、存储格式和行为。
行数为 2026-12-24 在 `ff99a2b94` 上的统计，不含测试和类型声明。

## 归属

| 内容 | 位置 | 入口 |
| --- | --- | --- |
| 外部引擎编排 | `packages/coding/src/external-runtimes/host` | `@cjhyy/code-shell-capability-coding/external-runtimes/host` |
| Mimi 业务 | `packages/pet/src/host` | `@cjhyy/code-shell-pet/host` |
| 界面与 Mimi 共用的纯逻辑 | `packages/pet/src/browser` | `@cjhyy/code-shell-pet/browser` |
| Session 字段的纯编解码 | `packages/core` | `@cjhyy/code-shell-core/browser/session` |
| 宿主服务用的 core 接口 | `packages/core` | `@cjhyy/code-shell-core/extension/host` |

`coding` 和 `pet` 的运行时依赖仍然只有 `core`。

## 规则

- 两个包里的任何文件（含测试）都不得引用 `packages/desktop` 或 Electron。
- `extension/host` 只允许上表两个 host 目录使用，名字逐个列出；`/extension` 不变宽。
- 界面运行时只能引入 `core/browser/session` 和 `pet/browser`；`pet/browser` 的运行时引用只能是自身和 `core/browser/session`。
- 以上由 `eslint.config.js` 执行，`tests/eslint-boundary-guard.test.ts` 有正反例。

## 由装载方传入的接口

| 能力 | 外部引擎 | Mimi |
| --- | --- | --- |
| 日志 | 包内 `log.ts`，装载方在进程启动时安装输出函数；未安装时不输出 | 同左 |
| 项目、工作目录与信任 | 起始目录解析、工具上下文由装载方给出 | 无项目时的默认目录 |
| 审批 | 审批请求函数；窗口、手机和确认界面留在桌面 | 外部审批的读取与作答 |
| 跨包能力 | Mimi 工具目录、注册函数与管理者配置；运行凭据的自动批准判断 | 外部引擎的控制、绑定、交接、Goal 提醒；Codex/Claude 会话发现 |
| 存储与设置 | 历史写入租约、运行开始与停止信号 | 附件暂存与标记、设置读取、业务提交权、私有端口 |
| 桌面设备 | 电脑操控策略、面板审批 | 系统通知、在场检测、IM 网关、二维码 |

对 `host`、`server` 的类型引用改为包内的结构类型，桌面装载处由 TypeScript 检查两边一致。

## 外部引擎：移走（62 个文件，15071 行）

- `host/composition/`：`external-runtime-directory`、`external-runtime-versions`
- `main/`：`external-runtime-approval-turn`、`external-runtime-authority`、`external-runtime-availability`、`external-runtime-background-wake-reason`、`external-runtime-background-wake`、`external-runtime-background-work`、`external-runtime-binding-commit`、`external-runtime-binding-identity`、`external-runtime-binding`、`external-runtime-codex-approvals`、`external-runtime-configuration-key`、`external-runtime-continuation`、`external-runtime-control`、`external-runtime-delegated-work`、`external-runtime-goal-attention`、`external-runtime-goal-rpc`、`external-runtime-goal-tools`、`external-runtime-goals`、`external-runtime-handoff`、`external-runtime-host-submission`、`external-runtime-instructions`、`external-runtime-interactive-tools`、`external-runtime-launch`、`external-runtime-lifecycle`、`external-runtime-live-session`、`external-runtime-main-callbacks`、`external-runtime-memory`、`external-runtime-model-service`、`external-runtime-model-snapshot`、`external-runtime-native-approvals`、`external-runtime-operations`、`external-runtime-output`、`external-runtime-permission-ceiling`、`external-runtime-profile-choice`、`external-runtime-profile-control`、`external-runtime-profile`、`external-runtime-question`、`external-runtime-receipt`、`external-runtime-run-envelope`、`external-runtime-service-deps`、`external-runtime-session-setup`、`external-runtime-source-context`、`external-runtime-start-request`、`external-runtime-state`、`external-runtime-submission`、`external-runtime-tool-context`、`external-runtime-tool-presets`、`external-runtime-tool-profile`、`external-runtime-tracing`、`external-runtime-turn-queue`、`external-runtime-turn`、`external-runtime-usage`、`external-runtime-views`、`external-runtime-workspace-gate`、`external-runtime-workspace-leases`、`external-submission-history`、`owned-external-stream`

`external-runtime-lifecycle` 先拆到 1500 行以内再移。`main/detached-memory-closure` 只依赖 core，启动记忆进程也要用，移到 `packages/core/src/engine`。
`external-runtime-lifecycle` 拆成 `external-runtime-session-owner`（会话、Goal 与视图）、`external-runtime-startup`（启动与替换）和 `external-runtime-lifecycle`（发送、停止）三层。

## 外部引擎：留在桌面（24 个文件，5499 行）

- `host/composition/`：`external-runtime-catalog`、`external-runtime-commands`、`external-runtime-control-port`、`external-runtime-lifecycle`、`external-runtime-port`、`external-runtime-scopes`、`external-runtime-settings`、`external-runtime-workbench`
- `main/`：`external-runtime-approvals`、`external-runtime-computer-use`、`external-runtime-ipc`、`external-runtime-mimi-tools`、`external-runtime-module`、`external-runtime-panel-approval`、`external-runtime-renderer-commands`、`external-runtime-renderer-start`、`external-runtime-service`、`external-runtime-session-context`、`external-runtime-start-workspace`、`external-runtime-tool-context`、`external-runtime-tool-turn`
- `main/desktop-host/`：`external-runtime-authority-port`、`external-runtime-browser-results`、`external-runtime-control-client`、`external-runtime-model-read`
- `main/mobile-remote/`：`external-runtime-commands`、`start-external-runtime`
- `main/shell/`：`external-runtime`、`hosted-external-runtime`

## Mimi：移走（177 个文件，41747 行，解耦后统计）

- `host/composition/`：`mimi-attention`、`mimi-attention-receipts`、`mimi-attention-tracker`、`mimi-business-methods`、`mimi-chat`、`mimi-codex-rollouts`、`mimi-conversation-routes`、`mimi-dispatch`、`mimi-external-activity`、`mimi-external-readers`、`mimi-follow-ups`、`mimi-gateway-turn`、`mimi-notice-ledger`、`mimi-proactive-state`、`mimi-projection`、`mimi-recent-sessions`、`mimi-records`、`mimi-rule-scheduler`、`mimi-rules`、`mimi-segments`、`mimi-session-directory`、`mimi-session-directory-host`、`mimi-tasks`、`mimi-turn-storage`、`mimi-work-memory`
- `main/pet/`：`bounded-json-store`、`conversation-session-bind-validator`、`conversation-session-route-store`、`external-session-scopes`、`host-action-reply`、`latest-result-cache`、`map-with-concurrency`、`mimi-chat-broadcast`、`mimi-chat-log`、`mimi-chat-turn-rows`、`mimi-gateway-ids`、`mimi-turn-progress`、`mtime-session-cache`、`pet-auto-archive`、`pet-chat-attachment-context`、`pet-closure-inbox`、`pet-closure-receipt`、`pet-closure-reply-key`、`pet-closure-turn`、`pet-context-links`、`pet-delegation-attachments`、`pet-delegation-brief`、`pet-delegation-closure`、`pet-delivery-plan`、`pet-dispatch-actions`、`pet-dispatch-chat`、`pet-dispatch-contracts`、`pet-dispatch-disclosure`、`pet-dispatch-gateway`、`pet-dispatch-helpers`、`pet-dispatch-launch`、`pet-dispatch-replies`、`pet-dispatch-runs`、`pet-dispatch-service`、`pet-execution-directory`、`pet-external-output`、`pet-external-reply-model`、`pet-external-runtime`、`pet-follow-up-id`、`pet-follow-up-rules`、`pet-follow-up-service`、`pet-host-action-receipts`、`pet-im-decision-text`、`pet-im-decisions`、`pet-im-reply-context`、`pet-immediate-controls`、`pet-immediate-turn`、`pet-journal-store`、`pet-long-task-background`、`pet-long-task-coordinator`、`pet-long-task-run-identity`、`pet-long-task-stop`、`pet-long-task-store`、`pet-manager-turn-scheduler`、`pet-memory-host`、`pet-memory-store`、`pet-metadata-store`、`pet-mimi-focus-reads`、`pet-mimi-notice-changes`、`pet-mimi-notice-reads`、`pet-mimi-notice-tools`、`pet-native-extraction-policy`、`pet-notice-action-codes`、`pet-notice-action-controls`、`pet-notice-action-sources`、`pet-notice-actions`、`pet-notice-attention`、`pet-notice-chat`、`pet-notice-compose`、`pet-notice-decision-hooks`、`pet-notice-digest`、`pet-notice-external-decisions`、`pet-notice-external-sessions`、`pet-notice-follow-up`、`pet-notice-goal-reconcile`、`pet-notice-host-action`、`pet-notice-importance`、`pet-notice-items`、`pet-notice-ledger`、`pet-notice-media`、`pet-notice-outlets`、`pet-notice-policy`、`pet-notice-projection`、`pet-notice-replay`、`pet-notice-reply-interpreter`、`pet-notice-reply-models`、`pet-notice-router`、`pet-notice-row-query`、`pet-notice-rule-list`、`pet-notice-session-report`、`pet-notice-session-watch`、`pet-notice-settings`、`pet-notice-slots`、`pet-notice-task-closure`、`pet-notice-timers`、`pet-notice-turn-gate`、`pet-notice-types`、`pet-notice-wiring`、`pet-notice-wiring-types`、`pet-notice-world`、`pet-proactive`、`pet-proactive-brief`、`pet-proactive-heartbeat`、`pet-proactive-models`、`pet-proactive-rules`、`pet-proactive-state`、`pet-proactive-wiring`、`pet-receipt-store`、`pet-report-event`、`pet-report-receipt-store`、`pet-report-turn`、`pet-rule-schedule`、`pet-rule-store`、`pet-runtime-control-worker`、`pet-schedule-rule`、`pet-segment-closure-service`、`pet-segment-controller`、`pet-session-archive`、`pet-session-reference-context`、`pet-session-rule-watcher`、`pet-state-aggregator`、`pet-summary-input`、`pet-summary-service`、`pet-summary-store`、`pet-task-redrive`、`pet-turn-timing`、`pet-work-delegation-host`、`pet-work-inbox-store`、`pet-work-memory-store`、`pet-worker-generation`、`reusable-session-resolver`、`session-bind-host-action`、`session-bridge-wiring`、`session-conversation-bridge`、`session-outcome`、`session-turn-scheduler`
- `shared/`（与 `host/composition/` 同名的文件改为 `<名字>-contract`）：`hidden-questions`、`mimi-attention`、`mimi-conversation-routes`、`mimi-dispatch`、`mimi-follow-ups`、`mimi-gateway-turn`、`mimi-notice-ledger`、`mimi-proactive-state`、`mimi-projection`、`mimi-records`、`mimi-rules`、`mimi-task-event`、`mimi-tasks`、`mimi-turn-storage`、`mimi-work-memory`、`model-stop`

`pet-dispatch-service` 已拆成上列 `pet-dispatch-*` 模块，每个文件都在 1500 行以内。

## Mimi：留在桌面（46 个文件，8180 行）

- `host/composition/`：`external-session-readers`
- `main/`：`mobile-mimi-settings`、`qr-png`
- `main/computer-use/`：`mimi-companion-host`
- `main/desktop-host/`：`mimi-attention-client`、`mimi-conversation-routes-client`、`mimi-dispatch-client`、`mimi-follow-ups-client`、`mimi-notice-ledger-client`、`mimi-proactive-client`、`mimi-projection-client`、`mimi-records-client`、`mimi-rules-client`、`mimi-scheduler-client`、`mimi-task-client`、`mimi-work-client`
- `main/mobile-remote/`：`mimi-entrance`
- `main/pet/`：`external-session-visibility`、`mimi-bubble-host`、`mimi-presence-controller`、`mimi-presence-ipc`、`mimi-presence-state`、`mimi-work-submission`、`pet-bubble-surface`、`pet-ipc`、`pet-notice-ipc`、`pet-presence`、`pet-widget-geometry`、`pet-widget-menu`、`pet-widget-surface`、`pet-widget-window-state`
- `main/shell/`：`im-decision-log`、`mimi-archive`、`mimi-dispatch-adapters`、`mimi-external-adapters`、`mimi-gateway`、`mimi-owner-decisions`、`mimi-presence`、`mimi-reports`、`mimi-runtime`、`mimi-shell-types`、`mimi-targets`、`mimi-windows`、`mimi-work-context`、`pet-windows`
- `main/task-inbox/`：`task-inbox-pet-view`

## 验收

- 纯 Node 测试宿主装载外部引擎，跑通发送、审批、停止和重启恢复。
- 纯 Node 测试宿主能装载 Mimi 入口。
- 桌面现有的外部会话与 Mimi 测试全部通过，本地跑 `e2e-external-session-acceptance.mjs --background-queue`。
