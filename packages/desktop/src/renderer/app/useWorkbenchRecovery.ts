import { useLayoutEffect, useState } from "react";
import type { SessionClient } from "@cjhyy/code-shell-session-client";
import { readWorkbenchRecoveryStatus } from "./workbenchRecoveryStatus";

type Flags = { incomplete: boolean; blocked: boolean; historicalGap: boolean };

/** The Host-validated output recovery of the selected Session, for its recovery controls. */
export interface WorkbenchRecovery {
  historyFailed: boolean;
  historyLoading: boolean;
  historicalGap: boolean;
  outputRecoveryPending: boolean;
  beginOutputHistoryRecovery(): void;
  reloadOutputHistory(): void;
}

const IDLE: WorkbenchRecovery = {
  historyFailed: false,
  historyLoading: false,
  historicalGap: false,
  outputRecoveryPending: false,
  beginOutputHistoryRecovery: () => {},
  reloadOutputHistory: () => {},
};

// Recovery control data is never inserted into the chat.
export function useWorkbenchRecovery(
  client: SessionClient | undefined,
  sessionId: string | null,
  projectId: string | null,
  alias: string | null,
  phase: string | undefined,
): WorkbenchRecovery {
  const hello = client?.hello;
  const [version, setVersion] = useState(0);
  const [check, setCheck] = useState<
    Flags & { sessionId: string; hello: typeof hello; projectId: string | null }
  >();
  const [applying, setApplying] = useState<string>();
  const failed = phase === "failed";
  useLayoutEffect(() => {
    if (!sessionId || !alias || !client || !hello) return;
    let current = true;
    const refresh = () => {
      if (!current || client.hello !== hello) return;
      setVersion((v) => v + 1);
      if (client.selectedSessionId === sessionId)
        void client.current?.refresh({ reopen: true }).catch(() => {});
    };
    const stop = window.codeshell.onSessionOutputHistoryReset?.((id) => {
      if (id === sessionId && applying !== id) refresh();
    });
    // Shares the read the feed waits on before its first open. A reset or a
    // recovery asks again rather than reusing an answer from before it.
    if (!window.codeshell.getSessionOutputRecoveryStatus) return stop;
    void readWorkbenchRecoveryStatus(
      hello,
      sessionId,
      version > 0 || applying !== undefined || failed,
    )
      .then((flags) => {
        if (!flags || !current || client.hello !== hello || flags.projectId !== projectId) return;
        setCheck({
          incomplete: flags.incomplete,
          blocked: flags.blocked,
          historicalGap: flags.historicalGap,
          sessionId,
          projectId,
          hello,
        });
      })
      .catch(() => {});
    return () => {
      current = false;
      stop?.();
    };
  }, [client, hello, projectId, sessionId, alias, version, applying, failed]);
  if (!client || !sessionId || !hello) return IDLE;
  const flags =
    check?.sessionId === sessionId && check.hello === hello && check.projectId === projectId
      ? check
      : undefined;
  const pending = applying === sessionId;
  return {
    // A failed read is not a damaged record: the chat says so and reads again.
    historyFailed: !!flags?.incomplete || pending,
    historicalGap: !!flags?.historicalGap,
    outputRecoveryPending: pending || !!flags?.blocked,
    historyLoading: pending && phase === "loading",
    beginOutputHistoryRecovery: () => setApplying(sessionId),
    reloadOutputHistory: () => {
      if (client.selectedSessionId !== sessionId || client.hello !== hello) return;
      setApplying(sessionId);
      const view = client.current;
      void view
        ?.refresh({ reopen: true })
        .then(() => {
          if (client.current !== view || client.hello !== hello) return;
          setVersion((v) => v + 1);
          setApplying((id) => (id === sessionId ? undefined : id));
        })
        .catch(() => {});
    },
  };
}
