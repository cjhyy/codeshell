# CodeShell 候选与正式版发布检查

2026-12-03 核对。源码版本为 `0.12.0-rc.5`，正式版目标为 `0.12.0`。完整范围、前置条件和逐项验收见[正式版路线图](todo/roadmap-0.12.0-20261203.md)。

- 版本与发布说明由 RL-2 汇总，以根包、当前工作区、锁文件和 tag 的发布工作流校验为准。
- Desktop 从面板仓的 `main` 分发面板。正式发版准备时，用 `bun run scripts/release-panel-sources.ts /path/to/codeshell-panel-apps` 生成 Design Studio、Job Hunt HQ、Quant Lab 和 Video Download 的版本及源码提交表，将表放入 `CHANGELOG.md` 对应版本。恢复发布继续使用原 tag 的表。
- 在同一最终候选上运行 release UI acceptance、Host 压测、平台更新与第 7.2 节真机清单；为每项留下回执。
- macOS 使用 Developer ID 和公证；Windows 维持未签名分发并核验安装、冷启动和真实更新。手机商店签名、截图和审核资料单独验收。
- 先通过受保护主线的必需 CI。阶段 0 至 3 与最终包检查全部通过后，才按 RL-10 打正式 tag。

[发布工作流](../.github/workflows/release.yml) · [注册表核对](release-registry-confirmation.md) · [桌面 Host 收尾](todo/desktop-0.12-completion-plan-20261202.md)
