# DK-14 第三轮返修交接

6.2 Sol 交 6.3 Astra。开发分支为 `codex/desktop/dk14-runtime-consumers`，只在 `drive-codex-brys5nuf` 工作树操作。父链从集成基线 `801a992e2b765df8af9c6682336b2aa304381992` 经第二轮的 `83455bd6f66740fe7ef5565b1fa58d5064ec6b0d`、`d447bd117d2e73d74d7aa82e355edfc42027bfc9` 到通知目录修复 `25bf19f700de39b1c781ac36f48f03a435bd4f0e`。本轮工作台确认修复为 `fc0c3c9cddba035ec254c51bfb46511db73c78d3`，本文随下一笔控制器测试夹具提交。最终哈希和完整命令也写入 `out/dk14/sol-round3/final-confirmed/*.log`。

## P1 会话再次激活时重新确认模型

起点构建通过 `out/dk14/sol-notice/final/artifacts.sha256` 校验。基于 Astra 独立复审脚本，只调整了本树的夹具和构建路径。实际 Electron 先读取 A 的 Orchard 身份，再切到原生 B，随后把合成 A 改为 `provider=openai` 且无连接 ID。返回 A 时在 Renderer 接收前挂住真实目录回包。

| 起点 `25bf19f7` 场景 | Orchard 启动 | Orchard 执行 | 包含旧历史 | 包含新输入 | 原生 HTTP |
| --- | ---: | ---: | ---: | ---: | ---: |
| 空模型名，延迟回包 | 1 | 1 | 1 | 1 | 0 |
| 与 Orchard 同名，延迟回包 | 1 | 1 | 1 | 1 | 0 |
| 空名零延迟 | 0 | 0 | 0 | 0 | 0 |
| 同名零延迟 | 0 | 0 | 0 | 0 | 0 |

起点日志为 `baseline-{held,named,control,named-control}.log`。以其中的 `RECEIPT` 和失败断言为准。仓内集成测试也先在旧源码证红，空名、同名、缺行、读取失败四项都触发了旧目标启动，见 `app-red.log`。

修复覆盖普通工作台输入、排队及后台消费、Goal 的后续投递路径。每次激活按项目桶、会话和 Engine ID 重新确认。旧读取在迟到时被忽略，失败或找不到对应行时提供重选。旧选择的缓存仅用于显示。用户为下一次发送明确选定的模型仍可用，已发送过的显式选择在再次激活时重新读取。等待持久化和外部运行时启动后，控制器在实际调用边界复核确认和模型键。被撤回的输入回到原会话草稿，或连同完整载荷及消息 ID 留在原队列等待选择。新建会话保留 `pendingFirstRun` 到实际提交，防止它先尝试读取还未创建的 Host 历史。

仓内新增七项，分别是 App 的四组再次激活、一次启动等待和原队列保留，以及模型 hook 的跨项目迟到回包与已发送选择失效。另给既有新建会话测试增加两条持久状态断言，测试项数保持不变。

新版 Electron 在同一脚本固定门控释放回包，覆盖两组延迟和两组零延迟。要求四组在阻止时 CLI 进程启动、外部线程启动、续接、执行、旧历史、新输入和 HTTP 都为零，发送点击后保留草稿。重选回环模型后，带原生历史的 HTTP 请求恰好一次，外部计数仍为零，草稿清空。

## P2 控制器单测恢复

原样复跑 Astra 的五文件命令，起点 0 通过、32 失败。更新五个夹具的 `workbenchModelRoute` 和 `externalHandoffPending`，按测试中的真实 A/B 桶和原生或 Codex 目标通行。未知桶得到重选状态，队列测试包含真实后台桶。原 32 项断言全部保留，修复后 32 通过、0 失败、0 跳过。生产必需路由和 handoff 保持必填。Desktop CI 的应用状态分片提交前 346 通过、0 失败、0 跳过。`useMimiPresence.test.tsx` 按 workflow 的专用分片处理。新增的 P1 七项独立计数。

## 复跑和产物

以下命令从开发树根目录运行。证据包装器使用空继承环境、临时 HOME、本机回环和操作系统沙盒。预检记录登录 shell 实际解析的四个程序。模型请求仅进入合成 CLI 或回环 HTTP mock。

```bash
s=out/dk14/sol-round3
"$s/verify" build
"$s/verify" checks
"$s/verify" broad
"$s/verify" electron
cat "$s/controller-command" "$s/final-confirmed/status"
```

`controller-command` 保存 Astra 首行原命令。直接运行应用状态分片的命令为

```bash
out/dk14/sol-round3/check-unit --path-ignore-patterns '**/useMimiPresence.test.tsx' packages/desktop/src/renderer/app
```

最小 Electron 场景为

```bash
s=out/dk14/sol-round3
"$s/e2e" "$s/app/scripts/e2e-dk14-runtime-consumers.mjs" --case=workbench-revisit
"$s/e2e" "$s/app/scripts/e2e-dk14-runtime-consumers.mjs" --case=workbench-revisit --named
"$s/e2e" "$s/app/scripts/e2e-dk14-runtime-consumers.mjs" --case=workbench-revisit --control
"$s/e2e" "$s/app/scripts/e2e-dk14-runtime-consumers.mjs" --case=workbench-revisit --named --control
```

`final-confirmed/status` 和逐项日志记录实际通过、失败及测试分片跳过。新产物在 `app/out/renderer`，`final-confirmed/artifacts.sha256` 包含实际 Renderer bundle 与复用的 Main、Host、Preload 和 Mobile 文件。构建只重建本轮生产源码所在的 Renderer。对未改动的 Main 用本树 APFS 克隆保留实际入口目录，确保 Main 加载本轮的 Renderer。首次诊断中用目录符号链接导致 Main 加载了上一轮的 Renderer，保留的 `p1-precommit-*.log` 属于这次无效装载。新版复现已断言页面 URL 指向本轮产物。另保留 `p1-submit-orchard-restart.log`，显示暂存候选在新建会话尚无 Host 历史时提前启动恢复。正式修复把绑定延后到实际提交。

额外运行的附件归属分片在起点隔离源码和候选上均为 20 通过、3 失败。该夹具的持久目录恒为空，三个正向提交断言因此被已有的模型确认拦住。保留 `attachment-baseline-source.log` 和候选的原始分片日志。CLI 驱动的 CommonJS 定位通过后，直接放进 macOS 沙盒仍有两项进程树断言失败，系统 `/bin/ps` 在沙盒不可执行。使用本机回环只读辅助程序，仅返回测试子树的真实进程号，再跑为 13 通过、3 项真实 CLI 用例跳过。两个尝试的原日志均保留。

原六项和前轮两项 P1 的详细证据仍在 `out/dk14/final`、`out/dk14/sol-recheck` 和 `out/dk14/sol-notice`。通知目录 `s-keyed` 归属和读侧约束沿用 [通知目录补充交接](dk14-runtime-consumers-notice-followup-20261213.md)。本轮额外复跑冷启动、通知、Mimi、Focus 以及其非法配置入口。多会话 `-32603` 与恢复提示归属继续在原记录中单列。未执行远端 CI、签名、打包发布、真实供应商、真实账号或用户资料。
