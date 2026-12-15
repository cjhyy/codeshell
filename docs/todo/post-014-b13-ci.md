# B13 · IN-11 / PF-11 核查（2026-12-15）

分支 `codex/integration/post014-combined02-2q52qril`，起点 `5fe739b9a`。本地 macOS、Bun 1.4.5。测试使用仓外新建的私有 HOME、TMPDIR、CODE_SHELL_HOME 和 CODE_SHELL_TEST_HOME，通过守护入口 `scripts/run-bun-test-shard.mjs` 在与 HEAD 逐文件核对过的私有源码副本上运行。初次本地核查未触发远端工作流，未读 CI 历史。后续候选的远端记录见下文。第 89 组和 Git 工作树已复验（`8178a2639`、`98333ea00`），这次没有重跑。

## IN-11 逐项

| 旧项                                         | 结论                      | 依据                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| -------------------------------------------- | ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| account-github-link 偶发                     | **已修**                  | 本地 5 次中 1 次、11 次中 1 次复现，失败用例为“重复登录”。根因：新授权写入后、回调仍在吊销旧授权时，`continue()` 每 100 ms 的轮询已读到 connected，于是 `get()` 结束流程，调用方随即关闭 Link 服务。回调最后一次授权检查得到 503，返回 false，浏览器显示“连接未完成”，实际连接已经采用。回归测试 `00edc9363` 把旧授权的吊销挂起，3/3 稳定失败；修复 `108783541` 让 `get()` 先等同一 owner 进行中的回调结束（流程被中止时也会放行）。修复后该文件 30/30 通过，Link 相关 11 个文件 73 个用例通过 |
| 手机 workflow 无下载重试、不跑 App typecheck | **已过时**                | #522 已补：Gradle 和 pod install 经 `scripts/retry-mobile-download.sh` 下载，另有 `npm run typecheck`，Android 跑 `npm test`。用假命令验证：网络错误重试后成功、非网络错误立即退出、连续网络错误重试 3 次后保留原退出码                                                                                                                                                                                                                                                                        |
| lint 基线被并行合并顶破                      | **已修（#522）**          | 基线改为按文件、规则、消息分别计数，并行 PR 不再互相占用对方减少的名额。组合 02 的全仓 lint 为 0 错、81 条基线警告                                                                                                                                                                                                                                                                                                                                                                             |
| Hub 部署冒烟 lock_conflict                   | 修复已合入，**待 runner** | #522 的会话认领修复。`run-session-open` 回归本地通过；冒烟本身只在 Linux 的 rest-server 步骤运行                                                                                                                                                                                                                                                                                                                                                                                               |
| optimization-lab six-case                    | 修复已合入，**待 runner** | #522。`controller.test.ts` 本地通过                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| chat 两账号同消息 ID                         | 修复已合入，**待 runner** | #522 和 #619。`chat-delivery-recovery`、`delivery-queue` 本地通过                                                                                                                                                                                                                                                                                                                                                                                                                              |
| core-rest Hook provenance 并发               | 修复已合入，**待 runner** | #522。`hook-provenance` 本地通过                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| desktop UI (web) Owned revoked 超时          | 修复已合入，**待 runner** | #522 已改 `packages/web/scripts/test-panel-directory-picker-browser.mjs`。该脚本需要真实 Chromium，本地按约束未运行                                                                                                                                                                                                                                                                                                                                                                            |

上表中 5 个 #522 和 #619 的回归文件本地共 77 个用例通过，只说明源码修复仍在，不能代替 runner 上的连续绿。

**待验**：重试脚本的 `HTTP[^[:alnum:]]*(429|502|503|504)` 匹配不到标准状态行 `HTTP/1.1 503`（`1.1` 中的数字会阻断匹配）。Gradle 的 `Could not GET` 和 curl 退出码已经覆盖，所以要对照真实 runner 日志确认是否漏掉了可重试的失败，再决定是否扩充，不按猜测修改。SIGKILL 仍未确证来源。

### PR #828 的 Linux 复验证据

上表保留最初的本地核查记录。下面按 GitHub 日志中的用例和步骤核算，同一作业里的其他失败单列。

| 项目                                  | [第一轮 `5c9e1eb84`](https://github.com/cjhyy/codeshell/actions/runs/49553527024)                                      | [第二轮 `3f590d268`](https://github.com/cjhyy/codeshell/actions/runs/49560995974)                                                    |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| 优化实验六例、Chat 两账号同一消息编号 | [3 条目标用例通过](https://github.com/cjhyy/codeshell/actions/runs/49553527024/job/152573881869)                       | [3 条目标用例通过](https://github.com/cjhyy/codeshell/actions/runs/49560995974/job/152600347664)                                     |
| Hook 来源并发读写                     | [并发增长和截断用例通过](https://github.com/cjhyy/codeshell/actions/runs/49553527024/job/152573881804)                 | [同一用例通过](https://github.com/cjhyy/codeshell/actions/runs/49560995974/job/152600347882)                                         |
| Hub 生命周期和部署                    | [前置步骤失败，未执行](https://github.com/cjhyy/codeshell/actions/runs/49553527024/job/152573881895)                   | [部署冒烟通过](https://github.com/cjhyy/codeshell/actions/runs/49560995974/job/152600347675)                                         |
| Web 目录选择器                        | [电脑选择按钮重复，未取得选择器通过记录](https://github.com/cjhyy/codeshell/actions/runs/49553527024/job/152573881761) | [生产和开发模式均通过](https://github.com/cjhyy/codeshell/actions/runs/49560995974/job/152600347843)，两份回执的错误与阻断列表都为空 |

第二轮还有两处桌面失败。自动化保存失败时两个区块共用了同一条错误，现按发起保存的区块显示。ACP 的 macOS 场景曾依赖宿主的系统文件，现使用隔离测试数据，并在 macOS 保留真文件复核。本地合并后 Host 622 项、自动化目录 187 项通过。[第三轮 Ubuntu](https://github.com/cjhyy/codeshell/actions/runs/49570857630/job/152635694050) 的 ACP 17 项和三条自动化保存回归均通过。

第三轮 `ede7157f0` 的 [Hook 来源](https://github.com/cjhyy/codeshell/actions/runs/49570857630/job/152635693455)、[优化实验和两账号去重](https://github.com/cjhyy/codeshell/actions/runs/49570857630/job/152635693724)合计四条目标用例已连续三轮通过。[Hub 生命周期及部署](https://github.com/cjhyy/codeshell/actions/runs/49570857630/job/152635694169)与 [Web 目录选择器](https://github.com/cjhyy/codeshell/actions/runs/49570857630/job/152635693807)连续两轮通过，目录选择器的开发版和生产版均没有错误或被拦截请求。

独立的[发布 UI 验收](https://github.com/cjhyy/codeshell/actions/runs/49570860928/job/152635717055)在编译批注脚本时找不到 Core 的 `session-v2` 入口。干净检出复现了同一处 `mobileInput.ts` 导入错误。先构建 Link 和 Core 后，原脚本连续两次各通过 8 项。另用固定的旧 reducer 复核了 6 个预期失败场景和证据留存。此处是本地复验，远端结果以更新后的候选为准。

第二轮 `3f590d268` 的 Android [首次构建](https://github.com/cjhyy/codeshell/actions/runs/49560995223/job/152600343174)在单测通过后未能解析 Foojay 插件。[第二次运行](https://github.com/cjhyy/codeshell/actions/runs/49560995223/attempts/2)成功。没有变更构建依赖或重试次数。

## PF-11 “18 处 Bun 1.3.11”

`c521fa95a`（12-03）与 HEAD 都是 18 条注释，这是注释数，不是隔离数。按实际作用分为三类：

- **纯历史解释，6 条，无隔离动作**：`ci.yml` 的分片预算说明（同文件 rest 分片注释已更正：模块丢失与进程规模无关）、`ci.yml` 的 credentials/operations/settings 等目录（已于 Bun 1.4.5 并回共享分片）、`desktop-web-panels.mjs:408`、`link-system-browser.test.ts:97/101`（已按 Node 及 Bun ≥ 1.4 的行为断言）、`check-builtin-coverage.ts:8`（覆盖率基线说明）。
- **测试内写法，10 条，不是进程隔离，保留**：其中 3 条另有独立理由，因为产品实际运行在 Node，所以测试也在 Node 上跑：`remote-overflow.node.fixture.mjs`、`remote-providers.test.ts:600`、`docker-candidate-resource-alias.test.ts`。另 7 条撤掉也不增加覆盖，或会触及发布测试：`bunfig.coverage.toml` 的 `--config=` 写法、`link-action-run-authority.test.ts` 的内存 Response、两个 operation 夹具的 `node:http` 绑定、`check-builtin-coverage.ts:121` 的 LCOV 落盘、`publish-release-packages.test.ts` 的 dry-run token、`memory.project-root.test.ts` 在 spawn 时注册 onExit。
- **CI 进程隔离，2 处，依赖 Linux runner**：core-rest 中 plugins 和 session 目录各自单独进程（EBADF epoll_ctl / SIGPIPE），rest-server 中 Hub Panel 分批（`--batch-size 6`；其注释另记录了在 34 个文件时发生的原生生命周期失败，与 1.3.11 无关）。这是 Linux epoll 问题，macOS 通过不能作为依据。下文记录了在 Linux 上的分组对照和保留决定。
- **重复入口**：用仓库自己的 `check-test-shards.ts` 选择逻辑只读统计，103 个非 Windows Bun 进程中没有任何文件被两个进程同时选中，没有可合并的重复入口。`lint:test-shards` 通过：2969 个测试文件，最大进程 57 个文件。
- **真实 worker 套件**：ci.yml 中没有绑定 Bun 1.4.6 的条件。node:test 套件按 Node 语义跑，真实 worker 冒烟按产品的 Node/Electron 运行时跑，均保留在 Node，HOME 隔离不变。

### PF-11 的 Linux 对照与结论

[独立 Ubuntu 作业](https://github.com/cjhyy/codeshell/actions/runs/49573019637/job/152643396441)检出 `ede7157f0`，使用锁定的 Bun 1.4.5 和仓库原有分组器。现状、仅并回插件、仅并回会话三种方案的 574 个文件逐一相同且无重复。只跑受分组调整影响的批次，顺序和文件完全相同的批次在同一轮复用结果。每轮换一个起始批次，8 轮共执行 72 个独立进程。各组每轮均通过 1,384 个用例，零跳过。

| 方案 | 比较范围内每轮进程数 | 每轮耗时中位数 |
| --- | ---: | ---: |
| 保持现状 | 5 | 28.814 秒 |
| 仅并回插件 | 4 | 29.108 秒 |
| 仅并回会话 | 5 | 28.821 秒 |

本轮保留隔离。插件组少启动一个进程，耗时没有相应下降。会话组进程数不变。这些耗时只覆盖参与对照的批次，不能外推到整个 CI。Server 面板直接并回会让 41 个文件进入单个进程，超过 10 个文件的上限，继续分批。

### 手机上传路径

第三轮的[检查报告](https://github.com/cjhyy/codeshell/runs/152636846604)在同一个上传服务中标出 9 处路径使用。`b1a9f7fba` 改为签发票据时由服务端生成并固定临时和最终文件路径。接收、完成、撤销与过期清理均使用票据记录。请求提供的上传编号仅用于查询。

新增同名文件在两台设备间独立上传与清理的回归用例。候选的移动远程服务 313 项通过，另有两次独立的会话读取验证各 24 项通过。远端结论以修复后提交的检查为准。
