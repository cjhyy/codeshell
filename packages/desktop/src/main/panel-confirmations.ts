import { randomUUID } from "node:crypto";
import type { IpcMain, WebContents } from "electron";
import {
  PANEL_CONFIRMATIONS_CHANGED,
  type PanelConfirmationKind,
  type PendingPanelConfirmation,
} from "../shared/pending-notices.js";

/** The owner window as this registry uses it; an Electron BrowserWindow in the app. */
export interface PanelConfirmationWindow {
  isDestroyed(): boolean;
  isFocused(): boolean;
  isVisible(): boolean;
  isMinimized(): boolean;
  show(): void;
  restore(): void;
  focus(): void;
  once(event: "closed", listener: () => void): unknown;
  removeListener(event: "closed", listener: () => void): unknown;
  webContents: { id: number; isDestroyed(): boolean; send(channel: string): void };
}

export interface PanelConfirmationRequest {
  ownerWindowId: number;
  guestId: number;
  kind: PanelConfirmationKind;
  appTitle: string;
  sessionId?: string;
}

interface Entry {
  id: string;
  request: PanelConfirmationRequest;
  window: PanelConfirmationWindow;
  presented: boolean;
  controller: AbortController;
  present(signal: AbortSignal): Promise<boolean>;
  resolve(approved: boolean): void;
  onClosed(): void;
}

const MAX_WAITING_PER_WINDOW = 16;

/**
 * Panel confirmations that only Main's own dialog decides. Each has a unique
 * id bound to its owner window and settles once: approved only by that
 * dialog, and cancelled by its Cancel, by closing the window, by the Panel
 * closing or losing its scope, or by anything else that retires it.
 *
 * The dialog is a window-modal sheet. It opens at once when the owner window
 * is in front; otherwise the request waits, listed in that window, until the
 * person opens it, so a background task cannot lock a window they are not
 * looking at. Only one dialog is open per window at a time.
 */
export class PanelConfirmations {
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly deps: { windowFromId(id: number): PanelConfirmationWindow | null },
  ) {}

  ask(
    request: PanelConfirmationRequest,
    present: (signal: AbortSignal) => Promise<boolean>,
  ): Promise<boolean> {
    const window = this.deps.windowFromId(request.ownerWindowId);
    if (!window || window.isDestroyed()) throw new Error("owner window is unavailable");
    if (this.forWindow(window).length >= MAX_WAITING_PER_WINDOW)
      throw new Error("Too many Panel confirmations are waiting in this window");
    return new Promise<boolean>((resolve) => {
      const entry: Entry = {
        id: randomUUID(),
        request,
        window,
        presented: false,
        controller: new AbortController(),
        present,
        resolve,
        onClosed: () => this.cancel(entry),
      };
      this.entries.set(entry.id, entry);
      window.once("closed", entry.onClosed);
      if (this.inFront(window) && !this.presenting(window)) this.present(entry);
      else this.changed(window);
    });
  }

  /** What the owner window may list; other windows get nothing. */
  list(senderWebContentsId: number): PendingPanelConfirmation[] {
    return [...this.entries.values()]
      .filter((entry) => this.ownedBy(entry, senderWebContentsId))
      .map(({ id, request, presented }) => ({
        id,
        kind: request.kind,
        appTitle: request.appTitle,
        ...(request.sessionId ? { sessionId: request.sessionId } : {}),
        presented,
      }));
  }

  /** From its owner window only: bring the window forward and open the dialog. */
  reveal(id: string, senderWebContentsId: number): boolean {
    const entry = this.entries.get(id);
    if (!entry || !this.ownedBy(entry, senderWebContentsId)) return false;
    const { window } = entry;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    if (!entry.presented && !this.presenting(window)) this.present(entry);
    return true;
  }

  /**
   * The Panel closed, was revoked or changed scope: all its confirmations are
   * cancelled together, so none of them is opened as the next in line while
   * the others are being retired. Another Panel's waiting one then opens.
   */
  cancelGuest(guestId: number): void {
    this.cancelAll([...this.entries.values()].filter((entry) => entry.request.guestId === guestId));
  }

  private cancel(entry: Entry): void {
    this.cancelAll([entry]);
  }

  private cancelAll(retired: Entry[]): void {
    for (const entry of retired) entry.controller.abort();
    // Settle now: a dialog that ignores the signal can no longer approve it.
    for (const entry of retired) this.settle(entry, false);
    for (const window of new Set(retired.map((entry) => entry.window)))
      this.advance(
        window,
        retired.some((entry) => entry.window === window && entry.presented),
      );
  }

  private present(entry: Entry): void {
    entry.presented = true;
    this.changed(entry.window);
    let shown: Promise<boolean>;
    try {
      shown = entry.present(entry.controller.signal);
    } catch {
      shown = Promise.resolve(false);
    }
    shown.then(
      (approved) => this.finish(entry, approved && !entry.controller.signal.aborted),
      () => this.finish(entry, false),
    );
  }

  private finish(entry: Entry, approved: boolean): void {
    if (this.settle(entry, approved)) this.advance(entry.window, entry.presented);
  }

  /** Remove and resolve once; false if it was already settled. */
  private settle(entry: Entry, approved: boolean): boolean {
    if (this.entries.get(entry.id) !== entry) return false;
    this.entries.delete(entry.id);
    entry.window.removeListener("closed", entry.onClosed);
    entry.resolve(approved);
    return true;
  }

  /** After a settlement: open the next one if the person is at this window, else tell it. */
  private advance(window: PanelConfirmationWindow, dialogClosed: boolean): void {
    if (window.isDestroyed()) return;
    const next = this.forWindow(window).find((other) => !other.presented);
    if (dialogClosed && next && this.inFront(window) && !this.presenting(window))
      this.present(next);
    else this.changed(window);
  }

  private forWindow(window: PanelConfirmationWindow): Entry[] {
    return [...this.entries.values()].filter((entry) => entry.window === window);
  }

  private presenting(window: PanelConfirmationWindow): boolean {
    return this.forWindow(window).some((entry) => entry.presented);
  }

  private inFront(window: PanelConfirmationWindow): boolean {
    return window.isVisible() && !window.isMinimized() && window.isFocused();
  }

  private ownedBy(entry: Entry, senderWebContentsId: number): boolean {
    const { window } = entry;
    return (
      !window.isDestroyed() &&
      !window.webContents.isDestroyed() &&
      window.webContents.id === senderWebContentsId
    );
  }

  private changed(window: PanelConfirmationWindow): void {
    if (window.isDestroyed() || window.webContents.isDestroyed()) return;
    window.webContents.send(PANEL_CONFIRMATIONS_CHANGED);
  }
}

/** Two owner-window reads: the list, and opening one confirmation's own dialog. */
export function registerPanelConfirmationIpc(
  ipcMain: Pick<IpcMain, "handle">,
  confirmations: PanelConfirmations,
  isTrustedHost: (sender: WebContents) => boolean,
): void {
  ipcMain.handle("panel-confirmations:list", (event) =>
    isTrustedHost(event.sender) ? confirmations.list(event.sender.id) : [],
  );
  ipcMain.handle("panel-confirmations:reveal", (event, id: unknown) =>
    isTrustedHost(event.sender) && typeof id === "string" && id.length <= 64
      ? confirmations.reveal(id, event.sender.id)
      : false,
  );
}
