import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@cjhyy/code-shell-core";
import { SessionV2Directory } from "@cjhyy/code-shell-host/session-v2";
import { AccountRelayAccessGate } from "./account-relay-access.js";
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

test.each(
  (["account", "lan"] as const).flatMap((route) =>
    (Object.keys(interruptions) as (keyof typeof interruptions)[])
      .filter((when) => route === "account" || when !== "after a revocation")
      .map((when) => [route, when] as const),
  ),
)("a returning phone finds its own receipts: %s, %s", async (route, when) => {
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
