import { loadPanelState } from "../transcripts";
import {
  mergeLegacyTerminalTabs,
  parseTerminalTabsState,
  terminalHistoryKey,
  terminalPtyBase,
} from "./terminalTabsState";

export function ptyId(bucket: string, terminalId: string): string {
  return `${terminalPtyBase(bucket, terminalId)}@${window.codeshell.windowToken}`;
}

/**
 * Close shells the user chose to close. Probe first so cancelling the
 * confirmation leaves every shell running; then kill and forget saved text.
 */
export async function closeTerminals(
  bucket: string,
  terminalIds: readonly string[],
  confirmBusy: (programs: string[]) => Promise<boolean>,
): Promise<boolean> {
  // A failed probe counts as idle, and kill errors are swallowed: the tab goes
  // away even if the Host was briefly unreachable (acceptable for v1).
  const probes = await Promise.all(
    terminalIds.map((id) =>
      window.codeshell
        .ptyKill(ptyId(bucket, id), { probe: true })
        .catch(() => ({ busy: null as string | null })),
    ),
  );
  const busy = probes.flatMap((p) => (p.busy ? [p.busy] : []));
  if (busy.length > 0 && !(await confirmBusy(busy))) return false;
  await Promise.all(
    terminalIds.map((id) =>
      window.codeshell
        .ptyKill(ptyId(bucket, id), { historyKey: terminalHistoryKey(bucket, id) })
        .catch(() => undefined),
    ),
  );
  return true;
}

/** A deleted session or discarded draft: end its shells and delete their text. Call before clearPanelState. */
export async function forgetSessionTerminals(bucket: string): Promise<void> {
  const snap = loadPanelState(bucket);
  const { tabs } = mergeLegacyTerminalTabs(snap.tabs, snap.activeId);
  const ids = tabs.flatMap((t) =>
    t.kind === "terminal"
      ? // A tab that never reported its shells still owns the one keyed by its id.
        (parseTerminalTabsState(t.restore)?.terminals.map((e) => e.id) ?? [t.id])
      : [],
  );
  await Promise.all(
    ids.map((id) =>
      window.codeshell
        .ptyKill(ptyId(bucket, id), { historyKey: terminalHistoryKey(bucket, id) })
        .catch(() => undefined),
    ),
  );
}
