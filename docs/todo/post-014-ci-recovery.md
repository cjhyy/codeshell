# 0.14 CI 恢复与 HO-11 证据（2026-12-15）

分支 `codex/integration/post014-combined02-2q52qril`，基线 `4c04f53ae`，未合入新主线。本地 macOS、Bun 1.4.5、Node 26.13.1。测试在与检出逐文件核对过的私有源码副本上运行，HOME、TMPDIR、CODE_SHELL_HOME、CODE_SHELL_TEST_HOME 都在仓外 `/private/tmp` 新建。Bun 用例走 `scripts/run-bun-test-shard.mjs`，浏览器用例走 CI 原入口 `scripts/run-isolated-node-smoke.mjs`，使用脚本自己启动的无头 Chromium 和临时配置目录。未触发远端工作流，未读用户日志。

## IN-11 · 目录选择器浏览器测试（`5bfe5c37c`）

**旧故障**：`test-panel-directory-picker-browser.mjs --development` 在本地偶发超时，报错为第一次 `open()` 时等不到“选择电脑上的目录”。失败发生在 normal 场景，不在 Owned revoked 那步。

**最小复现**：修复前，开发模式共跑 4 次，挂 1 次。加计数探针后跑 8 次挂 3 次，再跑 8 次挂 2 次，合计约三分之一。生产模式跑 1 次，通过。失败时的证据：

- 宿主已经收到 iframe 的 ready，加载提示已消失，但始终没有发出 `/call`。
- iframe 里按钮的 touchstart 和 click 计数都是 0，iframe 的位置和尺寸没有变化。
- 父文档收到了这一次可信的 touchstart/touchend；iframe 文档一个触摸都没收到。
- 7 秒后在同一位置补点一次，按钮立即收到点击。

**原因**：面板 guest 是沙箱 iframe，在独立进程里渲染。刚加载完时，浏览器还不能对它做命中测试，落在它区域内的触摸会交给父文档。而 Playwright 的可操作性检查只看渲染层，已经判定按钮可点。旁证：在 tap 前多做一次 iframe 内求值，6/6 通过，说明这是时序问题。

**被否决的做法**：tap 前在 guest 内等两帧。改后 9 次仍挂 2 次，说明子框架的 rAF 不能作为就绪信号。

**修复**：只改了这一个测试脚本。

- 每次 tap 后读一次父文档的 touchstart 计数。guest 收到的触摸不会冒泡到父文档，所以只有计数增加（也就是确认这次被父文档接走）时才补点，最多 20 次。
- 补点结束后清空父文档的触摸记录，恢复成正常命中时的状态，不影响后面滑动断言里“可信 touchstart/touchmove/touchend 都有”的检查。
- 超时没有改；Owned revoked、错误请求、撤权不选、滑动等断言都没有改。

**复验**：

- 修复版开发模式连跑 12 次全部通过。其中第 9 次和第 12 次各出现一次父文档接走触摸的情况，补点 1 次后通过，说明补点这条路径确实被真实触发过。
- 在此之前另跑了 6 次，也全部通过（那组被中断，不计入 12 次）。
- 与检出逐字节一致的脚本，按 `ci.yml:601-602` 的两条原命令各跑 1 次，都通过；产出报告的 errors 和 blocked 均为空，modelRequests 为 0。

**不能证明的部分**：

- runner 上 “Owned revoked” 超时的那次失败：`open("revoked")` 也经过同一个 `open()`，机制可能相同，但没有对照它的 runner 日志，不能断定。仍要等 runner 连续绿。
- 生产模式本地只观察到通过，没有观察到误投。

## IN-11 · 手机下载重试（只记证据，不改脚本）

协调者已核实：

- mobile-native 最近 8 个失败 run 的日志已查过：49295096712、48491710715、48465131512、48269472458、48258668398、48007929768、47775712628、47774749382。都没有发现 `HTTP/1.1 503` 或其他 429/502/503/504 状态行漏掉重试。
- 中间 4 次 Android 各重试了 2 次。
- “正则匹配不到标准状态行”这一条仍只是假设，下载脚本不改。

## CI 现状（协调者核实）

主线 `5ab058e3d` 的 run 49518476389 共 19 项成功；最近九次 main push 的 CI 整体都是首轮通过。这只说明主线的状态，不代表候选分支。

## HO-11 / J1 · 外部会话被挡与离线对账

依据 12 月 8 日的脱敏事件顺序整理。只保留相对顺序与核对结果。

- 桌面发出输入时，原生运行 A 尚未结束。约 0.3 秒后，同一会话写入外部 Claude Code 运行 B 的启动事件和输入标识。
- 约 5 秒后，A 在写入用量时首次收到 owner superseded，随后报告 recovery incomplete，出现可见的 error 和 turn_complete。此后记录里已有运行 C。
- 接近五小时内，快照 26 次报 unpaired visible output，恢复水位不再推进。其间仍有其他运行成功落盘。归档状态为 `outputCoverage.unpaired=true`，inputIds 为空，没有 outputRecoveryIncomplete。
- 服务关闭后，离线对账保留原有 2,783 帧，在 B 与 C 之间按顺序补回 A 的工具开始、结果、错误和轮次终结四帧。重启后的两次观察均未再报同一错误。
- 更早的一次 no recorded anchor 未归入这条故障链。

**机制**：

- **持续被挡**：B 在 A 仍持有会话时认领了 runId。A 之后的失败终结帧没有可写的游标，变成了无主的可见输出，于是每次快照都判定 unpaired，一直被挡住。
- **恢复**：离线对账把 A 缺的四帧按原序补回，可见输出重新配对，错误随之消失。

**不能断定**：是不是只有一个进程或同一个 inode；也不能把恢复归因于单纯重启。

**历史开发分支的保护与对应回归**（下列提交号用于追溯，RC 通过压缩提交引入变更）：

| 提交        | 作用                                                                                                                                                                     | 本树守护用例                                                                                                                 |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| `8fdbf8830` | 一个会话只允许一个进行中的运行。原生 worker 仍在跑时，外部运行在认领 runId 之前就被拒绝（`assertRunAdmissible` → Host `run/admit`）                                      | “a native worker run still owning the Session refuses a new external run…”、“Main's run admission refusal reaches the Host…” |
| `a3abc2df9` | 被取代的运行，其失败终结帧不再进入实时流，不会留下无游标的可见输出（`ownerSuperseded`）                                                                                  | “actual Engine superseded by another run publishes no uncursored visible output”                                             |
| `f219df032` | outputRecoveryIncomplete 标记绑定到原会话目录的 incarnation 和原 run，写入前在状态锁内再校验一次（`beforeCommit`）。迟到的父运行不能标坏后继、复制出的目录或已删除的会话 | “a late parent cannot …” 三条                                                                                                |

`run-stream`、`engine.output-journal`、`external-runtime-port`、`external-runtime-service` 四个文件本地共 326 项通过、0 失败，上表 6 条都在其中。另外，协调者在 RC `c46c50401` 上复验了六个文件，117 项通过、0 失败：`engine.output-journal`、`output-history-recovery`、`SessionSnapshotStore.sources`、`output-journal-recovery`、`external-runtime-port`、`external-runtime-state`。恢复屏障没有改动。

**剩余边界**：

- 12-08 当时装的包是否已经包含 `8fdbf8830` 和 `a3abc2df9`，无法确认；这两笔都是 12-08 当天的提交。
- 已经落盘的历史坏状态仍然只能靠离线对账恢复，以上保护只防止新产生。
- no recorded anchor 那一条没有单独定位。
- 真机和正式包验收仍归 RL-7。
