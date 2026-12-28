import { useCallback, useEffect, useReducer } from "react";

// The launcher and Extensions can remain mounted together. Only invalidate
// other controls for the same preference. Each reader asks Main for the
// current package and revision, including after an older read was in flight.
const readers = new Map<string, Set<() => void>>();

export function useConsolePreferenceSync(projectPath: string, appId?: string) {
  const key = JSON.stringify([projectPath, appId ?? null]);
  const [epoch, refresh] = useReducer((value: number) => value + 1, 0);
  useEffect(() => {
    const group = readers.get(key) ?? new Set<() => void>();
    group.add(refresh);
    readers.set(key, group);
    return () => {
      group.delete(refresh);
      if (!group.size) readers.delete(key);
    };
  }, [key]);
  const notifySaved = useCallback(() => {
    for (const read of readers.get(key) ?? []) {
      if (read !== refresh) read();
    }
  }, [key]);
  return { epoch, notifySaved };
}
