import type { WebContents } from "electron";
import { panelPointerPoint, type BrowserPanelPointer } from "../../shared/browser-panel-pointer.js";
import type { ComputerActivityBus } from "../computer-use/computer-activity-bus.js";
import { guestRecordForId } from "./active-guest.js";
import { browserPanelInputActive, publishBrowserPanelPointer } from "./input-control.js";

export function canShowPanelPointer(guest: WebContents): boolean {
  return browserPanelInputActive() && !guest.isDestroyed() && !!guestRecordForId(guest.id);
}

/** Puppeteer mouse input is in main-frame CSS pixels, including clicks inside child frames. */
export function showPanelPointer(
  guest: WebContents,
  action: "move" | "click" | "type",
  x: number,
  y: number,
): void {
  if (!canShowPanelPointer(guest)) return;
  try {
    const parent = guest.hostWebContents;
    if (!parent || parent.isDestroyed()) return;
    const point = panelPointerPoint(x, y, guest.getZoomFactor(), parent.getZoomFactor());
    if (point) publishBrowserPanelPointer({ guestId: guest.id, action, ...point });
  } catch {
    /* A detaching guest has no pointer to present. */
  }
}

/** Route to the verified guest's embedder. Immediate hide signals target only recent recipients. */
export function installPanelPointerPresentation(bus: ComputerActivityBus): () => void {
  const recent = new Map<number, { sessionId?: string; timer: ReturnType<typeof setTimeout> }>();
  const send = (pointer: BrowserPanelPointer) => {
    const parent = guestRecordForId(pointer.guestId)?.guest.hostWebContents;
    if (parent && !parent.isDestroyed()) parent.send("browser:panelPointer", pointer);
  };
  const hide = (sessionId?: string) => {
    for (const [id, item] of recent) {
      if (sessionId && item.sessionId !== sessionId) continue;
      clearTimeout(item.timer);
      recent.delete(id);
      send({ guestId: id, action: "hide" });
    }
  };
  const unsubscribe = bus.observePanelPointer((pointer, sessionId) => {
    if (!pointer) return hide(sessionId);
    send(pointer);
    clearTimeout(recent.get(pointer.guestId)?.timer);
    const timer = setTimeout(() => recent.delete(pointer.guestId), 2_000);
    recent.set(pointer.guestId, { sessionId, timer });
  });
  return () => {
    unsubscribe();
    hide();
  };
}
