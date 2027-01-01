import React from "react";
import type { RemoteApp } from "../src/hooks/useRemoteApp.js";

export function WriterActions({
  writer,
  onFork,
  disabled,
}: {
  writer: NonNullable<RemoteApp["workSessionRead"]["writer"]>;
  onFork: (id: string) => void;
  disabled: boolean;
}) {
  const [pending, setPending] = React.useState(false);
  const [notice, setNotice] = React.useState("");
  async function resolve(action: "retry" | "fork") {
    if (pending || disabled) return;
    setPending(true);
    setNotice("");
    try {
      const result = await writer.resolve(action);
      if (result.kind === "forked") onFork(result.sessionId);
      if (result.kind === "occupied") setNotice("会话仍被占用");
      if (result.kind === "failed") setNotice("操作失败，请检查会话列表后重试");
    } catch {
      setNotice("操作失败，请检查连接后重试");
    } finally {
      setPending(false);
    }
  }
  return (
    <>
      <span role="status">{notice || "会话已在另一个应用中打开"}</span>
      <button
        className="library-button"
        disabled={pending || disabled}
        onClick={() => void resolve("retry")}
      >
        重试
      </button>
      <button
        className="library-button"
        disabled={pending || disabled}
        onClick={() => void resolve("fork")}
      >
        创建聊天分支
      </button>
    </>
  );
}
