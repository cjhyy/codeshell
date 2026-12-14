# DK-14 通知目录复核与交接

此修订接续 `83455bd6f66740fe7ef5565b1fa58d5064ec6b0d` 和 `d447bd117d2e73d74d7aa82e355edfc42027bfc9`。两个 P1 的红绿投递证据、原六项回归及上一版结果仍在 `out/dk14/sol-recheck/`。上一轮的 `baseline-notice-catalog-isolated.log` 证明 `9d3e1181c` 已经失败。此次用整个 DK-14 的集成基线进一步确定了归属。[上一轮交接](dk14-runtime-consumers-sol-recheck-20261213.md)

## 归属与影响

集成基线 `801a992e2b765df8af9c6682336b2aa304381992` 的通知目录原测 15 过。候选 `d447bd117` 同一测试 14 过，只有原有的 `expect(known.has("s-keyed")).toBe(true)` 失败。两组运行各自通过 Git blob 提取该 SHA 的测试、Desktop/Core/Pet 运行时依赖及入口导出的实现。轻量入口只重导出相关符号，文件清单在 `out/dk14/sol-notice/snapshot-{base,candidate}.json`。两组使用相同 Bun、独立临时 HOME 和回环限制。

`6ea06401494c02cf18fe0efab6fc168be86f1f57` 将原先允许未知非原生 provider 配合外部模型键的身份规则收紧。通知目录继续从发送模块取身份，旧会话在冷启后因而失去通知规则资格。此次在通知目录内部恢复旧内置模型键兼容。未知 provider 必须没有原生连接，并持有有效且带模型名的旧 Codex 或 Claude Code 键。Core 登记的原生提供者、动态本地键、畸形键及任何原有会话类型筛选照常生效。

核对了通知资格、标题与队列、绑定回复抑制、工作进程断开，以及已保存 Goal 通知恢复。通知可见性本身不启动运行时。通知回复动作检查实时运行时状态，Host 绑定续接、移动端、工作台和 Goal 运行恢复继续使用严格的共享发送身份。新增 Host 续接测试确认与 `s-keyed` 同类的未知 provider 无法自动启动外部运行时或提交输入。Electron 通过实际 `getSessionBell` 和 `setSessionBell` 入口检查正常和已归档的旧会话，随后走原 Mimi 通知工具入口并核对受控 CLI 次数。

## 命令与证据

本轮日志在 `out/dk14/sol-notice/`。`isolated-base.log`、`isolated-candidate.log`、`isolated-final.log` 保存源码对照，`electron-candidate-red.log` 保存旧候选上的实际通知铃失败。最终退出码和计数见 `final/status` 和 `final/summary.json`。最终仅在独立测试目录重新构建 Desktop Main，复用上一轮已验证的 preload、renderer、mobile、native 和工作区产物。原构建路径及指纹仍可核对。

```sh
out/dk14/sol-notice/check-isolated 801a992e2b765df8af9c6682336b2aa304381992 base
out/dk14/sol-notice/check-isolated d447bd117d2e73d74d7aa82e355edfc42027bfc9 candidate
out/dk14/sol-notice/check-isolated "$(git rev-parse HEAD)" final
out/dk14/sol-notice/verify main
out/dk14/sol-notice/verify checks
out/dk14/sol-notice/verify broad
out/dk14/sol-notice/verify electron
```

`d447bd117` 已验证 1514 项分片通过、3 项真实 CLI 测试跳过、19 项 journal 和 21 个 Electron 场景通过。预检在构建期间遇到暂时缺失的 Core 运行时入口，另一次用 Bun 启动时夹具的 `node` 链接指向了 Bun。使用实际 Node、完整的构建依赖后验证了固定的 Claude、Codex 和 Orchard 路径。CLI 驱动夹具初次和缩短路径后都未写出子进程标记。该夹具生成的无扩展名脚本使用 CommonJS，而仓库根声明 ESM。为隔离临时目录声明 CommonJS 后，驱动分片 13 过、3 跳过。原尝试日志保留，新候选用正确的预检和作用域复跑。实际验证范围使用合成资料、回环 HTTP 和受控 CLI，真实账号、模型服务和用户配置不在范围内。此前的多会话 `-32603` 与恢复提示归属仍单独跟踪。
