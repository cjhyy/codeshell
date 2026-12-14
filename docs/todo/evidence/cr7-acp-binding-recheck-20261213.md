# 0.14 CR-7 Desktop 绑定复验

2026-12-13 · 6.2 Sol · 本地分支 `codex/coding/014-acp-wire`

起点为 `fc3e97c19fedf114cfceb1a68d3ae60a3e1b2603`，树为
`c47eaad1e3463f6a7233b86708fc2bb9bde10028`。两笔代码增量依次为
`cfc73b614a3153df31840f561fc9af45899281d5` 和
`9971eda8efc6e3671bab1a2d83c9665416f60b3d`。
此前 [ACP 协议](cr7-acp-wire-20261213.md) 和 [R1/R2 修复](cr7-acp-repair-20261213.md) 证据保留。

## 持久化与恢复

- Desktop 的 `external-runtime.json` 保留 v1 读回，新增记录带业务 Session ID。
  `external-runtime-confirmation.json` 独立保存当前已证实的目标和原始运行时 ID 摘要。
  核对协议、运行时 ID、工作目录、模型、批准代次及原始 ID。摘要取精确字符串的
  JSON 表示，含原空白和 UTF-16 双单位字符。保存后的对象须回读匹配，再确认切换。
- ACP 新身份先留下待确认记录。写入失败会关闭连接，不发布启动成功或发送输入。
  同目标恢复保留其他失败尝试的保护。旧记录有效且无矛盾时可延续并升级。只有旧
  ACP 证据与另一协议的无归属旧绑定冲突时，Desktop 无法证实此前切换，强制入口
  拒绝；确认另一目标的明确改选可以独立建立连接。
- Claude 延迟建立的会话在成功轮结束并通过 owner、历史和当前授权检查后写回。
  Codex 已在启动时实际建立线程的路径可在启动检查完成时写回。预选或失败保留
  原保护。成功切换后再选回没有现存已核实绑定的目标，按普通工作台语义新建。
- 原操作回执按业务 Session、输入、运行时配置和当前授权只读恢复。确认文件只服务于
  Desktop 身份判断，输入、回执和 journal 沿用已有路径。Core、Coding、工具合同和
  默认 Host 的隔离要求沿用起点实现。

## 红绿对照

工作树中的原始命令、退出码、夹具、wire ID、journal 帧和产物摘要保存于
`out/cr7-recheck-sol/`。回放使用本树的只读 Git 对象提取旧源，不切分支。

| 版本 | 私有端口 A → Claude → A | 跨业务 Session 替换的私有端口 |
| --- | --- | --- |
| `25d712ad3316b8a5a3995c03050b8ca0515b9b81` | 回选成功，2 new / 1 resume / 1 prompt / 3 transport close，两条终态 | 普通和强制共 2 次 load 外来 ID |
| `fc3e97c19fedf114cfceb1a68d3ae60a3e1b2603` | 回选拒绝，1 new / 1 resume / 1 prompt / 2 transport close，两条终态 | 普通和强制共 2 次 load 外来 ID |
| 修复后 | 回选成功，2 new / 1 resume / 1 prompt / 3 transport close，两条终态 | 强制拒绝，明确普通改选独立 new，0 load / 0 resume，原回执可读 |

回选样本首次 ACP、Claude、再次 ACP 的工具数为 23、29、23。ACP 输入只发给第一个
ID，原回执为 `completed`。跨业务 Session 样本的 journal 保留一次输入和一次终态。

上次交接的架构检查运行了 Engine 导入守卫和 CI 分片覆盖检查。原行数守卫的完整
命令为 `node scripts/run-bun-test-shard.mjs --timeout 60000 tests/architecture-budgets.test.ts`，
基线为 5 通过、1 失败。失败断言覆盖 lifecycle 与 state 两个文件。此次抽出 Desktop
会话初始化、绑定核对及写回，再运行同一完整套件。三类检查在本地证据中分别记录。

## 复验边界

真实 Desktop 入口由隔离 HOME 内的 native Service 与 Main/Host 私有 MessagePort 驱动，
代理进程均来自合成夹具。标准 Desktop Main/Host 构建、同生产入口的独立编译夹具、
Coding 的 Node 产物、守卫和定向回归分别保留结果。R3 plan、低版本候选显示、生产
ACP 执行器、设置及生产结构化问答留在对应后续批次。无隔离执行器的默认 Host 仍在
探测前拒绝。厂商真实四项证据仍为 0/4。
