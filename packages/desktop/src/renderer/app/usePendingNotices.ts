import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  PendingBrowserTakeover,
  PendingPanelConfirmation,
} from "../../shared/pending-notices";

export interface PendingNotices {
  takeovers: PendingBrowserTakeover[];
  panelConfirmations: PendingPanelConfirmation[];
  /** One identity per request, distinct from approval identities. */
  keys: string[];
  /** Ask Main to bring this window forward and open that confirmation's own dialog. */
  revealPanelConfirmation(id: string): void;
}

const NO_TAKEOVERS: PendingBrowserTakeover[] = [];
const NO_PANELS: PendingPanelConfirmation[] = [];

export function takeoverKey(takeover: PendingBrowserTakeover): string {
  return JSON.stringify(["browser-takeover", takeover.sessionId, takeover.id]);
}

export function panelConfirmationKey(confirmation: PendingPanelConfirmation): string {
  return JSON.stringify(["panel-confirmation", confirmation.id]);
}

function sameRows<T extends object>(a: T[], b: T[]): boolean {
  return (
    a.length === b.length &&
    a.every((row, index) => JSON.stringify(row) === JSON.stringify(b[index]))
  );
}

/**
 * Requests Main holds for this window that are handled where they live. Main
 * is asked again whenever it says something changed and whenever the window
 * regains focus (another window may have taken a session meanwhile). A read
 * that fails leaves nothing listed rather than a stale entry.
 */
export function usePendingNotices(): PendingNotices {
  const [takeovers, setTakeovers] = useState<PendingBrowserTakeover[]>(NO_TAKEOVERS);
  const [panelConfirmations, setPanelConfirmations] =
    useState<PendingPanelConfirmation[]>(NO_PANELS);
  useEffect(() => {
    const api = window.codeshell?.pendingNotices;
    if (!api) return;
    let alive = true;
    let generation = 0;
    const read = () => {
      const current = ++generation;
      const latest = () => alive && current === generation;
      void api.browserTakeovers().then(
        (rows) => {
          if (latest()) setTakeovers((previous) => (sameRows(previous, rows) ? previous : rows));
        },
        () => {
          if (latest()) setTakeovers(NO_TAKEOVERS);
        },
      );
      void api.panelConfirmations().then(
        (rows) => {
          if (latest())
            setPanelConfirmations((previous) => (sameRows(previous, rows) ? previous : rows));
        },
        () => {
          if (latest()) setPanelConfirmations(NO_PANELS);
        },
      );
    };
    read();
    const unsubscribe = api.onChanged(read);
    window.addEventListener("focus", read);
    return () => {
      alive = false;
      unsubscribe();
      window.removeEventListener("focus", read);
    };
  }, []);
  const keys = useMemo(
    () => [...takeovers.map(takeoverKey), ...panelConfirmations.map(panelConfirmationKey)],
    [takeovers, panelConfirmations],
  );
  const revealPanelConfirmation = useCallback((id: string) => {
    void window.codeshell?.pendingNotices?.revealPanelConfirmation(id).catch(() => false);
  }, []);
  return { takeovers, panelConfirmations, keys, revealPanelConfirmation };
}
