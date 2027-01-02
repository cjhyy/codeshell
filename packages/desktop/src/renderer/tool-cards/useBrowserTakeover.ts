import { useCallback, useEffect, useState } from "react";
import type { BrowserTakeoverReceipt } from "@cjhyy/code-shell-core";
import type { BrowserHandoff } from "@cjhyy/code-shell-core/session-v2";

export type BrowserTakeoverAction = "open" | "return" | "cancel";

export type BrowserTakeoverView = Omit<BrowserTakeoverReceipt, "state"> &
  Pick<BrowserHandoff, "state">;

/** Older Hosts attached a page picture to the receipt; it is never kept or shown. */
function receiptOnly(value: BrowserTakeoverReceipt): BrowserTakeoverReceipt {
  const { id, reason, state, title, url } = value;
  return { id, reason, state, title, url };
}

/**
 * Live state of one browser handoff. The transcript only records the receipt
 * as it was when the tool returned ("waiting"); the Host owns the current state.
 * A receipt the Host no longer knows (for example after a restart) is settled
 * as lost (nobody cancelled it), so replayed history never shows a stale waiting handoff.
 */
export function useBrowserTakeover(
  receipt: BrowserTakeoverReceipt | undefined,
  sessionId: string | null | undefined,
) {
  const [current, setCurrent] = useState<{ id?: string; view?: BrowserTakeoverView }>({
    id: receipt?.id,
    view: receipt,
  });
  // A different receipt (another handoff) starts from its own recorded state.
  const view = current.id === receipt?.id ? current.view : receipt;
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const id = receipt?.id;
  const waiting = view?.state === "waiting";

  useEffect(() => {
    if (!sessionId || !id || !waiting) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      try {
        const latest = await window.codeshell.browserTakeover(sessionId, id, "status");
        if (!live) return;
        setCurrent((previous) => {
          const before = previous.id === id ? previous.view : receipt;
          if (!before || before.state !== "waiting") return previous;
          if (!latest) return { id, view: { ...before, state: "lost" } };
          return { id, view: receiptOnly(latest) };
        });
        if (latest?.state !== "waiting") return;
      } catch {
        /* A transiently disconnected Host is retried. */
      }
      if (live) timer = setTimeout(read, 1200);
    };
    void read();
    return () => {
      live = false;
      clearTimeout(timer);
    };
    // `receipt` is read only as the fallback for the same id.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, sessionId, waiting]);

  const act = useCallback(
    async (action: BrowserTakeoverAction): Promise<BrowserTakeoverView | undefined> => {
      if (!sessionId || !id || !receipt || pending) return undefined;
      setPending(true);
      setError("");
      try {
        const latest = await window.codeshell.browserTakeover(sessionId, id, action);
        const next = latest ? receiptOnly(latest) : { ...receipt, state: "lost" as const };
        setCurrent({ id, view: next });
        return next;
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        return undefined;
      } finally {
        setPending(false);
      }
    },
    [id, pending, receipt, sessionId],
  );

  return { view, pending, error, act };
}
