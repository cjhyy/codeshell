import React from "react";
import { ProtocolClient, ProtocolRequestError } from "./protocol.js";
import { useWorkbenchLanguage, type WorkbenchText } from "./workbench-i18n.js";

export function isCompactInvocation(text: string): boolean {
  return /^\/compact(?:\s|$)/.test(text.trimStart());
}

export function useSessionCompaction(activeId: string) {
  const { translate } = useWorkbenchLanguage();
  const pending = React.useRef(new Set<string>());
  const [messages, setMessages] = React.useState(
    () => new Map<string, Parameters<WorkbenchText>>(),
  );
  const report = (id: string, ...message: Parameters<WorkbenchText>) =>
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
    report(id, "compactRunning");
    try {
      const { data } = await client.request<{ data: { before: number; after: number } }>(
        "agent/query",
        { type: "compact", sessionId: id },
        0,
      );
      if (!Number.isFinite(data.before) || !Number.isFinite(data.after)) {
        report(id, "compactInvalidResult");
      } else if (data.after < data.before) {
        report(id, "compactCompleted", { before: data.before, after: data.after });
      } else {
        report(id, "compactUnneeded");
      }
    } catch (error) {
      if (
        error instanceof ProtocolRequestError &&
        (error.kind === "transport" || error.kind === "timeout")
      ) {
        report(id, "compactUncertain");
      } else {
        report(id, "compactFailed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    } finally {
      pending.current.delete(id);
    }
  }
  const status = messages.get(activeId);
  return {
    pending: pending.current,
    message: status && translate(...status),
    clear,
    report,
    run,
  };
}
