# 会话写入侧第 0 步审查和 Hub 超时复现

2026-12-22。在 `codex/session-v2/write-side` 上以 `git merge-base origin/main 554569c03` 得到的 `58ab99adb` 为基准，审查到交接提交 `554569c03` 为止的 9 个提交、94 个文件（+3630 / −2060）。包括桌面、手机、Hub、Host、Core、外部运行时、Web、协议快照、测试和文档。本文后面的 Hub 修复属于审查后的工作。

## 合并前需要处理的三个问题

按触发条件列出，代码位置指交接提交。以下结果来自在临时目录运行的隔离测试，未修改三个入口的实现。复现边界不包含实际设备或真实用户数据。

| 优先级 | 触发与实测 | 影响和建议 |
|---|---|---|
| 高 · B-43 | 在 `packages/desktop/src/main/mobile-remote/handle-client-event.ts:805` 用真实事件处理器和记录参数的外部端口，发送带 `expectedRunId="old"` 的 `run.stop`。端口只收到 viewer、device、session。 | `mobile-remote/external-runtime-commands.ts:1158` 授权后才选运行中的轮次。迟到请求有机会停止新轮。把所见轮次传到执行前，核对轮次与运行代次。 |
| 高 · B-44 | 给同一会话持有一个未交接的 `SessionCommandQueue.lease`，经 `desktop-host/ingress-methods.ts:88` 发旧轮停止。模拟下游返回 `stopped: false`，占位的 `assertCurrent()` 已失败。 | 旧轮停止在判断是否命中前已取消待交接命令。将核对和截取取消范围放在同一边界。另查手机 `cancelMobileRunAdmissions`、外部工作台、Host Worker 和 Hub 的同类调用，尚未逐个复现。 |
| 高 · B-45 | 使用真实目录和队列，在 `desktop-host/session-v2-methods.ts:573` 调用 `mobileReserve → mobileRead(getInputReceipt)`。查询返回 `unknown`，队列从 1 变成 0。再 `stop → takeMobileInput`，队列未拦截该 token。 | 查询释放占位，后续输入可能抢先，停止也可能漏掉待交接输入。把释放限定为交接、明确拒绝、取消或到期。验证过期 token 无法派发。其他入口的保护仍可能生效，端到端误发尚未证实。 |

复验条件见 [TODO.md](../../TODO.md) 的 B-43 至 B-45。建议独立修复后再把更多入口接到同一提交路径。

## 可复现的超时机制

同一工作树每批 4 份、共 12 份 `hub-server.test.ts`。修复前 468 个用例有 21 次失败。其中 12 次在等无流输入确认或回执恢复，4 次在等首个回复被拦截，其余涉及首次派发、恢复历史、首次显示和跨断线读取。失败标签表明最后卡在哪里，无法单靠标签还原每次失败的原因。

| 隔离实验 | 修复前 | 改动与结果 |
|---|---|---|
| 在测试浏览器仅延迟 `projects/list` 100 毫秒 | 套接字已打开，页面接受发送，实际没有提交帧，出现“无法确定此会话所属的项目”。 | Hub 等待本连接协商和首次目录读取结束再开放输入。相同延迟下发出首个提交。 |
| 固定目录先就绪，仅延迟回执读取 650 毫秒 | 提交返回未知，空闲通知后 2443 毫秒才查回执，落在 3 秒渲染窗口外。 | 当前连接确认从运行转空闲后立即查该输入。相同延迟下空闲后 1 毫秒发出查询，收到 `accepted` 才确认。空闲先到也覆盖，保留周期查询兜底。 |
| 在口令模式把测试 Worker 的正常回复延迟 100 毫秒 | 共用夹具给所有测试设置了 60 毫秒过期，收到 `-32000 agent worker response timed out`。 | 只有验证长任务跨过 TTL 的测试启用短时限。相同延迟下口令重连通过。 |

额外并发运行 Web 集成测试时还出现冷启动阶段的 WebSocket 等待失败和首个模型请求超时。独立测量冷启动读取约 2.8–3.3 秒，热读取约 12–28 毫秒。该测量没有直接捕获每次超时的请求，不能认定所有慢读都由同一组件造成。

测试改为监听真实消息、连接关闭和本地模型 HTTP 请求，用测试本身的时限约束冷启动。保留原来显式指定的 20 秒等待、3 秒渲染断言和分片的 30 秒用例上限。断线测试先确认对应输入已接受且运行结束，再完成读操作，最后写入模拟日志。移除吞掉失败再等四遍的循环。没有修改服务端生产时限。

## 复验方法

在仓库根目录运行下面的脚本。两批之间保持同样的并发度和依赖，避免同时运行其他重型测试。预加载与渲染测试分进程。

```sh
export TMPDIR="$(realpath "$TMPDIR")"
export EVIDENCE="$(mktemp -d)"
seq 1 12 | xargs -P 4 -n 1 sh -c '
  node scripts/run-bun-test-shard.mjs --timeout 30000 \
    ./packages/server/src/serve/hub-server.test.ts >"$EVIDENCE/hub-$1.log" 2>&1
' sh
grep -hE '^error:|^ [0-9]+ (pass|fail)$' "$EVIDENCE"/hub-*.log
node scripts/run-bun-test-shard.mjs --timeout 30000 ./packages/web/app/useHubController*.test.tsx
```

## 本地验证结果

| 检查 | 结果 |
|---|---|
| 完整 Hub 文件前后各 12 轮（4 路并行，每轮 39 项） | 修复前 447 通过、21 失败。修复后 468 通过、0 失败，12 个进程均以 0 退出。 |
| 新增 Web 回归 | 修复前 3 项均失败，修复后所在文件 21 项通过。涵盖目录延迟和两种回执、空闲到达顺序。 |
| Web 控制器 | 5 个文件共 161 项通过，已包含上面 21 项。 |
| 跨端定向回归 | 200 项通过。架构预算 6 项，协议、Host 与 Hub 输入 54 项，桌面与手机桥接 32 项，手机存储 1 项，Session Client 107 项。 |
| 静态检查 | Web、Server 和独立安装锁定依赖后的手机应用类型检查通过。修改的 4 个代码和测试文件通过 ESLint，`git diff --check` 通过。 |

这些是本地自动化结果。未覆盖真实桌面与手机操作，也没有复跑全仓 112 个分片。上面的三处风险仍保留在交接代码中。第 1 步的抽象和迁移顺序见 [设计草案](session-unification-step1-20261222.md)。
