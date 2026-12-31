import { useRef, useState } from "react";
import type { QueuedItem } from "../queuedInput";

export interface RecoveryHeldInput extends QueuedItem {
  /** Sent before a recovery, its arrival unconfirmed: resent only by hand. */
  manualReviewOnly?: "unconfirmed";
}
type RecoveryHeldState = Record<string, RecoveryHeldInput[]>;

export function useHeldRecoveryInputs() {
  const [heldRecoveryInputs, setHeldRecoveryInputs] = useState<RecoveryHeldState>({});
  const heldRecoveryInputsRef = useRef<RecoveryHeldState>({});
  const holdInputs = (bucket: string, inputs: RecoveryHeldInput[]) => {
    const previous = heldRecoveryInputsRef.current;
    const held = previous[bucket] ?? [];
    const ids = new Set(held.map((item) => item.clientMessageId));
    const fresh = inputs.filter((item) => {
      if (ids.has(item.clientMessageId)) return false;
      ids.add(item.clientMessageId);
      return true;
    });
    if (!fresh.length) return;
    heldRecoveryInputsRef.current = { ...previous, [bucket]: [...held, ...fresh] };
    setHeldRecoveryInputs(heldRecoveryInputsRef.current);
  };

  function takeReady(bucket: string) {
    const all = heldRecoveryInputsRef.current[bucket] ?? [];
    const held = all.filter((item) => !item.manualReviewOnly);
    if (!held.length) return held;
    heldRecoveryInputsRef.current = {
      ...heldRecoveryInputsRef.current,
      [bucket]: all.filter((item) => item.manualReviewOnly),
    };
    setHeldRecoveryInputs(heldRecoveryInputsRef.current);
    return held;
  }

  function confirmed(bucket: string, ids: ReadonlySet<string>) {
    const previous = heldRecoveryInputsRef.current;
    const held = previous[bucket];
    if (!held?.length) return;
    const remaining = held.filter(
      (item) => !item.manualReviewOnly || !ids.has(item.clientMessageId),
    );
    if (remaining.length === held.length) return;
    heldRecoveryInputsRef.current = { ...previous, [bucket]: remaining };
    setHeldRecoveryInputs(heldRecoveryInputsRef.current);
  }

  return { heldRecoveryInputs, holdInputs, takeReady, confirmed };
}
