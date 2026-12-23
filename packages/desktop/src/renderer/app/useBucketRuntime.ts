import { useCallback } from "react";
import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import { endAcceptedTurn } from "./acceptedTurns";

/**
 * Per-conversation run bookkeeping that is not history: which conversations
 * are busy, and since when.
 */
export function useBucketRuntime({
  busySinceRef,
  setBusyKeys,
}: {
  busySinceRef: MutableRefObject<Map<string, number>>;
  setBusyKeys: Dispatch<SetStateAction<Set<string>>>;
}) {
  const setBusyForKey = useCallback(
    (key: string, val: boolean): void => {
      if (val) {
        if (!busySinceRef.current.has(key)) busySinceRef.current.set(key, Date.now());
      } else {
        busySinceRef.current.delete(key);
        endAcceptedTurn(key);
      }
      setBusyKeys((prev) => {
        const had = prev.has(key);
        if (val === had) return prev;
        const next = new Set(prev);
        if (val) next.add(key);
        else next.delete(key);
        return next;
      });
    },
    [busySinceRef, setBusyKeys],
  );
  return { setBusyForKey };
}
