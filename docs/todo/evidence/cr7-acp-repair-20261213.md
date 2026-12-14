# CR-7 第三批 · Astra 返修与复验

2026-12-13，6.2 Sol → 原 6.3 Astra。分支 `codex/coding/014-acp-wire`，工作树 `drive-codex-k7a959kq`。返修起点为 `25d712ad3316b8a5a3995c03050b8ca0515b9b81`。前四笔及[协议证据](cr7-acp-wire-20261213.md)、[集成证据](cr7-acp-integration-20261213.md)原样保留。按 Astra 本地复审记录 `out/astra-cr7/REVIEW.md`、SUMMARY、三个复现夹具及其 repro.log 核对。复审报告所列 R3 plan 字段差异和版本过旧仍显示候选的问题单独记账，本轮未修。

## R1 · 按协商结果提供工具

[ACP 会话](../../../packages/coding/src/external-runtimes/acp/session.ts)只在把 HTTP MCP 桥写入 `session/new` 或 `session/load` 时记录该连接的工具名上限。关闭、断连或撤权后该集合不可用。[会话工厂](../../../packages/coding/src/external-runtimes/session-factory.ts)让既有 SessionToolHost 对该集合及当前 Host 曝光策略取交集，因此 `listTools()`、MCP `tools/list` 和调用时的权限检查采用同一边界。动态权限不能越过初始上限。旧协议继续使用各自现有的清单行为。Desktop 私有启动回包增加可序列化的 `acpCapabilities`。其中 `reviewedTools: "offered"` 表示桥已交给 Agent 且当前仍有可列的工具，它不构成调用回执。受审 `Read` 的实际执行仍由原 ACP 端到端夹具验证。`AskUserQuestion` 仍未曝光。

无 HTTP、Host 开启的原始红灯和修复后日志摘录如下。

```text
Desktop 红灯 R1 {"http":false,"host":true,"servers":0,"factory":23,"started":23}
Desktop 绿灯 R1 {"http":false,"host":true,"servers":0,"factory":0,"started":0}
Node 红灯 R1 compiled without HTTP {"servers":0,"tools":21,"afterClose":0,"new":1,"prompt":0,"closed":1}
Node 绿灯 R1 compiled without HTTP {"servers":0,"tools":0,"afterClose":0,"new":1,"prompt":0,"closed":1}
Node 绿灯 R1 compiled with HTTP {"servers":1,"offered":20,"narrowed":19,"restoredRead":false,"new":1,"prompt":0,"closed":0}
```

| Agent HTTP | Host 工具 | 发给 Agent 的 MCP Server | Desktop 工厂 / 启动工具 |
| --- | --- | ---: | ---: |
| 关 | 开 | 0 | 0 / 0 |
| 关 | 关 | 0 | 0 / 0 |
| 开 | 关 | 0 | 0 / 0 |
| 开 | 开 | 1 | 23 / 23 |

HTTP 正对照直接查真实回环桥，所得名称与 Desktop 工厂相同，权限收窄后清单归零并拒绝调用。关闭、断连和撤销有独立测试。Node 正对照在握手前隐藏 Read，握手后重新打开 Read 和隐藏一个原已提供工具，确认列表从 20 降至 19 且 Read 未进入上限。Node 和 Desktop 的初始工具集不同。

## R2 · 启动前验证并保存原身份

[共享校验](../../../packages/coding/src/external-runtimes/acp/session-id.ts)要求 ACP ID 为非空白字符串、最多 4096 个 JavaScript 字符串单位且无 NUL。新建结果、续接输入、续接回包中的可选 ID 与 Desktop 绑定读取都使用同一规则。身份值在比较、序列化和恢复时原样保留。

[Desktop 绑定](../../../packages/desktop/src/main/external-runtime-binding.ts)在通知 Host 会话已启动前写入并回读。canonical Session 先保存绑定证据（具体运行时、工作目录和原 ID 摘要），再保存实际 ID。这样真实 sidecar 写失败、文件丢失或同目标 ID 被换写时，冷启动会拒绝。旧会话没有新证据时，只以可匹配的已有绑定或已记录运行且模型键和目录均匹配的 ACP 会话为续接依据。仅预选模型、明确新建业务会话或合法改选不同运行时仍可启动。既有会话的模型选择在新 ACP 绑定成功后才切换，新增的占位会话在第一条逻辑输入前标记为暂停。持续使用旧会话时，Host 在接纳新输入前检查绑定；物理发送前再校验。原操作已经有回执时仍由原路径恢复。

| 对照 | 修复前 | 修复后 |
| --- | --- | --- |
| 4097、含 NUL 的新建 ID | Desktop 确认启动，Node 确认启动。Astra 的原始夹具还能发首轮，普通重开再次 `session/new`。 | Desktop 和 Node 均返回 `EXTERNAL_RUNTIME_ACP_SESSION_ID_INVALID`。每次 new 1、open 1、close 1、prompt 0。空值和空白同样关闭并拒绝。 |
| 4096 原样 ID（含首尾空白） | 合法对照 | 普通和强制冷态续接都发送同一个 ID。new 1、load 2、prompt 1，两次读回使用同一个操作回执。 |
| 真实绑定写失败 | 启动回包仍成功，open 1、close 0、prompt 0。 | `EXTERNAL_RUNTIME_ACP_BINDING_WRITE_FAILED`，open 1、close 1、prompt 0。移除故障目录并更换服务实例后，普通和强制启动都拒绝，计数无新增。 |
| 丢失绑定、替换为不同的合法 ID | 普通重开可能另建；无新证据可识别替换。 | 已知原目标返回 `EXTERNAL_RUNTIME_CONTINUATION_UNAVAILABLE`。两种重开均无 load/new；丢失绑定的既有回执仍可读取。活连接丢失绑定也在接纳新输入前关闭。 |
| 明确改选或新建 | 原有入口 | 保留。丢失一个旧目标绑定后，另选已批准 ACP 和新业务会话分别产生一个 new，旧操作的 prompt 仍只有 1 次。 |

冷态使用新的真实 Desktop 服务实例重新读取同一临时 HOME 的磁盘文件，合成 Agent 使用新的 stdio 流。未启动整套 Electron GUI。默认真实 Host 仍缺隔离执行器，已批准 ACP 仍在探测前返回隔离不可用。设置、生产原生问答及真实 ACP 四项另行验收，本批真实样本为 0。

## 复现与回归

Bun 1.4.5、Node v26.13.1、TypeScript 5.9.3。验证前只在本工作树把原来指向共享依赖目录的 `node_modules` 链接暂存，令所有 `@cjhyy/*` workspace 链接指向本树。第三方包沿用已有缓存，变更包构建在本树串行完成。守卫按分片隔离 HOME 并清除凭据，临时项目位于系统临时目录。ACP CLI 是 PassThrough 或本地合成子进程，HTTP 夹具限制为明确路径的回环桥。

下列前两条在基线与候选均执行。基线测试文件含最初红例（6 通过、10 失败），候选同一路径增加验收条件（19 通过）。Node 夹具断言入口从本工作树 `packages/coding/dist` 解析。

```sh
node scripts/run-bun-test-shard.mjs --timeout 15000 packages/desktop/src/host/composition/acp-runtime-repair.test.ts
node scripts/run-isolated-node-smoke.mjs packages/desktop/scripts/smoke-acp-repair-compiled.mjs

node scripts/run-bun-test-shard.mjs --timeout 15000 \
  packages/coding/src/external-runtimes \
  packages/core/src/tool-system/session-tool-host.reviewed-exposure.test.ts \
  packages/core/src/tool-system/builtin/ask-user.test.ts

node scripts/run-bun-test-shard.mjs --timeout 15000 \
  packages/desktop/src/host/composition/acp-runtime-repair.test.ts \
  packages/desktop/src/host/composition/acp-runtime-directory.test.ts \
  packages/desktop/src/host/composition/external-runtime-directory.test.ts \
  packages/desktop/src/host/composition/external-runtime-port.test.ts \
  packages/desktop/src/main/external-runtime-approvals.test.ts \
  packages/desktop/src/main/external-runtime-exposure-review.test.ts \
  packages/desktop/src/main/external-runtime-host-submission.test.ts \
  packages/desktop/src/main/external-runtime-launch.test.ts \
  packages/desktop/src/main/external-runtime-model-service.test.ts

node scripts/run-bun-test-shard.mjs --timeout 30000 packages/desktop/src/main/external-runtime-service.test.ts
```

| 运行 | 退出码 | 结果 |
| --- | ---: | --- |
| 基线真实 Desktop 服务回归 | 1 | 6 通过、10 红例 |
| 基线 Node 构建入口 R1 | 1 | 实际桥为 0，清单为 21 |
| R1 提交候选 | 0 | 8 通过，独立 Node R1 通过 |
| R1 之后、R2 之前的 Node 构建入口 | 1 | 4097、NUL 仍返回已启动 |
| 组合后的独立 Node | 0 | R1 与三种 R2 无效 ID 及 4096 正对照均符合断言 |
| 组合返修守卫 | 0 | 19 通过、0 失败、0 跳过 |
| Coding 及 Core 受审工具和问答 | 0 | 410 通过、0 失败、0 跳过 |
| Desktop 运行时、Host 入口及工具曝光 | 0 | 141 通过、0 失败、0 跳过 |
| Desktop Service 原正向组 | 0 | 280 通过、0 失败、0 跳过 |

类型、构建、架构与边界检查均为退出 0。

```sh
bun run --cwd packages/core build
bun run --cwd packages/coding build
bun run --cwd packages/core typecheck
bun run --cwd packages/coding typecheck
bun run --cwd packages/host typecheck
node_modules/.bin/tsc -p packages/desktop/tsconfig.json --noEmit --pretty false
node_modules/.bin/tsc -p packages/desktop/tsconfig.mobile.json --noEmit --pretty false
bun run --cwd packages/desktop build:main
bun run test:package-release --dry-run
bun run lint:engine-bypass
bun run scripts/check-test-shards.ts
node_modules/.bin/prettier --check packages/coding/src/external-runtimes/acp packages/desktop/src/host/composition/acp-runtime-repair.test.ts
git diff --name-only -z 25d712ad3316b8a5a3995c03050b8ca0515b9b81 -- '*.ts' | xargs -0 node_modules/.bin/eslint
git diff --check 25d712ad3316b8a5a3995c03050b8ca0515b9b81..HEAD
```

分片覆盖检查为 2869 个文件，最大分片 48，属于分配检查。未运行全仓套件、全量发布包 smoke 或桌面渲染器和手机 UI 构建。依赖验证后恢复原链接。原始标准输出和退出码保留在本树 `out/cr7-repair`。可直接查 [Desktop 基线](../../../out/cr7-repair/baseline.log)、[Node R1 基线](../../../out/cr7-repair/baseline-compiled.log)、[Node R2 基线](../../../out/cr7-repair/r2-compiled-before.log)、[组合 Desktop](../../../out/cr7-repair/final-combined-repair.log)、[组合 Node](../../../out/cr7-repair/combined-compiled.log)、[原 Desktop Service](../../../out/cr7-repair/desktop-service-shard.log)。

## 父链与复验交接

- `25d712ad3316b8a5a3995c03050b8ca0515b9b81` 为原四笔末端。
- `2d9ef88088cae4ef9828c73b4c41a91aaefdf821` 为 R1 的直接子提交。
- `f83782d1167e5aaac469ec37e7bc72a1f988ac2f` 为 R2，父为 R1。
- 本证据提交直接继承 R2。完整文件列表可用 `git diff --name-status 25d712ad3316b8a5a3995c03050b8ca0515b9b81..HEAD` 查看。

Astra 可先复跑独立 Node 与 Desktop 的 19 例，核对 HTTP/Host 四象限及其实际 MCP 请求，随后用同一绑定检查 4096 原值、跨服务实例普通与强制续接、丢失或替换绑定及原回执。最高优先级的生产阻塞仍是可信隔离执行器，R3 和旧版本显示问题继续独立追踪。
