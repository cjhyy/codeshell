import React from "react";
import { ProtocolClient, ProtocolRequestError } from "./protocol.js";

export function isCompactInvocation(text: string): boolean {
  return /^\/compact(?:\s|$)/.test(text.trimStart());
}

export function useSessionCompaction(activeId: string) {
  const pending = React.useRef(new Set<string>());
  const [messages, setMessages] = React.useState(() => new Map<string, string>());
  const report = (id: string, message: string) =>
    setMessages((current) => new Map(current).set(id, message));
  function clear(id: string) {
    setMessages((current) => {
      if (!current.has(id)) return current;
      const next = new Map(current);
      next.delete(id);
      return next;
    });
  }
  async function run(id: string, client: ProtocolClient) {
    if (pending.current.has(id)) return;
    pending.current.add(id);
    report(id, "正在压缩会话…");
    try {
      const { data } = await client.request<{ data: { before: number; after: number } }>(
        "agent/query",
        { type: "compact", sessionId: id },
        0,
      );
      if (!Number.isFinite(data.before) || !Number.isFinite(data.after))
        throw Error("压缩结果无法读取。");
      report(
        id,
        data.after < data.before
          ? `会话已压缩，估算上下文从 ${data.before} 减至 ${data.after} 个 token。`
          : "当前会话无需压缩。",
      );
    } catch (error) {
      report(
        id,
        error instanceof ProtocolRequestError &&
          (error.kind === "transport" || error.kind === "timeout")
          ? "连接已中断，压缩结果待核实。"
          : `压缩失败：${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      pending.current.delete(id);
    }
  }
  return { pending: pending.current, message: messages.get(activeId), clear, report, run };
}
