import { MousePointer2 } from "lucide-react";
import type { BrowserPanelPointer } from "../../shared/browser-panel-pointer";
import React, { useEffect, useImperativeHandle, useRef, useState } from "react";
import type { WebviewElement } from "./types";

// Electron checks for the HTML attribute before Main receives will-attach-webview.
// React's boolean JSX type does not represent this presence-only custom attribute.
const popupAttribute: Record<string, string> = { allowpopups: "" };

/**
 * The <webview> with a FROZEN `src` — set once at mount, never re-driven by
 * React afterward. Critical: `src` is a controlled prop, but the guest page
 * navigates itself (redirects, SPA route changes, e.g. localhost:3000 → /chat).
 * Each such navigation fires did-navigate → the parent records it into
 * `active.url` (for the address bar). If `src` were bound to that live value,
 * React would re-set `src` on the next render → a SECOND navigation that aborts
 * the in-flight one (ERR_ABORTED -3, the error in the popout). By capturing the
 * initial url in a ref and rendering it as a constant, the guest owns its own
 * navigation after the first load; the address bar still updates via state, and
 * deliberate re-navigation (address bar / open-url) goes through loadURL().
 * Mounted fresh per tab (keyed by tab id upstream), so each tab loads its own
 * initial url exactly once.
 */
export const WebviewHost = React.forwardRef<
  WebviewElement,
  {
    initialUrl: string;
    partition?: string;
    /**
     * The guest's own partition when it differs from the session's profile
     * partition (a local page runs in the isolated preview partition). The
     * session bucket keeps its profile partition either way.
     */
    guestPartition?: string;
    bucket?: string;
    engineSessionId?: string | null;
    onDomReady?: () => void;
    /** Only the selected tab may become the tab the user is viewing. */
    active?: boolean;
  }
>(function WebviewHost(
  {
    initialUrl,
    partition = "persist:browser",
    guestPartition,
    bucket,
    engineSessionId,
    onDomReady,
    active = true,
  },
  ref,
) {
  const viewRef = useRef<WebviewElement | null>(null);
  useImperativeHandle(ref, () => viewRef.current as WebviewElement, []);
  const frozenSrc = useRef(initialUrl).current;
  // Freeze the partition too (like src): a webview's partition can't change
  // after attach, and it identifies the isolated storage/session the guest runs
  // in. Partitions isolate browser login profiles; project sessions may share
  // a profile while keeping separate tabs. The caller remounts on profile changes.
  const frozenPartition = useRef(partition).current;
  const frozenGuestPartition = useRef(guestPartition ?? partition).current;
  const ready = useRef(false);

  useEffect(() => {
    if (active && bucket && engineSessionId) {
      window.codeshell.registerBrowserSessionBucket({
        sessionId: engineSessionId,
        bucket,
        partition: frozenPartition,
      });
    }
    const view = viewRef.current;
    if (!view) return;
    const registerGuest = () => {
      if (!bucket) return;
      try {
        const guestId = view.getWebContentsId?.();
        if (typeof guestId !== "number" || !Number.isFinite(guestId)) return;
        window.codeshell.registerBrowserGuest({
          guestId,
          bucket,
          partition: frozenGuestPartition,
          engineSessionId,
          // A tab the user is not viewing is still one of the conversation's
          // tabs, so the agent can list it; it is never registered as the
          // viewed one.
          ...(active ? {} : { active: false }),
        });
      } catch {
        // Not attached/dom-ready yet. The event listener retries safely.
      }
    };
    const handleDomReady = () => {
      ready.current = true;
      if (active) onDomReady?.();
      registerGuest();
    };
    view.addEventListener("dom-ready", handleDomReady);
    // Switching back selects an already loaded guest. It emits no new
    // dom-ready event, so promote it explicitly after the real initial event.
    if (ready.current) handleDomReady();
    return () => {
      view.removeEventListener("dom-ready", handleDomReady);
    };
  }, [active, bucket, engineSessionId, frozenPartition, frozenGuestPartition, onDomReady]);

  const [pointer, setPointer] = useState<
    (Exclude<BrowserPanelPointer, { action: "hide" }> & { sequence: number }) | null
  >(null);
  useEffect(() => {
    const view = viewRef.current;
    setPointer(null);
    if (!active || !view || !window.codeshell.onBrowserPanelPointer) return;
    let timeout: ReturnType<typeof setTimeout>;
    let sequence = 0;
    const hide = () => {
      clearTimeout(timeout);
      setPointer(null);
    };
    const unsubscribe = window.codeshell.onBrowserPanelPointer((event) => {
      if (!ready.current || !view.isConnected) return;
      let guestId: number | undefined;
      try {
        guestId = view.getWebContentsId?.();
      } catch {
        return;
      }
      if (event.guestId !== guestId) return;
      if (event.action === "hide" || document.hidden) return hide();
      const bounds = view.getBoundingClientRect();
      if (event.x >= bounds.width || event.y >= bounds.height) return hide();
      clearTimeout(timeout);
      setPointer({ ...event, sequence: ++sequence });
      timeout = setTimeout(hide, 1300);
    });
    view.addEventListener("did-start-navigation", hide);
    document.addEventListener("visibilitychange", hide);
    return () => {
      clearTimeout(timeout);
      unsubscribe();
      view.removeEventListener("did-start-navigation", hide);
      document.removeEventListener("visibilitychange", hide);
    };
  }, [active]);

  return (
    <div className="relative h-full w-full overflow-hidden">
      <webview
        ref={viewRef as unknown as React.Ref<HTMLElement>}
        {...popupAttribute}
        src={frozenSrc}
        partition={frozenGuestPartition}
        style={{ width: "100%", height: "100%", display: "flex" }}
      />
      {active && pointer && (
        <div
          key={pointer.sequence}
          data-browser-pointer={pointer.action}
          aria-hidden="true"
          className="cs-browser-pointer pointer-events-none absolute z-10 size-0"
          style={{ left: pointer.x, top: pointer.y }}
        >
          {pointer.action === "click" && (
            <span className="absolute -left-2 -top-2 size-4 rounded-full border-2 border-white bg-black/25 shadow-sm motion-safe:animate-ping" />
          )}
          <MousePointer2
            className="absolute -left-[3px] -top-[3px] size-5 fill-black stroke-white drop-shadow"
            strokeWidth={1.6}
          />
        </div>
      )}
    </div>
  );
});
