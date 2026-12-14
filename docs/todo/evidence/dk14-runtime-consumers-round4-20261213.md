# DK-14 第四轮返修交接

6.2 Sol 交 6.3 Astra。开发树为 `drive-codex-brys5nuf`，分支为 `codex/desktop/dk14-runtime-consumers`，起点为 `44c7feb150fa9ab0f89786db942d41cefb79c31e`。本轮依次提交工作台 FIFO、附件目录夹具和 Mimi 测试。逐项运行的 SHA、命令和退出码留在 `out/dk14/sol-round4/final`。

## 工作台 FIFO

旧构建中，在 A 的真实 `external/start` 成功回包交给 Renderer 之前切 A→B→A，并在 A 输入新稿。旧稿带 PDF 退回队首。重选原生后，等待时只有一条排队记录，回环 HTTP 和新增 CLI 回合均为零。手动提交新稿后，HTTP 和桥接记录显示新稿先到、旧稿随后到。选回同一 Orchard 时也出现重选后滞留，切到 B 才产生一轮外部调用。

新路径把重选作为会话桶内的显式释放，并在提交前核对当前已确认的模型。目录刷新可以确认模型，退回项仍需用户重选。保护期间的后写提交加入同一队列，单条派发，保留原 `clientMessageId`、载荷和 PDF 引用。异步启动撤销会再锁定队列。后台队列、普通 Goal 回答及取消入口沿用各自的已有约束。

- `baseline/fifo-observed.log`、`baseline/late-observed.log`、`baseline/once.log` 为旧构建证据。原稿和新稿的实际交付顺序见 `ORDER`，重选前后的计数见 `COUNTS`。
- `baseline/fifo-assertions.log` 为仓内定向红例。新增测试覆盖同键、换键、紧接着提交及另一会话重选时 A 仍保持阻塞。原确认读出异步晚到的回归继续运行。
- `queue-reselection` 实际等待启动回包被门控，确认旧稿未投递后显式点选，同键和换键分别跑保留新稿、立即连按 Enter 两种路径。测试核对两条输入的桥接和物理顺序、次数、会话、原始 ID、PDF 所属及实际文件字节。PDF 通过工作区路径引用交付，测试读取所交付引用的字节并核对合成文件的 SHA-256。

最初的本地复跑保留了三类夹具失败。Shell 参数拆分错误和缺失观察预加载脚本出现在 `baseline`。新版 FIFO 夹具的初版按固定标题定位 B，实际标题由本地模型自动生成。另一次已观察正确实际顺序，夹具却把路径引用的零长度占位当成内联附件字节数。正式测试改为定位实际界面标题和验证引用指向的文件字节，原日志保留。

## 两个真实 CI 分片

- 附件归属旧分片 20 过、3 失败。夹具只会为已绑定的 A 或 B 返回确切目录行，原三处 A/B PDF 和正文归属断言全部保留。新增缺行、错行、错误 Engine ID 三组，断言零提交、原稿和 PDF 保留，显式重选后只提交 B 一次。定向绿例 26 过。
- AppPet 旧分片 14 过、1 失败。静态约束检查 Mimi 页面和设置回退都使用独立默认值，模型列表继续应用 Mimi 过滤。行为测试验证普通工作台保留 Orchard 默认，Mimi 独立回退原生，同时支持内置 Codex 和 Claude。显式 Mimi 模型不改变工作台默认。定向绿例 16 过。
- 本轮从 workflow 和目录批处理逻辑生成含 AppPet 的真实 Renderer 批次，并与 Astra 的 48 文件清单逐字比对。原附件分片单独进程。Renderer 目标批次提交前 48 文件、485 过。完整结果见 `final/status`。

## 复跑和加载来源

从开发树根目录运行。可为复审设置新的 `DK14_LOG_GROUP`，每组脚本保留独立日志。使用隔离 HOME、回环、合成工作区、钥匙串桩和实际登录 shell 预检后的受控 CLI。

```bash
s=out/dk14/sol-round4
export DK14_LOG_GROUP=astra-followup
"$s/verify" build
"$s/verify" checks
"$s/verify" electron
```

单独复跑核心顺序场景

```bash
s=out/dk14/sol-round4
workbench="$s/app/scripts/e2e-dk14-runtime-consumers.mjs"
"$s/e2e" "$workbench" --case=queue-reselection --same
"$s/e2e" "$workbench" --case=queue-reselection
"$s/e2e" "$workbench" --case=queue-reselection --same --immediate
"$s/e2e" "$workbench" --case=queue-reselection --immediate
```

快速红例用同一隔离包装器运行本树 `review/sequence-both.mjs --case=orchard-restart --replacement --baseline-artifacts`。旧回包十组对照复用本树的 `review/pdf.mjs`、`review/fault.mjs` 以及仓库的四组 `workbench-revisit`。Astra 原脚本和原始日志仍在其复审树。

实际 Renderer 重建于 `app/out/renderer`。Main 和 Host 沿用本树已核验的构建，Main 位于阶段目录的真实路径。Preload 与 Mobile 复用本树产物。完整指纹见 `final/artifacts.sha256`。本轮验证范围为本机受控输入和 Electron/Host 行为。真实供应商、真实账号、远端 CI、发行版打包和平台矩阵未验。既有多会话收据错误和恢复提示继续独立跟踪。
