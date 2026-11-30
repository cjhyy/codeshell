import { useCallback, useEffect, useRef, useState } from "react";

/** Developer mode as Main persists it; `null` until the first read returns. */
export function useDeveloperMode(): {
  enabled: boolean | null;
  setEnabled: (enabled: boolean) => Promise<boolean>;
} {
  const [enabled, setState] = useState<boolean | null>(null);
  useEffect(() => {
    const api = window.codeshell?.perfDebug;
    if (!api) return;
    let active = true;
    void api
      .request({ op: "state" })
      .then((state) => active && setState(state.enabled))
      .catch(() => active && setState(false));
    const off = api.onChanged((state) => setState(state.enabled));
    return () => {
      active = false;
      off();
    };
  }, []);
  const setEnabled = useCallback(async (next: boolean) => {
    const state = await window.codeshell.perfDebug.request({ op: "setEnabled", enabled: next });
    setState(state.enabled);
    return state.enabled;
  }, []);
  return { enabled, setEnabled };
}

/** Calls `onTrigger` after `count` clicks, each within `windowMs` of the previous one. */
export function useMultiClick(onTrigger: () => void, count = 3, windowMs = 500): () => void {
  const clicks = useRef<number[]>([]);
  const trigger = useRef(onTrigger);
  trigger.current = onTrigger;
  return useCallback(() => {
    const now = Date.now();
    const last = clicks.current.at(-1);
    clicks.current =
      last !== undefined && now - last <= windowMs ? [...clicks.current, now] : [now];
    if (clicks.current.length >= count) {
      clicks.current = [];
      trigger.current();
    }
  }, [count, windowMs]);
}
