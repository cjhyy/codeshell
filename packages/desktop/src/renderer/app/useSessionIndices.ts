import { useMemo, useSyncExternalStore } from "react";
import { workbenchDirectory } from "../workbenchDirectory";

export function useSessionIndices() {
  const sessionIndices = useSyncExternalStore(
    workbenchDirectory.subscribe,
    workbenchDirectory.snapshot,
    workbenchDirectory.snapshot,
  );
  const archivedPetSessionIds = useMemo(
    () =>
      new Set(
        Object.values(sessionIndices).flatMap((index) =>
          index.sessions.filter((row) => row.archived).map((row) => row.id),
        ),
      ),
    [sessionIndices],
  );
  return { sessionIndices, archivedPetSessionIds };
}
