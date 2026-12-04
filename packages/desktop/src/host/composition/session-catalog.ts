import { diskIdForCatalogRow } from "../../shared/session-catalog.js";
import type { StateStorage } from "@cjhyy/code-shell-core/internal/storage";
import type { SessionCatalogSnapshot } from "../../shared/session-catalog.js";
import type { BusinessMethods } from "./business-calls.js";

/** The storage writer alone reads Session files and updates matching sidebar rows. */
export async function reconcileCatalogArchives(
  storage: Promise<StateStorage>,
  ids: string[],
  changed: (snapshot: SessionCatalogSnapshot) => void,
) {
  const db = await storage;
  const result = await db.request<{ snapshot?: SessionCatalogSnapshot }>(
    "catalog/reconcileArchives",
    ids,
  );
  if (!result) throw Error("Session catalog storage unavailable");
  if (result.snapshot) changed(result.snapshot);
}

export function catalogOperations(
  storage: Promise<StateStorage>,
  changed: (snapshot: SessionCatalogSnapshot) => void,
) {
  let recoveryStarted = false;
  let recovering = false;
  const pending = new Set<string>();
  async function drain() {
    recovering = true;
    try {
      while (pending.size) {
        const ids: string[] = [];
        for (const id of pending) {
          pending.delete(id);
          ids.push(id);
          if (ids.length === 64) break;
        }
        await reconcileCatalogArchives(storage, ids, changed);
      }
    } catch (error) {
      recoveryStarted = false;
      console.error("Session archive recovery failed", error);
    } finally {
      recovering = false;
    }
  }
  function scheduleRecovery(snapshot: SessionCatalogSnapshot) {
    recoveryStarted = true;
    for (const index of Object.values(snapshot.indices))
      for (const row of index.sessions) {
        const id = diskIdForCatalogRow(row);
        if (id) pending.add(id);
      }
    if (!recovering) void drain();
  }
  async function call(command: string, input?: unknown, permit?: Int32Array) {
    const db = await storage;
    const result = await db.request<{ snapshot: SessionCatalogSnapshot; changed: boolean }>(
      command,
      { input, permit },
    );
    if (!result) throw new Error("Session catalog storage unavailable");
    if (result.changed) changed(result.snapshot);
    if (
      (command === "catalog/importLegacy" && (result.changed || !recoveryStarted)) ||
      (command === "catalog/load" && !recoveryStarted)
    )
      scheduleRecovery(result.snapshot);
    return result.snapshot;
  }
  return {
    "catalog/load": () => call("catalog/load"),
    "catalog/apply": (input, grant) => call("catalog/apply", input, grant.permit),
    "catalog/importLegacy": (input, grant) => call("catalog/importLegacy", input, grant.permit),
  } satisfies Pick<BusinessMethods, "catalog/load" | "catalog/apply" | "catalog/importLegacy">;
}
