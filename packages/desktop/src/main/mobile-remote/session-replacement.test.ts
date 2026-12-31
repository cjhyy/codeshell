import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@cjhyy/code-shell-core";
import {
  sessionAccessRevoked,
  unassignedSessionProject,
  type MobileSessionReadReply,
  type SessionInputKey,
} from "@cjhyy/code-shell-core/session-v2";
import {
  PendingMobileApprovals,
  type MobileServerEvent,
} from "@cjhyy/code-shell-server/mobile-remote";
import {
  MobileRemoteOrchestrator,
  type MobileRemoteOrchestratorDeps,
} from "../mobile-remote-orchestrator.js";
import { __resetProjectStoreForTest } from "../project-store.js";
import { submitPhoneSessionInput } from "./session-v2-input.js";

// The project store keeps the home it was first used with, also that of another suite.
let home: string;
let previousHome: string | undefined;
beforeEach(() => {
  previousHome = process.env.CODE_SHELL_HOME;
  home = mkdtempSync(join(tmpdir(), "codeshell-session-replacement-"));
  process.env.CODE_SHELL_HOME = home;
  __resetProjectStoreForTest();
});
afterEach(() => {
  if (previousHome === undefined) delete process.env.CODE_SHELL_HOME;
  else process.env.CODE_SHELL_HOME = previousHome;
  __resetProjectStoreForTest();
  rmSync(home, { recursive: true, force: true });
});

const lifetime = new AbortController().signal;
/** What the Host answers about a Session it never registered. */
const noRecord: MobileSessionReadReply = {
  error: { code: sessionAccessRevoked, message: "Session unavailable" },
};

function desktop(
  lookupInput?: MobileRemoteOrchestratorDeps["lookupInput"],
  runtime: Partial<MobileRemoteOrchestratorDeps> = {},
) {
  const sent: MobileServerEvent[] = [];
  const started: unknown[] = [];
  const reply = (_: string, event: MobileServerEvent) => sent.push(event);
  const orchestrator = new MobileRemoteOrchestrator({
    remote: {
      hasAuthenticatedViewer: () => true,
      sendToDevice: reply,
      sendToViewer: reply,
      broadcast() {},
      broadcastRaw() {},
      sendRawToDevice() {},
    },
    uploads: { holdsInput: () => false },
    pendingApprovals: new PendingMobileApprovals(),
    getBridge: () => ({
      panelOwnerWebContentsId: () => undefined,
      sessionPanelOwnerRevision: () => 0,
      getLastRunContext: () => ({}),
      injectWorkerMessage: (line: string) => started.push(line),
    }),
    broadcastToWindows() {},
    lookupInput,
    ...runtime,
  } as unknown as MobileRemoteOrchestratorDeps);
  let request = 0;
  /** The key of the new Session's first input, or the reason why there is no Session. */
  const create = async (viewerId: string, unanswered?: SessionInputKey[], deviceId = "phone") => {
    const clientRequestId = `create-${++request}`;
    await orchestrator.handleMobileClientEvent({
      type: "session.create",
      projectId: null,
      clientRequestId,
      viewerId,
      deviceId,
      ...(unanswered && { unanswered }),
    });
    const answer = sent.find(
      (event) => "clientRequestId" in event && event.clientRequestId === clientRequestId,
    );
    if (answer?.type !== "chat.accepted") return { answer };
    const key: SessionInputKey = {
      hostId: "host",
      projectId: unassignedSessionProject,
      sessionId: answer.sessionId!,
      operationId: "first",
      inputId: `input-${request}`,
    };
    return { answer, key };
  };
  return {
    orchestrator,
    started,
    create,
    /** An ordinary new Session: the key of its first input. */
    async open(viewerId: string, deviceId?: string) {
      const { answer, key } = await create(viewerId, undefined, deviceId);
      expect(answer).toMatchObject({ type: "chat.accepted" });
      return key!;
    },
    capture: (viewerId: string, key: SessionInputKey, deviceId = "phone") =>
      orchestrator.captureSessionV2Input(viewerId, deviceId, key, lifetime),
  };
}

test("an unassigned first input retains its authority when the external runtime creates the Session", async () => {
  let owner: number | undefined;
  let folder: string | undefined;
  const sent: string[] = [];
  const host = desktop(undefined, {
    getBridge: () =>
      ({
        panelOwnerWebContentsId: () => owner,
        sessionPanelOwnerRevision: () => 0,
        getLastRunContext: () => ({}),
      }) as never,
    startMobileRuntime: async ({ sessionId, cwd, modelKey, assertCurrent }) => {
      assertCurrent();
      new SessionManager().create(cwd, modelKey, "codex", sessionId);
      folder = cwd;
      owner = 1;
    },
    externalRuntimeMirror: {
      subscribe: () => () => {},
      hasSession: () => !!owner,
      runtimeEpoch: () => owner,
      getCwd: () => folder,
    } as never,
    getExternalRuntimeControl: () =>
      ({
        isEnabled: () => true,
        epoch: 1,
        async send(
          id: string,
          _input: unknown,
          _owner: number,
          _goal: unknown,
          hooks: {
            beforeInput(): Promise<void>;
            assertInputOwner(): void;
            accepted(): void;
          },
        ) {
          await hooks.beforeInput();
          hooks.assertInputOwner();
          sent.push(id);
          hooks.accepted();
          return { ok: true, reason: "completed" };
        },
      }) as never,
  });
  const key = await host.open("tab");
  const authority = await host.capture("tab", key);
  try {
    const result = await host.orchestrator.submitSessionInput(
      {
        viewerId: "tab",
        deviceId: "phone",
        sessionVersion: 3,
        key,
        input: { text: "hello", modelKey: "codex/test" },
      },
      "reserved",
      authority,
    );
    expect(result).toMatchObject({ status: "accepted" });
    expect(sent).toEqual([key.sessionId]);
  } finally {
    authority.release();
  }
});

test("a replaced new Session takes no message any more, not even one that is being admitted", async () => {
  const asked: SessionInputKey[] = [];
  const host = desktop(async (_, key) => {
    asked.push(key);
    return noRecord;
  });
  const first = await host.open("old-tab");
  const reserving = Promise.withResolvers<void>();
  const admission = Promise.withResolvers<void>();
  const rejected: string[] = [];
  const send = () =>
    submitPhoneSessionInput(
      {
        lookup: async () =>
          rejected.length ? { result: { ...first, status: "rejected", message: "" } } : noRecord,
        capture: (...args) => host.orchestrator.captureSessionV2Input(...args),
        async reserve() {
          reserving.resolve();
          await admission.promise;
          return { token: "reserved" };
        },
        dispatch: (...args) => host.orchestrator.submitSessionInput(...args),
        async reject(_, token) {
          rejected.push(token);
        },
      },
      {
        viewerId: "old-tab",
        deviceId: "phone",
        params: { ...first, channel: "mobile", input: { text: "hello" } },
      },
      lifetime,
    );
  const admitting = send();
  await reserving.promise;

  const next = await host.create("new-tab", [first]);
  expect(next.answer).toMatchObject({ type: "chat.accepted" });
  expect(next.key!.sessionId).not.toBe(first.sessionId);
  expect(asked).toEqual([first]);

  admission.resolve();
  expect(await admitting).toMatchObject({ result: { receipt: { status: "rejected" } } });
  rejected.length = 0;
  expect(await send()).toMatchObject({ error: { code: sessionAccessRevoked } });
  expect(host.started).toEqual([]);
  (await host.capture("new-tab", next.key!)).release();
});

test.each([
  ["arrived", { status: "accepted", turnId: "turn" }],
  ["may have arrived", { status: "unknown" }],
  ["cannot be looked up", undefined],
])("no second Session is made when the first message %s", async (_, receipt) => {
  const host = desktop(async (_device, key) =>
    receipt
      ? { result: { ...key, ...receipt } as never }
      : { error: { code: -32000, message: "storage is busy" } },
  );
  const key = await host.open("old-tab");
  const next = await host.create("new-tab", [key]);
  expect(next.answer).toMatchObject({ type: "error", message: expect.any(String) });
  await expect(host.capture("new-tab", key)).rejects.toThrow();
});

test("a refused message does not keep a new Session from being replaced", async () => {
  const host = desktop(async (_, key) => ({
    result: { ...key, status: "rejected", message: "Model unavailable" },
  }));
  const key = await host.open("old-tab");
  expect((await host.create("new-tab", [key])).answer).toMatchObject({ type: "chat.accepted" });
});

test("no second Session is made for one that was registered, or without a way to look", async () => {
  let asked = 0;
  const host = desktop(async () => {
    asked++;
    return noRecord;
  });
  const key = await host.open("old-tab");
  const manager = new SessionManager();
  manager.create("/fixture", "synthetic", "openai", key.sessionId);
  expect((await host.create("new-tab", [key])).answer).toMatchObject({ type: "error" });
  expect(asked).toBe(0);

  const blind = desktop();
  const other = await blind.open("old-tab");
  expect((await blind.create("new-tab", [other])).answer).toMatchObject({ type: "error" });
});

test.each(["before", "during"])(
  "a Session whose state becomes unreadable %s receipt lookup cannot be replaced",
  async (when) => {
    const manager = new SessionManager();
    const damaged = (id: string) => {
      manager.create("/fixture", "synthetic", "openai", id);
      writeFileSync(join(manager.getStorageDir(), id, "state.json"), "{");
    };
    const host = desktop(async (_, input) => {
      if (when === "during") damaged(input.sessionId);
      return noRecord;
    });
    const key = await host.open("old-tab");
    if (when === "before") damaged(key.sessionId);
    const { answer } = await host.create("new-tab", [key]);
    expect(answer).toMatchObject({ type: "error" });
  },
);

test("a replacement neither takes over a newer choice nor touches another phone's Session", async () => {
  let chosen: SessionInputKey | undefined;
  const host = desktop(async (_, input) => {
    if (input.sessionId === key.sessionId) chosen = await host.open("new-tab");
    return noRecord;
  });
  const theirs = await host.open("their-tab", "other-phone");
  const key = await host.open("old-tab");
  expect((await host.create("new-tab", [theirs])).answer).toMatchObject({ type: "chat.accepted" });
  (await host.capture("their-tab", theirs, "other-phone")).release();

  expect(chosen).toBeUndefined();
  expect((await host.create("new-tab", [key])).answer).toMatchObject({ type: "error" });
  (await host.capture("new-tab", chosen!)).release();
});

test("input waits for the matching in-progress selection and preserves its actual refusal", async () => {
  const host = desktop();
  const key = await host.open("old-tab");
  new SessionManager().create("/fixture", "synthetic", "openai", key.sessionId);
  const commands = (host.orchestrator as any).externalCommands;
  let release!: () => void;
  const delay = new Promise<void>((resolve) => {
    release = resolve;
  });
  commands.deps.authority = async () => {
    await delay;
    throw Error("test project denied");
  };
  const selecting = commands.observe({
    type: "session.select",
    sessionId: key.sessionId,
    viewerId: "new-tab",
    deviceId: "phone",
  });
  const capture = host.capture("new-tab", key).then(
    () => "granted",
    (error) => error.message,
  );
  release();
  await selecting;
  expect(await capture).toBe("test project denied");
  expect(host.started).toEqual([]);
});

test("a zero-turn file left by a refused first input keeps the minted root for another reservation", async () => {
  const host = desktop();
  const key = await host.open("phone-tab");
  const first = await host.capture("phone-tab", key);
  try {
    expect(first.draft).toBeDefined();
    new SessionManager().create(first.cwd, "synthetic", "openai", key.sessionId);
  } finally {
    first.release();
  }
  const next = await host.capture("phone-tab", {
    ...key,
    inputId: "second",
    operationId: "second",
  });
  try {
    expect(next.draft).toEqual(first.draft);
    next.assertCurrent();
  } finally {
    next.release();
  }
});
