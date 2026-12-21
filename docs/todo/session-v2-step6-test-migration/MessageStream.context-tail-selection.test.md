# 第 6 步桌面选区尾页测试对照

原 `MessageStream.context-tail-selection.test.tsx` 的八个场景此前在 v3 主聊天上均未开放。现在 `ChatView` 将顶栏请求交给当前 `SessionMessages`，宿主核实事件范围。下表更新实际行为。

| 原场景           | 现有实测路径                                                                                                   | 结果                                                               |
| ---------------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| tail             | `SessionMessages.context-selection.test.tsx` 的分页尾轮                                                        | 首屏只返回最近一轮，勾选后补页仍只提交最近轮。                     |
| normal           | `contextTailSelection.items.test.tsx` 的真实 ChatView 和 `session-manager.context-transfer.test.ts` 的相邻选择 | 顶栏打开两个选择按钮。相邻两轮在宿主合并，中间没有跳过提示。       |
| steer            | `session-manager.context-transfer.test.ts` 的连续任务                                                          | 插话随首轮进入新会话的模型历史和 v3 条目，无独立选项。             |
| duplicate-text   | `contextSelection.test.ts` 的同文尾轮与 `SessionMessages.context-selection.test.tsx` 的跨页测试                | 同文的两个用户条目可区分，用所属轮标识提交。                       |
| history-expand   | `SessionMessages.context-selection.test.tsx` 的分页尾轮                                                        | 补回两轮后，原先第一个按钮的勾选跟随原轮移到第三个按钮。           |
| modern-client    | `contextTailSelection.items.test.tsx` 和 `session-manager.context-transfer.test.ts`                            | 界面无需原始事件标识。宿主用已接收的首条用户输入标识定位真实范围。 |
| unmapped         | `contextSelection.test.ts` 的缺失首项和 `session-manager.context-transfer.test.ts` 的无效选择                  | 缺少可核实首项的轮不可选。其他可核实轮仍可选，不增设提示条。       |
| ambiguous-client | `contextSelection.test.ts` 的重复提交标识和 `session-manager.context-transfer.test.ts` 的重复源输入            | 界面排除重复项，宿主也拒绝映射有歧义的请求。                       |

选区的其他交互、命令和浏览器用例见 [选区对照](contextSelection.test.md)。
