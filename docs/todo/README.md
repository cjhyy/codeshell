# docs/todo

当前待办以根目录 [TODO.md](../../TODO.md) 为准。本目录只保留仍被 TODO.md、源码、测试或 README 引用的文档，其余历史方案、审计和评审记录已删除，需要时从 git 历史找回。

## TODO.md 引用的核对记录

`post-014-*.md`：0.14 之后各批次的核对、验收矩阵与交接，[清理对照](post-014-todo-triage.md)是入口。

## 仍被源码或测试引用

- 测试会读取的探针与证据：[prompt-cache-probes-20261111/](prompt-cache-probes-20261111/)、[prompt-cache-probes-20261112/](prompt-cache-probes-20261112/README.md)
- 提示词缓存：[prompt-cache-optimization.md](prompt-cache-optimization.md)、[prompt-cache-cross-run-context-ledger-20261112.md](prompt-cache-cross-run-context-ledger-20261112.md)
- 组合与运行时：[agent-module-resolved-composition-design.md](agent-module-resolved-composition-design.md)、[external-agent-runtime-tool-bridge-design.md](external-agent-runtime-tool-bridge-design.md)、[computer-runtime-cua-design.md](computer-runtime-cua-design.md)
- 浏览器：[browser-profile-workspace-lease-design.md](browser-profile-workspace-lease-design.md)、[browser-automation-library-reuse.md](browser-automation-library-reuse.md)
- 数据源：[workspace-datasource-binding-adr.md](workspace-datasource-binding-adr.md)
- Mimi：[mimi-chat-log-20261211.md](mimi-chat-log-20261211.md)、[mimi-single-entry-movement-plan.md](mimi-single-entry-movement-plan.md)
- Optimization Lab：[optimization-lab-mvp.md](optimization-lab-mvp.md)、[optimization-lab-acceptance-2026-10-08.md](optimization-lab-acceptance-2026-10-08.md)、[optimization-lab-editor-2026-10-08.md](optimization-lab-editor-2026-10-08.md)
- 评测：[codeshell-harness-evals.md](codeshell-harness-evals.md)、[agent-evals-platforms-and-adapters.md](agent-evals-platforms-and-adapters.md)
- 服务端与发版：[shared-web-workbench.md](shared-web-workbench.md)、[release-real-operations-2026-10-16.md](release-real-operations-2026-10-16.md)

其余文件被上面这些文档互相引用。
