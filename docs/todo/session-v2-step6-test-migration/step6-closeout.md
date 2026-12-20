# 第 6 步收尾测试对照

下表更新各并行分支对照表中暂留的读口和旧折叠依赖。原场景的逐条映射见[总表](README.md)。

| 原检查 | 合并后的检查 |
| --- | --- |
| preload/desktop-host-client.test.ts 断线后重放房间观察订阅 | 同文件确认重连不重发旧订阅，首个主动读使用新端口。观察重启后重新授权打开，见 e2e-workbench-rooms.mjs |
| CCConversationView.test.tsx 与 ccRoomFeed.items.test.tsx 监听房间、恢复快照中的审批 | 以真实 v3 订阅和释放次数验证前后台切换。首屏等待项恢复漏接审批，状态通知增减卡片，过期表单回包不复活，失败可重试，多题回答一次提交 |
| 旧房间审批广播 | room-journal.test.ts 检查真实轮、等待与撤回、来源、终态及参数不入日志。service.native.test.ts 通过跨进程夹具验证旧轮次无法读取或回答、解决后表单消失。设置浏览器夹具通过状态通知锁定操作 |
| 会话长断线后补读原始事件的 IPC 参数检查 | session-transcript-ipc.test.ts 确认处理器不存在。游标校验、断线对账与重置由 v3 客户端测试覆盖，原始文件解析和运行时交接仍有独立测试 |
| turnTiming.test.ts 等旧 reducer 测试 | [轮次时间](turnTiming.test.md)等逐例对照中的夹具和 SessionMessages 断言已接替，删除旧测试和折叠实现 |
| 外部提问一致性、转录读取、整轮文件来源、审批恢复 | external-runtime-question-consistency、transcript-reader、transcript-reader.turn-diff、turn-diff-source 使用日志或 v3 条目核对。pendingApprovalRecovery 只核对本地控制状态 |
| TaskDeliveryReview.browser.fixture.mjs 通过旧折叠构造审查数据 | 以合成日志、Core 投影、真实 v3 客户端、会话组件和审查动作检查文件内容与地址 |
| 旧列表和聊天父节点的性能采样 | benchmark-host-stream.mjs 核对 v3 项目和流中会话并在真实滚动区采样。session-transport.test.ts 检查复用既有协商和订阅 |
| 旧 reducer 逐帧基线 | 基于集成分支 `08388f471` 固定 40 个场景的 792 帧规范化输出摘要。reducer-compare 对照原始预期账本，逐帧核对旧基线和 v3 投影，保留反例 |
| 仓库级可见输出覆盖 | visible-output-coverage.integration.test.ts 使用真实配对和未配对输出、Host 条目及后台完成判断，覆盖压缩通知与交付边界 |
| 外部房间生命周期与远端子代理操作 | transcript-subscriptions.test.ts 使用真实房间日志，handle-client-event.test.ts 验证当前凭据原样提交及过期后拒绝，不再从历史详情换取操作凭据 |
| 原生 CLI 历史路径及 Codex 桌面审批 | cc-room-reads.test.ts 核对两端只暴露发现接口，非法会话选择和页长均在读文件前被拒绝。codex-session-agent.test.ts 核对当前真实等待项的轮次和审批后撤销 |
| 旧目录应用与窗口冲刷 | smoke-host-storage-crashes.mjs 在真实登记的会话上置顶、改名，四次故障恢复后重放旧操作并核对当前值不回滚。草稿和选中会话属于窗口，独立读者不再登记冲刷回调 |
| 工作台房间重启 | e2e-workbench-rooms.mjs 在关联为只读房间前验证拒绝全放行，重启后授权重新打开，用 v3 按原始标识核实只有一条终答 |
