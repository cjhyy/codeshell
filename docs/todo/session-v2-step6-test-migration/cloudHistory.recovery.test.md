# cloudHistory.recovery.test.ts → 机制已删除

旧文件：`packages/desktop/src/renderer/runtime/cloudHistory.recovery.test.ts`（4 条），用真实的 Hub `agent/query session_detail` 回答喂给桌面的 `hydrateCloudHistory`，验证「运行中、没有输出日志」时只显示已保存前缀、不拼接实时尾巴、无证明时拒绝。

| 旧用例 | 结论 | 说明 |
|---|---|---|
| a proven durable prefix is shown as partial, never as complete | 机制已删除 | 桌面不再读 `session_detail`，改读 Hub v3 条目；运行中的会话见 CloudProjectRuntime.test.ts「a spectator sees the Hub's items as they are published…」 |
| live notifications are held out of a partial view instead of being joined to it | 机制已删除 | v3 条目由 Hub 折叠后推送，桌面不拼接流事件 |
| without proof the truncated snapshot still fails closed | 机制已删除 | 没有截断快照；读取失败与拒绝打开见 CloudProjectRuntime.test.ts「a failed v3 read…」「a Session the Hub refuses to open…」 |
| journal evidence or a foreign epoch overrides the hint | 机制已删除 | 同上 |

Hub 侧 `session_detail` 的覆盖证明仍由 `packages/server` 的测试保留，本次未动。
