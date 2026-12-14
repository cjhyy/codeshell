# 0.14 CR-7 本机外部运行时设置

6.2 Sol · 本地分支 `codex/desktop/014-runtime-settings` · 起点
`139f46296183ad81904f3f9f7c77947f20e51409`，树
`3952d05dacf19f761689d6a3261801ad587cde68`。原 CR-7 分支与此前证据保留。

## 产品入口

- 设置 → 外部运行时。该模块为用户级，渲染中英文标签、描述来源、规范 ID、原字节 SHA-256、协议、裸命令、能力、状态和版本结果。原始参数和凭据资料留在本机文件。批准与撤销使用现有可键盘操作的确认对话。
- 一个 Main invoke 只接受固定操作及 Host 生成的不透明评审令牌。Main 校验应用顶层文档、工作台窗口及文档生命周期，经已有私有 Host business path 调用。手机、网页和 Panel 保持原桥。
- Host 重扫有界描述并核对文件身份、摘要、批准代次和可执行文件身份。批准或撤销使旧令牌失效，版本及协议检查返回前再核对，过期检查结果不能确认更新后的目标。
- 被动打开和手动刷新都不启动运行时。测试连接复用当前批准与版本下限，若描述使用已实现的免会话模型发现，则仅走该发现协议。其他候选只反馈已完成的预检。已知过低版本从实际可选目录排除，展示升级。重启后版本缓存可重新核对，批准由 Host 本机文件保存。
- 撤销结束实际目录授权并通知工作台清除过时目录候选，原模型选择保留其重选提示。默认 ACP 在缺少可信执行器时仍可批准描述，启动和探测均被阻止。

## 守卫与复跑

测试使用临时 HOME、配置和合成 CLI。Bun 分片在 macOS Seatbelt 下只允许回环、已列明工具及本轮临时执行文件。Electron 保持自身 Chromium 沙箱；测试在 Main 和真实 Host utility 加载产品模块前，钉住所允许的子进程路径并建立 Node 与 Chromium 的回环通信守卫。采用模拟钥匙串并记录 fixture 路径、命令和消息类型。未更改产品启动逻辑来注入执行器，Electron 的受支持示例为协议模型发现。

```bash
node packages/desktop/scripts/runtime-settings-isolation.mjs "$(command -v bun)" shard --timeout 30000 packages/desktop/src/host/composition/external-runtime-settings.test.ts packages/desktop/src/main/runtime-settings-ipc.test.ts
node scripts/run-bun-test-shard.mjs --timeout 60000 tests/architecture-budgets.test.ts
node packages/desktop/scripts/runtime-settings-isolation.mjs "$(command -v bun)" electron out/cr7-runtime-settings/gui-replay
```

原始日志、退出码、复跑脚本、构建散列和截图保存在本树 `out/cr7-runtime-settings/`。
真实 ACP 四项、生产隔离执行器和结构化问答属于后续验收。

## 组合接点

Main 的 `index.ts` 注册一个设置通道，Host 的 `desktop-host/utility.ts` 在既有私有表复用唯一目录实例。
设置导航为 `SettingsPage.tsx` 的机器级模块，`i18n/dict.ts` 增加命名空间。
preload 的 `index.ts` 与 `types.d.ts` 增加专用 API 和无参数目录事件。
`useExternalRuntimeModels.ts` 消费该事件并挡住旧目录响应。
`App.tsx`、`useRunController`、会话 state/turn 和手机派发文件保持原提交内容。
