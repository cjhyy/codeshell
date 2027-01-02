import assert from "node:assert/strict";
const cases: Array<{ name: string; run: () => Promise<void> }> = [];
const test = (name: string, run: () => Promise<void>) => cases.push({ name, run });
let cleanupAfterCase = async () => {};
const afterEach = (run: () => Promise<void>) => {
  cleanupAfterCase = run;
};
function expect(value: any) {
  return {
    toBe: (expected: unknown) => assert.equal(value, expected),
    toEqual: (expected: unknown) => assert.deepEqual(value, expected),
    toBeString: () => assert.equal(typeof value, "string"),
    toBeNumber: () => assert.equal(typeof value, "number"),
    toBeUndefined: () => assert.equal(value, undefined),
    toMatchObject: (expected: object) => assert.partialDeepStrictEqual(value, expected),
    toHaveLength: (length: number) => assert.equal(value.length, length),
    toContain: (part: string) => assert.ok(value.includes(part)),
    not: { toMatch: (pattern: RegExp) => assert.doesNotMatch(value, pattern) },
    rejects: {
      toMatchObject: (expected: Record<string, unknown>) => assert.rejects(value, expected),
      toThrow: (message: string) =>
        assert.rejects(value, (error: any) => error.message.includes(message)),
    },
  };
}
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProjectRuntimeProvider } from "../../../server/src/project-runtime/types";
import type { HeadlessServer } from "../../../server/src/serve/headless-server";
import type {
  CloudConnectionStatus,
  CloudEnvironmentApi,
  CloudEnvironmentEvent,
} from "../shared/cloud-environment";
import { CloudProjectRuntime, cloudSessionUiId } from "../renderer/runtime/CloudProjectRuntime";
import { CloudEnvironmentService } from "./cloud-environment-service";

const allowedOrigins = (globalThis as any).__codeshellCloudFixtureOrigins as Set<string>;
if (!(allowedOrigins instanceof Set))
  throw new Error("Native fixture requires the exact-origin network preload");
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const WORKER = `
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const runs = new Map();
const send = value => process.stdout.write(JSON.stringify({jsonrpc:'2.0',...value})+'\\n');
const notify = (method,params) => send({method,params});
readline.createInterface({input:process.stdin}).on('line',line=>{
  const msg=JSON.parse(line); const p=msg.params||{};
  if(msg.method==='agent/run') {
    runs.set(p.sessionId,msg);
    const dir=path.join(process.env.CODE_SHELL_DATA_ROOT,'sessions',p.sessionId);
    fs.mkdirSync(dir,{recursive:true});
    fs.appendFileSync(path.join(process.env.CODE_SHELL_DATA_ROOT,'dispatch.jsonl'),JSON.stringify(p)+'\\n');
    const file=path.join(dir,'state.json');
    if(!fs.existsSync(file)) fs.writeFileSync(file,JSON.stringify({sessionId:p.sessionId,cwd:p.cwd,startedAt:123,sessionV2CreatedAt:123,status:'active',model:'fixture',kind:'work',parentSessionId:null,stateRevision:1,turnCount:1,project:{projectId:p.workspaceContext.projectId,mainRootId:p.workspaceContext.sessionMainRootId}}));
    fs.appendFileSync(path.join(dir,'transcript.jsonl'),JSON.stringify({id:'turn-'+p.clientMessageId,type:'message',timestamp:123,turnNumber:0,data:{role:'user',content:p.task,clientMessageId:p.clientMessageId,sessionInputToken:p.sessionInputToken}})+'\\n');
    notify('agent/runAccepted',{requestId:msg.id,sessionId:p.sessionId,clientMessageId:p.clientMessageId});
    notify('agent/streamEvent',{sessionId:p.sessionId,event:{type:'text_delta',text:'remote reply'}});
    if(!p.task.includes('without approval')) notify('agent/approvalRequest',{sessionId:p.sessionId,requestId:'approve-'+p.clientMessageId,request:{toolName:'Shell',args:{command:'echo fixture'}},connectionId:'remote-worker',generation:1});
  } else if(msg.method==='agent/approve'||msg.method==='agent/cancel') {
    send({id:msg.id,result:{ok:true,stopped:msg.method==='agent/cancel'}});
    const run=runs.get(p.sessionId);
    if(run) {
      runs.delete(p.sessionId);
      notify('agent/approvalResolved',{sessionId:p.sessionId,requestId:'approve-'+run.params.clientMessageId,connectionId:'remote-worker',generation:1});
      notify('agent/streamEvent',{sessionId:p.sessionId,event:{type:'turn_complete'}});
      send({id:run.id,result:{echo:run.params,cancelled:msg.method==='agent/cancel'}});
    }
  } else if(msg.id!==undefined) send({id:msg.id,result:{ok:true}});
});
`;

async function fixture() {
  const [
    { startProjectControlServer },
    { startHeadlessServer },
    { HubAuthStore },
    { ProjectRuntimeStore },
  ] = await Promise.all([
    import("../../../server/src/project-runtime/control-server"),
    import("../../../server/src/serve/headless-server"),
    import("../../../server/src/hub/auth-store"),
    import("./project-runtime-store"),
  ]);
  const root = mkdtempSync(join(tmpdir(), "cs-native-cloud-"));
  const worker = join(root, "fixture-worker.cjs");
  writeFileSync(worker, WORKER);
  const runtimes = new Map<string, HeadlessServer>();
  const provider: ProjectRuntimeProvider = {
    availability: async () => ({ available: true }),
    async ensure(record, { publicOrigin }) {
      let inner = runtimes.get(record.id);
      if (!inner) {
        const workspace = join(root, record.id, "workspace");
        const dataDir = join(root, record.id, "data");
        mkdirSync(workspace, { recursive: true });
        const auth = new HubAuthStore({ dataDir });
        const token = auth.initialize()!;
        await auth.setup({
          token,
          username: record.runtimeUsername,
          password: record.runtimePassword,
        });
        inner = await startHeadlessServer({
          host: "127.0.0.1",
          port: 0,
          cwd: workspace,
          dataDir,
          workerDataRoot: join(dataDir, "worker"),
          authMode: "hub",
          publicOrigin,
          workerEntryPath: worker,
          execPath: process.execPath,
        });
        allowedOrigins.add(inner.url);
        runtimes.set(record.id, inner);
      }
      return {
        url: inner.url,
        username: record.runtimeUsername,
        password: record.runtimePassword,
        generation: record.generation,
      };
    },
    async status(record) {
      return runtimes.has(record.id)
        ? { state: "running", url: runtimes.get(record.id)!.url }
        : { state: "stopped" };
    },
    async stop(record) {
      await runtimes.get(record.id)?.close();
      runtimes.delete(record.id);
    },
    close: async () => {},
  };
  const control = await startProjectControlServer({
    host: "127.0.0.1",
    port: 0,
    dataDir: join(root, "control"),
    provider,
  });
  allowedOrigins.add(control.url);
  const setup = await fetch(control.url + "/api/v1/auth/setup", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: control.url },
    body: JSON.stringify({
      token: control.bootstrapToken,
      username: "alice",
      password: "Native-test-password-23940",
    }),
  });
  expect(setup.status).toBe(200);
  const adminCookie = setup.headers.get("set-cookie")!.split(";", 1)[0]!;
  await setup.arrayBuffer();
  const admin = async (path: string, method = "GET", body?: unknown) => {
    const response = await fetch(control.url + path, {
      method,
      headers: { Cookie: adminCookie, Origin: control.url, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    expect(response.ok).toBe(true);
    return response.json() as Promise<any>;
  };
  const { project } = await admin("/api/v1/projects", "POST", { name: "Existing cloud project" });
  const localProjectId = randomUUID();
  const store = new ProjectRuntimeStore(join(root, "native-bindings.json"));
  let cookie: string | undefined;
  let ownerAlive = true;
  let localProjectAlive = true;
  let configurationOverride: ((value: any) => unknown) | undefined;
  const events: CloudEnvironmentEvent[] = [];
  const statuses: CloudConnectionStatus[] = [];
  const httpPaths: string[] = [];
  const listeners = new Set<(event: CloudEnvironmentEvent) => void>();
  const statusListeners = new Set<(status: CloudConnectionStatus) => void>();
  const service = new CloudEnvironmentService({
    store,
    assertLocalProject: async (id) => {
      if (id !== localProjectId || !localProjectAlive) throw new Error("local project not found");
    },
    ownerAlive: (owner) => ownerAlive && owner === 1,
    retryDelayMs: 10,
    onEvent: (owner, event) => {
      expect(owner).toBe(1);
      events.push(event);
      for (const listener of listeners) listener(event);
    },
    onStatus: (_owner, status) => {
      statuses.push(status);
      for (const listener of statusListeners) listener(status);
    },
    transport: {
      async fetch(origin, path, init) {
        expect(origin).toBe(control.url);
        expect(init.redirect).toBe("error");
        expect(init.credentials).toBe("include");
        httpPaths.push(path);
        const response = await fetch(origin + path, {
          ...init,
          headers: { ...init.headers, ...(cookie ? { Cookie: cookie } : {}) },
        });
        const received = response.headers.get("set-cookie");
        if (received) cookie = received.split(";", 1)[0]!;
        if (configurationOverride && path.endsWith("/api/v1/configuration"))
          return Response.json(configurationOverride(await response.json()));
        return response;
      },
      async cookie(origin) {
        expect(origin).toBe(control.url);
        return cookie;
      },
    },
  });
  cleanups.push(async () => {
    service.close();
    await control.close();
    for (const runtime of runtimes.values()) await runtime.close();
    rmSync(root, { recursive: true, force: true });
  });
  const login = () =>
    service.login({
      origin: control.url,
      username: "alice",
      password: "Native-test-password-23940",
    });
  const bind = async () => {
    const discovery = await login();
    return service.bind({
      localProjectId,
      origin: control.url,
      environmentId: discovery.environment!.id,
      remoteProjectId: project.id,
    });
  };
  return {
    root,
    control,
    service,
    store,
    project,
    localProjectId,
    events,
    statuses,
    httpPaths,
    /** What the Hub handed to its worker, in order. */
    dispatched: (): any[] => {
      const file = join(root, project.id, "data", "worker", "dispatch.jsonl");
      return existsSync(file)
        ? readFileSync(file, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line))
        : [];
    },
    /** One window's cloud API over this service, as the preload exposes it. */
    window: (): CloudEnvironmentApi =>
      ({
        connect: (input) => service.connect(1, input),
        request: (input) => service.request(1, input),
        listSessions: (input) => service.listSessions(1, input),
        readConfiguration: (input) => service.readConfiguration(1, input),
        upload: (input) => service.upload(1, input),
        disconnect: async (input) => service.disconnect(1, input),
        onEvent: (listener) => (listeners.add(listener), () => listeners.delete(listener)),
        onStatus: (listener) => (
          statusListeners.add(listener),
          () => statusListeners.delete(listener)
        ),
      }) as unknown as CloudEnvironmentApi,
    admin,
    login,
    bind,
    revokeOwner: () => {
      ownerAlive = false;
    },
    revokeLocalProject: () => {
      localProjectAlive = false;
    },
    overrideConfiguration: (replacement?: (value: any) => unknown) => {
      configurationOverride = replacement;
    },
  };
}

async function until(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("fixture event timeout: " + predicate);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("native login binds an existing project and runs, streams, approves, stops and reads remote history", async () => {
  const f = await fixture();
  expect(await f.service.discover({ origin: f.control.url })).toEqual({
    origin: f.control.url,
    initialized: true,
    authenticated: false,
  });
  const binding = await f.bind();
  expect(JSON.stringify(binding)).not.toMatch(/password|cs_hub_session|runtimeUsername/);
  await expect(f.service.connect(1, { bindingId: binding.id })).rejects.toMatchObject({
    reason: "project-stopped",
  });
  expect((await f.service.start({ bindingId: binding.id })).status).toBe("running");
  const connection = await f.service.connect(1, { bindingId: binding.id });
  expect(connection.configuration.workspace.path).toContain("workspace");
  const attachment = await f.service.upload(1, {
    connectionId: connection.connectionId,
    sessionId: "remote-session.v1",
    name: "fixture.txt",
    mimeType: "text/plain",
    bytes: new TextEncoder().encode("Only these selected bytes reach the remote project."),
  });
  expect(attachment.name).toBe("fixture.txt");
  const { ask, key } = await protocol(f, connection);
  const send = (inputId: string, sessionId: string, input: Record<string, unknown>) =>
    ask("session-v2/sessions/submitInput", { ...key(inputId, sessionId), channel: "work", input });
  const first = { task: "Do remote work", uploadIds: [attachment.id] };
  expect(((await send("submit-1", "remote-session.v1", first)) as any).receipt).toMatchObject({
    status: "accepted",
    turnId: "turn-submit-1",
  });
  const streamed = f.events.find((event) => event.method === "agent/streamEvent")!;
  expect(streamed.projectId).toBe(binding.remoteProjectId);
  expect(streamed.environmentId).toBe(binding.environmentId);
  expect(streamed.params.hubEpoch).toBeString();
  expect(streamed.params.hubSequence).toBeNumber();
  const [echo] = f.dispatched();
  expect(echo.task).toBe(first.task);
  expect(echo.cwd).toBe(connection.configuration.workspace.path);
  expect(echo.attachments.length).toBe(1);
  // The same identity names the same run: the Hub answers from its record.
  expect(((await send("submit-1", "remote-session.v1", first)) as any).receipt.status).toBe(
    "accepted",
  );
  expect(f.dispatched()).toHaveLength(1);
  await f.service.request(1, {
    connectionId: connection.connectionId,
    method: "agent/approve",
    params: {
      sessionId: "remote-session.v1",
      requestId: "approve-submit-1",
      decision: { approved: true },
    },
  });
  const opened = (await ask("session-v2/sessions/open", {
    hostId: key("", "").hostId,
    sessionId: "remote-session.v1",
  })) as any;
  expect(opened.session.sessionId).toBe("remote-session.v1");
  const listing = (await f.service.listSessions(1, {
    connectionId: connection.connectionId,
  })) as any;
  expect(
    listing.sessions.find((session: any) => session.sessionId === "remote-session.v1")
      .inputProtocol,
  ).toBe("session-v2");
  expect(
    f.httpPaths.some((path) => path === `/p/${binding.remoteProjectId}/api/v1/configuration`),
  ).toBe(true);
  expect(f.statuses.some((status) => status.status === "connected")).toBe(true);
});

/** Negotiate like a client and address inputs to the Hub's only project. */
async function protocol(
  f: Awaited<ReturnType<typeof fixture>>,
  { connectionId, link }: { connectionId: string; link: number },
) {
  const ask = (method: string, params: Record<string, unknown>) =>
    f.service.request(1, { connectionId, method: method as never, params, link });
  const { hostId } = (await ask("initialize", {
    sessionVersions: [3],
    inputReceipts: true,
    ordinaryInput: true,
  })) as { hostId: string };
  const { projects } = (await ask("session-v2/projects/list", { hostId })) as any;
  const key = (inputId: string, sessionId: string) => ({
    hostId,
    projectId: projects[0].projectId as string,
    sessionId,
    inputId,
    operationId: "op-" + inputId,
  });
  return { ask, key };
}

test("remote identity, local project authority, window ownership and method policy fail closed", async () => {
  const f = await fixture();
  const discovery = await f.login();
  await expect(
    f.service.bind({
      localProjectId: f.localProjectId,
      origin: f.control.url,
      environmentId: randomUUID(),
      remoteProjectId: f.project.id,
    }),
  ).rejects.toMatchObject({ reason: "identity-mismatch" });
  await expect(
    f.service.bind({
      localProjectId: randomUUID(),
      origin: f.control.url,
      environmentId: discovery.environment!.id,
      remoteProjectId: f.project.id,
    }),
  ).rejects.toThrow("local project not found");
  expect(f.store.list()).toHaveLength(0);
  const binding = await f.bind();
  await f.service.start({ bindingId: binding.id });
  f.overrideConfiguration((configuration) => ({ ...configuration, connections: [null] }));
  await expect(f.service.connect(1, { bindingId: binding.id })).rejects.toThrow("无效的模型配置");
  f.overrideConfiguration((configuration) => ({
    ...configuration,
    apiKey: "must-not-cross-native-boundary",
  }));
  const connection = await f.service.connect(1, { bindingId: binding.id });
  expect(JSON.stringify(connection.configuration)).not.toMatch(/must-not-cross-native-boundary/);
  await expect(
    f.service.request(2, {
      connectionId: connection.connectionId,
      method: "initialize",
      params: { sessionVersions: [3] },
    }),
  ).rejects.toMatchObject({ status: 403 });
  await expect(
    f.service.request(1, {
      connectionId: connection.connectionId,
      method: "agent/run" as never,
      params: { sessionId: "s", task: "x", clientMessageId: "i" },
    }),
  ).rejects.toMatchObject({ kind: "not-sent", reason: "invalid-input" });
  await expect(
    f.service.request(1, {
      connectionId: connection.connectionId,
      method: "agent/configure" as never,
      params: {},
    }),
  ).rejects.toMatchObject({ kind: "not-sent" });
  f.revokeOwner();
  await expect(
    f.service.request(1, {
      connectionId: connection.connectionId,
      method: "initialize",
      params: { sessionVersions: [3] },
    }),
  ).rejects.toMatchObject({ status: 403 });
});

test("a Session from the Web continues on the desktop, stops its turn and survives a lost reply", async () => {
  const f = await fixture();
  const binding = await f.bind();
  await f.service.start({ bindingId: binding.id });
  // Another client of the same Hub user writes the first message.
  const web = await f.service.connect(1, { bindingId: binding.id });
  const other = await protocol(f, web);
  await other.ask("session-v2/sessions/submitInput", {
    ...other.key("web-1", "shared"),
    channel: "work",
    input: { task: "from the web" },
  });
  await f.service.request(1, {
    connectionId: web.connectionId,
    method: "agent/approve",
    params: { sessionId: "shared", requestId: "approve-web-1", decision: { approved: true } },
  });

  const runtime = new CloudProjectRuntime(binding, f.window());
  await runtime.connect();
  const state = () => runtime.getSnapshot();
  runtime.selectSession(cloudSessionUiId(binding.id, "shared"));
  await until(() => state().viewing && !state().loading && !state().busy);
  expect(state()).toMatchObject({ error: "", historyFailed: false, inputUnavailable: false });
  await runtime.addFiles([new File(["notes"], "notes.txt", { type: "text/plain" })]);
  await runtime.send("continue without approval");
  await until(() => f.dispatched().length === 2);
  const [, second] = f.dispatched();
  expect(second).toMatchObject({ sessionId: "shared", task: "continue without approval" });
  expect(second.attachments).toHaveLength(1);
  // This worker writes no output journal, so the run state is all history can show.
  await until(() => state().client.current?.state.status?.runState === "running");
  await runtime.stop();
  expect(state().error).toBe("");

  // The socket dies with the next message on it; its receipt settles it later.
  const socket = () => (f.service as any).connections.get(state().connectionId).socket;
  const write = socket().send.bind(socket());
  socket().send = (data: string, done: (error?: Error) => void) => {
    write(data, done);
    if (data.includes("lost reply")) socket().terminate();
  };
  await until(() => !state().busy);
  const links = f.statuses.filter((status) => status.status === "connected").length;
  await runtime.send("lost reply without approval");
  await until(() => f.statuses.filter((status) => status.status === "connected").length > links);
  await until(() => !state().uncertain && !state().pendingSubmission);
  const copies = f.dispatched().filter((run) => run.task === "lost reply without approval").length;
  // Either it arrived once, or it never did and the text is back in the composer.
  expect({ copies, draft: state().draft }).toEqual(
    copies ? { copies: 1, draft: "" } : { copies: 0, draft: "lost reply without approval" },
  );
  runtime.disconnect();
  f.revokeLocalProject();
  (f.service as any).connections.get(web.connectionId).socket.terminate();
  await until(() => f.statuses.some((status) => status.status === "closed" && status.error));
  const closed = f.statuses.find((status) => status.status === "closed" && status.error)!;
  expect(closed.error).toBe("local project not found");
});

test("session protocol requests are schema-checked, pinned to one socket and notices carry it", async () => {
  const f = await fixture();
  const binding = await f.bind();
  await f.service.start({ bindingId: binding.id });
  const connection = await f.service.connect(1, { bindingId: binding.id });
  expect(connection.link).toBe(1);
  const ask = (method: string, params: Record<string, unknown>, link = connection.link) =>
    f.service.request(1, { connectionId: connection.connectionId, method, params, link });
  // A v2 hello, unknown fields and an unpinned request never reach the Hub.
  await expect(ask("initialize", { sessionVersions: [2] })).rejects.toMatchObject({
    kind: "not-sent",
    reason: "invalid-input",
  });
  await expect(
    ask("initialize", { sessionVersions: [3], cwd: "/local/project" }),
  ).rejects.toMatchObject({ kind: "not-sent", reason: "invalid-input" });
  await expect(
    f.service.request(1, {
      connectionId: connection.connectionId,
      method: "initialize",
      params: { sessionVersions: [3] },
    }),
  ).rejects.toMatchObject({ kind: "not-sent" });
  const hello = (await ask("initialize", {
    sessionVersions: [3],
    inputReceipts: true,
    ordinaryInput: true,
  })) as any;
  expect(hello.sessionVersion).toBe(3);
  expect(hello.capabilities.methods.includes("session-v2/sessions/open")).toBe(true);
  const project = ((await ask("session-v2/projects/list", { hostId: hello.hostId })) as any)
    .projects[0].projectId;
  const watch = (await ask("session-v2/sessions/subscribeDirectory", {
    hostId: hello.hostId,
    projectId: project,
  })) as any;
  expect(watch.subscriptionId).toBeString();
  expect(f.events.every((event) => event.link === 1)).toBe(true);
  // Reconnect: a new socket, a new link; requests pinned to the old one stay unsent.
  (f.service as any).connections.get(connection.connectionId).socket.terminate();
  await until(() =>
    f.statuses.some((status) => status.status === "connected" && status.link === 2),
  );
  await expect(ask("session-v2/projects/list", { hostId: hello.hostId })).rejects.toMatchObject({
    kind: "not-sent",
  });
  expect(((await ask("initialize", { sessionVersions: [3] }, 2)) as any).hostId).toBe(hello.hostId);
});

// One case per process: they share nothing, so the test runs them side by side.
const entry = cases[Number(process.argv[2])];
if (entry)
  try {
    await entry.run();
  } catch (error) {
    console.error(entry.name);
    throw error;
  } finally {
    await cleanupAfterCase();
  }
process.stdout.write(JSON.stringify({ passed: entry?.name, cases: cases.length }));
