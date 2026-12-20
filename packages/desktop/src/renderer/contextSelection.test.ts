import { describe, expect, it } from "bun:test";
import { delta, done, project, tool, result, user } from "../../scripts/session-items-fixture";
import { contextTurns, finishContextPackage } from "./contextSelection";
import { WorkbenchDirectory } from "./workbenchDirectory";
import { directoryRow } from "./test-utils/directory.fixture";

describe("v3 context selection", () => {
  const { open } = project([
    user("same", "first"),
    delta("one"),
    done("one"),
    { ...user("same", "last"), runId: "end" },
    { ...done("two"), runId: "end" },
  ]);
  const turns = open.turns.slice().reverse(),
    items = turns.flatMap((t) => t.items ?? []);
  const last = turns[1]!;
  it("addresses the same-text tail by the turn's first user item", () => {
    expect(contextTurns([last], items).map((t) => t.turnId)).toEqual(["end"]);
  });
  it("never substitutes another item or a local index for a missing anchor", () => {
    expect(contextTurns([{ ...last, firstUserItemId: "missing" }], items)).toEqual([]);
    expect(
      contextTurns(
        [last],
        items.filter((i) => i.turnId !== last.turnId),
      ),
    ).toEqual([]);
  });
  it("rejects reordered windows and duplicate ids", () => {
    expect(contextTurns(open.turns, items)).toEqual([]);
    expect(contextTurns([last, last], items)).toEqual([]);
  });
  it("excludes an unfinished tail and retains the previous complete turn", () => {
    expect(
      contextTurns([turns[0]!, { ...last, status: "inProgress" }], items).map((t) => t.turnId),
    ).toEqual(["run"]);
  });
  it("skips unanchored and background turns", () => {
    for (const turn of [
      { ...last, firstUserItemId: undefined },
      { ...last, trigger: "backgroundWake" as const },
    ])
      expect(contextTurns([turn], items)).toEqual([]);
  });
  it("does not promote a steer or an injected continuation into a task", () => {
    for (const patch of [
      { steer: true },
      { withinRun: true },
      { parentItemId: "nested" },
      { clientMessageId: undefined },
    ]) {
      const changed = items.map((i) => (i.type === "userMessage" ? { ...i, ...patch } : i));
      expect(contextTurns(turns, changed)).toEqual([]);
    }
  });
  it("does not infer a system injection from user text", () => {
    const { open } = project([user("<system-reminder>literal</system-reminder>"), done("ok")]);
    expect(contextTurns(open.turns, open.turns[0]!.items!)).toHaveLength(1);
  });
  it("includes only visible identities even with identical prompts", () => {
    expect(contextTurns(turns, items).map((t) => t.turnId)).toEqual(["run", "end"]);
    expect(
      contextTurns(
        turns,
        items.map((i) => (i.type === "userMessage" ? { ...i, clientMessageId: "duplicate" } : i)),
      ),
    ).toEqual([]);
  });
  it("sizes individual handoff lines and excludes tools when the switch is off", () => {
    const { open } = project([
      user("x".repeat(13000)),
      tool("t"),
      result("t", "output"),
      delta("ok"),
      done("ok"),
    ]);
    const [entry] = contextTurns(open.turns, open.turns[0]!.items!);
    expect(entry!.conversationChars).toBe(12000 + "ASSISTANT: ok".length);
    expect(entry!.handoffChars).toBe(entry!.conversationChars + "TOOL sample: output".length);
  });
});

describe("v3 context package registration", () => {
  it.each([true, false])(
    "titles the Host session and rechecks focus after the write (still active %p)",
    async (stay) => {
      const directory = new WorkbenchDirectory();
      directory.publish([directoryRow("source")]);
      directory.select("p", "source");
      directory.attach(async () => {
        directory.publish([directoryRow("source"), directoryRow("target")]);
        return true;
      });
      let active = true;
      const writes: unknown[] = [];
      directory.meta = async (...args) => {
        writes.push(args);
        active = stay;
      };
      const current = () => active;
      await finishContextPackage(
        directory,
        "p",
        "target",
        "Title",
        async (project, id, check) => {
          expect(check).toBe(current);
          directory.select(project, id);
        },
        { shouldActivate: current },
      );
      expect(writes).toEqual([["p", "target", { customTitle: "Title" }]]);
      expect(directory.project("p").activeSessionId).toBe(stay ? "target" : "source");
    },
  );
  it("reads the registered target even when a directory refresh started before the fork", async () => {
    const directory = new WorkbenchDirectory();
    let release!: () => void;
    const first = new Promise<void>((done) => {
      release = done;
    });
    let reading = false;
    let reads = 0;
    directory.attach(async () => {
      if (reading) return false;
      reading = true;
      const rows = [directoryRow("source")];
      if (++reads === 1) await first;
      else rows.push(directoryRow("target"));
      directory.publish(rows);
      reading = false;
      return true;
    });
    const writes: string[] = [];
    directory.meta = async (_, id) => {
      writes.push(id);
    };
    const previous = directory.refresh();
    const completion = finishContextPackage(
      directory,
      "p",
      "target",
      "Title",
      async (project, id) => {
        directory.select(project, id);
      },
    );
    const secondFork = directory.refreshAfterRegistration();
    release();
    expect(await Promise.all([previous, completion, secondFork])).toEqual([true, undefined, true]);
    expect(reads).toBe(2);
    expect(writes).toEqual(["target"]);
    expect(directory.project("p").activeSessionId).toBe("target");
  });
  it("drops pending reads across a directory reconnect", async () => {
    const directory = new WorkbenchDirectory();
    let reads = 0;
    directory.attach(async () => {
      reads++;
      return true;
    });
    const pending = [directory.refresh(), directory.refreshAfterRegistration()];
    directory.disconnect();
    expect(await Promise.all(pending)).toEqual([false, false]);
    expect(reads).toBe(1);
    expect(await directory.refresh()).toBe(true);
    expect(reads).toBe(2);
  });
  it("does not activate a cached target when the directory cannot be verified", async () => {
    const directory = new WorkbenchDirectory();
    directory.publish([directoryRow("target")]);
    directory.attach(async () => false);
    const calls: string[] = [];
    directory.meta = async () => {
      calls.push("meta");
    };
    await expect(
      finishContextPackage(directory, "p", "target", "Title", async () => {
        calls.push("select");
      }),
    ).rejects.toThrow();
    expect(calls).toEqual([]);
  });
  it("rejects an unregistered, archived or wrong-project target before writing or selecting", async () => {
    const directory = new WorkbenchDirectory();
    directory.attach(async () => true);
    directory.publish([
      { ...directoryRow("archived"), archivedAt: 5 },
      directoryRow("foreign", "other"),
    ]);
    const calls: string[] = [];
    directory.meta = async () => {
      calls.push("meta");
    };
    for (const id of ["missing", "archived", "foreign"]) {
      await expect(
        finishContextPackage(directory, "p", id, "Title", async () => {
          calls.push("select");
        }),
      ).rejects.toThrow();
    }
    expect(calls).toEqual([]);
  });
});
