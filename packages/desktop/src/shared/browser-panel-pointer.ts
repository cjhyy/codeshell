/** Presentation in the embedding renderer only. Coordinates are local to the webview in host CSS pixels. */
export type BrowserPanelPointer =
  | { guestId: number; action: "hide" }
  | { guestId: number; action: "move" | "click" | "type"; x: number; y: number };

export function panelPointerPoint(x: number, y: number, guestZoom: number, hostZoom: number) {
  if (
    ![x, y, guestZoom, hostZoom].every(Number.isFinite) ||
    x < 0 ||
    y < 0 ||
    guestZoom <= 0 ||
    hostZoom <= 0
  )
    return;
  return { x: (x * guestZoom) / hostZoom, y: (y * guestZoom) / hostZoom };
}
