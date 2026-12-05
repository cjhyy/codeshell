import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultSandboxConfig } from "../tool-system/sandbox/index.js";
import { registerProvider } from "../llm/client-factory.js";
import { LLMClientBase } from "../llm/client-base.js";
import { SessionManager } from "../session/session-manager.js";
import { ChatSessionManager } from "./chat-session-manager.js";
import { AgentServer } from "./server.js";
import { createClient, createServer } from "./factories.js";
import { createInProcessTransport } from "./transport.js";
import { compileComposition } from "../composition/compiler.js";

const provider = "permission-profile-fixture";
const holds = new Map<string, { ready: () => void; release: Promise<void> }>();
class ProfileFixtureModel extends LLMClientBase {
  protected initClient() {}
  async createMessage() {
    const hold = holds.get(this.model);
    hold?.ready();
    await hold?.release;
    return {
      text: "Fixture answer",
      toolCalls: [],
      stopReason: "stop" as const,
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    };
  }
}
registerProvider(provider, ProfileFixtureModel);

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test("the native query reads the resolved profile during the actual run and after close", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeshell-permission-profile-"));
  const ready = deferred();
  const release = deferred();
  holds.set(root, { ready: ready.resolve, release: release.promise });
  const store = new SessionManager(join(root, "sessions"));
  const [serverTransport, clientTransport] = createInProcessTransport();
  const server = createServer({
    transport: serverTransport,
    cwd: root,
    llm: { provider, model: root, apiKey: "synthetic-fixture" },
    engineOverrides: {
      sandbox: { ...defaultSandboxConfig("off"), network: "deny" },
      sessionStorageDir: store.getStorageDir(),
      settingsScope: "isolated",
    },
  });
  const client = createClient({ transport: clientTransport });
  let running: ReturnType<typeof client.run> | undefined;
  try {
    running = client.run({
      sessionId: "profile-fixture",
      task: "Use the fixture model",
      permissionMode: "acceptEdits",
      planMode: true,
    });
    await Promise.race([
      ready.promise,
      running.then(() => {
        throw new Error("Run finished before the test model was entered");
      }),
    ]);
    const profile = (await client.query("permission_profile", "profile-fixture")).data;
    const eligible = (profile as { eligibleTools: string[] }).eligibleTools;
    expect(eligible).toContain("Read");
    expect(eligible).not.toContain("Write");
    expect(profile).toMatchObject({
      runId: store.readSessionState("profile-fixture")?.runId,
      permissionMode: "plan",
      planMode: true,
      sandbox: {
        name: "configured",
        requestedMode: "off",
        backend: "off",
        requestedNetwork: "deny",
        effectiveNetwork: "unrestricted",
      },
    });
    const detail = (await client.query("session_detail", "profile-fixture")).data as {
      state: object;
    };
    expect(detail.state).not.toHaveProperty("runPermissionProfile");
    release.resolve();
    await running;
    client.close();
    await server.close();
    expect(store.readSessionState("profile-fixture")?.runPermissionProfile).toEqual(profile);
  } finally {
    release.resolve();
    await running?.catch(() => {});
    client.close();
    await server.close();
    holds.delete(root);
    rmSync(root, { recursive: true, force: true });
  }
});

test("cold queries stay in the authenticated identity and omit stale and hidden snapshots", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeshell-permission-profile-identities-"));
  class ReadOnlySessions extends ChatSessionManager {
    override async closeAllAsync() {}
  }
  const manager = new ReadOnlySessions({
    runtime: {} as never,
    dataRoot: root,
    sessionStorageDir: join(root, "local"),
    engineFactory() {
      throw new Error("A profile lookup must not create an engine");
    },
  });
  const local = new SessionManager(join(root, "local"));
  const remote = new SessionManager(join(root, "identities", "second", "sessions"));
  const sessionId = "shared-name";
  for (const store of [local, remote]) store.create(root, "fixture", provider, sessionId);
  const profile = {
    version: 1 as const,
    runId: "active",
    permissionMode: "default" as const,
    planMode: false,
    sandbox: {
      name: "configured" as const,
      requestedMode: "off" as const,
      effectiveMode: "off" as const,
      backend: "off" as const,
      requestedNetwork: "allow" as const,
      effectiveNetwork: "unrestricted" as const,
      managedOfflineShell: false,
    },
    eligibleTools: ["RemoteOnly"],
    eligibleToolCount: 1,
  };
  remote.updateSessionState(sessionId, { runId: "active", runPermissionProfile: profile });
  local.updateSessionState(sessionId, { runId: "newer", runPermissionProfile: profile });
  remote.create(root, "fixture", provider, "private-kind", null, undefined, "review");
  let identity = "local";
  const [serverTransport, clientTransport] = createInProcessTransport();
  const server = new AgentServer({
    transport: serverTransport,
    chatManager: manager,
    connectionId: "profile-reader",
    resolveIdentity: () => identity,
    composition: compileComposition({
      modules: [{ id: "review", protocol: { hiddenSessionKinds: ["review"] } }],
    }),
  });
  const client = createClient({ transport: clientTransport });
  try {
    expect((await client.query("permission_profile", sessionId)).data).toBeNull();
    identity = "second";
    expect((await client.query("permission_profile", sessionId)).data).toEqual(profile);
    await expect(client.query("permission_profile", "private-kind")).rejects.toThrow(
      "Session not found",
    );
    await expect(client.query("permission_profile", "../out-of-scope")).rejects.toThrow(
      "valid sessionId",
    );
  } finally {
    client.close();
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});
