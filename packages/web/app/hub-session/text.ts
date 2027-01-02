import React from "react";
import { interpolate, type WebTranslateParams } from "../../src/i18n/translate.js";
import { useWebsiteLanguage } from "../website-language.js";

const messages = {
  incomingTask: ["转入的任务", "Incoming task"],
  approved: ["已批准", "Approved"],
  denied: ["已拒绝", "Denied"],
  expired: ["已过期", "Expired"],
  cancelled: ["已取消", "Cancelled"],
  desktop: ["电脑", "Computer"],
  mobile: ["手机", "Phone"],
  hub: ["网页", "Web"],
  tui: ["终端", "Terminal"],
  im: ["聊天软件", "Chat app"],
  other: ["其他设备", "Another device"],
  quickChat: ["快聊", "Quick chat"],
  quickPrivacy: [
    "快聊会读取主会话已完成的内容，使用相同的模型和权限。问答会临时保存，能访问主会话的其他设备也可以打开。最后一个视图关闭后会清除快聊。",
    "Quick chat uses completed turns, the model and permissions from this conversation. Other devices with access can open the temporary chat. Closing the last view clears it.",
  ],
  quickClose: ["关闭快聊", "Close quick chat"],
  quickOpen: ["打开快聊", "Open quick chat"],
  quickQuestion: ["提个问题，不会中断主会话", "Ask without interrupting the main conversation"],
  quickSend: ["发送问题", "Send question"],
  quickStop: ["停止快聊", "Stop quick chat"],
  quickLost: [
    "快聊视图已失效，请关闭后重新打开。",
    "This view is unavailable. Close it and open Quick chat again.",
  ],
  quickOffline: [
    "连接中断，恢复后将重新核对快聊。",
    "Disconnected. Quick chat will be checked on reconnect.",
  ],
  quickStopUnknown: ["停止未确认，请查看当前轮次。", "Stop unconfirmed. Check the current turn."],
  quickUnsupported: ["当前会话暂不支持快聊。", "Quick chat is unavailable for this conversation."],
  loadMore: ["加载更多", "Load more"],
  missingReplies: [
    "本轮还有 {count} 段较早的回复，查看完整记录",
    "{count} earlier replies in this turn. Show the full record",
  ],
  wholeTurn: ["查看本轮完整记录", "Show this turn's full record"],
  commandSteps: ["执行 {count} 条命令", "Commands: {count}"],
  readSteps: ["读取 {count} 次", "Reads: {count}"],
  searchSteps: ["搜索 {count} 次", "Searches: {count}"],
  webSteps: ["网页 {count} 次", "Web: {count}"],
  editSteps: ["改动文件 {count} 次", "Edits: {count}"],
  callSteps: ["调用工具 {count} 次", "Tool calls: {count}"],
  thinkingSteps: ["思考过程", "Reasoning"],
  runningSteps: ["进行中", "Running"],
  failedSteps: ["{count} 步失败", "{count} failed"],
  declinedSteps: ["{count} 步未执行", "{count} not run"],
  assistantReply: ["助手回复", "Assistant reply"],
  changedFiles: ["改动 {count} 个文件", "Files changed: {count}"],
  sources: ["来源", "Sources"],
  sourcesCount: ["来源，共 {count} 个网页", "Sources, {count} pages"],
  sourcesClose: ["关闭", "Close"],
  loading: ["正在打开会话…", "Opening conversation…"],
  failed: ["会话读取失败：{error}", "The conversation could not be read: {error}"],
  failedUnknown: ["会话读取失败。", "The conversation could not be read."],
  retry: ["重试", "Retry"],
  unpublished: [
    "会话已登记，尚无已发布的内容。",
    "This conversation is registered but has no published output yet.",
  ],
  showFull: ["显示完整内容", "Show full content"],
  loadingFull: ["正在读取…", "Loading…"],
  archived: [
    "原始内容已归档，仅保留上方预览。",
    "The original was archived; only the preview remains.",
  ],
  withheld: ["内容已隐藏。", "The content was withheld."],
  missing: ["这条记录已不存在。", "This record no longer exists."],
  readFailed: ["读取失败，请重试。", "Could not read it. Try again."],
  details: ["详情", "Details"],
  attachmentFailed: ["附件读取失败（{status}）。", "The attachment could not be read ({status})."],
  attachmentDenied: [
    "已无权读取此附件，请重新连接。",
    "You no longer have access to this attachment. Reconnect and try again.",
  ],
  attachmentUnavailable: ["附件已不可用。", "The attachment is no longer available."],
  reasoning: ["思考过程", "Reasoning"],
  interrupted: ["本轮已停止。", "This turn was stopped."],
  inProgress: ["进行中", "In progress"],
  waiting: ["等待处理", "Waiting for you"],
  completed: ["已完成", "Completed"],
  stopped: ["已停止", "Stopped"],
  failedShort: ["失败", "Failed"],
  turnFailed: ["本轮失败。", "This turn failed."],
  sending: ["发送中…", "Sending…"],
  unsent: ["未发送", "Not sent"],
  unconfirmed: ["未确认送达", "Delivery not confirmed"],
  openSubAgent: ["查看子代理", "Open subagent"],
  exitCode: ["退出码 {code}", "Exit code {code}"],
  answered: ["已回答", "Answered"],
  steer: ["插话", "Steer"],
  compaction: ["上下文已压缩", "Context compacted"],
  removed: ["已从上下文删掉较早的内容", "Earlier messages removed from context"],
  transfer: ["上下文已转移", "Context transferred"],
  goal: ["目标", "Goal"],
} as const;

export type HubSessionMessage = keyof typeof messages;
export type HubSessionText = (key: HubSessionMessage, params?: WebTranslateParams) => string;

export function useHubSessionText(): HubSessionText {
  const language = useWebsiteLanguage();
  return React.useCallback(
    (key, params) => interpolate(messages[key][language === "en" ? 1 : 0], params),
    [language],
  );
}
