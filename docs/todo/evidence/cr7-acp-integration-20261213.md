# CR-7 第二批 ACP 描述接线与离线验收

2026-12-13，6.2 Sol → 6.3 Astra。独立工作树 `drive-codex-k7a959kq`，分支 `codex/coding/014-acp-wire`。第二批以 `acd02ef1a469baccc992926c543665b4c574b7a0` 为基线，其父为冻结接口参考 `d447bd117d2e73d74d7aa82e355edfc42027bfc9`。第一批协议证据仍见 [cr7-acp-wire-20261213.md](cr7-acp-wire-20261213.md)。复核路线图 274、447、456 行及执行稿 73–83、160、214 行。此批交付范围为注册、准入、会话工厂接线与离线验证。

## 入口与文件

| 边界 | 入口及改动 |
| --- | --- |
| 描述与注册 | `packages/coding/src/external-runtimes/registry/{descriptor,registry}.ts` 识别协议 `acp`，保留 Codex、Claude 描述约束。ACP 接受有界 argv、无额外凭据和显式模型，描述选项只实现 `resume`。任意数量标准样本共用 `adapters/acp.ts`。 |
| 工厂 | `adapters/{index,types}.ts`、`index.ts` 与 `session-factory.ts` 连接 `RuntimeConnection`，由既有 SessionToolHost、单会话 bearer MCP 桥和事件出口承担权限与输出。`acp/host-execution.ts` 定义受信 Host 启动合同。 |
| Desktop 目录 | `packages/desktop/src/host/composition/external-runtime-directory.ts` 复用有界普通文件读取、原始字节摘要、文件身份、批准 nonce、冲突筛查和撤权信号。ACP 在进程探测前检查 Host 边界。若边界可用，将同一描述的 argv、绝对可执行文件、规范 cwd、最小环境和撤权信号绑定到该调用。再次检查路径对象和文件批准，进程范围由 Host 边界负责。 |
| Host 会话与回执 | `packages/desktop/src/main/external-runtime-{launch,lifecycle,binding,service-deps,turn,tracing}.ts` 复用现有本地 owner 与工作区授权、会话绑定、转写与输出 journal。冷读回执重新检查批准代次，无探测与 provider 启动。同操作按原回执返回，未知送达不重投。确知取消来自匹配的 prompt 终态，硬撤权关闭未完成的 ACP 轮次保留 `replay_incomplete`。 |
| 审批 | `external-runtime-{native-approvals,approvals}.ts` 和 `desktop-host/external-runtime-authority-port.ts` 将 ACP advisory 审批接入现有作用域内的 Host approval。请求仅一次，允许或拒绝只能选择原请求的对应选项。超时、撤回和无法展示卡片保留取消语义。MCP 工具继续经自己的 Host 执行审查。 |
| 选择与调用方 | `packages/desktop/src/shared/external-runtime-models.ts` 使用 `external-runtime/acp/<runtime-id>/` 标识 ACP 默认模型选择。运行时 ID、线协议、模型键及业务会话分别绑定。会话状态保存 ACP 家族与完整键，绑定和跟踪保存具体运行时身份。既有可用列表、手机 Main 目录和 Mimi 入口仍限内置协议。 |

## 能力与生产可达性

| 项目 | 实际 Desktop Host | 受控离线对照 |
| --- | --- | --- |
| 描述与批准 | 可发现、审查、批准、撤销并显示启动阻塞。待批、过期、冲突或撤权描述不会进入探测。 | 两个不同 ID 共享 ACP 适配器。覆盖缺实现、伪造约束、单字节变化、旧批准、冲突、撤销、工作目录与可执行文件替换。 |
| 进程及目录 | 主启动路径 `packages/desktop/src/main/desktop-host/utility.ts` 创建目录时未注入 `AcpHostExecution`。收到已批准的 ACP 启动请求，返回 `EXTERNAL_RUNTIME_ACP_ISOLATION_UNAVAILABLE`，在 CLI 版本探测和会话创建之前停止。 | 由测试注入受控版本报告与合成子进程，通过实际目录、注册表、工厂与 Desktop 会话服务。测试能证明接线，不能证明真实代理受隔离。 |
| 对话和回执 | ACP 目前无法启动。 | SSE/JSON MCP 桥仍用 Host 的工具授权，ACP 文本投影经同一输出 journal。重取回执不启动代理，断线和强制撤权保留未知送达并阻止重投。无虚构 `accepted`。 |
| 审批 | 已接作用域内的本地批准接口。当前 ACP 启动阻塞使它无法对真实代理开放。 | 代理重复请求同 ID，Host 只询问一次，单次选择按原 ID 返回。Host 审批测试区分明确拒绝和到期无答案。 |
| 结构化问答 | 保留问答工具审查。冻结快照未开放 `AskUserQuestion`，不广告 ACP elicitation。 | 现有桥允许受审 `Read` 并拒绝 `AskUserQuestion`。第一批另有显式注入问答条件的桥往返，Core 问答记录由原有回归独立覆盖。 |
| 续接与能力 | 运行时没有可用真实 ACP 会话。 | 以实际保存的 provider ID 对应同一描述、批准代次和目录。兼容 v1 `resume`/`load`，记录缺失能力并拒绝用新会话替代已有绑定。描述、适配器、握手和 Host 同时许可才提供可选能力。 |
| 账号、模型和指令 | 登录、外部凭据、显式模型选择、模型发现、原生工具、引导、计划模式、厂商方言未向 ACP 开放。 | 不生成替代的模型身份。已选 ACP ID 与不同协议或不同模型键组合会被拒绝。 |

### 尚缺的 Host 执行边界

已检查 `packages/core/src/tool-system/sandbox/{seatbelt,bwrap}.ts` 与 `packages/core/src/runtime/safe-spawn.ts`。现有 Seatbelt 和 bubblewrap 用于 Shell 工具。它们允许进程执行并保有广泛的只读文件可见性，部分配置允许写工作区或启用网络。它们不能直接兑现通用 ACP 的「禁用代理原生工具」和「只访问已批准目录与资源」合同。Codex 的 read-only sandbox 验证和 Claude 的专用工具控制来自各自适配器。ACP v1 握手和 Agent 的权限请求也无法证明 Agent 自身受这些限制。 [ACP 安全模型](https://agentclientprotocol.com/protocol/v1/security)

后续真实执行需由可信 Host 提供 `AcpHostExecution.open(invocation)` 和可选的隔离 `probeVersion(invocation)`。这层需限制代理进程树的文件、执行、网络与凭据权限，在启动点兑现已授权工作区和可执行文件身份，并响应撤权和子树清理。若声明了最低版本却缺隔离版本探测，目录返回 `EXTERNAL_RUNTIME_ACP_VERSION_PROBE_UNAVAILABLE`。普通 stdout/stdin 进程、临时 HOME 和描述字段不充当隔离机制。

### 设置页最小接线

- 使用 Desktop Host 本地 `ExternalRuntimeDirectory.inspect()` 列出 `pending`、`approved`、`changed` 与 `invalid`，同时展示 `launchBlocked`。仅本地具备配置权的入口可读取审查细节。
- 批准按钮提交本次检查返回的原 `review` 给 `approve(review)`，撤销按 `revoke(source)`。批准时重读验证，变化后重取审查。展示时省去内部 nonce、路径解析结果及环境。
- 测试连接调用现有受权准入和工厂建连/关闭路径，展示能实际协商的能力。待批、被撤销、无可信边界或版本不符的行显示原因。设置页、真实样本的对话 Item、同 ID 审批、问题答案记录和复接均需后续验证。真实四项需要单独授权。

## 验证记录

Bun 1.4.5、Node v26.13.1、TypeScript 5.9.3。仓内守卫分片给每组用例临时 HOME 并清除继承凭据。测试 ACP 进程只运行合成 CLI 与明确守卫的本地回环。无真实授权、真实 CLI、模型或发布。

测试先行 `node scripts/run-bun-test-shard.mjs --timeout 12000 packages/desktop/src/host/composition/acp-runtime-directory.test.ts`。首次先补齐独立树的 Pet 等编译输出，冻结基线随后取得预期红灯 0 通过、4 失败，原因是尚未支持 ACP 描述。

最终复跑结果如下。第三组与第二组共享 7 个 ACP 用例，分组计数保留。

| 守卫分片 | 通过 | 失败 / 跳过 |
| --- | ---: | ---: |
| Coding 外部运行时、Core 受审工具与问答 | 410 | 0 / 0 |
| Desktop ACP 目录、现有目录和 Host 交互回归 | 122 | 0 / 0 |
| 最终 ACP 对照和 Mobile Main 边界 | 71 | 0 / 0 |

```sh
node scripts/run-bun-test-shard.mjs --timeout 15000 \
  packages/coding/src/external-runtimes \
  packages/core/src/tool-system/session-tool-host.reviewed-exposure.test.ts \
  packages/core/src/tool-system/builtin/ask-user.test.ts

node scripts/run-bun-test-shard.mjs --timeout 15000 \
  packages/desktop/src/host/composition/acp-runtime-directory.test.ts \
  packages/desktop/src/host/composition/external-runtime-directory.test.ts \
  packages/desktop/src/host/composition/external-runtime-port.test.ts \
  packages/desktop/src/main/external-runtime-approvals.test.ts \
  packages/desktop/src/main/external-runtime-exposure-review.test.ts \
  packages/desktop/src/main/external-runtime-host-submission.test.ts \
  packages/desktop/src/main/external-runtime-launch.test.ts \
  packages/desktop/src/main/external-runtime-model-service.test.ts

node scripts/run-bun-test-shard.mjs --timeout 15000 \
  packages/desktop/src/host/composition/acp-runtime-directory.test.ts \
  packages/desktop/src/main/mobile-remote/handle-client-event.test.ts
```

工作树最初提供的 `node_modules` 链接会把部分 workspace 包解析到其他检出。验证前仅在本工作树将这些链接暂存于 `.cr7-acp-deps`，建立本地 `node_modules/@cjhyy` 链接到本树各包，其他依赖链接至已有缓存。没有安装依赖、复制缓存目录或在共享路径产出构建文件。复跑需先用该布局或等效的独立本地 workspace 依赖布局，尤其是 Desktop 引用的 Core、Coding、Host、Pet、Web、Server 和 Chat。

以下命令在独立路径确认后串行执行，均通过。Desktop Main 构建输出位于本树 `packages/desktop/out/main`。包声明与文件清单用 dry run 核对，编译后的 Coding 公共入口也独立通过 Node 导入。未运行打包发布、桌面渲染器构建或手机 UI 构建。

```sh
bun run --cwd packages/link build
bun run --cwd packages/core build
bun run --cwd packages/host build
bun run --cwd packages/pet build
bun run --cwd packages/optimization-lab build
bun run --cwd packages/coding build
bun run --cwd packages/browser-devtools build
bun run --cwd packages/web build
bun run --cwd packages/server build
bun run --cwd packages/chat build

bun run --cwd packages/coding typecheck
bun run --cwd packages/host typecheck
node_modules/.bin/tsc -p packages/desktop/tsconfig.json --noEmit --pretty false
bun run --cwd packages/desktop build:main
bun run test:package-release --dry-run
bun run scripts/check-test-shards.ts
```

`check-test-shards.ts` 报告 2868 个用例文件均有分片，最大分片 48 个文件。Node 公共入口验证在隔离 HOME 中检查入口实际解析到本树 `packages/coding/dist`，检查两份内置描述及两份只通过数据添加的 ACP 描述。

```sh
node --input-type=module <<'EOF_NODE'
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBunTestEnvironment } from "./scripts/bun-test-completion.mjs";
const temporary = mkdtempSync(join(tmpdir(), "codeshell-cr7-package-"));
try {
  const check = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import {
      builtinExternalRuntimes, createExternalRuntimeRegistry,
      parseExternalRuntimeDescriptor, RUNTIME_PROTOCOL_KIND
    } from "@cjhyy/code-shell-capability-coding/external-runtimes";
    const source = import.meta.resolve("@cjhyy/code-shell-capability-coding/external-runtimes");
    assert.ok(source.includes("/.worktrees/drive-codex-k7a959kq/packages/coding/dist/"), source);
    assert.deepEqual(builtinExternalRuntimes.list().map(({ id }) => id), ["codex", "claude-code"]);
    const entries = ["sample-alpha", "sample-beta"].map((id) => parseExternalRuntimeDescriptor({
      id, displayName: id, protocol: "acp", launch: { command: "fixture", args: ["serve"] }
    }));
    const registry = createExternalRuntimeRegistry(entries);
    assert.deepEqual(registry.list().map(({ id }) => id), ["codex", "claude-code", "sample-alpha", "sample-beta"]);
    assert.equal(RUNTIME_PROTOCOL_KIND[entries[0].protocol], "acp");
    console.log("Node public package boundary: current worktree dist, two built-ins and two ACP IDs");
  `], { env: createBunTestEnvironment(process.env, temporary), stdio: "inherit" });
  if (check.error) throw check.error;
  process.exitCode = check.status ?? 1;
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
EOF_NODE
```

## 提交链

- `acd02ef1a469baccc992926c543665b4c574b7a0` 第一批协议实现及原证据。
- `facc0e70a5115741a2c33183016a5b489fac3bdd` Coding 协议注册和工厂适配器。
- `8acc32cfc95dc0958c9c853f06b4c7119ead0cdb` Desktop Host 准入、授权、身份、回执和离线回归。
- 本证据提交为上一个提交的直接子提交。完整文件清单用 `git diff --name-status acd02ef1a469baccc992926c543665b4c574b7a0..HEAD` 查看。
