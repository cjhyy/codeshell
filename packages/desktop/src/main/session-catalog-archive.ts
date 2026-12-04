import { readSessionListStateSync } from "@cjhyy/code-shell-host/session-files";

/** Only a readable state belonging to this Session can replace a sidebar marker. */
export function readCatalogArchive(root: string, id: string): boolean | undefined {
  try {
    const state = JSON.parse(readSessionListStateSync(root, id, 4 * 1024 * 1024));
    if (!state || typeof state !== "object" || Array.isArray(state)) return undefined;
    if (state.sessionId === undefined ? typeof state.cwd !== "string" : state.sessionId !== id)
      return undefined;
    if (state.archivedAt == null) return false;
    return Number.isSafeInteger(state.archivedAt) && state.archivedAt >= 0 ? true : undefined;
  } catch {
    return undefined;
  }
}
