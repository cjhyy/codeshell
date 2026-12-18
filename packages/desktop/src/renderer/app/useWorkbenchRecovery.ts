import { useLayoutEffect, useState } from "react";
import type { SessionClient } from "@cjhyy/code-shell-session-client";
import { loadPersistedTranscript } from "../transcripts";
import type { UserMessage } from "../types";
import type { useTranscriptBuckets } from "./useTranscriptBuckets";
import { readWorkbenchRecoveryStatus } from "./workbenchRecoveryStatus";

type Flags = { incomplete: boolean; historicalGap: boolean; held: UserMessage[] };
type History = ReturnType<typeof useTranscriptBuckets>;

// Recovery control data is never inserted into the chat. Only a damaged
// conversation can offer its unconfirmed cached drafts for manual review.
export function useWorkbenchRecovery(
  client: SessionClient | undefined,
  sessionId: string | null,
  projectId: string | null,
  alias: string | null,
  history: History,
  phase: string | undefined,
): History {
  const hello = client?.hello;
  const [version, setVersion] = useState(0);
  const [check, setCheck] = useState<
    Flags & { sessionId: string; hello: typeof hello; projectId: string | null }
  >();
  const [applying, setApplying] = useState<string>();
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
    void readWorkbenchRecoveryStatus(hello, sessionId, version > 0 || applying !== undefined)
      .then(async (flags) => {
        if (!flags || !current || client.hello !== hello || flags.projectId !== projectId) return;
        const held: UserMessage[] = [];
        if (flags.incomplete) {
          const cached = await loadPersistedTranscript(projectId, alias).catch(() => undefined);
          for (const message of cached?.state.messages ?? [])
            if (
              message.kind === "user" &&
              message.clientMessageId &&
              (!message.injected || message.steerId)
            )
              held.push(message);
        }
        if (current && client.hello === hello)
          setCheck({ ...flags, sessionId, projectId, hello, held });
      })
      .catch(() => {});
    return () => {
      current = false;
      stop?.();
    };
  }, [client, hello, projectId, sessionId, alias, version, applying]);
  if (!client || !sessionId || !hello) return history;
  const flags =
    check?.sessionId === sessionId && check.hello === hello && check.projectId === projectId
      ? check
      : undefined;
  const pending = applying === sessionId;
  return {
    ...history,
    historyFailed: !!flags?.incomplete || pending || phase === "failed",
    historicalGap: !!flags?.historicalGap,
    outputRecoveryPending: pending || !!flags?.incomplete,
    historyLoading: pending && phase === "loading",
    recoveryDrafts: flags?.held,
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
