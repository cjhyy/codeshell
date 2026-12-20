import { directoryProject, seedDirectory } from "./test-utils/directory.fixture";
import { beforeEach, describe, expect, test } from "bun:test";
import {
  sessionProfileChoice,
  sessionProfileChoiceKey,
  sessionProfileRunFields,
} from "./sessionProfileChoice";
import {
  createSession,
  setSessionProfileChoiceLocal,
  setSessionWorkspaceProfileLocal,
  unbindWorkspaceProfileEverywhere,
} from "./transcripts";

class MemoryStorage {
  private data = new Map<string, string>();
  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }
  removeItem(key: string): void {
    this.data.delete(key);
  }
  clear(): void {
    this.data.clear();
  }
  get length(): number {
    return this.data.size;
  }
  key(i: number): string | null {
    return [...this.data.keys()][i] ?? null;
  }
}

beforeEach(() => {
  Object.defineProperty(globalThis, "localStorage", {
    value: new MemoryStorage(),
    configurable: true,
  });
});

const row = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  title: id,
  createdAt: 1,
  updatedAt: 1,
  ...extra,
});

describe("session profile choice (renderer)", () => {
  test("legacy rows: a name is a named choice, no field and '' both inherit", () => {
    expect(sessionProfileChoice(row("a", { workspaceProfile: "pm" }))).toEqual({
      kind: "profile",
      name: "pm",
    });
    expect(sessionProfileChoice(row("b"))).toBeUndefined();
    expect(sessionProfileChoice(row("c", { workspaceProfile: "" }))).toBeUndefined();
    expect(sessionProfileChoice(row("d", { profileChoice: { kind: "none" } }))).toEqual({
      kind: "none",
    });
  });

  test("keys keep inherit, none and named distinct", () => {
    const keys = [
      sessionProfileChoiceKey(undefined),
      sessionProfileChoiceKey({ kind: "inherit" }),
      sessionProfileChoiceKey({ kind: "none" }),
      sessionProfileChoiceKey({ kind: "profile", name: "pm" }),
    ];
    expect(keys).toEqual(["inherit", "inherit", "none", "profile:pm"]);
  });

  test("run fields: explicit choice travels, legacy rows still send only their name", () => {
    expect(sessionProfileRunFields(row("a", { profileChoice: { kind: "none" } }))).toEqual({
      profileChoice: { kind: "none" },
    });
    expect(
      sessionProfileRunFields(row("b", { profileChoice: { kind: "profile", name: "pm" } })),
    ).toEqual({ profileChoice: { kind: "profile", name: "pm" }, workspaceProfile: "pm" });
    expect(sessionProfileRunFields(row("c", { workspaceProfile: "pm" }))).toEqual({
      workspaceProfile: "pm",
    });
    expect(sessionProfileRunFields(row("d"))).toEqual({});
  });

  test("createSession stores the choice; none never carries a stale name", () => {
    const none = createSession("p", "none", { profileChoice: { kind: "none" } });
    const named = createSession("p", "named", {
      profileChoice: { kind: "profile", name: "pm" },
    });
    const plain = createSession("p", "plain");
    const sessions = directoryProject("p").sessions;
    const byId = (id: string) => sessions.find((session) => session.id === id)!;
    expect(byId(none.sessionId).profileChoice).toEqual({ kind: "none" });
    expect(byId(none.sessionId).workspaceProfile).toBeUndefined();
    expect(byId(named.sessionId).workspaceProfile).toBe("pm");
    expect("profileChoice" in byId(plain.sessionId)).toBe(false);
    expect("workspaceProfile" in byId(plain.sessionId)).toBe(false);
  });

  test("one Session's choice never leaks into its sibling, and undefined restores 'no field'", () => {
    seedDirectory("p", { activeSessionId: "a", sessions: [row("a"), row("b")] });
    setSessionProfileChoiceLocal("p", "a", { kind: "none" });
    let sessions = directoryProject("p").sessions;
    expect(sessions.find((s) => s.id === "a")?.profileChoice).toEqual({ kind: "none" });
    expect("profileChoice" in sessions.find((s) => s.id === "b")!).toBe(false);
    setSessionProfileChoiceLocal("p", "a", undefined);
    sessions = directoryProject("p").sessions;
    expect("profileChoice" in sessions.find((s) => s.id === "a")!).toBe(false);
    expect("workspaceProfile" in sessions.find((s) => s.id === "a")!).toBe(false);
  });

  test("the legacy name writer drops any three-state choice", () => {
    seedDirectory("p", {
      activeSessionId: "a",
      sessions: [row("a", { profileChoice: { kind: "none" } })],
    });
    setSessionWorkspaceProfileLocal("p", "a", "pm");
    const [session] = directoryProject("p").sessions;
    expect(session?.workspaceProfile).toBe("pm");
    expect(session?.profileChoice).toBeUndefined();
  });

  test("deleting a profile unbinds named choices but keeps none", () => {
    seedDirectory("p", {
      activeSessionId: "a",
      sessions: [
        row("a", { profileChoice: { kind: "profile", name: "pm" }, workspaceProfile: "pm" }),
        row("b", { profileChoice: { kind: "none" } }),
      ],
    });
    expect(unbindWorkspaceProfileEverywhere("pm", ["p"])).toEqual(["p"]);
    const sessions = directoryProject("p").sessions;
    const a = sessions.find((s) => s.id === "a")!;
    expect(a.profileChoice).toBeUndefined();
    expect(a.workspaceProfile).toBeUndefined();
    expect(sessions.find((s) => s.id === "b")?.profileChoice).toEqual({ kind: "none" });
  });
});
