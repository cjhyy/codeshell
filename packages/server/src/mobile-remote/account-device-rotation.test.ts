import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@cjhyy/code-shell-core";
import type { SessionV3Result } from "@cjhyy/code-shell-core/session-v2";
import { SessionV2Directory } from "@cjhyy/code-shell-host/session-v2";
import { AccountRelayAccessGate } from "./account-relay-access.js";
import { RemoteHostManager } from "./remote-host-manager.js";
import { TrustedDeviceStore } from "./trusted-device-store.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const root = { rootId: "root-a", identity: "mount-a" };
const sessionId = "phone-chat";

/** One computer with its real device store, account entrance and input receipts. */
function computer() {
  const dir = mkdtempSync(join(tmpdir(), "codeshell-device-rotation-"));
  const sessions = join(dir, "sessions");
  const directory = new SessionV2Directory(join(dir, "v2"), sessions);
  cleanups.push(() => {
    directory.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let now = Date.now();
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  cleanups.push(() => clock.mockRestore());
  let devices!: TrustedDeviceStore;
  let gate!: AccountRelayAccessGate;
  const start = () => {
    gate?.clear();
    devices = new TrustedDeviceStore(join(dir, "devices.json"));
    gate = new AccountRelayAccessGate(devices, () => {});
    gate.setProvider({
      hostId: "host-a",
      environmentId: "env-a",
      accountId: "account-a",
      listProjects: async () => [],
      // The same relay authorization every time: only its lease moves on.
      redeem: async (handoff) => ({
        authorizationId: "auth-a",
        authorizationKind: "passkey-remote",
        sourceKind: "browser",
        clientKind: "native-app",
        accountId: "account-a",
        rootSessionId: "root-session-a",
        hostId: "host-a",
        environmentId: "env-a",
        leaseId: handoff,
        expiresAt: now + 60_000,
      }),
    });
  };
  start();
  cleanups.push(() => gate.clear());
  const key = (inputId: string) => ({
    hostId: directory.hostId,
    projectId: "project-a",
    sessionId,
    operationId: inputId,
    inputId,
  });
  return {
    directory,
    restart: start,
    revoke: (id: string) => void gate.revokeDevice(id),
    wait: (ms: number) => void (now += ms),
    /** How a phone gets its device id: a relay handoff, or its stored pairing. */
    signIn: {
      account: async (handoff: string) => (await gate.exchange(handoff, "native-app")).deviceId,
      lan: async (_handoff: string) =>
        devices.addDevice({ name: "Phone", secretHash: "stable-phone-secret" }).id,
    },
    submit: (deviceId: string, inputId: string) =>
      directory.inputReservation(
        key(inputId),
        [root.rootId],
        "mobile:" + deviceId,
        "digest",
        true,
        directory.registeredProject(sessionId) ? undefined : root,
        [root],
      ),
    receipt: (deviceId: string, inputId: string) =>
      directory.inputReservation(
        key(inputId),
        [root.rootId],
        "mobile:" + deviceId,
        undefined,
        false,
        undefined,
        [root],
      ),
    /** One action on the Session's queue; the row belongs to the device that added it. */
    queue(deviceId: string, action: object) {
      const found = directory.directory.run({
        kind: "inventory",
        projects: ["project-a"],
        sessionId,
      });
      if (found.kind !== "inventory") throw new Error("Expected the registered Session");
      const answer = directory.directory.run({
        kind: "write",
        view: {
          ...found.rows[0]!,
          defaults: { user: {} },
          pendingApprovals: 0,
          pendingQuestions: 0,
        } as never,
        change: {
          method: "queue",
          input: { hostId: directory.hostId, sessionId, action } as never,
        },
        principal: "mobile:" + deviceId,
        ownership: { owner: "connection", active: ["connection"] },
      });
      if (answer.kind !== "result") throw new Error("Queue answered " + answer.kind);
      return answer.result as SessionV3Result<"session-v2/sessions/queue">;
    },
    /** The first input runs, which registers the Session. */
    register(inputId: string, token: string) {
      const manager = new SessionManager(sessions);
      const session = manager.create(dir, "fixture", "openai", sessionId);
      manager.saveStateOrUpdateFields(session.state, {
        project: { projectId: "project-a", mainRootId: root.rootId },
      });
      directory.register({ sessionId, projectId: "project-a", createdAt: session.state.startedAt });
      expect(directory.rememberInput(key(inputId), token, "turn-" + inputId)).toBe(
        "turn-" + inputId,
      );
    },
  };
}

const interruptions = {
  "within the grant": () => {},
  "after the grant ended": (host: ReturnType<typeof computer>) => host.wait(61_000),
  "after the computer restarted": (host: ReturnType<typeof computer>) => host.restart(),
  "after a revocation": (host: ReturnType<typeof computer>, id: string) => host.revoke(id),
};

const phoneChecks = test.each(
  (["account", "lan"] as const).flatMap((route) =>
    (Object.keys(interruptions) as (keyof typeof interruptions)[])
      .filter((when) => route === "account" || when !== "after a revocation")
      .map((when) => [route, when] as const),
  ),
);

phoneChecks("a returning phone keeps its queued message: %s, %s", async (route, when) => {
  const host = computer();
  const before = await host.signIn[route]("lease-1");
  const first = host.submit(before, "first");
  if (first?.kind !== "reserved") throw new Error("Expected a reservation");
  host.register("first", first.token);
  const { generation } = host.queue(before, { kind: "read" });
  const item = { id: "waiting", inputId: "waiting", text: "next", payload: { text: "next" } };
  host.queue(before, { kind: "enqueue", generation, item });

  interruptions[when](host, before);
  const after = await host.signIn[route]("lease-2");
  const same = when !== "after a revocation";
  const { version, items } = host.queue(after, { kind: "read" });
  expect(items).toMatchObject([{ id: "waiting", status: "queued", mine: same }]);
  // Only the owner sees what it would run with, and may take it out of the queue to run it.
  expect(items[0]!.payload).toEqual(same ? item.payload : undefined);
  const claim = () =>
    host.queue(after, {
      kind: "claim",
      generation,
      id: "waiting",
      mode: "send",
      expected: version,
    });
  if (same) expect(claim().token).toBeString();
  else expect(claim).toThrow("conflict");
});

test("only a sign-out or revocation takes the files of queued messages from a phone", async () => {
  const dir = mkdtempSync(join(tmpdir(), "codeshell-device-files-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  let now = Date.now();
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  cleanups.push(() => clock.mockRestore());
  const calls: unknown[] = [];
  const host = new RemoteHostManager({
    devices: new TrustedDeviceStore(join(dir, "devices.json")),
    onClientEvent() {},
    uploads: {
      revokeDevice: async (id: string, keepQueued: boolean) => void calls.push([id, keepQueued]),
      restoreDevice: (id: string) => void calls.push([id, "restored"]),
    } as never,
  });
  host.setAccountRelayAccess({
    hostId: "host-a",
    environmentId: "env-a",
    accountId: "account-a",
    listProjects: async () => [],
    redeem: async (handoff) => ({
      authorizationId: "auth-a",
      authorizationKind: "passkey-remote",
      sourceKind: "browser",
      clientKind: "native-app",
      accountId: "account-a",
      rootSessionId: "root-session-a",
      hostId: "host-a",
      environmentId: "env-a",
      leaseId: handoff,
      expiresAt: now + 60_000,
    }),
  });
  const { accountAccess } = host as unknown as { accountAccess: AccountRelayAccessGate };
  cleanups.push(() => accountAccess.clear());
  const { deviceId: id } = await accountAccess.exchange("lease-1", "native-app");
  now += 61_000;
  expect((await accountAccess.exchange("lease-2", "native-app")).deviceId).toBe(id);
  host.revokeDevice(id);
  expect(calls).toEqual([
    [id, "restored"],
    [id, true],
    [id, "restored"],
    [id, false],
  ]);
});

phoneChecks("a returning phone finds its own receipts: %s, %s", async (route, when) => {
  const host = computer();
  const before = await host.signIn[route]("lease-1");
  const first = host.submit(before, "first");
  if (first?.kind !== "reserved") throw new Error("Expected a reservation");

  // The answer to the first message of a new Session is lost.
  interruptions[when](host, before);
  const after = await host.signIn[route]("lease-2");
  const same = when !== "after a revocation";
  expect(after === before).toBe(same);
  if (same) expect(host.receipt(after, "first")).toMatchObject({ kind: "existing" });
  else expect(host.receipt(after, "first")).toBeNull();

  // Registered Session: a message with a lost answer, and one that never arrived.
  host.register("first", first.token);
  expect(host.submit(before, "second")).toMatchObject({ kind: "reserved" });
  expect(host.receipt(after, "second")).toMatchObject({ kind: same ? "existing" : "conflict" });
  expect(host.receipt(after, "never-arrived")).toEqual({ kind: "missing" });
  // Sending again never makes the computer take the same message twice.
  expect(host.submit(after, "second")).toMatchObject({ kind: same ? "existing" : "conflict" });
});
