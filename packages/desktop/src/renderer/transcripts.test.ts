import { directoryProject, seedDirectory } from "./test-utils/directory.fixture";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { hydratePanelBucketState } from "./app/appUtils";
import { project } from "../../scripts/session-items-fixture";
import {
  bucketKey,
  createSession,
  loadPanelState,
  NO_REPO_KEY,
  projectBucketSegment,
  repoKeyOf,
  savePanelState,
  setSessionWorkspaceProfileLocal,
  unbindWorkspaceProfileEverywhere,
} from "./transcripts";

type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem" | "clear">;

function createStorage(): StorageLike {
  const items = new Map<string, string>();
  return {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => {
      items.set(key, value);
    },
    removeItem: (key) => {
      items.delete(key);
    },
    clear: () => {
      items.clear();
    },
  };
}

describe("session index persistence", () => {
  const originalLocalStorage = globalThis.localStorage;
  let storage: StorageLike;

  beforeEach(() => {
    storage = createStorage();
    Object.defineProperty(globalThis, "localStorage", {
      value: storage,
      configurable: true,
    });
  });

  afterEach(() => {
    Object.defineProperty(globalThis, "localStorage", {
      value: originalLocalStorage,
      configurable: true,
    });
  });

  it("keeps no-project and conversation bucket strings byte-identical", () => {
    expect(NO_REPO_KEY).toBe("__no_repo__");
    expect(projectBucketSegment(null)).toBe("__no_repo__");
    expect(projectBucketSegment("stable-project-id")).toBe("stable-project-id");
    expect(repoKeyOf(null)).toBe("__no_repo__");
    expect(bucketKey(null, null)).toBe("__no_repo__::_none_");
    expect(bucketKey(null, "session-1")).toBe("__no_repo__::session-1");
    expect(bucketKey("stable-project-id", "session-1")).toBe("stable-project-id::session-1");
  });

  it("returns a full Web Crypto UUID for a renderer-created session", () => {
    const { sessionId, index } = createSession("draft-id");
    expect(sessionId).toMatch(
      /^s-[a-z0-9]+-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/,
    );
    expect(index.activeSessionId).toBe(sessionId);
  });

  it("never activates a weak draft id when Web Crypto fails", () => {
    const crypto = globalThis.crypto;
    Reflect.set(globalThis, "crypto", undefined);
    try {
      expect(() => createSession("draft-failure")).toThrow(TypeError);
      expect(directoryProject("draft-failure").activeSessionId).toBeNull();
    } finally {
      Reflect.set(globalThis, "crypto", crypto);
    }
  });

  it("creates a background session without replacing the active conversation", () => {
    seedDirectory("repo-a", {
      activeSessionId: "current",
      sessions: [{ id: "current", title: "Current", createdAt: 1, updatedAt: 1 }],
    });

    const created = createSession("repo-a", undefined, { activate: false });

    expect(created.sessionId).not.toBe("current");
    expect(created.index.activeSessionId).toBe("current");
    expect(created.index.sessions.map((session) => session.id)).toEqual([
      created.sessionId,
      "current",
    ]);
    expect(directoryProject("repo-a").activeSessionId).toBe("current");
  });

  it("switches a Session digital human without replacing its history identity", () => {
    seedDirectory("repo-a", {
      activeSessionId: "work",
      sessions: [
        {
          id: "work",
          engineSessionId: "engine-work",
          title: "Checkout PRD",
          workspaceProfile: "product-manager",
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    });

    const next = setSessionWorkspaceProfileLocal("repo-a", "work", "ui-designer");

    expect(next.activeSessionId).toBe("work");
    expect(next.sessions[0]).toMatchObject({
      id: "work",
      engineSessionId: "engine-work",
      title: "Checkout PRD",
      workspaceProfile: "ui-designer",
    });
    expect(directoryProject("repo-a").sessions[0]?.workspaceProfile).toBe("ui-designer");
  });

  it("hydrates context_transfer as a background package card", () => {
    const next = project([
      {
        type: "context_transfer",
        summary: "portable background",
        sourceSessionId: "source",
        fromEventId: "a",
        toEventId: "z",
        sourceEventCount: 12,
        estimatedTokens: 1500,
      },
    ]).open.turns[0]!.items;
    expect(next).toMatchObject([
      {
        type: "contextCompaction",
        boundary: "transfer",
        transferSummary: { text: "portable background" },
        sourceSessionId: "source",
        sourceEventCount: 12,
      },
    ]);
  });
});

describe("unbindWorkspaceProfileEverywhere", () => {
  const originalLocalStorage = globalThis.localStorage;

  beforeEach(() => {
    Object.defineProperty(globalThis, "localStorage", {
      value: createStorage(),
      configurable: true,
    });
  });

  afterEach(() => {
    Object.defineProperty(globalThis, "localStorage", {
      value: originalLocalStorage,
      configurable: true,
    });
  });

  it("clears the binding from every session in every project", () => {
    const a = createSession("proj-a", "kept");
    const b = createSession("proj-a", "bound");
    const c = createSession("proj-b", "also bound");
    seedDirectory("proj-a", {
      ...b.index,
      sessions: b.index.sessions.map((s) =>
        s.id === b.sessionId ? { ...s, workspaceProfile: "gone" } : s,
      ),
    });
    seedDirectory("proj-b", {
      ...c.index,
      sessions: c.index.sessions.map((s) =>
        s.id === c.sessionId ? { ...s, workspaceProfile: "gone" } : s,
      ),
    });

    // Deleting a digital human unbinds engine state, but a Session that never
    // ran has no engine state — only this index. Left behind, opening it sends
    // workspaceProfile for a profile that no longer exists and the run dies with
    // "Workspace profile ... is unavailable".
    const touched = unbindWorkspaceProfileEverywhere("gone", ["proj-a", "proj-b"]);
    expect(touched.sort()).toEqual(["proj-a", "proj-b"]);
    expect(
      directoryProject("proj-a").sessions.find((s) => s.id === b.sessionId)?.workspaceProfile,
    ).toBeUndefined();
    expect(
      directoryProject("proj-b").sessions.find((s) => s.id === c.sessionId)?.workspaceProfile,
    ).toBeUndefined();
    // Unrelated sessions are untouched.
    expect(directoryProject("proj-a").sessions.some((s) => s.id === a.sessionId)).toBe(true);
  });

  it("reports no writes when nothing is bound", () => {
    createSession("proj-c", "free");
    expect(unbindWorkspaceProfileEverywhere("never-used", ["proj-c"])).toEqual([]);
  });

  it("leaves other profiles' bindings alone", () => {
    const kept = createSession("proj-d", "keeper");
    seedDirectory("proj-d", {
      ...kept.index,
      sessions: kept.index.sessions.map((s) => ({ ...s, workspaceProfile: "keeper-profile" })),
    });
    unbindWorkspaceProfileEverywhere("other", ["proj-d"]);
    expect(directoryProject("proj-d").sessions[0]?.workspaceProfile).toBe("keeper-profile");
  });
});

describe("panel state restore payload", () => {
  const originalLocalStorage = globalThis.localStorage;

  beforeEach(() => {
    Object.defineProperty(globalThis, "localStorage", {
      value: createStorage(),
      configurable: true,
    });
  });

  afterEach(() => {
    Object.defineProperty(globalThis, "localStorage", {
      value: originalLocalStorage,
      configurable: true,
    });
  });

  it("round-trips a JSON restore payload per tab", () => {
    const restore = { v: 1, terminals: [{ id: "terminal-1" }], activeId: "terminal-1" };
    savePanelState("p::s", {
      open: true,
      tabs: [{ id: "terminal-1", kind: "terminal", restore }],
      activeId: "terminal-1",
    });
    expect(loadPanelState("p::s").tabs[0]).toEqual({ id: "terminal-1", kind: "terminal", restore });
  });

  it("drops an oversized restore payload but keeps the tab", () => {
    const restore = { blob: "x".repeat(20_000) };
    savePanelState("p::s2", {
      open: true,
      tabs: [{ id: "browser-1", kind: "browser", restore }],
      activeId: null,
    });
    expect(loadPanelState("p::s2").tabs[0]).toEqual({ id: "browser-1", kind: "browser" });
  });

  it("hydration merges legacy terminal tabs", () => {
    savePanelState("p::s3", {
      open: true,
      tabs: [
        { id: "terminal-1", kind: "terminal" },
        { id: "terminal-2", kind: "terminal", terminalName: "srv" },
      ],
      activeId: "terminal-2",
    });
    const state = hydratePanelBucketState("p::s3");
    expect(state.tabs).toHaveLength(1);
    expect(state.activeId).toBe("terminal-1");
    expect((state.tabs[0] as { restore?: unknown }).restore).toEqual({
      v: 1,
      terminals: [{ id: "terminal-1" }, { id: "terminal-2", name: "srv" }],
      activeId: "terminal-2",
    });
  });
});
