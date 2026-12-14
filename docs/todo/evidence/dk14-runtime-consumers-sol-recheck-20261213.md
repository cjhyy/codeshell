# DK-14 第二轮返修交接

开发分支为 `codex/desktop/dk14-runtime-consumers`。本轮从干净的 `9d3e1181c4aa38286bf84bd59aaf55a77e6ac081` 开始，仍以 `801a992e2b765df8af9c6682336b2aa304381992` 为原集成基线。主题提交依次确认工作台续发身份，以及拒绝 Mimi 与 Focus 的显式无效设置。上轮交接记录仍在 [DK-14 第一轮返修](dk14-runtime-consumers-sol-20261213.md)。

## 复现与断言

下列日志都在开发树的 `out/dk14/sol-recheck/`。旧构建在修改生产代码前跑过，`baseline-hashes.log` 记录了构建指纹校验，`red-status` 记录了退出状态。投递结论来自受控 CLI 和回环 HTTP 日志。

| 场景 | `9d3e1181c` | 修复后应满足的断言 |
| --- | --- | --- |
| 工作台，原生 provider，模型字段缺失或空字符串，已加载 Orchard 默认 | `red-native-settled-missing.log`、`red-native-settled-empty.log` 各有 1 次 Orchard turn，携带原生用户及助手历史与本次输入，HTTP 为 0 | `p1-native-{missing,empty,cached}.log` 中重选前 CLI 与 HTTP 都为 0，草稿留在原处。显式重选后恰有 1 次原生 HTTP，包含历史及本次输入 |
| 工作台的正向对照 | 审查树的 `no-cache-control.log` 记录真实原生连接可续发 | `p1-connected-cached.log` 中原生连接压过外部缓存，HTTP 为 1。新建工作台使用 Orchard，已有 Orchard 冷启动沿同一线程续发 |
| Mimi，显式 Orchard 键带尾空格 | `red-mimi.log` 有 1 次继承 Claude turn，且合成输入出现 1 次 | 原载入、无关设置保存后重开和携带陈旧目标的直接派发均为 0 次 CLI、0 次 HTTP。原生重选发送 1 次聊天 HTTP，另有 1 次正常标题 HTTP。合法清除后恰有 1 次新的 Claude turn，以及 0 次新增 HTTP |
| Focus，显式 Orchard 键带尾空格 | `red-focus.log` 有 1 次继承 Claude turn，携带合成摘录并写出 1 条记录 | 原载入及无关设置保存后重开均报 `model-unavailable`，无记录、无 CLI 和 HTTP。选定回环模型后恰有 1 次 HTTP，清除后只由 Claude 问询新摘录 1 次 |

工作台在会话列表按引擎会话 ID 返回确切身份后才开放续发。当前显式选择和真实新建会话有独立来源。发送采用一次解析结果选择执行器和模型，缓存冲突、读取未返回和缺失会话行都不能采用工作台默认。Mimi 和 Focus 读取保留显式畸形状态，当前文件原值在相邻字段写入时保留。设置清除使用 `null` 补丁，现存的手机端空值清除约定仍由其写入边界处理。Mimi 的调度、原生追加输入和最终派发会复核设置，Focus 手动整理、定时整理和周报共用同一模型链。

## 执行方式

```sh
out/dk14/sol-recheck/verify build
out/dk14/sol-recheck/verify shards
out/dk14/sol-recheck/verify electron
out/dk14/sol-recheck/e2e packages/desktop/scripts/e2e-dk14-runtime-consumers.mjs --case=native-legacy --legacy-model=missing --cached-runtime
out/dk14/sol-recheck/e2e packages/desktop/scripts/e2e-dk14-runtime-consumers.mjs --case=mimi-malformed
out/dk14/sol-recheck/e2e packages/desktop/scripts/e2e-focus-organize.mjs --malformed-model
```

清单 `final/status` 和对应日志记录退出码、实际命令及运行时 HEAD。两个提交前的受影响分片见 `p1-type-correction.log` 和 `p2-precommit-target.log`。最终编译使用本树现有依赖及离线 Computer Use 构建路径。Electron 使用每场景独立 HOME、模拟钥匙串、本地回环及受控 CLI，`preflight.log` 记录了实际登录 Shell 解析的 Claude、Codex 和 Orchard 文件与版本。Astra 工作树用作只读输入，既有双方证据保留。

扩大分片 `p2-precommit.log` 的 2642 个测试中有 1 个失败。通知目录仍期待带非空未知 provider 的 `legacy-runtime` 会话凭模型名前缀归类为外部会话。用起始 SHA 的共享身份模块重跑同一测试得到相同失败，见 `baseline-notice-catalog.log`。该断言与此前确立的来源优先规则的差异独立跟踪。多会话说明变化的 `-32603`、恢复提示归属以及真实供应商、真实账号与真实用户数据均不在验证范围。
