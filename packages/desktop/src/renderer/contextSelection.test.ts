import { describe, expect, it } from "bun:test";
import { delta, done, project, tool, result, user } from "../../scripts/session-items-fixture";
import { contextTurns, copyContextPackageOverrides } from "./contextSelection";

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
  it("pins the source model and permission/plan mode onto the target without inheriting goal", () => {
    expect(
      copyContextPackageOverrides({
        sourceBucket: "repo::source",
        targetBucket: "repo::target",
        modelOverrides: {},
        permissionOverrides: {},
        goalOverrides: { "repo::source": true },
        defaultModel: "global-model",
        defaultPermission: "plan",
      }),
    ).toEqual({
      modelOverrides: { "repo::target": "global-model" },
      permissionOverrides: { "repo::target": "plan" },
      goalOverrides: { "repo::source": true, "repo::target": false },
    });
  });
});
