import { describe, expect, test } from "bun:test";
import { RendererBrowserSessionAccess } from "../renderer-browser-session-access.js";
import { announceTakeoverChanges, pendingTakeoversFor } from "./pending-takeovers.js";
import { BrowserTakeovers, type TakeoverTarget } from "./takeover.js";

const ID_A = "11111111-1111-4111-8111-111111111111";
const ID_B = "22222222-2222-4222-8222-222222222222";
const FIRST = 11;
const SECOND = 12;

function target(): TakeoverTarget & { close(): void } {
  let closed: (() => void) | undefined;
  return {
    title: "Private inbox — sign in",
    url: "https://accounts.example.test/login?token=secret",
    show() {},
    resume: async () => ({ url: "https://accounts.example.test/", elements: [] }),
    closed(listener) {
      closed = listener;
      return () => {
        closed = undefined;
      };
    },
    dispose() {},
    close: () => closed?.(),
  };
}

function fixture() {
  const owners = new Map<string, number>();
  const known = new Set(["session-a", "session-b", "headless"]);
  const windows = new Map(
    [FIRST, SECOND].map((id) => {
      const life = { destroyed: false };
      return [
        id,
        {
          life,
          isDestroyed: () => life.destroyed,
          webContents: {
            id,
            mainFrame: {},
            isDestroyed: () => life.destroyed,
            sent: [] as unknown[][],
            send(...args: unknown[]) {
              this.sent.push(args);
            },
          },
        },
      ] as const;
    }),
  );
  const bridge = {
    hasKnownSession: (sessionId: string) => known.has(sessionId),
    panelOwnerWebContentsId: (sessionId: string) => owners.get(sessionId),
    sessionPanelOwnerRevision: () => 0,
    workerGeneration: () => 0,
  };
  const access = new RendererBrowserSessionAccess({
    bridge: () => bridge,
    windowForSender: (senderId) => {
      const window = windows.get(senderId);
      return window && !window.life.destroyed ? window : null;
    },
    resolvePersistedSession: async () => {
      throw new Error("not persisted");
    },
    bucketForSession: () => null,
    registerSessionBucket: () => {},
  });
  const takeovers = new BrowserTakeovers();
  const listFor = (senderId: number) =>
    pendingTakeoversFor(takeovers, (sessionId) => {
      access.assertAccess(sessionId, senderId);
      return true;
    });
  return { owners, known, windows, access, takeovers, listFor };
}

describe("waiting browser handoffs listed for a window", () => {
  test("only session, id and reason leave Main; never the page title or address", async () => {
    const { owners, takeovers, listFor } = fixture();
    owners.set("session-a", FIRST);
    await takeovers.start("session-a", "owner-a", ID_A, "login", async () => target());
    const rows = listFor(FIRST);
    expect(rows).toEqual([{ sessionId: "session-a", id: ID_A, reason: "login" }]);
    const text = JSON.stringify(rows);
    expect(text).not.toContain("accounts.example.test");
    expect(text).not.toContain("Private inbox");
  });

  test("a window sees only the sessions its browser authorization accepts", async () => {
    const { owners, takeovers, listFor } = fixture();
    owners.set("session-a", FIRST);
    owners.set("session-b", SECOND);
    await takeovers.start("session-a", "owner-a", ID_A, "login", async () => target());
    await takeovers.start("session-b", "owner-b", ID_B, "verification", async () => target());
    expect(listFor(FIRST).map((row) => row.sessionId)).toEqual(["session-a"]);
    expect(listFor(SECOND).map((row) => row.sessionId)).toEqual(["session-b"]);
  });

  test("a session without an owning window is presented by any window, as its card is", async () => {
    const { takeovers, listFor } = fixture();
    await takeovers.start("headless", "owner-h", ID_A, "other", async () => target());
    expect(listFor(FIRST)).toHaveLength(1);
    expect(listFor(SECOND)).toHaveLength(1);
  });

  test("another window taking the session, or the window closing, takes the entry away", async () => {
    const { owners, windows, access, takeovers, listFor } = fixture();
    owners.set("session-a", FIRST);
    await takeovers.start("session-a", "owner-a", ID_A, "login", async () => target());
    expect(listFor(FIRST)).toHaveLength(1);
    owners.set("session-a", SECOND);
    access.sessionOwnerClaimed("session-a", SECOND);
    expect(listFor(FIRST)).toEqual([]);
    expect(listFor(SECOND)).toHaveLength(1);
    windows.get(SECOND)!.life.destroyed = true;
    access.forgetWindow(SECOND);
    expect(listFor(SECOND)).toEqual([]);
  });

  test("returned, cancelled, closed tab, stopped run and forgotten session all leave the list", async () => {
    const { takeovers, listFor } = fixture();
    const opened = target();
    await takeovers.start("headless", "owner-1", ID_A, "login", async () => opened);
    await takeovers.present("headless", ID_A, "return");
    expect(listFor(FIRST)).toEqual([]);

    const ids = [
      "33333333-3333-4333-8333-333333333333",
      "44444444-4444-4444-8444-444444444444",
      "55555555-5555-4555-8555-555555555555",
      "66666666-6666-4666-8666-666666666666",
    ];
    const tab = target();
    await takeovers.start("headless", "owner-2", ids[0]!, "other", async () => tab);
    await takeovers.present("headless", ids[0]!, "cancel");
    expect(listFor(FIRST)).toEqual([]);
    await takeovers.start("headless", "owner-3", ids[1]!, "other", async () => tab);
    tab.close();
    expect(listFor(FIRST)).toEqual([]);
    await takeovers.start("headless", "owner-4", ids[2]!, "other", async () => target());
    takeovers.cancelSession("headless");
    expect(listFor(FIRST)).toEqual([]);
    await takeovers.start("headless", "owner-5", ids[3]!, "other", async () => target());
    takeovers.forgetSession("headless");
    expect(listFor(FIRST)).toEqual([]);
  });

  test("a refused or unknown session is left out without failing the list", async () => {
    const { known, takeovers, listFor } = fixture();
    await takeovers.start("headless", "owner-h", ID_A, "other", async () => target());
    known.delete("headless");
    expect(listFor(FIRST)).toEqual([]);
  });

  test("every start and end tells live windows, with nothing in the message", async () => {
    const { windows, takeovers } = fixture();
    windows.get(SECOND)!.life.destroyed = true;
    const stop = announceTakeoverChanges(takeovers, () => windows.values());
    await takeovers.start("headless", "owner-h", ID_A, "login", async () => target());
    await takeovers.present("headless", ID_A, "cancel");
    expect(windows.get(FIRST)!.webContents.sent).toEqual([
      ["browser-runtime:takeovers-changed"],
      ["browser-runtime:takeovers-changed"],
    ]);
    expect(windows.get(SECOND)!.webContents.sent).toEqual([]);
    stop();
    await takeovers.start("headless", "owner-2", ID_B, "login", async () => target());
    expect(windows.get(FIRST)!.webContents.sent).toHaveLength(2);
  });
});
