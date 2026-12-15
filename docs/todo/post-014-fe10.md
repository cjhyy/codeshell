# FE-10 平台在线与一次性容器收尾

2026-12-15。范围只取[平台首版](platform-first-version-plan.md)的 S2-C、S2-D、S3-C，对照[第 16 章 §8](../architecture/16-platform-consolidation.md)、[第 17 章 L2](../architecture/17-host-process-and-storage.md)、#631（`4eb8accbb`）和[B04 证据](post-014-mobile-b04.md)。手机沿用 RN/Expo，推送走电脑所登录的账号服务（`packages/server/src/mobile-remote/push-gateway.ts`），不另建独立网关。常驻云工作区不在本项。

本页只记录分期、验收标准和本批实测。已有证据直接引用，不重复主线旧测试。

## 分期与验收标准

### F1 · S2-C 连接期间保持在线

- 关闭最后窗口后保留 App 与 Host、重开窗口重新握手，由第 17 章 L2 承接，本项不再实施。
- 第一台已认证手机上线时持有一个 `prevent-app-suspension`。多台设备共用这一个，最后一台离线时释放。远程服务停止、设备撤权、桌面退出时也要释放，不能因为在线计数被直接清空就漏掉释放。
- 本地验收用合成电源 API 和真实 `RemoteHostManager` 计数，断言开始和停止的调用次数。系统真的不睡眠、锁屏或合盖后仍可连接，放进 RL-7 真机项。

### F2 · S2-D 手机派活、审批、掉线恢复和打开电脑 Panel

- 生产链路是手机 RN/Expo 经账号中继或局域网，接入电脑的 `RemoteHostManager`，再由 Host 会话执行。
- 四项各有一条本地可复查证据：派活和运行、审批允许与拒绝各一次、断网后增量恢复且不重发、Panel 清单与打开。证据要来自生产导出或真实临时 Host 的定向测试，不能拿接口声明或计划代替。
- 真实设备锁屏收到审批推送、Face ID、真实网络切换和原生 WebView 打开 Panel，归 RL-7 和 RL-8，未实测不标完成。

### F3 · S3-C 一任务一容器

- `OneShotTasks` 一个任务只建一个容器。容器参数是只读根、`--network none` 或运营方指定网络、去掉全部权限、限内存、CPU 和进程数。下面几项都要成立：
  - 正常退出记为 `succeeded`，非零退出记为 `failed`。
  - 运行中、创建前取消记为 `cancelled`。
  - 重复取消或并发取消，只删除一次容器，并返回同一结果。
  - 结束后容器和容器进程都不在，`journal` 保留在回执里，令牌已脱敏。
  - 运行器的结果行包含正文、分支、按序工具步骤和内联附件 `output.txt`（上限 64 KiB），Web 面板能分别回放这几部分。
  - 不同用户和不同任务之间不能互相取消、读取或误删。
  - 重启后先回收残留容器，把仍为 `running` 的回执改为 `failed`。
  - 桌面"交给沙箱"走 `/api/v1/one-shot-fork/`，只接受非 main、master 分支和交接摘要，发起会话失效后任务继续运行。
- 本地验收不启动 Docker。用仓内测试替身，以及在 PATH 中替换的受控 `docker` 子进程，覆盖真实子进程被杀和资源回收。
- `scripts/smoke-one-shot-docker.mjs` 需要真实 Docker 和镜像，与 Linux 目标、对象存储附件上传、真实 GitHub 分支和 PR 一起另列，不在本机伪称通过。

## 本批实测

基线 `cba5a620a`，计划 `4873258269b7fdccfa7fc210046ec4aea840f02a`，修复与测试 `fc7d20c49ac095d69fc6f7ff10063fd60916f895`。全部用 guarded runner，在仓外 `/private/tmp` 的独立 HOME、TMPDIR、CODE_SHELL_HOME、CODE_SHELL_TEST_HOME 下运行。没有启动 Docker，没有接入手机、账号、模型或外部服务，也没有改电源设置。

### F1 保持在线

- #631 已在当前 HEAD：`bindMobileKeepAwake` 接 `RemoteHostManager` 的 `online-change`，在 `mobile-gateway.ts` 启动时绑定、停止时释放。`keep-awake.test.ts` 已证明多台设备共用一个断言、最后断开才释放、绑定时能看到已在线设备、原生接口失败后仍可再试。
- 本批发现一个缺陷，已修复：
  - 远程服务停止时，`stopOnce()` 对残留的在线计数只发 `device-offline`，不发 `online-change`。保持唤醒的持有者因此收不到空集合，渲染层的在线灯也收不到。
  - 先写红测，Expected 少一次 `[]`。修复后按 `markOffline` 的语义补发一次空集合。
  - 正常 WS 路径会先逐个释放 socket，这条回退路径只覆盖非 WS 的在线登记。
- 回归：`remote-host-manager`（含 `.native`）与 `keep-awake` 共 51 项通过。

### F2 手机四项（复用已有证据，未重复跑）

| 项 | 本地证据 | 位置 |
| --- | --- | --- |
| 派活和运行 | 第 32 分片"手机分发、子任务、审批和恢复"433 项通过。`mobile-run-dispatch` 本批又跑一次，通过 | [B04 验证记录](post-014-mobile-b04.md#验证记录) |
| 审批 | `room-approval-smoke.mjs`：断线后两条同 ID 请求，先拒乙后准甲，命令各一次。`pending-approvals` 本批又跑一次，通过 | [目标与状态](post-014-mobile-goals-state.md) |
| 掉线恢复 | `work-recovery-smoke.mjs`：断线期间追加的内容重连后增量衔接，切会话时迟到结果不串入，冷重连不重发 | 同上 |
| 打开电脑 Panel | `session-tools`、`session-dot` 和 `test:mobile-panel-downloads` 覆盖清单、打开、下载和撤权 | [B04 Panel 行](post-014-mobile-b04.md) |

这些证据来自生产 Expo Web 导出加本机无头 Chrome，或真实临时 Host 的定向分片，和真机端到端是两回事。推送由 `push-gateway.ts` 经账号服务发出，`push-gateway` 本批又跑一次，通过。真实 APNs、FCM 不在本地证据内。

### F3 一任务一容器

- 现有实现已经满足 F3 的各项，本批没有改生产代码，只补了测试。新增 4 个测试：用写入私有临时目录、在 PATH 中排在最前的受控 `docker` 脚本，走生产里默认的 `execFile("docker")`。`start -ai` 另起一个独立的"容器进程"，杀掉控制 CLI 不会连带结束它，只有 `rm -fv` 才会。四个测试分别覆盖：
  - 运行中并发取消两次：两次结果相同，`create` 和 `rm` 各只有一次。容器进程、控制 CLI 进程和容器记录都不剩，再次取消仍返回原结果。
  - 另一个用户的任务以退出码 3 失败：记为 `failed`，journal 保留，不影响正在运行的任务。双方都不能跨用户取消或读取对方任务。
  - 成功任务保留 journal，`close()` 取消并回收仍在运行的任务。重启后 `recover()` 不误删任何东西，原结果保留。
  - 模型租约尚未发出时取消：一次 Docker 调用都没有。
- 原有 4 个测试（唯一容器、容器参数、同 ID 不同请求被拒、sandbox fork 在发起会话撤销后继续运行、不允许 main 和 master）以及 GitHub、定时、会话三组测试一起通过，`one-shot*` 和 `cloud-browser-control` 共 85 项（含上面 F2 的 4 个文件和 `desktop-remote-services`）。
- 桌面交接入口是 `sandbox-session-fork.ts` 和 `/api/v1/one-shot-fork/`，由 `desktop-remote-services.test.ts` 与 `one-shot.test.ts` 的 fork 用例覆盖，本批没有修改。

## 续批：结果保存与本地回放

基线 `a91e5e17e`。没有调用 Docker、凭据、网络或用户文件，全部是合成目录、小规模真实读写或可控替身。

- `4e99e74ba90fde5d34ab772bb8ca051a725e04b8` 把一次性任务纳入 PF-5 的写读边界，复用 Server 包内的 `panels/staged-file.ts` 和 `panels/bounded-file-read.ts`，panel 与 Host 文件未改。`one-shot-files.test.ts` 6 项先红后绿：
  - **回执写入**：原实现用 `wx` 暂存，`finally` 里无条件 `unlink`。失败的写入者和撞名的后来者会删掉别人的暂存文件，暂存名被换后还会被发布。现在按句柄 dev/ino 核对后再改名，失败时只清理自己的文件，并报告第一个错误。
  - **回执读取**：不跟随链接，上限 16 MiB。按最坏情况推算，512 KiB 的 journal 被一位字符的模型令牌和 git 凭据连续脱敏两次，每字节膨胀 28 倍，约 14 MiB。测试读回了这个最大值和控制字符转义的 journal，确认旧的合法回执都还能读；17 MiB 的文件被拒绝，且不会整份读入。
  - **`readOwnerConfig`**：原先检查大小后整份读入。现在按同一个已检查的描述符限读 96000 字节，读的过程中文件变大就判为无效。
  - **运行器附件**：读取逻辑移到 `one-shot-output.ts`。原先只读一次 `handle.read`，遇到短读就截断；现在读到文件末尾，按字节计算 64 KiB 上限再解码，多字节字符不会被切断，也不会越过上限。
- `6a83bd9a864ebf6e2d724803900a71dc4ad71037`：Web `OneShotTaskPanel` 分别回放正文、分支、按序的工具步骤（工具名 · 完成/失败）和附件下载，旧的纯文本 journal 原样显示。
  - 正文为空时显示"没有正文"，不再显示原始 JSON 或附件内容。
  - 工具步骤只当作文本显示，只保留长度不超过 128 的工具名和已知的结果。
  - 附件只接受 `output.txt`。
  - 切换任务时立即清空旧结果，只认最后一次请求的回复；关闭面板时作废未返回的回复。
  - `OneShotTaskPanel.test.tsx` 新增 5 项，覆盖结构化结果、空正文仅附件、失败和异常数据、旧版纯文本、无日志、切任务和关闭，其中 4 项先红后绿。
- 回归：`one-shot*` 七个文件 42 项、Panel 存储 JSON 测试、`ProjectsGate` 一起 21 项均通过。Server 与 Web 的两份 tsconfig 类型检查、改动文件的 ESLint、`lint:test-shards`、`git diff --check` 均通过。

## 剩余边界与 RL 门禁

可以移到 RL 门禁、源码已不欠工作的：

- **RL-7**：真机锁屏和合盖时仍不休眠、锁屏收到审批推送、Face ID 批准、真实网络切换后恢复、原生 WebView 打开电脑 Panel 并完成一次操作。
- **RL-8**：签名包和推送证书。
- **另列的真实环境验收，不归 RL，也不在本仓伪称通过**：
  - 运营方 Docker 主机上跑 `scripts/smoke-one-shot-docker.mjs`。
  - Linux 目标。
  - 真实 GitHub 分支和 PR。

仍属开发、未实现的：

- **远端对象存储**。上一批写的是"附件上传和对象存储回放都还没有"，漏了已有的本地内联回放：结果行和 64 KiB 内联附件存放在控制进程本地的回执里，Web 可以查看和下载。真正缺的是第 16 章 §8.2 的远端对象存储。服务仓 `apps/cloud-control` 复用 `oneShotTasksFromEnvironment()`，它的部署说明写的也是本地回执；账号聊天附件是另一套契约，不能直接拿来用。仍按 1.0 草案保留在 S3-C。
- 第 16 章 §8.1 的推送网关和 Capacitor 两行，本批已在原文后补了后续替代说明。

### 对象存储的最小后续方案（未实施，不加未接线的配置）

1. **后端**：S3 兼容存储，运营方自建或托管均可；也可以用控制进程主机上的持久卷。两者实现同一个控制进程内部接口 `put`、`get`、`deletePrefix`，本地卷作为默认值和测试替身。
2. **部署边界**：只有持有 Docker socket 的控制进程能写。容器不拿存储凭据，结果仍然经 stdout 交回控制进程，再由控制进程上传。存储凭据按 broker 凭据的方式放在只有所有者可读的文件里。手机和桌面只经控制服务鉴权后的接口读取，不签发长期公开链接。
3. **任务和用户隔离**：对象键为 `sha256(installation)/sha256(owner)/taskId/` 加 `result.json` 或 `attachments/<固定名>`。回执里记录对象键、sha256 和大小。读取时按 owner 和任务核对，摘要不符就拒绝，不回退到其他对象。
4. **留存与失效**：
   - 每个 owner 设配额，并设 TTL（例如 30 天）。到期、删除任务或撤销 owner 时，按前缀删除。
   - 对象缺失或已过期时，界面显示"结果已过期"。
   - 上传失败时，回执记一个待重传标记，`recover()` 重试；此期间继续使用本地内联结果。
5. **验收**：先用本地卷做替身，写单元测试覆盖上传、读取、过期、跨 owner 读取被拒和摘要不符。真实云存储验收另列，未开通前不报通过。

## RC1 的 Linux 容器实测

[候选首轮 CI](https://github.com/cjhyy/codeshell/actions/runs/49553527024) 在 `5c9e1eb84` 上通过了 Ubuntu 的 Docker runtime image 作业。该作业构建真实的一次性任务镜像，并运行 `scripts/smoke-one-shot-docker.mjs`。任务正常结束时回执中有结果。其他用户取消失败，任务所有者可以取消，两个场景均无残留容器。恢复后仍可读原回执。测试用合成输入，运营方机器、真实账号和手机仍需单独验收。
