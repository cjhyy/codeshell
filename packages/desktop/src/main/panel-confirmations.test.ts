import { describe, expect, test } from "bun:test";
import {
  PanelConfirmations,
  registerPanelConfirmationIpc,
  type PanelConfirmationRequest,
} from "./panel-confirmations.js";

function fakeWindow(id: number, focused = true) {
  const closed = new Set<() => void>();
  const state = {
    destroyed: false,
    focused,
    visible: true,
    minimized: false,
    calls: [] as string[],
  };
  const sent: string[] = [];
  const window = {
    state,
    sent,
    isDestroyed: () => state.destroyed,
    isFocused: () => state.focused,
    isVisible: () => state.visible,
    isMinimized: () => state.minimized,
    show: () => void state.calls.push("show"),
    restore: () => {
      state.calls.push("restore");
      state.minimized = false;
    },
    focus: () => {
      state.calls.push("focus");
      state.focused = true;
    },
    once: (_event: "closed", listener: () => void) => closed.add(listener),
    removeListener: (_event: "closed", listener: () => void) => closed.delete(listener),
    close() {
      state.destroyed = true;
      for (const listener of [...closed]) listener();
    },
    listeners: () => closed.size,
    webContents: {
      id,
      isDestroyed: () => state.destroyed,
      send: (channel: string) => void sent.push(channel),
    },
  };
  return window;
}

/** A native dialog the test answers; it closes as cancelled when its signal aborts. */
function dialogs() {
  const open: Array<{ answer(approved: boolean): void; signal: AbortSignal; label: string }> = [];
  const show = (label: string) => (signal: AbortSignal) =>
    new Promise<boolean>((resolve) => {
      const dialog = { answer: resolve, signal, label };
      open.push(dialog);
      signal.addEventListener("abort", () => resolve(false));
    });
  return { open, show };
}

function fixture() {
  const windows = new Map([
    [1, fakeWindow(101)],
    [2, fakeWindow(102, false)],
  ]);
  const confirmations = new PanelConfirmations({
    windowFromId: (id) => windows.get(id) ?? null,
  });
  const request = (patch: Partial<PanelConfirmationRequest> = {}): PanelConfirmationRequest => ({
    ownerWindowId: 1,
    guestId: 7,
    kind: "saved-login",
    appTitle: "Mimi Download",
    sessionId: "engine-1",
    ...patch,
  });
  return { windows, confirmations, request, ...dialogs() };
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("Panel confirmations", () => {
  test("in front, the native dialog opens at once; its answer settles once and the entry leaves", async () => {
    const f = fixture();
    const asked = f.confirmations.ask(f.request(), f.show("first"));
    expect(f.open.map((dialog) => dialog.label)).toEqual(["first"]);
    const [row] = f.confirmations.list(101);
    expect(row).toEqual({
      id: row!.id,
      kind: "saved-login",
      appTitle: "Mimi Download",
      sessionId: "engine-1",
      presented: true,
    });
    expect(row!.id).toMatch(/^[0-9a-f-]{36}$/);
    f.open[0]!.answer(true);
    expect(await asked).toBe(true);
    expect(f.confirmations.list(101)).toEqual([]);
    f.open[0]!.answer(false);
    await settled();
    expect(f.windows.get(1)!.sent.length).toBeGreaterThanOrEqual(2);
    expect(new Set(f.windows.get(1)!.sent)).toEqual(new Set(["panel-confirmations:changed"]));
    expect(f.windows.get(1)!.listeners()).toBe(0);
  });

  test("Cancel in the dialog denies, and the entry leaves", async () => {
    const f = fixture();
    const asked = f.confirmations.ask(f.request(), f.show("first"));
    f.open[0]!.answer(false);
    expect(await asked).toBe(false);
    expect(f.confirmations.list(101)).toEqual([]);
  });

  test("a window not in front is not locked: the request waits, listed, until its window opens it", async () => {
    const f = fixture();
    const asked = f.confirmations.ask(f.request({ ownerWindowId: 2 }), f.show("background"));
    expect(f.open).toEqual([]);
    expect(f.confirmations.list(102)).toEqual([expect.objectContaining({ presented: false })]);
    expect(f.windows.get(2)!.sent).toEqual(["panel-confirmations:changed"]);
    const [{ id }] = f.confirmations.list(102) as [{ id: string }];
    // Another window can neither see nor open it.
    expect(f.confirmations.list(101)).toEqual([]);
    expect(f.confirmations.reveal(id, 101)).toBe(false);
    expect(f.open).toEqual([]);
    f.windows.get(2)!.state.minimized = true;
    expect(f.confirmations.reveal(id, 102)).toBe(true);
    expect(f.windows.get(2)!.state.calls).toEqual(["restore", "show", "focus"]);
    expect(f.open.map((dialog) => dialog.label)).toEqual(["background"]);
    expect(f.confirmations.list(102)).toEqual([expect.objectContaining({ presented: true })]);
    // Opening it again does not open a second dialog.
    expect(f.confirmations.reveal(id, 102)).toBe(true);
    expect(f.open).toHaveLength(1);
    f.open[0]!.answer(true);
    expect(await asked).toBe(true);
    expect(f.confirmations.reveal(id, 102)).toBe(false);
  });

  test("one dialog per window; the next opens after the first settles while the person is there", async () => {
    const f = fixture();
    const first = f.confirmations.ask(f.request(), f.show("first"));
    const second = f.confirmations.ask(f.request({ kind: "open-link" }), f.show("second"));
    expect(f.open.map((dialog) => dialog.label)).toEqual(["first"]);
    const ids = f.confirmations.list(101).map((row) => row.id);
    expect(new Set(ids).size).toBe(2);
    f.open[0]!.answer(false);
    expect(await first).toBe(false);
    expect(f.open.map((dialog) => dialog.label)).toEqual(["first", "second"]);
    f.open[1]!.answer(true);
    expect(await second).toBe(true);
  });

  test("the next one waits when the person has left the window", async () => {
    const f = fixture();
    const first = f.confirmations.ask(f.request(), f.show("first"));
    void f.confirmations.ask(f.request(), f.show("second"));
    f.windows.get(1)!.state.focused = false;
    f.open[0]!.answer(true);
    await first;
    expect(f.open).toHaveLength(1);
    expect(f.confirmations.list(101)).toEqual([expect.objectContaining({ presented: false })]);
  });

  test("closing the window cancels its confirmations, open or waiting", async () => {
    const f = fixture();
    const shown = f.confirmations.ask(f.request(), f.show("shown"));
    const waiting = f.confirmations.ask(f.request(), f.show("waiting"));
    f.windows.get(1)!.close();
    expect(await shown).toBe(false);
    expect(await waiting).toBe(false);
    expect(f.open[0]!.signal.aborted).toBe(true);
    expect(f.open).toHaveLength(1);
  });

  test("a closed or revoked Panel cancels only its own; a late Use cannot approve it", async () => {
    const f = fixture();
    const mine = f.confirmations.ask(f.request({ guestId: 7 }), f.show("mine"));
    const other = f.confirmations.ask(f.request({ guestId: 8 }), f.show("other"));
    f.confirmations.cancelGuest(7);
    expect(await mine).toBe(false);
    expect(f.open[0]!.signal.aborted).toBe(true);
    f.open[0]!.answer(true);
    await settled();
    expect(f.confirmations.list(101)).toHaveLength(1);
    // The other Panel's confirmation now gets its dialog.
    expect(f.open.map((dialog) => dialog.label)).toEqual(["mine", "other"]);
    f.open[1]!.answer(true);
    expect(await other).toBe(true);
  });

  test("revoking a Panel with several waiting never opens one of its own; another Panel's still opens", async () => {
    const f = fixture();
    const first = f.confirmations.ask(f.request({ guestId: 7 }), f.show("mine-1"));
    const second = f.confirmations.ask(f.request({ guestId: 7 }), f.show("mine-2"));
    const third = f.confirmations.ask(f.request({ guestId: 7 }), f.show("mine-3"));
    const other = f.confirmations.ask(f.request({ guestId: 8 }), f.show("other"));
    f.confirmations.cancelGuest(7);
    expect(await first).toBe(false);
    expect(await second).toBe(false);
    expect(await third).toBe(false);
    // No dialog of the revoked Panel opened after the first; the other Panel's did.
    expect(f.open.map((dialog) => dialog.label)).toEqual(["mine-1", "other"]);
    expect(f.confirmations.list(101).map((row) => row.presented)).toEqual([true]);
    f.open[1]!.answer(true);
    expect(await other).toBe(true);
    expect(f.windows.get(1)!.listeners()).toBe(0);
  });

  test("revoking a Panel whose confirmations only wait opens nothing", async () => {
    const f = fixture();
    const shown = f.confirmations.ask(f.request({ guestId: 8 }), f.show("other"));
    void f.confirmations.ask(f.request({ guestId: 7 }), f.show("mine-1"));
    void f.confirmations.ask(f.request({ guestId: 7 }), f.show("mine-2"));
    f.confirmations.cancelGuest(7);
    expect(f.open.map((dialog) => dialog.label)).toEqual(["other"]);
    expect(f.confirmations.list(101)).toHaveLength(1);
    f.open[0]!.answer(false);
    expect(await shown).toBe(false);
    expect(f.open).toHaveLength(1);
  });

  test("revoking only waiting ones does not open another that waits for its window", async () => {
    const f = fixture();
    f.windows.get(1)!.state.focused = false;
    void f.confirmations.ask(f.request({ guestId: 7 }), f.show("mine"));
    void f.confirmations.ask(f.request({ guestId: 8 }), f.show("other"));
    f.windows.get(1)!.state.focused = true;
    f.confirmations.cancelGuest(7);
    expect(f.open).toEqual([]);
    expect(f.confirmations.list(101)).toEqual([expect.objectContaining({ presented: false })]);
  });

  test("a dialog that fails settles as cancelled", async () => {
    const f = fixture();
    expect(
      await f.confirmations.ask(f.request(), async () => {
        throw new Error("dialog failed");
      }),
    ).toBe(false);
    expect(f.confirmations.list(101)).toEqual([]);
  });

  test("an unavailable owner window is refused before anything is listed", () => {
    const f = fixture();
    expect(() => f.confirmations.ask(f.request({ ownerWindowId: 9 }), f.show("x"))).toThrow(
      "owner window is unavailable",
    );
    f.windows.get(2)!.state.destroyed = true;
    expect(() => f.confirmations.ask(f.request({ ownerWindowId: 2 }), f.show("x"))).toThrow(
      "owner window is unavailable",
    );
  });

  test("a window holds a bounded number of waiting confirmations", () => {
    const f = fixture();
    for (let index = 0; index < 16; index++)
      void f.confirmations.ask(f.request({ ownerWindowId: 2 }), f.show(`${index}`));
    expect(() => f.confirmations.ask(f.request({ ownerWindowId: 2 }), f.show("x"))).toThrow(
      "Too many",
    );
  });

  test("the IPC lists and opens only for a trusted owner window, with nothing of the login", async () => {
    const f = fixture();
    const handlers = new Map<string, (event: { sender: unknown }, ...args: unknown[]) => unknown>();
    registerPanelConfirmationIpc(
      { handle: (channel, listener) => void handlers.set(channel, listener as never) },
      f.confirmations,
      (sender) => (sender as { id: number }).id !== 666,
    );
    void f.confirmations.ask(f.request({ ownerWindowId: 2 }), f.show("x"));
    const list = handlers.get("panel-confirmations:list")!;
    const reveal = handlers.get("panel-confirmations:reveal")!;
    const rows = list({ sender: { id: 102 } }) as Array<{ id: string }>;
    expect(Object.keys(rows[0]!).sort()).toEqual([
      "appTitle",
      "id",
      "kind",
      "presented",
      "sessionId",
    ]);
    expect(list({ sender: { id: 666 } })).toEqual([]);
    expect(list({ sender: { id: 101 } })).toEqual([]);
    expect(reveal({ sender: { id: 102 } }, 42)).toBe(false);
    expect(reveal({ sender: { id: 102 } }, "x".repeat(65))).toBe(false);
    expect(reveal({ sender: { id: 666 } }, rows[0]!.id)).toBe(false);
    expect(f.open).toEqual([]);
    expect(reveal({ sender: { id: 102 } }, rows[0]!.id)).toBe(true);
    expect(f.open).toHaveLength(1);
  });
});
