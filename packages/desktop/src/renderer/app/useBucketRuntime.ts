import { useCallback, useEffect, useRef } from "react";
import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import type { TranscriptsMap } from "../transcriptsReducer";

/**
 * Per-conversation run bookkeeping that is not history: which conversations
 * are busy (and since when), and the last stream sequence each quick-chat
 * transcript applied.
 */
export function useBucketRuntime({
  transcripts,
  busySinceRef,
  setBusyKeys,
}: {
  /** Quick-chat transcripts; the main chat reads its history from the Session client. */
  transcripts: TranscriptsMap;
  busySinceRef: MutableRefObject<Map<string, number>>;
  setBusyKeys: Dispatch<SetStateAction<Set<string>>>;
}) {
  const appliedSeqRef = useRef<Map<string, number>>(new Map());
  useEffect(() => {
    for (const [bucket, state] of Object.entries(transcripts))
      appliedSeqRef.current.set(bucket, state.snapshotSeq);
  }, [transcripts]);
  const setBusyForKey = useCallback(
    (key: string, val: boolean): void => {
      if (val) {
        if (!busySinceRef.current.has(key)) busySinceRef.current.set(key, Date.now());
      } else {
        busySinceRef.current.delete(key);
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
  return { appliedSeqRef, setBusyForKey };
}
