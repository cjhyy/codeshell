import { describe, expect, test } from "bun:test";
import type { SessionIndex, SessionSummary } from "../../shared/workbench-session";
import type { SessionProfileChoice } from "../sessionProfileChoice";
import {
  switchSessionProfileChoice,
  type SessionProfileChoiceSwitchDeps,
} from "./sessionProfileChoiceSwitch";

function harness(session: Partial<SessionSummary> = {}) {
  const writes: Array<SessionProfileChoice | undefined> = [];
  const published: SessionIndex[] = [];
  const persisted: Array<[string, SessionProfileChoice]> = [];
  const notices: Array<[string, string | undefined]> = [];
  const generations = new Map<string, number>();
  let current = true;
  const deps = (
    choice: SessionProfileChoice,
    over: Partial<SessionProfileChoiceSwitchDeps> = {},
  ): SessionProfileChoiceSwitchDeps => ({
    projectId: "p",
    session: { id: "s", engineSessionId: "engine-s", ...session },
    choice,
    generations,
    isCurrent: () => current,
    ensureRequirements: async () => true,
    writeLocal: (_projectId, _sessionId, next) => {
      writes.push(next);
      return { activeSessionId: "s", sessions: [] };
    },
    publishIndex: (_projectId, index) => published.push(index),
    persist: async (id, next) => {
      persisted.push([id, next]);
    },
    notify: (message, variant) => notices.push([message, variant]),
    t: (key, values) => (values ? `${key}:${JSON.stringify(values)}` : key),
    labelFor: (name) => `label-${name}`,
    ...over,
  });
  return {
    deps,
    writes,
    published,
    persisted,
    notices,
    leave: () => {
      current = false;
    },
  };
}

describe("switchSessionProfileChoice", () => {
  test("none, inherit and named each save the Session itself and say so once", async () => {
    const h = harness();
    expect(await switchSessionProfileChoice(h.deps({ kind: "none" }))).toBe("saved");
    expect(h.persisted).toEqual([["engine-s", { kind: "none" }]]);
    expect(h.notices).toEqual([["digitalHumans.sessionBinding.noneSet", undefined]]);

    const named = harness({ profileChoice: { kind: "none" } });
    await switchSessionProfileChoice(named.deps({ kind: "profile", name: "pm" }));
    expect(named.notices[0]?.[0]).toBe('digitalHumans.sessionBinding.switched:{"name":"label-pm"}');

    const back = harness({ profileChoice: { kind: "none" } });
    await switchSessionProfileChoice(back.deps({ kind: "inherit" }));
    expect(back.notices).toEqual([["digitalHumans.sessionBinding.inheritSet", undefined]]);
  });

  test("the same value (legacy named or omitted inherit) writes nothing", async () => {
    const legacy = harness({ workspaceProfile: "pm" });
    expect(await switchSessionProfileChoice(legacy.deps({ kind: "profile", name: "pm" }))).toBe(
      "unchanged",
    );
    const plain = harness();
    expect(await switchSessionProfileChoice(plain.deps({ kind: "inherit" }))).toBe("unchanged");
    expect([...legacy.persisted, ...plain.persisted, ...legacy.writes, ...plain.writes]).toEqual(
      [],
    );
  });

  test("declined requirements cancel with zero writes", async () => {
    const h = harness();
    const outcome = await switchSessionProfileChoice(
      h.deps({ kind: "profile", name: "pm" }, { ensureRequirements: async () => false }),
    );
    expect(outcome).toBe("cancelled");
    expect(h.writes).toEqual([]);
    expect(h.persisted).toEqual([]);
  });

  test("a failed save restores the exact previous value (legacy omitted field) and is visible", async () => {
    const h = harness();
    const outcome = await switchSessionProfileChoice(
      h.deps(
        { kind: "none" },
        {
          persist: async () => {
            throw new Error("disk full");
          },
        },
      ),
    );
    expect(outcome).toBe("failed");
    expect(h.writes).toEqual([{ kind: "none" }, undefined]);
    expect(h.notices).toEqual([
      ['digitalHumans.sessionBinding.failed:{"message":"disk full"}', "error"],
    ]);
  });

  test("a response after the user left the Session stays silent but keeps the save", async () => {
    const h = harness();
    let release!: () => void;
    const pending = switchSessionProfileChoice(
      h.deps({ kind: "none" }, { persist: () => new Promise<void>((r) => (release = r)) }),
    );
    await Promise.resolve();
    h.leave();
    release();
    expect(await pending).toBe("saved");
    expect(h.notices).toEqual([]);
    expect(h.writes).toEqual([{ kind: "none" }]);
  });

  test("an older failing response cannot roll back a newer choice", async () => {
    const h = harness();
    let fail!: (error: Error) => void;
    const first = switchSessionProfileChoice(
      h.deps({ kind: "none" }, { persist: () => new Promise((_, no) => (fail = no)) }),
    );
    await Promise.resolve();
    const second = switchSessionProfileChoice(h.deps({ kind: "profile", name: "pm" }));
    expect(await second).toBe("saved");
    fail(new Error("late"));
    expect(await first).toBe("superseded");
    expect(h.writes).toEqual([{ kind: "none" }, { kind: "profile", name: "pm" }]);
    expect(h.notices.filter(([, variant]) => variant === "error")).toEqual([]);
  });
});
