import React from "react";

/** A refused frame loads at most this long before or after the browser's report. */
const SETTLE_MS = 500;

/**
 * This page's frame policy keeps its frames on their own host. The browser reports
 * a refused address on the page without naming the frame, and the page can hold two:
 * a retained Panel and a previewed .html file.
 *
 * Chromium and Safari load the refused frame once more around the report, so a frame
 * that did is the one. Firefox leaves the frame as it was and nothing loads; then
 * only a frame in view speaks up, since a hidden one has lost nothing.
 */
export function useRefusedAddress(
  frame: React.RefObject<HTMLIFrameElement | null>,
  inView: boolean,
  onRefused: () => void,
): void {
  const latest = React.useRef({ inView, onRefused });
  latest.current = { inView, onRefused };
  React.useEffect(() => {
    let opened: EventTarget | null = null;
    let ownLoad = -Infinity;
    let otherLoad = -Infinity;
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const loaded = (event: Event) => {
      const target = event.target as Element;
      if (target !== frame.current) {
        if (target.tagName === "IFRAME") otherLoad = Date.now();
      } else if (target === opened) ownLoad = Date.now();
      // The first load is the page this frame was opened with.
      else opened = target;
    };
    const refused = (event: SecurityPolicyViolationEvent) => {
      if (event.effectiveDirective !== "frame-src") return;
      const earliest = Date.now() - SETTLE_MS;
      const timer = setTimeout(() => {
        timers.delete(timer);
        if (ownLoad >= earliest || (otherLoad < earliest && latest.current.inView))
          latest.current.onRefused();
      }, SETTLE_MS);
      timers.add(timer);
    };
    // `load` does not bubble, but the page sees it on the way down.
    document.addEventListener("load", loaded, true);
    document.addEventListener("securitypolicyviolation", refused);
    return () => {
      document.removeEventListener("load", loaded, true);
      document.removeEventListener("securitypolicyviolation", refused);
      for (const timer of timers) clearTimeout(timer);
    };
  }, [frame]);
}
