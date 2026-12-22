# 会话统一：交接说明（2026-12-22）

给接手的开发者或 Agent。先读 [CODESHELL.md](../../CODESHELL.md)（分支、测试和 "Session system" 规则）、[目标架构](../session-architecture.md)、[写入侧说明](session-v2-write-side-20261222.md)。本文只写那三份里没有的：当前状态、下一步怎么下手、容易踩的坑。

## 当前状态

- 分支 `codex/session-v2/write-side`，基于 `58ab99adb`，工作树在 `.worktrees/session-write-side`。**只有本地提交，没有推送，也没有 PR。**
- 已完成：接收即答复、明确拒绝落盘、桌面、手机和 Hub 共用提交流程、同一会话按顺序交接、停止指明轮次、手机重启后找回待确认消息。
- 已验证：112 个单测分片跑过一遍，两个失败的（56、63）处理后单独复跑通过；随后因拆分文件，又重跑了受影响的 55 个分片，全部通过。类型检查、静态检查、桌面构建通过。
- 没有验证：真实应用里的操作；手机应用的类型检查（本机没有安装 `apps/mobile` 的依赖）。

## 第 0 步：收尾这一版

1. 在真实应用里试发送、追加、停止、断线重连、手机重启。
2. 装好手机依赖，补类型检查。
3. 推送、开 PR、合并。**推送和合并要先得到用户同意。**
4. 修 `packages/server/src/serve/hub-server.test.ts` 的偶发超时。高负载下多个工作台用例等不到 3 秒的 `waitForRender`，改动前的代码也会失败（同样负载下 36 次失败 9 次）。已知一个原因：待确认消息每 2.5 秒才查一次回执（`packages/web/app/useHubController.tsx` 的 `recoverUncertainSubmissions`），离 3 秒上限太近。先确认根因再改，不要只调大超时。

之后每一步从最新 `origin/main` 新开分支和工作树。第 0 步没合并前要先做第 1 步的话，从本分支接着开。

## 第 1 步：发送收尾和快聊

**1a 首次发送、目标输入**

- 分流点是 `packages/desktop/src/preload/desktop-host-client.ts` 的 `submitWorkInput`：`fresh`、`transient`、`specialInput` 三种情况走 `legacy()`。目标是删掉这些分流。
- 渲染层在 `packages/desktop/src/renderer/app/useRunController.ts` 的 `sendTurn`，用 `firstRun` 区分首轮。首轮还带模型、权限、工作目录和绑定信息，要一起进入提交参数。
- 桌面 Host 的 `submitInput` 现在给原生输入固定加 `requireExisting: true`（`desktop-host/session-v2-methods.ts`），首次发送要能创建会话。手机草稿首发已有一条路可参考：同文件的 `mobileReserve` 和 `mobileDraftAuthority`。
- 外部引擎的首次发送要先 `external/start`，见 `renderer/externalRuntimeRun.ts` 和 `main/external-runtime-renderer-start.ts`。
- 完成标准：所有普通消息都能得到回执；渲染层不再需要兼容"等整轮返回"的旧结果。

**1b 快聊**

- 规则见目标架构的“快聊”一节，是用户定的：必须属于一个主会话，带上下文，不写回主会话，不打断主会话，随主会话删除，取消空白快聊。可以连续追问。
- 现在的实现：创建和继承在 `renderer/app/usePanelBuckets.ts`，发送在 `useRunController.ts` 的 `sendQuickChat`，读取在 `renderer/app/useQuickChatFeed.tsx`，标识在 `renderer/quickChatSession.ts`。
- `forkKind: "side"` 的分叉可以继续用作内部存储。先读统一条目方案里快聊的 D1–D5，那些存储决定仍然有效。
- 相关待办：TODO 的 B-01（只显示用户消息）、Q-04（长会话复制上下文很大）。

## 第 2 步：中间模型和 Runtime 接口

- 用户的要求：抽象出中间模型，能力由底层自己实现。界面和 Session Service 都不按引擎名称判断。
- 已有的外部引擎接口：`packages/coding/src/external-runtimes/session-factory.ts` 的 `ExternalRuntimeSession`（`send`、可选的 `steer`、`interrupt`、`releaseIdle`、`close`），能力声明在同目录 `registry/descriptor.ts`。从它扩展，不要另写一套。原生引擎目前不在这层接口后面，走 `agent/*`。
- **Codex 支持中途插入**（`codex/runtime.ts` 的 `steer`，发 `turn/steer`，带 `expectedTurnId`），Claude 不支持。桌面只在回答目标提问时用它（`main/external-runtime-lifecycle.ts`）；普通追加仍排到下一轮，`useRunController.ts` 里 "An external provider cannot splice input" 这句注释已经过时。
- `ExternalRuntimeSteerRejected` 表示能证明没有送达；其他错误算未知，不能自动重发。
- 要收掉的分流：`desktop-host/ingress-methods.ts`（`agent/*`）、`host/composition/external-runtime-workbench.ts` 和 `main/external-runtime-renderer-commands.ts`（`external/*`）、手机的 `run.stop`、`useRunController.ts` 里的 `parseExternalRuntimeModelKey` 判断。选择模型、显示引擎名称的地方可以保留。
- 协议类型在 `packages/core/src/protocol/session-v2.ts`，改完要重新生成 `tests/fixtures/session-v3.schema.json`。

第 3 到 6 步见目标架构。桌面队列在 `renderer/queuedInput.ts`，手机队列在 `main/mobile-remote/turn-queue-host.ts` 和 `packages/server/src/mobile-remote/turn-queue.ts`。

## 不能破坏的约定

1. 结果只有已接收、已拒绝、未知三种。未知只查回执，不自动重发。
2. 先看会话记录，再认执行进程的拒绝。
3. 会话顺序只管到交给引擎为止，模型运行期间不占位。
4. 停止不排队，并拦下还没交出去的消息；`expectedRunId` 只用来保护更新的一轮。
5. 发送的 Promise 在渲染层仍到整轮结束才完成（`renderer/app/acceptedTurns.ts`），摘要交接和排队依赖这一点。
6. 被拒绝的消息重发要用新标识，原标识的拒绝已经落盘。

## 容易踩的坑

- 改了 `core`、`host`、`server` 后要重新构建声明，否则桌面类型检查读到旧类型。`bun run typecheck` 会先构建。
- macOS 上跑 Hub 测试先执行 `export TMPDIR=$(realpath "$TMPDIR")`，否则 `/var` 和 `/private/var` 路径对不上，有两个用例必失败。
- 预加载层和渲染层的测试不要放在同一个进程里跑，会互相干扰。
- `tests/architecture-budgets.test.ts` 限制文件行数和导出数，超了要拆模块，不能调高上限。目前很接近上限：`useRunController.ts` 1994/2000、`desktop-host/utility.ts` 1499/1500、`headless-server.ts` 1973/2000。先拆再加。
- 分片可以并行，但一次不要超过 4 到 5 个，否则 Hub 用例容易超时。
