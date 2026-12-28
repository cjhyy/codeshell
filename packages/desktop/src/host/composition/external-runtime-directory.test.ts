import { afterEach, expect, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MessageChannel } from "node:worker_threads";
import { readOutputJournal, SessionOutputJournal } from "@cjhyy/code-shell-core/internal";
import { SessionManager, sessionsRoot, type StreamEvent } from "@cjhyy/code-shell-core";
import { SessionCommandQueue } from "@cjhyy/code-shell-host/session-v2";
import {
  ExternalRuntimeDirectory,
  createExternalRuntimeCommands,
  readExternalRuntimeBinding,
  ExternalRuntimeMirror,
  createExternalRuntimeHostSubmission,
} from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import { ExternalRuntimeService } from "../../main/external-runtime-service.js";
import {
  cleanupHistoryFixtures,
  home,
  reader,
  everyTurn,
} from "../../../../host/src/services/session-history-pages.fixture.js";
function journalReasons(sessionId: string) {
  try {
    const { pages } = reader({ ...home(), root: sessionsRoot() });
    return everyTurn(pages, { sessionId, sortDirection: "asc" }).map((turn) => turn.reason);
  } finally {
    cleanupHistoryFixtures();
  }
}
import { externalRuntimeCatalogOperations } from "./external-runtime-catalog.js";
import { createHostedExternalRuntime } from "./external-runtime-lifecycle.js";
import { HostedExternalRuntimePorts } from "./external-runtime-port.js";
import { HostedExternalRuntimeScopes } from "./external-runtime-scopes.js";
import { serveExternalRuntimeControl } from "./external-runtime-control-port.js";
import { NativeExternalRuntimePorts } from "../../main/desktop-host/external-runtime-authority-port.js";
import { ExternalProjectTrust } from "./external-project-trust.js";
import { OutputHistoryFence } from "../../shared/output-history-fence.js";
import { ExternalRuntimeApprovals } from "../../main/external-runtime-approvals.js";
import { bindHostedExternalRuntime } from "../../main/shell/hosted-external-runtime.js";
import { nodePrivatePort } from "../native-peer.js";

const fixtures: Array<{ root: string; service: ExternalRuntimeService }> = [];

afterEach(async () => {
  for (const { root, service } of fixtures.splice(0)) {
    await service.stopAll();
    rmSync(root, { recursive: true, force: true });
  }
});

function fixture(deps: Partial<ConstructorParameters<typeof ExternalRuntimeService>[0]> = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cs-runtime-directory-")));
  const descriptors = join(root, "external-runtimes");
  mkdirSync(descriptors);
  const installed = join(root, "fixture-codex");
  const launches = join(root, "launches");
  const messages = join(root, "messages");
  const probeRelease = join(root, "release-probe");
  const resumeReply = join(root, "resume-reply");
  const events: StreamEvent[] = [];
  const claims: string[] = [];
  const released: string[] = [];
  const directory = new ExternalRuntimeDirectory(root, {
    PATH: root,
    OPENAI_API_KEY: "fixture-only",
  });
  const service = new ExternalRuntimeService({
    featureFlags: () => ({ external_agent_runtime: true, external_host_tools: true }),
    readMainAuthority: () => ({ projectTrusted: true }),
    admitRuntime: directory.admit.bind(directory),
    prepareRuntimeLaunch: async () => {
      throw new Error("Built-in launch must not be used");
    },
    registerSession: (id) => {
      claims.push(id);
    },
    releaseSession: (id) => {
      released.push(id);
    },
    emit: (_id, event) => {
      events.push(event);
    },
    ...deps,
  });
  fixtures.push({ root, service });
  const commands = createExternalRuntimeCommands(service).methods;
  const request = {
    kind: "codex" as const,
    runtimeId: "local-codex",
    cwd: root,
    sessionId: crypto.randomUUID(),
  };
  const descriptor = {
    id: request.runtimeId,
    displayName: "Local fixture",
    protocol: "codex-app-server",
    launch: { command: "fixture-codex", args: ["app-server"] },
    minimumVersion: "0.162.0",
    options: ["resume"],
    capabilities: { toolResultImages: true, steer: true },
  };
  const write = (data: Record<string, unknown> = descriptor, file = "local.json") =>
    writeFileSync(join(descriptors, file), JSON.stringify(data));
  const review = () => {
    const entry = directory
      .inspect()
      .find((row) => "review" in row && row.review.source === "local.json");
    if (!entry || !("review" in entry)) throw new Error("No review for fixture");
    return entry.review;
  };
  const install = (
    version = "0.200.0",
    waitForRelease = false,
    holdInitialize = false,
    supportsSteer = false,
  ) =>
    writeFileSync(
      installed,
      `#!${process.execPath}
import { createInterface } from "node:readline";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
appendFileSync(${JSON.stringify(launches)}, process.argv[2] + "\\n");
if (process.env.OPENAI_API_KEY) throw Error("Inherited credential");
if (process.argv.includes("--version")) {
  while (${waitForRelease} && !existsSync(${JSON.stringify(probeRelease)})) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  console.log("fixture " + ${JSON.stringify(version)});
  process.exit();
}
const send = value => process.stdout.write(JSON.stringify(value) + "\\n");
let attempt = 0;
createInterface({ input: process.stdin }).on("line", line => {
  const m = JSON.parse(line);
  appendFileSync(${JSON.stringify(messages)}, m.method + "\\n");
  const reply = (result) => send({ id: m.id, result });
  if (m.method === "initialize" && ${holdInitialize}) return;
  if (m.method === "initialize") return reply({
    userAgent: "fixture/0.200.0", capabilities: { steer: ${supportsSteer}, toolResultImages: false },
  });
  if (m.method === "config/read") return reply({ config: { mcp_servers: { codeshell_tools: {} } } });
  if (m.method === "model/list") return reply({
    data: [{ model: "fixture-model", displayName: "Fixture Model", supportsVision: false }],
    nextCursor: null,
  });
  if (m.method === "thread/resume" && existsSync(${JSON.stringify(resumeReply)})) {
    if (readFileSync(${JSON.stringify(resumeReply)}, "utf8") === "refused")
      return send({ id: m.id, error: { code: -32602, message: "fixture thread not found" } });
    return reply({ thread: { id: "unconfirmed-thread" } });
  }
  if (m.method === "thread/start" || m.method === "thread/resume")
    return reply({ thread: { id: "fixture-thread" }, sandbox: { type: "readOnly" } });
  if (m.method === "turn/interrupt") {
    reply({});
    return send({method:"turn/completed",params:{threadId:"fixture-thread",turn:{id:"turn-"+attempt,status:"interrupted"}}});
  }
  if (m.method !== "turn/start") return;
  const id = "turn-" + ++attempt;
  reply({ turn: { id } });
  send({ method: "turn/started", params: { threadId: "fixture-thread", turn: { id } } });
  const text = m.params.input[0].text;
  if (text === "ask") return send({
    id: 700, method: "item/tool/requestUserInput",
    params: { questions: [{ id: "q", question: "Confirm fixture preference" }] },
  });
  if (text === "hold") return;
  if (text === "lost") {
    send({ method:"item/agentMessage/delta", params:{threadId:"fixture-thread",turnId:id,itemId:"a",delta:"partial"} });
    return setTimeout(() => process.exit(2), 20);
  }
  const turn = { id, status: text === "fail" ? "failed" : "completed",
    ...(text === "fail" ? { error: { message: "fixture failure" } } : {}) };
  const result = { method: "turn/completed", params: { threadId: "fixture-thread", turn } };
  send(result);
  send(result);
});
`,
      { mode: 0o700 },
    );
  return {
    root,
    probeRelease,
    resumeReply,
    descriptors,
    launches,
    messages,
    directory,
    service,
    commands,
    request,
    descriptor,
    write,
    review,
    install,
    claims,
    released,
    events,
  };
}

test("an external phone input takes its Host slot exactly once before runtime submission", async () => {
  const { service, request } = fixture();
  const commands = new SessionCommandQueue();
  const slot = await commands.lease(request.sessionId, 10_000);
  let taken = false;
  const order: string[] = [];
  const control = createExternalRuntimeCommands(service, undefined, {
    commands,
    pendingMobileStop: () => slot.pendingStop(),
    takeMobileInput(token) {
      if (taken || token !== "reserved") throw Error("stale token");
      slot.assertCurrent();
      slot.release();
      taken = true;
      order.push("take");
    },
  });
  service.send = async () => {
    order.push("send");
    return { ok: true, reason: "completed", text: "" };
  };
  const submit = () => control.methods.send(request.sessionId, { text: "hi", sessionInputToken: "reserved" });
  const finish = commands.beginStop({ sessionId: request.sessionId, expectedRunId: "old" })!;
  const sending = submit();
  expect(order).toEqual([]);
  finish({ stopped: false });
  await sending;
  await expect(submit()).rejects.toThrow("stale token");
  expect(order).toEqual(["take", "send"]);
  expect(commands.size).toBe(0);
});

test("local review binds Host startup to the same bytes and rejects changed, replaced and revoked approvals", async () => {
  const f = fixture();
  f.install();
  f.write();
  expect(f.directory.inspect()[0]).toMatchObject({ state: "pending" });
  await expect(f.commands.ensure(f.request)).rejects.toThrow(/awaiting local approval/);
  expect(existsSync(f.launches)).toBe(false);
  expect(f.claims).toEqual([]);

  const original = f.review();
  appendFileSync(join(f.descriptors, "local.json"), " ");
  expect(() => f.directory.approve(original)).toThrow(/changed/);
  f.directory.approve(f.review());
  const session = await f.service.ensure(f.request);
  expect(session.runtimeId).toBe("local-codex");
  expect(session.capabilities).toMatchObject({ steer: false, toolResultImages: false });
  expect(session.steer).toBeUndefined();
  await expect(
    f.commands.ensureContinuation({ ...f.request, runtimeId: undefined }),
  ).rejects.toThrow(/locally approved runtime/);
  expect(readFileSync(f.launches, "utf8")).toBe("--version\napp-server\n");

  const replacement = join(f.descriptors, "replacement");
  writeFileSync(replacement, readFileSync(join(f.descriptors, "local.json")));
  renameSync(replacement, join(f.descriptors, "local.json"));
  expect(f.directory.inspect()[0]).toMatchObject({ state: "changed" });
  await expect(f.commands.send(f.request.sessionId, "stale")).rejects.toMatchObject({
    code: "EXTERNAL_RUNTIME_APPROVAL_REVOKED",
  });
  await f.commands.stop(f.request.sessionId);
  expect(f.released).toEqual([f.request.sessionId]);
  expect(readFileSync(f.messages, "utf8")).not.toContain("turn/start");

  f.directory.approve(f.review());
  await f.commands.ensure(f.request);
  f.directory.revoke("local.json");
  expect(f.directory.inspect()[0]).toMatchObject({ state: "pending" });
  await expect(f.commands.ensure(f.request)).rejects.toThrow(/awaiting local approval/);
  expect(f.released).toEqual([f.request.sessionId, f.request.sessionId]);
  expect(readFileSync(f.messages, "utf8")).not.toContain("thread/resume");
});

async function waitForFixture(check: () => boolean) {
  for (let attempt = 0; attempt < 400; attempt++) {
    if (check()) return;
    await Bun.sleep(10);
  }
  throw new Error("Fixture observation timed out");
}

test.each(["version", "initialize"])("revocation cancels a pending %s", async (stage) => {
  const f = fixture();
  f.install("0.200.0", stage === "version", stage === "initialize");
  f.write();
  f.directory.approve(f.review());
  const starting = f.commands.ensure(f.request).catch((error: unknown) => error);
  await waitForFixture(() => existsSync(stage === "version" ? f.launches : f.messages));
  f.directory.revoke("local.json");
  expect(await starting).toMatchObject({ code: "EXTERNAL_RUNTIME_APPROVAL_REVOKED" });
  expect(f.claims).toEqual(stage === "version" ? [] : [f.request.sessionId]);
  expect(f.released).toEqual(f.claims);
  expect(f.service.view(f.request.sessionId)?.live).not.toBe(true);
  expect(readExternalRuntimeBinding(f.request.sessionId)).toBeUndefined();
});

test("revocation closes an active turn, its approval and the old generation's queue", async () => {
  const pending = Promise.withResolvers<{ approved: boolean }>();
  let asked = false;
  let cancelled = 0;
  const f = fixture({
    requestApproval: () => {
      asked = true;
      return pending.promise;
    },
    cancelApprovals: () => {
      if (!asked) return;
      cancelled++;
      pending.resolve({ approved: false });
    },
  });
  f.install();
  f.write();
  f.directory.approve(f.review());
  const id = f.request.sessionId;
  await f.commands.ensure(f.request);
  const active = f.commands.send(id, { text: "ask", clientMessageId: "active" });
  await waitForFixture(() => asked);
  const oldBinding = readExternalRuntimeBinding(id);
  expect(oldBinding?.runtimeSessionId).toBe("fixture-thread");
  const queued = f.commands
    .send(id, { text: "next", clientMessageId: "queue" })
    .catch((error: unknown) => error);
  f.directory.revoke("local.json");
  expect(await active).toMatchObject({ reason: "aborted_streaming" });
  expect(await queued).toMatchObject({ code: "EXTERNAL_RUNTIME_APPROVAL_REVOKED" });
  await f.commands.stop(id);
  expect(cancelled).toBeGreaterThan(0);
  expect(f.released).toEqual([id]);
  expect(readExternalRuntimeBinding(id)).toEqual(oldBinding);
  expect(readFileSync(f.messages, "utf8").match(/turn\/start/g)).toHaveLength(1);
  expect(
    f.events.filter((event) => event.type === "turn_complete").map(({ reason }) => reason),
  ).toEqual(["aborted_streaming"]);
});

test("Host continuation preserves the old binding after refusal and ambiguous replies", async () => {
  const f = fixture();
  f.install();
  f.write();
  f.directory.approve(f.review());
  const id = f.request.sessionId;
  await expect(f.commands.ensureContinuation(f.request)).rejects.toMatchObject({
    code: "EXTERNAL_RUNTIME_CONTINUATION_UNAVAILABLE",
  });
  await f.commands.ensure(f.request);
  expect(readExternalRuntimeBinding(id)).toBeUndefined();
  await f.commands.send(id, { text: "first", clientMessageId: "first" });
  const binding = readExternalRuntimeBinding(id);
  expect(binding?.runtimeSessionId).toBe("fixture-thread");
  await f.commands.stop(id);
  for (const [mode, code] of [
    ["refused", "EXTERNAL_RUNTIME_CONTINUATION_REFUSED"],
    ["unknown", "EXTERNAL_RUNTIME_CONTINUATION_UNKNOWN"],
  ]) {
    writeFileSync(f.resumeReply, mode);
    await expect(f.commands.ensureContinuation(f.request)).rejects.toMatchObject({ code });
    expect(readExternalRuntimeBinding(id)).toEqual(binding);
    expect(f.service.view(id)?.live).not.toBe(true);
  }
  rmSync(f.resumeReply);
  expect(await f.commands.ensureContinuation(f.request)).toMatchObject({
    runtimeSessionId: binding?.runtimeSessionId,
    continuation: "confirmed",
  });
  expect(readFileSync(f.messages, "utf8").match(/thread\/start/g)).toHaveLength(1);
});

test("production private Host admits a local owner separately from workspace authority and shares its catalog and ledger", async () => {
  const f = fixture();
  f.install();
  symlinkSync(join(f.root, "fixture-codex"), join(f.root, "codex"));
  f.write({
    ...f.descriptor,
    modelSource: "runtime",
    options: ["model", "resume"],
  });
  const catalog = externalRuntimeCatalogOperations(f.directory, () => true);
  expect(await catalog["external-runtime/available"]({ searchPath: f.root })).toEqual(["codex"]);
  expect(f.directory.inspect()[0]).toMatchObject({ state: "pending" });
  expect(existsSync(f.launches)).toBe(false);

  const history = new OutputHistoryFence();
  const drain = async () => {};
  const hostPorts = new HostedExternalRuntimePorts(
    drain,
    history,
    new ExternalProjectTrust(async () => "trusted"),
  );
  const mainPorts = new NativeExternalRuntimePorts();
  const scopes = new HostedExternalRuntimeScopes(hostPorts, drain);
  const mainChannel = new MessageChannel();
  const flags = () => ({ external_agent_runtime: true, external_host_tools: true });
  const errors: unknown[] = [];
  const held: string[] = [];
  // A ledger that cannot be read here makes every turn ask its owner about earlier writes.
  const operations = join(sessionsRoot(), ".operations");
  mkdirSync(operations, { recursive: true });
  writeFileSync(join(operations, "ledger.json"), "");
  const ledgerRequests: string[] = [];
  const operationLedger = {
    open: (sessionId: string) => ({
      run: async () => {
        ledgerRequests.push(sessionId);
        return false;
      },
      close() {},
    }),
  };
  const hosted = serveExternalRuntimeControl(
    nodePrivatePort(mainChannel.port2),
    (callbacks) =>
      createHostedExternalRuntime(
        scopes,
        callbacks,
        { mutate: async () => ({}) as never },
        (error) => errors.push(error),
        history,
        flags,
        async () => null,
        operationLedger,
        undefined,
        f.directory,
      ),
    scopes,
    undefined,
    {
      commands: new SessionCommandQueue((id) => held.push(id)),
      pendingMobileStop: () => undefined,
      takeMobileInput() {},
    },
  );
  const mirror = new ExternalRuntimeMirror();
  let trusted = true;
  let registeredOwner: number | undefined;
  const requested = Promise.withResolvers<void>();
  const approvals = new ExternalRuntimeApprovals({
    windows: () => [
      {
        isDestroyed: () => false,
        webContents: {
          id: 77,
          send: (channel: string) => {
            if (channel === "externalRuntime:approvalRequest") requested.resolve();
          },
        },
      } as never,
    ],
    ownerWebContentsId: () => registeredOwner,
    approvalLog: { append() {}, failed: (error) => errors.push(error) },
  });
  const binding = bindHostedExternalRuntime(
    {
      openExternalRuntimeControlPort: () => nodePrivatePort(mainChannel.port1),
      callBusiness: hosted.call as never,
      openExternalRuntimePort: async (request, signal, candidate) => {
        const { port1, port2 } = new MessageChannel();
        const id = crypto.randomUUID();
        const server = mainPorts.open(request, nodePrivatePort(port1), candidate);
        hostPorts.bind(id, request.sessionId, request.mainRoot, nodePrivatePort(port2));
        await server.waitUntilBound(signal);
        return { id, ...server };
      },
    },
    {
      featureFlags: flags,
      ownerAlive: (id) => id === 77,
      readMainAuthority: () => ({ projectTrusted: trusted }),
      registerSession: (id, _cwd, owner) => {
        f.claims.push(id);
        registeredOwner = owner;
      },
      releaseSession: (id) => {
        f.released.push(id);
        registeredOwner = undefined;
      },
    },
    () => false,
    () => {},
  )(1, mirror, approvals, () => {});

  const { control } = binding;
  const owned = { ...f.request, ownerWebContentsId: 77, authorize: () => {} };
  try {
    await expect(control.ensure(owned)).rejects.toThrow(/awaiting local approval/);
    f.directory.approve(f.review());
    await expect(control.ensure({ ...owned, ownerWebContentsId: undefined })).rejects.toThrow(
      /authorized local Host owner/,
    );
    await expect(control.ensure({ ...owned, authorize: undefined })).rejects.toThrow(
      /authorized local Host owner/,
    );
    trusted = false;
    await expect(control.ensure(owned)).rejects.toThrow(/authorized local Host workspace/);
    trusted = true;
    expect(existsSync(f.launches)).toBe(false);

    f.write({
      id: "local-acp",
      displayName: "Local ACP fixture",
      protocol: "acp",
      launch: { command: "fixture-codex", args: ["serve"] },
      minimumVersion: "0.162.0",
    }, "local-acp.json");
    const acp = f.directory.inspect().find((row) => "review" in row && row.review.id === "local-acp");
    if (!acp || !("review" in acp)) throw Error("ACP review missing");
    f.directory.approve(acp.review);
    await expect(control.ensure({
      ...owned,
      sessionId: crypto.randomUUID(),
      kind: "acp",
      runtimeId: "local-acp",
      modelKey: "external-runtime/acp/local-acp/",
    })).rejects.toThrow(/Host process boundary/);
    expect(existsSync(f.launches)).toBe(false);
    expect(await catalog["external-runtime/models"]({
      searchPath: "", includeLocal: true, modelKey: "external-runtime/acp/local-acp/",
    })).toEqual([]);

    // Public catalog projections retain the built-in identities.
    expect(await catalog["external-runtime/models"]({ searchPath: f.root })).toEqual([
      expect.objectContaining({ key: "codex/fixture-model", supportsVision: false }),
    ]);
    expect(readFileSync(f.messages, "utf8").match(/model\/list/g)).toHaveLength(1);
    expect(readFileSync(f.messages, "utf8")).not.toContain("thread/start");

    await control.ensure(owned);
    expect(readFileSync(f.messages, "utf8").match(/model\/list/g)).toHaveLength(1);
    await control.stop(owned.sessionId, 77);
    await control.ensure({ ...owned, model: "fixture-model" });
    expect(registeredOwner).toBe(77);
    expect(readFileSync(f.messages, "utf8").match(/model\/list/g)).toHaveLength(2);
    // Interrupt-and-send goes on with what waits for the Session. A Stop holds it.
    for (const keepGoal of [true, false]) {
      const turn = control.send(owned.sessionId, "hold", 77);
      const turns = keepGoal ? 1 : 2;
      await waitForFixture(
        () => readFileSync(f.messages, "utf8").match(/turn\/start/g)?.length === turns,
      );
      await control.interrupt(owned.sessionId, 77, undefined, { keepGoal });
      expect(await turn).toMatchObject({ reason: "aborted_streaming" });
      expect(held).toEqual(keepGoal ? [] : [owned.sessionId]);
    }
    const active = control.send(owned.sessionId, "ask", 77);
    await Promise.race([requested.promise, active]);
    expect(approvals.hasPendingSession(owned.sessionId)).toBe(true);
    f.directory.revoke("local.json");
    expect(await active).toMatchObject({ reason: "aborted_streaming" });
    await control.stop(owned.sessionId, 77);
    expect(approvals.hasPendingSession(owned.sessionId)).toBe(false);
    expect(f.released).toEqual([owned.sessionId, owned.sessionId]);
    expect(errors).toEqual([]);

    // Main's cold delivery uses this same scoped private connection.
    const originalPath = process.env.PATH;
    process.env.PATH = f.root;
    try {
      let current = true;
      const ownerWindow = { webContents: { id: 77 }, isDestroyed: () => false } as never;
      const submit = createExternalRuntimeHostSubmission({
        control: () => control,
        mirror,
        ownerWindow: () => ownerWindow,
        initialContext: async () => undefined,
        resolveStartWorkspace: async () => ({
          cwd: f.root,
          mainRoot: f.root,
          assertStartAuthority: () => {
            if (!current) throw Error("fixture workspace revoked");
          },
        }),
      });
      const id = crypto.randomUUID();
      const request = {
        sessionId: id,
        model: "codex/fixture-model",
        cwd: f.root,
        task: "fixture hello",
        clientMessageId: "known-operation",
      };
      const hot = await submit.run(request);
      const sessions = new SessionManager();
      await waitForFixture(() => sessions.readSessionState(id)?.status === "completed");
      // Each hold and the owner lookup independently check the ledger.
      expect(ledgerRequests).toEqual([owned.sessionId, owned.sessionId, owned.sessionId, id]);
      const rows = sessions
        .resume(id)
        .transcript.getEvents("message")
        .filter((row) => row.data.clientMessageId === request.clientMessageId);
      expect(rows).toHaveLength(1);
      expect(hot).toEqual({
        ok: true,
        receipt: { operationId: request.clientMessageId, sessionId: id, turnId: rows[0]!.id },
      });
      await control.stop(id, 77);
      const issued = readFileSync(f.messages, "utf8");
      const launches = readFileSync(f.launches, "utf8");
      writeFileSync(f.resumeReply, "refused");
      expect(await submit.run(request)).toEqual(hot);
      for (const changed of [
        { task: "different input" },
        { model: "codex/other-model" },
        { goal: "different goal" },
      ]) {
        expect(await submit.run({ ...request, ...changed })).toMatchObject({
          ok: false,
          code: "EXTERNAL_RUNTIME_OPERATION_CONFLICT",
        });
      }
      current = false;
      expect(await submit.run(request)).toMatchObject({
        ok: false,
        message: "fixture workspace revoked",
      });
      current = true;
      const log = join(sessions.getStorageDir(), id, "transcript.jsonl");
      const original = readFileSync(log, "utf8")
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line));
      const accepted = original.find((row) => row.data.clientMessageId === request.clientMessageId);
      const terminal = original.find((row) => row.type === "external_run_result");
      expect(terminal.data.turnId).toBe(accepted.id);
      const index = join(sessions.getStorageDir(), id, ".external-submissions-v1.sqlite");
      const replace = (rows: typeof original) => {
        writeFileSync(log + ".next", rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
        renameSync(log + ".next", log);
      };
      // An older terminal owns the operation even without its accepted input or digest.
      const orphaned = original.filter((row) => row.id !== accepted.id);
      const legacyData = { ...terminal.data };
      delete legacyData.inputDigest;
      replace(orphaned.map((row) => (row === terminal ? { ...row, data: legacyData } : row)));
      rmSync(index, { force: true });
      rmSync(f.resumeReply);
      expect(await submit.run(request)).toMatchObject({ ok: false, uncertain: true });
      expect(readFileSync(f.messages, "utf8")).toBe(issued);
      expect(readFileSync(f.launches, "utf8")).toBe(launches);

      // A new terminal carries the same proof as the original acceptance.
      replace(orphaned);
      expect(await submit.run(request)).toEqual(hot);
      rmSync(index, { force: true });
      expect(await submit.run(request)).toEqual(hot);
      expect(await submit.run({ ...request, task: "different input" })).toMatchObject({
        ok: false,
        code: "EXTERNAL_RUNTIME_OPERATION_CONFLICT",
      });
      current = false;
      expect(await submit.run(request)).toMatchObject({
        ok: false,
        message: "fixture workspace revoked",
      });
      current = true;
      replace(original);

      const withoutReceipt = readFileSync(log, "utf8")
        .trimEnd()
        .split("\n")
        .filter((line) => JSON.parse(line).type !== "external_run_result")
        .join("\n");
      writeFileSync(log, withoutReceipt + "\n");
      expect(await submit.run(request)).toMatchObject({ ok: false, uncertain: true });
      expect(readFileSync(f.messages, "utf8")).toBe(issued);
      expect(readFileSync(f.launches, "utf8")).toBe(launches);
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }
  } finally {
    binding.close();
    await hosted.close();
    mainPorts.disconnect();
    hostPorts.close();
    rmSync(operations, { recursive: true, force: true });
  }
});

test("unsupported capability, protocol, duplicate ID, symlink and oversized data cannot take over valid entries", async () => {
  const f = fixture();
  f.install();
  f.write();
  f.write({ ...f.descriptor, id: "other" }, "other.json");
  f.write(f.descriptor, "duplicate.json");
  f.write({ ...f.descriptor, id: "codex" }, "builtin.json");
  f.write({ ...f.descriptor, id: "fake", capabilities: { releaseIdle: true } }, "capability.json");
  f.write({ ...f.descriptor, id: "unsupported", protocol: "acp-preview" }, "protocol.json");
  writeFileSync(join(f.descriptors, "oversized.json"), " ".repeat(64 * 1024 + 1));
  symlinkSync(join(f.descriptors, "other.json"), join(f.descriptors, "symlink.json"));
  const rows = f.directory.inspect();
  expect(rows.filter(({ state }) => state === "invalid")).toHaveLength(7);
  expect(rows.find(({ state }) => state === "pending")).toMatchObject({
    descriptor: { id: "other" },
  });
  await expect(f.commands.ensure(f.request)).rejects.toThrow(/awaiting local approval/);
  expect(existsSync(f.launches)).toBe(false);
});

test("a changed description cannot start while the approved version probe is in flight", async () => {
  const f = fixture();
  f.install("0.200.0", true);
  f.write();
  f.directory.approve(f.review());
  const launch = f.commands.ensure(f.request);
  const checked = launch.then(
    () => undefined,
    (error: Error) => error.message,
  );
  // The launch log exists before the probe has finished appending its first line.
  for (let attempt = 0; attempt < 150; attempt++) {
    if (existsSync(f.launches) && readFileSync(f.launches, "utf8").includes("\n")) break;
    await Bun.sleep(10);
  }
  expect(readFileSync(f.launches, "utf8")).toBe("--version\n");
  appendFileSync(join(f.descriptors, "local.json"), "\n");
  writeFileSync(f.probeRelease, "release");
  expect(await checked).toMatch(/approval has changed/);
  expect(readFileSync(f.launches, "utf8")).toBe("--version\n");
  expect(f.claims).toEqual([]);
});

test("requires declared options and the version floor before starting a provider", async () => {
  const f = fixture();
  f.write();
  f.install("0.100.0");
  f.directory.approve(f.review());
  await expect(f.commands.ensure(f.request)).rejects.toThrow(/Upgrade Local fixture/);
  expect(readFileSync(f.launches, "utf8")).toBe("--version\n");
  f.install();
  await expect(f.commands.ensure({ ...f.request, model: "unadvertised" })).rejects.toThrow(
    /does not support model/,
  );
  await expect(
    f.commands.ensure({ ...f.request, permissionMode: "bypassPermissions" }),
  ).rejects.toThrow(/cannot honor/);
  expect(readFileSync(f.launches, "utf8")).not.toContain("app-server");
});

test("a local Claude stream-json description remains lazy and rechecks approval before its first spawn", async () => {
  const f = fixture();
  f.write({
    id: "local-claude",
    displayName: "Claude fixture",
    protocol: "claude-stream-json",
    launch: { command: "fixture-claude", args: [] },
    capabilities: { releaseIdle: true },
  });
  writeFileSync(
    join(f.root, "fixture-claude"),
    `#!${process.execPath}
import { readFileSync, writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(f.launches)}, JSON.stringify(process.argv.slice(2)));
readFileSync(0, "utf8");
for (const event of [
  { type: "system", subtype: "init", session_id: "fixture-claude", capabilities: { releaseIdle: false } },
  { type: "result", subtype: "success", is_error: false },
]) console.log(JSON.stringify(event));
`,
    { mode: 0o700 },
  );
  const request = { ...f.request, kind: "claude-code" as const, runtimeId: "local-claude" };
  f.directory.approve(f.review());
  const first = await f.service.ensure(request);
  expect(existsSync(f.launches)).toBe(false);
  expect(first.releaseIdle).toBeUndefined();
  f.directory.revoke("local.json");
  await expect(first.send({ text: "revoked" })).rejects.toThrow(/approval has changed/);
  expect(existsSync(f.launches)).toBe(false);
  f.directory.approve(f.review());
  await f.commands.ensure(request);
  expect(await f.commands.send(request.sessionId, "local only")).toMatchObject({ ok: true });
  const args = JSON.parse(readFileSync(f.launches, "utf8")) as string[];
  expect(args).toContain("--strict-mcp-config");
  expect(args.slice(args.indexOf("--tools"), args.indexOf("--tools") + 2)).toEqual(["--tools", ""]);
  expect(readExternalRuntimeBinding(request.sessionId)).toMatchObject({
    kind: "claude-code",
    runtimeId: "local-claude",
    runtimeSessionId: "fixture-claude",
  });
});

function versionedClaude(deps?: Partial<ConstructorParameters<typeof ExternalRuntimeService>[0]>) {
  const f = fixture(deps);
  const otherProject = join(f.root, "other-project");
  mkdirSync(otherProject);
  const setVersion = (value: string, cwd = f.root) => writeFileSync(join(cwd, "version"), value);
  const executable = join(f.root, "fixture-claude");
  const turnRelease = join(f.root, "release-claude");
  const thread = "fixture-claude-versioned-thread";
  setVersion("0.200.0");
  setVersion("0.180.0", otherProject);
  f.write({
    id: "local-claude",
    displayName: "Claude fixture",
    protocol: "claude-stream-json",
    launch: { command: "fixture-claude", args: [] },
    minimumVersion: "0.190.0",
    options: ["model", "resume"],
    models: [{ id: "fixture-model" }],
    modelSource: "static",
  });
  writeFileSync(
    executable,
    `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync, realpathSync } from "node:fs";
const args = process.argv.slice(2);
const cwd = realpathSync(process.cwd());
if (realpathSync(process.argv[1]) !== ${JSON.stringify(executable)} ||
    realpathSync(process.execPath) !== realpathSync(${JSON.stringify(process.execPath)}) ||
    process.env.PATH !== ${JSON.stringify(f.root)} ||
    ![${JSON.stringify(f.root)}, ${JSON.stringify(otherProject)}].includes(cwd)) process.exit(87);
const record = (entry) => appendFileSync(${JSON.stringify(f.launches)}, JSON.stringify(entry) + "\\n");
if (args[0] === "--version") {
  const version = readFileSync(cwd + "/version", "utf8");
  record({ version, cwd });
  if (version === "failed") process.exit(1);
  console.log(version);
} else {
  const thread = ${JSON.stringify(thread)};
  const resume = args.includes("--resume") ? args[args.indexOf("--resume") + 1] : null;
  if (args[0] !== "-p" || cwd !== ${JSON.stringify(f.root)} || (resume && resume !== thread))
    process.exit(88);
  const input = JSON.parse(readFileSync(0, "utf8"));
  if (input.type !== "user" || input.message.role !== "user") process.exit(89);
  record({ input: input.message.content, resume });
  if (input.message.content[0]?.text === "held active turn") {
    while (!existsSync(${JSON.stringify(turnRelease)})) await Bun.sleep(10);
  }
  console.log(JSON.stringify({ type: "system", subtype: "init", session_id: thread }));
  console.log(JSON.stringify({ type: "result", subtype: "success", session_id: thread }));
}
`,
    { mode: 0o700 },
  );
  f.directory.approve(f.review());
  const request = { ...f.request, kind: "claude-code" as const, runtimeId: "local-claude" };
  const id = request.sessionId;
  const ensure = () => f.commands.ensure(request);
  const send = (text: string, submissionTarget?: string) =>
    f.commands.send(id, { text, clientMessageId: text, submissionTarget });
  const checkVersion = async (value: string, cwd = f.root) => {
    setVersion(value, cwd);
    const scope = cwd === f.root ? "current-project" : "other-project";
    const [choice] = f.directory.workspaceVersionChoices(scope);
    return f.directory.checkWorkspaceVersion(scope, choice.token, cwd, new AbortController().signal, async () => {});
  };
  const calls = () =>
    readFileSync(f.launches, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const userIds = () =>
    new SessionManager().resume(id).transcript.getEvents("message")
      .filter((event) => event.data.role === "user")
      .map((event) => event.data.clientMessageId);
  return { f, id, request, thread, ensure, send, checkVersion, setVersion, calls, userIds, otherProject, executable, turnRelease };
}

test.each(["unchanged", "stopped", "low", "failed", "other project", "upgraded"])(
  "Claude's first new input uses a valid admission and retains its thread after %s",
  async (scenario) => {
    const c = versionedClaude();
    const original = await c.ensure();
    expect(await c.send("warm", original.submissionTarget)).toMatchObject({ ok: true });
    expect(readExternalRuntimeBinding(c.id)?.runtimeSessionId).toBe(c.thread);
    if (scenario === "other project") {
      expect(await c.checkVersion("0.180.0", c.otherProject)).toMatchObject({ status: "version-too-old" });
    } else if (scenario !== "unchanged") {
      expect(await c.checkVersion("0.180.0")).toMatchObject({ status: "version-too-old" });
    }
    if (scenario === "stopped") await c.f.commands.stop(c.id);
    if (scenario === "stopped" || scenario === "upgraded" || scenario === "failed")
      expect(await c.checkVersion("0.200.0")).toMatchObject({ status: "eligible" });
    if (scenario === "failed") c.setVersion("failed");
    const before = c.calls().length;
    if (scenario === "low" || scenario === "failed") {
      await expect(c.ensure()).rejects.toThrow(scenario === "low" ? /Upgrade/ : /Could not verify/);
      expect(c.calls().slice(before)).toEqual([
        { cwd: c.f.root, version: scenario === "low" ? "0.180.0" : "failed" },
      ]);
      expect(c.userIds()).toEqual(["warm"]);
      return;
    }
    const current = await c.ensure();
    expect(current.runtimeSessionId).toBe(c.thread);
    const renewed = scenario === "stopped" || scenario === "upgraded";
    expect(c.calls().slice(before)).toEqual(renewed ? [{ cwd: c.f.root, version: "0.200.0" }] : []);
    if (renewed) expect(current.submissionTarget).not.toBe(original.submissionTarget);
    else expect(current.submissionTarget).toBe(original.submissionTarget);
    const receipt = await c.send("fresh", current.submissionTarget);
    expect(receipt).toMatchObject({ ok: true, receipt: { operationId: "fresh", sessionId: c.id } });
    expect(await c.send("fresh", current.submissionTarget)).toEqual(receipt);
    expect(await c.send("next", current.submissionTarget)).toMatchObject({ ok: true });
    expect(c.calls().filter(({ input }) => input)).toEqual([
      { input: [{ type: "text", text: "warm" }], resume: null },
      { input: [{ type: "text", text: "fresh" }], resume: c.thread },
      { input: [{ type: "text", text: "next" }], resume: c.thread },
    ]);
    expect(c.userIds()).toEqual(["warm", "fresh", "next"]);
  },
);

test("renewing a Claude admission does not carry an older waiting input or start token forward", async () => {
  const waiting = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let holdInput = false;
  const c = versionedClaude({
    assertRunAdmissible: async () => {
      if (holdInput) {
        waiting.resolve();
        await release.promise;
      }
    },
  });
  const original = await c.ensure();
  expect(await c.send("warm", original.submissionTarget)).toMatchObject({ ok: true });
  holdInput = true;
  const old = c.send("old queued input", original.submissionTarget).catch((error: unknown) => error);
  await waiting.promise;
  try {
    await c.checkVersion("0.180.0");
    await c.checkVersion("0.200.0");
    const current = await c.ensure();
    expect(current.submissionTarget).not.toBe(original.submissionTarget);
    await expect(c.send("old delayed send", original.submissionTarget)).rejects.toMatchObject({
      code: "EXTERNAL_RUNTIME_TARGET_CHANGED",
    });
    release.resolve();
    expect(await old).toMatchObject({ code: "EXTERNAL_RUNTIME_TARGET_CHANGED" });
    expect(await c.send("fresh", current.submissionTarget)).toMatchObject({ ok: true });
    expect(c.userIds()).toEqual(["warm", "fresh"]);
    expect(c.calls().filter(({ input }) => input)).toHaveLength(2);
  } finally {
    release.resolve();
  }
});

test("a new Claude launch check leaves an already running process alone", async () => {
  const c = versionedClaude();
  const started = await c.ensure();
  const active = c.send("held active turn", started.submissionTarget);
  try {
    await waitForFixture(() => c.calls().some(({ input }) => input));
    await c.checkVersion("0.180.0");
    await c.checkVersion("0.200.0");
    await expect(c.ensure()).rejects.toThrow(/current external runtime turn/);
    expect(c.f.released).toEqual([]);
  } finally {
    writeFileSync(c.turnRelease, "");
  }
  expect(await active).toMatchObject({ ok: true });
  const renewed = await c.ensure();
  expect(await c.send("fresh", renewed.submissionTarget)).toMatchObject({ ok: true });
  expect(c.userIds()).toEqual(["held active turn", "fresh"]);
  expect(c.calls().filter(({ input }) => input)).toHaveLength(2);
});

test.each(["revoked", "replaced"])("a renewed Claude launch refuses a %s grant before spawn", async (change) => {
  const waiting = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let holdInput = false;
  const c = versionedClaude({
    userTurnStarted: async () => {
      if (holdInput) {
        waiting.resolve();
        await release.promise;
      }
    },
  });
  const first = await c.ensure();
  expect(await c.send("warm", first.submissionTarget)).toMatchObject({ ok: true });
  await c.checkVersion("0.180.0");
  await c.checkVersion("0.200.0");
  const renewed = await c.ensure();
  holdInput = true;
  const refused = c.send("refused", renewed.submissionTarget).catch((error: unknown) => error);
  await waiting.promise;
  try {
    if (change === "revoked") c.f.directory.revoke("local.json");
    else {
      const replacement = join(c.f.root, "replacement");
      writeFileSync(replacement, readFileSync(c.executable), { mode: 0o700 });
      renameSync(replacement, c.executable);
    }
  } finally {
    release.resolve();
  }
  expect(await refused).toBeInstanceOf(Error);
  expect(c.userIds()).toEqual(["warm"]);
  expect(c.calls().filter(({ input }) => input)).toHaveLength(1);
  expect(readExternalRuntimeBinding(c.id)?.runtimeSessionId).toBe(c.thread);
});

test.each([
  [false, false],
  [true, false],
  [true, true],
])(
  "each Claude process proves the resume root (cold=%s, missing-root error=%s)",
  async (cold, unconfirmedError) => {
    const f = fixture();
    f.write({
      id: "local-claude",
      displayName: "Claude fixture",
      protocol: "claude-stream-json",
      launch: { command: "fixture-claude", args: [] },
      options: ["resume"],
      capabilities: { toolResultImages: true },
    });
    writeFileSync(
      join(f.root, "fixture-claude"),
      `#!${process.execPath}
import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(f.launches)}, JSON.stringify(args) + "\\n");
const input = readFileSync(0, "utf8");
const send = (event) => console.log(JSON.stringify(event));
const late = input.includes("late proof");
const resultOnly = input.includes("result only");
const wrong = input.includes("wrong proof");
if (!late && !resultOnly && !wrong && !input.includes("identity unavailable")) {
  send({ type: "system", subtype: "init", session_id: "root",
    ...(!args.includes("--resume") ? { capabilities: { toolResultImages: true } } : {}) });
}
const text = "Order total is 47.";
if (late || wrong || input.includes("identity unavailable")) {
  send({type: "stream_event", session_id: "root", event: {
    type: "content_block_delta", delta: {type: "text_delta", text},
  }});
  send({type: "result", session_id: "root", parent_tool_use_id: "child",
    subtype: "success", result: "child must not own the root"});
}
const isError = input.includes("report failed") ||
  (${unconfirmedError} && input.includes("identity unavailable"));
const result = { type: "result", subtype: isError ? "error_during_execution" : "success",
  is_error: isError,
  ...(late || resultOnly || wrong ? {session_id: wrong ? "other" : "root", result: text} : {}),
  ...(isError ? {result: "Report unavailable"} : {}),
};
send(result);
if (late) {
  send({type: "assistant", session_id: "root", parent_tool_use_id: "child"});
  send({...result, parent_tool_use_id: "child", subtype: "error_during_execution", is_error: true});
  send(result);
}
`,
      { mode: 0o700 },
    );
    f.directory.approve(f.review());
    const request = { ...f.request, kind: "claude-code" as const, runtimeId: "local-claude" };
    const id = request.sessionId;
    const send = (text: string) => f.commands.send(id, { text, clientMessageId: text });
    const first = await f.service.ensure(request);
    expect(first.capabilities?.toolResultImages).not.toBe(true);
    expect((await send("first")).reason).toBe("completed");
    expect(first.capabilities?.toolResultImages).toBe(true);
    if (cold) {
      await f.commands.stop(id);
      expect((await f.commands.ensureContinuation(request)).continuation).toBe(
        "pending_provider_confirmation",
      );
    }
    const resumed = await f.service.ensure(request);
    const late = await send("late proof");
    expect(late).toMatchObject({ reason: "completed", text: "Order total is 47." });
    expect(await send("late proof")).toEqual(late);
    expect(resumed.capabilities?.toolResultImages).not.toBe(true);
    const binding = readExternalRuntimeBinding(id);
    expect(binding?.runtimeSessionId).toBe("root");
    expect((await send("identity unavailable")).reason).toBe("replay_incomplete");
    expect(readExternalRuntimeBinding(id)).toEqual(binding);
    expect(
      new SessionManager().resume(id).transcript.getEvents("external_run_result").at(-1)?.data
        .reason,
    ).toBe("replay_incomplete");
    await f.commands.ensureContinuation(request);
    expect(await send("wrong proof")).toMatchObject({ reason: "replay_incomplete" });
    expect(readExternalRuntimeBinding(id)).toEqual(binding);
    await f.commands.ensureContinuation(request);
    expect(await send("result only")).toMatchObject({
      reason: "completed",
      text: "Order total is 47.",
    });
    const noText = await send("no text");
    expect(noText.reason).toBe("completed");
    expect(noText.text).toBeUndefined();
    expect(await send("report failed")).toMatchObject({ reason: "model_error" });
    const history = new SessionManager().resume(id).transcript;
    expect(history.getEvents("external_run_result").map(({ data }) => data.reason)).toEqual([
      "completed",
      "completed",
      "replay_incomplete",
      "replay_incomplete",
      "completed",
      "completed",
      "model_error",
    ]);
    expect(
      history
        .getEvents("message")
        .filter(({ data }) => data.role === "assistant")
        .map(({ data }) => data.content),
    ).toEqual(["Order total is 47.", "Order total is 47."]);
    expect(f.events.flatMap((event) => (event.type === "text_delta" ? [event.text] : []))).toEqual([
      "Order total is 47.",
      "Order total is 47.",
    ]);
    const launches = readFileSync(f.launches, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    expect(launches).toHaveLength(7);
    expect(launches[0]).not.toContain("--resume");
    for (const args of launches.slice(1))
      expect(args.slice(args.indexOf("--resume"), args.indexOf("--resume") + 2)).toEqual([
        "--resume",
        "root",
      ]);
  },
);

test.each([false, true])(
  "Claude resume keeps root text and known terminals (cold=%s)",
  async (cold) => {
    const f = fixture();
    f.write({
      id: "local-claude",
      displayName: "Claude fixture",
      protocol: "claude-stream-json",
      launch: { command: "fixture-claude", args: [] },
      options: ["resume"],
    });
    writeFileSync(
      join(f.root, "fixture-claude"),
      "#!" +
        process.execPath +
        "\n" +
        String.raw`
import { readFileSync } from "node:fs";
const input = JSON.parse(readFileSync(0, "utf8")).message.content;
const sample = typeof input === "string" ? input : input[0].text;
const args = process.argv.slice(2);
const send = (record) => console.log(JSON.stringify({ session_id: "root", ...record }));
const init = () => send({ type: "system", subtype: "init" });
const result = (fields) => send({ type: "result", subtype: "success", is_error: false, ...fields });
const delta = (text, fields) => send({
  type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } }, ...fields,
});
const assistant = (text, fields) => send({
  type: "assistant", message: { id: "root-message", content: [{ type: "text", text }] }, ...fields,
});
if (sample === "seed") {
  if (args.includes("--resume")) throw new Error("Unexpected resume");
  init();
  result();
} else {
  const resume = args.indexOf("--resume");
  if (resume === -1 || args[resume + 1] !== "root") throw new Error("Missing root resume");
  if (sample === "confirmed parent") {
    init();
    delta("child notes", { parent_tool_use_id: "child" });
    delta("wrong root", { session_id: "other" });
    result({ parent_tool_use_id: "child", result: "child reply" });
    result({ result: "parent answer" });
    result({ result: "parent answer" });
  } else if (sample.startsWith("assistant")) {
    if (sample !== "assistant only") delta("Order ");
    assistant("wrong envelope", { session_id: "other" });
    assistant("child envelope", { parent_tool_use_id: "child" });
    assistant("Order total is 47.");
    if (sample === "assistant and result") result({ result: "Order total is 47." });
    else result();
    result();
  } else if (sample === "partial delta and complete result") {
    delta("Order ");
    result({ result: "Order total is 47." });
  } else {
    if (sample.startsWith("early bounded")) init();
    for (let i = 0; i < 4097; i++) delta("a");
    if (sample === "bounded failure") result({ subtype: "error_max_turns", is_error: true });
    else if (sample.endsWith("full result")) result({ result: "Complete replacement" });
    else result();
  }
}
`,
      { mode: 0o700 },
    );
    f.directory.approve(f.review());
    const request = { ...f.request, kind: "claude-code" as const, runtimeId: "local-claude" };
    const id = request.sessionId;
    const send = (text: string) => f.commands.send(id, { text, clientMessageId: text });
    await f.commands.ensure(request);
    expect((await send("seed")).reason).toBe("completed");
    const cases = [
      ["confirmed parent", "completed", "parent answer"],
      ["assistant only", "completed", "Order total is 47."],
      ["assistant and delta", "completed", "Order total is 47."],
      ["assistant and result", "completed", "Order total is 47."],
      ["partial delta and complete result", "completed", "Order total is 47."],
      ["early bounded success without text", "replay_incomplete", undefined],
      ["early bounded full result", "completed", "Complete replacement"],
      ["bounded failure", "max_turns", undefined],
      ["bounded success without text", "replay_incomplete", undefined],
      ["bounded full result", "completed", "Complete replacement"],
    ] as const;
    for (const [sample, reason, text] of cases) {
      if (cold) await f.commands.stop(id);
      await f.commands.ensureContinuation(request);
      const eventStart = f.events.length;
      const before = new SessionManager().resume(id).transcript.getEvents("message").length;
      const outcome = await send(sample);
      const history = new SessionManager().resume(id).transcript;
      const receipt = history.getEvents("external_run_result").at(-1)?.data;
      const assistant = history
        .getEvents("message")
        .slice(before)
        .filter(({ data }) => data.role === "assistant")
        .map(({ data }) => data.content);
      const events = f.events.slice(eventStart);
      const stream = events.flatMap((event) => (event.type === "text_delta" ? [event.text] : []));
      expect(
        events.flatMap((event) => (event.type === "turn_complete" ? [event.reason] : [])),
      ).toEqual([reason]);
      expect(
        history.getEvents("external_run_result").filter(({ data }) => data.operationId === sample),
      ).toHaveLength(1);
      expect({
        sample,
        reason: outcome.reason,
        text: outcome.text,
        receipt: receipt?.reason,
        receiptText: receipt?.text,
        stream,
        assistant,
      }).toEqual({
        sample,
        reason,
        text,
        receipt: reason,
        receiptText: text,
        stream: text === undefined ? [] : [text],
        assistant: text === undefined ? [] : [text],
      });
    }
  },
);

test("Host journal preserves turn outcomes across both provider switches and a legacy open run", async () => {
  const f = fixture();
  const id = f.request.sessionId;
  const reasons = () => journalReasons(id);
  const sessions = new SessionManager();
  const initial = sessions.create(f.root, "native-fixture", "openai", id);
  const nativeRun = (bundle: typeof initial, name: string) => {
    const input = bundle.transcript.appendMessage("user", name + " question");
    sessions.startSessionRun(bundle.state, input.id);
    const writer = new SessionOutputJournal(sessions.getStorageDir(), id, input.id);
    writer.append({ type: "session_started", sessionId: id, runId: input.id, promptTokens: 0 });
    writer.append({
      type: "session_user_message",
      runId: input.id,
      clientMessageId: input.id,
      text: name + " question",
      sessionId: id,
    });
    writer.append({
      type: "turn_complete",
      runId: input.id,
      reason: "completed",
      text: name + " answer",
    });
    bundle.transcript.appendMessage("assistant", name + " answer");
    bundle.transcript.appendTurnBoundary();
    bundle.transcript.sync();
    sessions.updateSessionState(id, {
      provider: "openai",
      model: "native-fixture",
      status: "completed",
    });
  };
  nativeRun(initial, "first native");
  expect(await reasons()).toEqual(["completed"]);
  f.install();
  f.write();
  f.directory.approve(f.review());
  await f.commands.ensure(f.request);
  // Starting the next provider updates state before it owns a transcript input.
  expect(await reasons()).toEqual(["completed"]);
  expect((await f.commands.send(id, { text: "fail", clientMessageId: "external-op" })).reason).toBe(
    "model_error",
  );
  await f.commands.stop(id);
  expect(await reasons()).toEqual(["completed", "model_error"]);

  const legacy = sessions.resume(id);
  const anchor = legacy.transcript.getEvents().at(-1)!.id;
  const input = legacy.transcript.appendMessage("user", "old request");
  sessions.startSessionRun(legacy.state, input.id);
  legacy.transcript.appendMessage("assistant", "old partial response");
  legacy.transcript.appendTurnBoundary();
  legacy.transcript.sync();
  const unfinished = new SessionOutputJournal(sessions.getStorageDir(), id, input.id, anchor);
  unfinished.append({ type: "session_started", sessionId: id, runId: input.id, promptTokens: 0 });
  unfinished.append({
    type: "text_delta",
    runId: input.id,
    text: "old partial response",
  });
  nativeRun(sessions.resume(id), "next native");

  const transcript = join(sessions.getStorageDir(), id, "transcript.jsonl");
  const oldRows = readFileSync(transcript, "utf8")
    .trimEnd()
    .split("\n")
    .flatMap((line) => {
      const row = JSON.parse(line);
      if (row.type === "external_run_result") return [];
      if (row.type === "message") delete row.data.externalRuntimeSubmission;
      return [JSON.stringify(row)];
    });
  writeFileSync(transcript, oldRows.join("\n") + "\n");
  expect(readExternalRuntimeBinding(id)?.runtimeSessionId).toBe("fixture-thread");
  expect(await reasons()).toEqual(["completed", "model_error", undefined, "completed"]);
});

test("Host commands retain one writer across resume and distinguish failure, unknown and cancel", async () => {
  const f = fixture();
  f.install();
  f.write();
  f.directory.approve(f.review());
  const id = f.request.sessionId;
  await f.commands.ensure(f.request);
  const input = { text: "ok", clientMessageId: "durable-operation" };
  const receipt = await f.commands.send(id, input);
  expect(receipt).toMatchObject({ ok: true, reason: "completed" });
  let accepted = 0;
  expect(
    await f.service.sendWithHooks(id, input, undefined, undefined, {
      beforeInput: async () => {},
      accepted: () => {
        accepted++;
      },
    }),
  ).toEqual(receipt);
  expect(accepted).toBe(1);
  expect(readExternalRuntimeBinding(id)).toMatchObject({
    runtimeId: "local-codex",
    runtimeSessionId: "fixture-thread",
  });
  await f.commands.stop(id);
  await f.commands.ensureContinuation(f.request);
  expect(await f.commands.send(id, input)).toEqual(receipt);
  const turn = f.commands.send(id, "hold");
  for (let attempt = 0; attempt < 100; attempt++) {
    if (readFileSync(f.messages, "utf8").match(/turn\/start/g)?.length === 2) break;
    await Bun.sleep(10);
  }
  expect(readFileSync(f.messages, "utf8").match(/turn\/start/g)).toHaveLength(2);
  await f.commands.interrupt(id);
  expect(await turn).toMatchObject({ ok: false, reason: "aborted_streaming" });
  expect(await f.commands.send(id, "fail")).toMatchObject({ ok: false, reason: "model_error" });
  await f.commands.ensureContinuation(f.request);
  expect(await f.commands.send(id, "lost")).toMatchObject({
    ok: false,
    reason: "replay_incomplete",
  });
  const terminal = f.events.filter((event) => event.type === "turn_complete");
  expect(terminal.map(({ reason }) => reason)).toEqual([
    "completed",
    "aborted_streaming",
    "model_error",
    "replay_incomplete",
  ]);
  const journal = readOutputJournal(sessionsRoot(), id);
  expect(journal.status).toBe("ok");
  expect(journalReasons(id)).toEqual(terminal.map(({ reason }) => reason));
  if (journal.status === "ok") {
    expect(
      journal.frames.flatMap(({ event }) =>
        event?.type === "turn_complete" ? [event.reason] : [],
      ),
    ).toEqual(terminal.map(({ reason }) => reason));
  }
  await f.commands.stop(id);
  const transcript = join(sessionsRoot(), id, "transcript.jsonl");
  const legacy = readFileSync(transcript, "utf8")
    .split("\n")
    .filter((line) => line && !line.includes('"type":"external_run_result"'))
    .join("\n");
  writeFileSync(transcript, legacy + "\n");
  // A later native model selection leaves the previous external thread's evidence intact.
  new SessionManager().updateSessionState(id, { provider: "openai", model: "fixture-native" });
  expect(journalReasons(id)).toEqual(terminal.map(({ reason }) => reason));
  expect(readFileSync(f.messages, "utf8")).toContain("thread/resume");
});

test.each([false, true])(
  "Claude resume delivers framed root messages once (cold=%s)",
  async (cold) => {
    const f = fixture();
    f.write({
      id: "local-claude",
      displayName: "Claude fixture",
      protocol: "claude-stream-json",
      launch: { command: "fixture-claude", args: [] },
      options: ["resume"],
    });
    writeFileSync(
      join(f.root, "fixture-claude"),
      "#!" +
        process.execPath +
        "\n" +
        String.raw`
import { readFileSync } from "node:fs";
const args = process.argv.slice(2);
const input = JSON.parse(readFileSync(0, "utf8")).message.content;
const sample = typeof input === "string" ? input : input[0].text;
let sequence = 0;
const record = (type, fields) => ({
  type, session_id: "root", parent_tool_use_id: null, uuid: "frame-" + ++sequence, ...fields,
});
const send = value => console.log(JSON.stringify(value));
const init = () => send(record("system", { subtype: "init" }));
const frame = (type, fields) => send(record("stream_event", { event: { type, ...fields } }));
const text = value => ({ type: "text", text: value });
const start = id => frame("message_start", { message: { id, content: [] } });
const end = () => {
  frame("message_delta", { delta: { stop_reason: "end_turn" } });
  frame("message_stop");
};
const open = (index, content_block = text("")) => frame("content_block_start", { index, content_block });
const close = index => frame("content_block_stop", { index });
const delta = (index, value) => record("stream_event", {
  event: { type: "content_block_delta", index, delta: { type: "text_delta", text: value } },
});
const envelope = (id, content) => record("assistant", { message: { id, content } });
const result = record("result", { subtype: "success", is_error: false });
if (sample === "seed") {
  if (args.includes("--resume")) throw Error("Unexpected resume");
  init();
  send(result);
} else {
  const resume = args.indexOf("--resume");
  if (resume === -1 || args[resume + 1] !== "root") throw Error("Missing root resume");
  if (sample.startsWith("early")) init();
  if (sample.endsWith("per-block")) {
    const first = "msg-one";
    const second = "msg-two";
    start(first);
    open(0);
    send(delta(0, "ha"));
    send(delta(0, "ha")); // Identical text with a distinct frame UUID.
    const repeated = envelope(first, [text("haha")]);
    send(repeated);
    close(0);
    const tool = { type: "tool_use", id: "tool", name: "Read", input: {} };
    open(1, tool);
    send(envelope(first, [tool])); // Same API message ID, different block.
    close(1);
    open(2);
    send(envelope(first, [text("ha")]));
    close(2);
    end();
    start(second);
    open(0);
    send(repeated); // The first message's replay must not affect this block.
    send(envelope(second, [text("ha")]));
    close(0);
    end();
    send(result);
    send(repeated);
  } else {
    const id = "msg-root";
    start(id);
    open(0);
    if (!sample.endsWith("envelope only") && !sample.endsWith("suffix only")) {
      send(delta(0, "Order "));
    }
    close(0);
    open(1);
    if (sample.includes("both") || sample.endsWith("suffix only")) {
      const tail = delta(1, "total is 47.");
      send(tail);
      if (sample.endsWith("twice")) send(tail);
    }
    close(1);
    end();
    const full = envelope(id, [text("Order "), text("total is 47.")]);
    send(full);
    send(full);
    send(result);
    send(full);
  }
  send(result);
}
`,
      { mode: 0o700 },
    );
    f.directory.approve(f.review());
    const request = { ...f.request, kind: "claude-code" as const, runtimeId: "local-claude" };
    const id = request.sessionId;
    const send = (text: string) => f.commands.send(id, { text, clientMessageId: text });
    await f.service.ensure(request);
    expect((await send("seed")).reason).toBe("completed");

    for (const sample of [
      "envelope only",
      "prefix only",
      "both once",
      "suffix only",
      "both twice",
      "early envelope only",
      "early both once",
      "early suffix only",
      "early both twice",
      "early per-block",
      "late per-block",
    ]) {
      if (cold) await f.commands.stop(id);
      await f.commands.ensureContinuation(request);
      const offset = f.events.length;
      const before = new SessionManager().resume(id).transcript.getEvents("message").length;
      const result = await send(sample);
      const history = new SessionManager().resume(id).transcript;
      const events = f.events.slice(offset);
      const text = sample.endsWith("per-block") ? "hahahaha" : "Order total is 47.";
      // With a live tool call the recorder writes text on each side of it.
      const assistant = sample === "early per-block" ? ["haha", "haha"] : [text];
      expect({
        sample,
        returned: { reason: result.reason, text: result.text },
        text: events.flatMap((event) => (event.type === "text_delta" ? [event.text] : [])).join(""),
        terminal: events.flatMap((event) => (event.type === "turn_complete" ? [event.reason] : [])),
        receipts: history
          .getEvents("external_run_result")
          .filter(({ data }) => data.operationId === sample)
          .map(({ data }) => ({ reason: data.reason, text: data.text })),
        assistant: history
          .getEvents("message")
          .slice(before)
          .filter(({ data }) => data.role === "assistant")
          .flatMap(({ data }) => (typeof data.content === "string" ? [data.content] : [])),
      }).toEqual({
        sample,
        returned: { reason: "completed", text },
        text,
        terminal: ["completed"],
        receipts: [{ reason: "completed", text }],
        assistant,
      });
    }
  },
);

test("local catalog keeps descriptor identities, missing capabilities and discover-on-demand receipts", async () => {
  const f = fixture();
  f.install(undefined, false, false, true);
  f.write({
    ...f.descriptor,
    id: "garden",
    displayName: "Garden Bench",
    options: ["model", "plan", "resume"],
    modelSource: "runtime",
  });
  f.write(
    {
      ...f.descriptor,
      id: "letter",
      displayName: "Letter Studio",
      options: [],
      capabilities: {},
    },
    "letter.json",
  );
  const catalog = externalRuntimeCatalogOperations(f.directory, () => true);
  const list = (refresh = false) =>
    catalog["external-runtime/models"]({ searchPath: f.root, includeLocal: true, refresh });
  expect(await list()).toEqual([]);
  expect(existsSync(f.launches)).toBe(false);
  for (const row of f.directory.inspect()) if ("review" in row) f.directory.approve(row.review);
  const key = "external-runtime/codex-app-server/garden/fixture-model";
  const present = () =>
    catalog["external-runtime/models"]({ searchPath: f.root, includeLocal: true, modelKey: key });
  const [cold] = await present();
  expect(cold).toMatchObject({
    key,
    label: "Garden Bench · fixture-model",
  });
  expect(cold).not.toHaveProperty("permissionModes");
  expect(cold).not.toHaveProperty("supportsGoal");
  expect(f.directory.sessionDescriptor(key)).toMatchObject({
    permissions: "reviewed-bridge", options: expect.arrayContaining(["plan"]),
  });
  expect(existsSync(f.launches)).toBe(false);
  const [first, second] = await Promise.all([list(), list()]);
  expect(first).toEqual(second);
  expect(first.find((entry) => entry.key === key)?.presentationRevision).toBe(cold.presentationRevision);
  expect(first).toEqual([
    expect.objectContaining({
      key: "external-runtime/codex-app-server/letter/",
      provider: "letter",
      providerLabel: "Letter Studio",
      supportsVision: false,

    }),
    expect.objectContaining({
      key: "external-runtime/codex-app-server/garden/fixture-model",
      provider: "garden",
      providerLabel: "Garden Bench",
      supportsVision: false,

    }),
  ]);
  expect(readFileSync(f.messages, "utf8").match(/model\/list/g)).toHaveLength(1);
  expect(readFileSync(f.launches, "utf8")).toBe("--version\napp-server\n");

  const request = {
    ...f.request,
    runtimeId: "garden",
    model: "fixture-model",
    modelKey: first[1]!.key,
  };
  const garden = await f.service.ensure(request);
  expect(garden.capabilities).toMatchObject({ steer: true, toolResultImages: false });
  expect(typeof garden.steer).toBe("function");
  const letter = await f.service.ensure({
    ...f.request,
    sessionId: crypto.randomUUID(),
    runtimeId: "letter",
    modelKey: first[0]!.key,
  });
  expect(letter.capabilities).toMatchObject({ steer: false, toolResultImages: false });
  expect(letter.steer).toBeUndefined();
  await f.commands.stop(letter.businessSessionId);
  expect(readFileSync(f.messages, "utf8").match(/model\/list/g)).toHaveLength(1);
  await f.commands.stop(request.sessionId);
  await list(true);
  expect(readFileSync(f.messages, "utf8").match(/model\/list/g)).toHaveLength(2);
  f.directory.revoke("local.json");
  expect((await list()).map(({ provider }) => provider)).toEqual(["letter"]);
});
