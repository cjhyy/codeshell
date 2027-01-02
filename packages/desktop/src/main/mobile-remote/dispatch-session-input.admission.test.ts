import { expect, test } from "bun:test";
import type { RunAdmission } from "@cjhyy/code-shell-host/session-v2";
import { MobilePermissionModes } from "./permission-modes.js";
import { dispatchSessionInput } from "./dispatch-session-input.js";
import type { AdmitRun } from "../run-admission-client.js";

const admission = (over: Partial<RunAdmission> = {}): RunAdmission => ({
  permissionMode: "default",
  planMode: false,
  modelExplicit: false,
  settingsRevision: "r",
  ...over,
});

/** A phone turn for an external-runtime Session, up to the hand-off to its runtime. */
function phone(decide: AdmitRun, authorized?: "default" | "bypassPermissions") {
  const prepared: Array<Record<string, unknown>> = [];
  const modes = new MobilePermissionModes();
  if (authorized) modes.replaceDesktopSnapshot([{ sessionId: "s-1", mode: authorized }]);
  const ctx = {
    remote: {},
    getBridge: () => ({}) as never,
    uploads: {} as never,
    mobileSessionCwds: new Map(),
    mobilePermissionModes: modes,
    requireModeReceipt: true,
    resolveSessionWorkspaceRoot: async () => "/repo",
    broadcastDesktopSessionSettings() {},
    broadcastMobileSession() {},
    admitRun: decide,
    externalCommands: {
      isExternal: () => true,
      async prepare(
        _viewer: unknown,
        _device: unknown,
        _id: unknown,
        options: Record<string, unknown>,
      ) {
        prepared.push(options);
        // Stop at the runtime boundary: these tests are about what reaches it.
        throw new Error("stopped at the runtime boundary");
      },
    } as never,
  };
  const send = (input: Record<string, unknown>) =>
    dispatchSessionInput(ctx as never, {
      sessionId: "s-1",
      clientMessageId: "m-1",
      viewerId: "viewer",
      deviceId: "device",
      input: { text: "go", ...input } as never,
      selection: { fallbackCwd: () => "/repo" },
    });
  return { send, prepared, modes };
}

test("the phone's permission and model are a request the Host decides on", async () => {
  const asked: unknown[] = [];
  const { send, prepared } = phone(async (request) => {
    asked.push(request);
    return { admission: admission(), assertCurrent: async () => {} };
  });
  await send({ modelKey: "codex/gpt-6" });
  expect(asked).toEqual([
    {
      sessionId: "s-1",
      version: 3,
      requested: { permission: "default", model: "codex/gpt-6" },
      created: { mainRoot: "/repo" },
    },
  ]);
  expect(prepared[0]).toMatchObject({ permissionMode: "default" });
});

test("a Session set to full access elsewhere does not run so from a phone without its receipt", async () => {
  const fullAccess: AdmitRun = async () => ({
    admission: admission({ permissionMode: "bypassPermissions" }),
    assertCurrent: async () => {},
  });
  // The phone was only ever authorized for default: the Host's decision is not adopted silently.
  const unconfirmed = phone(fullAccess, "default");
  expect(await unconfirmed.send({})).toMatchObject({ status: "rejected" });
  expect(unconfirmed.prepared).toEqual([]);
  // With the receipt for that mode, the turn is handed over with the Host's value.
  const confirmed = phone(fullAccess, "bypassPermissions");
  await confirmed.send({});
  expect(confirmed.prepared[0]).toMatchObject({ permissionMode: "bypassPermissions" });
});

test("a Host refusal or a model changed elsewhere stops the turn before any runtime is touched", async () => {
  const refused = phone(async () => {
    throw new Error("会话不可用或已归档，请重新打开后再发送。");
  });
  expect(await refused.send({})).toEqual({
    status: "rejected",
    message: "会话不可用或已归档，请重新打开后再发送。",
    external: undefined,
  });
  expect(refused.prepared).toEqual([]);
  const moved = phone(async () => ({
    admission: admission({ modelExplicit: true, model: "claude-code/sonnet" }),
    assertCurrent: async () => {},
  }));
  expect(await moved.send({ modelKey: "codex/gpt-6" })).toMatchObject({ status: "rejected" });
  expect(moved.prepared).toEqual([]);
});

test("a mode the phone's channel cannot carry is refused, never widened or narrowed", async () => {
  for (const permissionMode of ["plan", "dontAsk", "auto"] as const) {
    const run = phone(async () => ({
      admission: admission({ permissionMode, planMode: permissionMode === "plan" }),
      assertCurrent: async () => {},
    }));
    expect(await run.send({})).toMatchObject({ status: "rejected" });
    expect(run.prepared).toEqual([]);
  }
});

test("a cleared Host model blocks the old mobile executor before preparing a runtime", async () => {
  const cleared = phone(async () => ({
    admission: admission({ modelCleared: true }),
    assertCurrent: async () => {},
  }));
  expect(await cleared.send({})).toMatchObject({ status: "rejected" });
  expect(await cleared.send({ modelKey: "codex/previous" })).toMatchObject({ status: "rejected" });
  expect(cleared.prepared).toEqual([]);
});

test("a Host-confirmed choice supersedes stale snapshots and requires the same displayed mode", async () => {
  const { send, prepared } = phone(async () => ({
    admission: admission({
      permissionMode: "bypassPermissions", storedPermission: "bypassPermissions",
      registration: "registered",
    }),
    assertCurrent: async () => {},
  }), "default");
  for (const input of [{}, { permissionMode: "acceptEdits" }])
    expect(await send(input)).toMatchObject({ status: "rejected" });
  expect(prepared).toHaveLength(0);
  await send({ permissionMode: "bypassPermissions" });
  expect(prepared).toHaveLength(1);
});

test("an inherited full-access mode still needs the computer's separate grant", async () => {
  let revoke = false;
  const { send, prepared, modes } = phone(async () => {
    if (revoke) modes.replaceDesktopSnapshot([]);
    return {
      admission: admission({ permissionMode: "bypassPermissions", registration: "registered" }),
      assertCurrent: async () => {},
    };
  });
  const input = { permissionMode: "bypassPermissions" };
  expect(await send(input)).toMatchObject({ status: "rejected" });
  modes.replaceDesktopSnapshot([{ sessionId: "s-1", mode: "bypassPermissions" }]);
  await send(input);
  expect(prepared).toHaveLength(1);
  expect(prepared[0]).toMatchObject(input);
  revoke = true;
  expect(await send(input)).toMatchObject({ status: "rejected" });
  expect(prepared).toHaveLength(1);
});

test("a message that names no model runs with the registered Session's own", async () => {
  const listed = (model: string) =>
    phone(async () => ({
      admission: admission({ modelExplicit: true, registration: "registered", model }),
      assertCurrent: async () => {},
    }));
  const plain = listed("codex/two");
  await plain.send({});
  expect(plain.prepared).toHaveLength(1);
  // A pick that was written to the Session first, then sent with the message.
  const written = listed("codex/two");
  await written.send({ modelKey: "codex/two" });
  expect(written.prepared).toHaveLength(1);
  // The check that a stale pick never runs stays.
  const stale = listed("codex/three");
  expect(await stale.send({ modelKey: "codex/two" })).toMatchObject({ status: "rejected" });
  expect(stale.prepared).toEqual([]);
});
