/**
 * The window once kept its own approval history in localStorage. The Host's
 * approval log replaces it: the first time the approvals page opens in a
 * process, the raw entries go to the log (newest 1,000 at most), and the key
 * is removed only after the Host has accepted them. A failed import keeps the
 * key for the next launch; the Host ignores entries it already has.
 */
export const LEGACY_APPROVAL_HISTORY_KEY = "codeshell.approvalHistory.v1";
export const LEGACY_APPROVAL_IMPORT_LIMIT = 1000;

interface ImportDeps {
  storage: () => Pick<Storage, "getItem" | "removeItem"> | undefined;
  send: (entries: unknown[]) => Promise<unknown>;
  failed?: (error: unknown) => void;
}

/** One import per importer: concurrent and later calls share the first attempt. */
export function legacyApprovalImporter(deps: ImportDeps): () => Promise<void> {
  let attempt: Promise<void> | undefined;
  return () => (attempt ??= importOnce(deps));
}

async function importOnce({ storage, send, failed }: ImportDeps): Promise<void> {
  let store: Pick<Storage, "getItem" | "removeItem"> | undefined;
  let raw: string | null;
  try {
    store = storage();
    raw = store?.getItem(LEGACY_APPROVAL_HISTORY_KEY) ?? null;
  } catch {
    return;
  }
  if (!store || raw === null) return;
  let entries: unknown;
  try {
    entries = JSON.parse(raw);
  } catch {
    // What this version cannot read stays exactly as it is.
    return;
  }
  if (!Array.isArray(entries)) return;
  try {
    if (entries.length) await send(entries.slice(-LEGACY_APPROVAL_IMPORT_LIMIT));
    // Remove only what was sent: a history written meanwhile waits for the next launch.
    if (store.getItem(LEGACY_APPROVAL_HISTORY_KEY) === raw)
      store.removeItem(LEGACY_APPROVAL_HISTORY_KEY);
  } catch (error) {
    try {
      failed?.(error);
    } catch {
      // Reporting cannot change what the import did.
    }
  }
}

/** This window's import: the first approvals page of each renderer process runs it. */
export const importLegacyApprovalHistoryOnce = legacyApprovalImporter({
  storage: () => globalThis.localStorage,
  send: (entries) => window.codeshell.approvalLog.importLegacy(entries),
  failed: (error) =>
    window.codeshell?.log?.("approval_history.import_failed", {
      error: error instanceof Error ? error.message : String(error),
    }),
});
