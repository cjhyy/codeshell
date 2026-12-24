import { expect, test } from "bun:test";
import {
  admitRunSettings,
  runProofAutoApproves,
  type AutoDecisionRequest,
  type RunPermissionMode,
  type RunProof,
} from "./session-run-settings.js";

const user = { permission: "default", model: "user-model" };
const defaults = { user, project: { permission: "acceptEdits" } };
const registered = (settings = {}) =>
  ({ state: "registered", settings, directoryVersion: 4 }) as const;
const admit = (input: Partial<Parameters<typeof admitRunSettings>[0]>) => {
  const result = admitRunSettings({
    session: { state: "created" },
    version: 3,
    requested: {},
    defaults,
    ...input,
  });
  if (result.kind !== "admitted") throw new Error("not admitted: " + JSON.stringify(result));
  return result.admission;
};

test("a creating request supplies the new Session's initial choices", () => {
  const admission = admit({
    requested: { permission: "bypass", model: "codex/gpt", effort: "high", planMode: false },
  });
  expect(admission).toMatchObject({
    permissionMode: "bypassPermissions",
    planMode: false,
    model: "codex/gpt",
    modelExplicit: true,
    effort: "high",
    creating: true,
    initial: { permission: "bypassPermissions", model: "codex/gpt", effort: "high" },
  });
  // Nothing chosen: the new Session follows the defaults and stores nothing.
  const following = admit({});
  expect(following).toMatchObject({
    permissionMode: "acceptEdits",
    model: "user-model",
    modelExplicit: false,
  });
  expect(following.initial).toBeUndefined();
});

test("a v3 request cannot raise the permission or change the model of a registered Session", () => {
  const requested = { permission: "bypassPermissions", model: "other-model", effort: "max" };
  expect(admit({ session: registered(), requested })).toMatchObject({
    permissionMode: "acceptEdits",
    model: "user-model",
    modelExplicit: false,
  });
  const stored = { permission: "default", model: "own-model", effort: "low" };
  const admission = admit({ session: registered(stored), requested });
  expect(admission).toMatchObject({
    permissionMode: "default",
    model: "own-model",
    modelExplicit: true,
    effort: "low",
  });
  expect(admission.initial).toBeUndefined();
  expect(admission.creating).toBeUndefined();
});

test("an unregistered existing Session has only the request", () => {
  const admission = admit({
    session: { state: "unregistered" },
    requested: { permission: "plan" },
  });
  expect(admission).toMatchObject({ permissionMode: "plan", planMode: true });
  expect(admission.initial).toBeUndefined();
});

test("a value no layer may use is refused, never replaced by a default", () => {
  for (const [field, requested] of [
    ["permission", { permission: "root" }],
    ["permission", { permission: 7 }],
    ["model", { model: "" }],
    ["model", { model: "m".repeat(513) }],
    ["effort", { effort: {} }],
  ] as const)
    expect(
      admitRunSettings({ session: { state: "created" }, version: 3, requested, defaults }),
    ).toEqual({ kind: "invalid", field });
  // The same garbage on a v3 request to a registered Session is not even read.
  expect(admit({ session: registered(), requested: { permission: "root" } }).permissionMode).toBe(
    "acceptEdits",
  );
});

test("an unreadable default stops the turn instead of handing over to a lower layer", () => {
  const broken = { user: { permission: "bypassPermissions", model: "user-model" }, project: null };
  expect(
    admitRunSettings({ session: registered(), version: 3, requested: {}, defaults: broken }),
  ).toEqual({ kind: "unresolved", fields: ["permission", "model", "effort"] });
  // Explicit choices do not depend on the damaged layer.
  expect(
    admit({
      session: registered({ permission: "default", model: "own-model", effort: "low" }),
      defaults: broken,
    }).permissionMode,
  ).toBe("default");
});

test("a continuation keeps its run's mode within what the Session allows now", () => {
  const next = (hostMode: RunPermissionMode, permission?: string, layers = defaults) =>
    admit({
      session: registered(permission ? { permission } : {}),
      hostMode,
      continues: true,
      defaults: layers,
    }).permissionMode;
  expect(next("bypassPermissions", "bypassPermissions")).toBe("bypassPermissions");
  expect(next("bypassPermissions", "default")).toBe("default");
  expect(next("default", "bypassPermissions")).toBe("default");
  expect(next("dontAsk", "bypassPermissions")).toBe("dontAsk");
  expect(next("bypassPermissions")).toBe("acceptEdits");
});

test("a trusted caller's own mode replaces what the layers resolved", () => {
  const everywhere = {
    user: { permission: "bypassPermissions" },
    project: { permission: "bypassPermissions" },
  };
  // An unattended task continuing a full-access Session keeps its own limit.
  for (const hostMode of ["dontAsk", "plan", "default"] as const) {
    const admission = admit({
      session: registered({ permission: "bypassPermissions" }),
      defaults: everywhere,
      hostMode,
    });
    expect(admission.permissionMode).toBe(hostMode);
    expect(admission.planMode).toBe(hostMode === "plan");
  }
  // It also does not depend on a permission default that cannot be read.
  expect(
    admit({
      session: registered({ model: "own-model" }),
      defaults: { user: null },
      hostMode: "dontAsk",
    }).permissionMode,
  ).toBe("dontAsk");
});

test("plan mode only narrows, so the request's flag is honoured on any Session", () => {
  expect(admit({ session: registered(), requested: { planMode: true } }).planMode).toBe(true);
  expect(admit({ session: registered(), requested: { planMode: "yes" } }).planMode).toBe(false);
});

test("the revision follows the settings in force, not the Session getting its row", () => {
  const requested = { permission: "default", model: "own-model" };
  const creating = admit({ version: 3, requested });
  // The created Session is registered with the same initial choices.
  const afterRegistration = admit({ session: registered(requested), version: 3, requested });
  expect(afterRegistration.settingsRevision).toBe(creating.settingsRevision);
  // Another window changes the Session, or a default it follows changes.
  expect(
    admit({ session: registered({ ...requested, permission: "plan" }), version: 3, requested })
      .settingsRevision,
  ).not.toBe(creating.settingsRevision);
  expect(admit({}).settingsRevision).not.toBe(
    admit({ defaults: { user, project: { permission: "default" } } }).settingsRevision,
  );
  // The same request twice is the same decision.
  expect(admit({ version: 3, requested })).toEqual(creating);
});

const proof = (actual: RunPermissionMode, ceilings: RunPermissionMode[] = []): RunProof => ({
  sessionId: "s",
  runId: "run-1",
  generation: 2,
  actual,
  ceilings,
});
const request: AutoDecisionRequest = {
  sessionId: "s",
  runId: "run-1",
  generation: 2,
  kind: "approval",
  explicit: false,
  replayed: false,
  settled: false,
};

test("only a run that really has unnarrowed full access is answered automatically", () => {
  expect(runProofAutoApproves(proof("bypassPermissions"), request)).toBe(true);
  expect(runProofAutoApproves(proof("bypassPermissions", ["bypassPermissions"]), request)).toBe(
    true,
  );
  for (const actual of ["default", "acceptEdits", "dontAsk", "plan", "auto"] as const)
    expect(runProofAutoApproves(proof(actual), request)).toBe(false);
  // A profile or task ceiling narrows a full-access run.
  for (const ceiling of ["default", "acceptEdits", "dontAsk", "plan", "auto"] as const)
    expect(runProofAutoApproves(proof("bypassPermissions", [ceiling]), request)).toBe(false);
  // No evidence from the execution end means no automatic answer.
  expect(runProofAutoApproves(undefined, request)).toBe(false);
});

test("questions, forced reviews, old runs, replays and settled requests are never answered", () => {
  const full = proof("bypassPermissions");
  for (const change of [
    { kind: "question" },
    { explicit: true },
    { replayed: true },
    { settled: true },
    { generation: 1 },
    { runId: "run-0" },
    { sessionId: "other" },
  ] as const)
    expect(runProofAutoApproves(full, { ...request, ...change })).toBe(false);
});

test("Host choices and explicit clears take precedence over input overrides", () => {
  const session = {
    ...registered({ effort: "high" }),
    writtenSettings: ["model", "effort", "permission"] as const,
  };
  expect(
    admit({
      session,
      requested: { model: "other", effort: "low", permission: "bypassPermissions" },
    }),
  ).toMatchObject({
    model: "user-model",
    modelExplicit: false,
    modelCleared: true,
    effort: "high",
    permissionMode: "acceptEdits",
  });
});
