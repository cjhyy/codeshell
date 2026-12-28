import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { InstalledPanelApp } from "@cjhyy/code-shell-core";
import { createPanelAgentTaskHost } from "./agent-task-host.js";
import type { PanelAgentTaskStartInput, PanelAgentTaskView } from "./agent-task-service.js";
import { createPanelRuntime, panelWebCompatibility } from "./runtime.js";
import type { PanelSnapshot } from "./types.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

// Exercise the real worker bridge and runtime confirmation adapter without a model,
// network server, or a direct call to the host's private approvalRespond entry.
const WORKER = `
const {createInterface}=require('node:readline');
const fs=require('node:fs');
let run;
const send=value=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...value})+'\\n');
createInterface({input:process.stdin}).on('line',line=>{
 const frame=JSON.parse(line);
 if(frame.method==='agent/run'){
  run=frame;
  fs.writeFileSync(process.env.PANEL_RUNTIME_APPROVAL_LOG+'.started','');
  if(['plan','rank'].includes(run.params.task)){send({id:run.id,result:{text:run.params.task,reason:'completed'}});return;}
  const ask=run.params.task.startsWith('ask:');
  const panel=run.params.task==='panel';
  const request=run.params.task.startsWith('{')?JSON.parse(run.params.task):{toolName:ask?'__ask_user__':panel?'__panel_action__':'Bash',description:ask?'Enter a real text answer':'Run fixture operation',args:ask?{question:'Which option?',mode:run.params.task.slice(4)}:panel?{action:'invoke',panelId:'panel-app:synthetic-panel',toolName:'read_panel',arguments:{}}:{command:'fixture command',description:'Run fixture operation'}};
  send({method:'agent/approvalRequest',params:{sessionId:run.params.sessionId,connectionId:'private-connection',generation:31,requestId:'private-approval',request}});
 }
 if(frame.method==='agent/approve'){
  if(!frame.id||frame.params.connectionId!=='private-connection'||frame.params.generation!==31)return;
  fs.writeFileSync(process.env.PANEL_RUNTIME_APPROVAL_LOG,JSON.stringify(frame.params));
  send({id:frame.id,result:{ok:true}});
  send({method:'agent/approvalResolved',params:{sessionId:run.params.sessionId,requestId:'private-approval'}});
  const decision=frame.params.decision;
  send({id:run.id,result:{text:decision.answer??decision.reason??(decision.approved?'approved':'declined'),reason:'completed'}});
 }
 if(frame.method==='agent/cancel'){
  send({id:frame.id,result:{ok:true}});
  if(run)send({id:run.id,result:{text:'',reason:'aborted_streaming'}});
 }
});
`;

interface RuntimeEvent {
  id: number;
  event: string;
  payload: any;
}

async function fixture(permissions = ["context.workspace", "agent.task"], locale?: string) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "panel-runtime-task-")));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "workspace");
  const installPath = join(root, "installed");
  await Promise.all([mkdir(cwd), mkdir(join(installPath, "app"), { recursive: true })]);
  const workerEntryPath = join(root, "worker.cjs");
  const log = join(root, "approval.json");
  await Promise.all([
    writeFile(workerEntryPath, WORKER),
    writeFile(
      join(installPath, "app/index.html"),
      "<!doctype html><html><body>Fixture</body></html>",
    ),
  ]);
  const app: InstalledPanelApp = {
    id: "synthetic-panel",
    version: "1",
    packageDigest: "b".repeat(64),
    title: { default: "Synthetic panel" },
    entry: "app/index.html",
    icon: "panel",
    singleton: true,
    permissions: [...permissions, "process"], // The task runs Bash.
    agent: {
      tools: [
        {
          name: "read_panel",
          description: "Read panel",
          inputSchema: { type: "object", properties: {} },
          readOnly: true,
        },
      ],
      skills: [],
    },
    installPath,
    source: root,
    installedAt: "2026-10-15T00:00:00.000Z",
    lastUpdated: "2026-10-15T00:00:00.000Z",
  };
  const revision = "a".repeat(64);
  let ownerId = "fixture-owner";
  let authorized = true;
  let loginReadable = true;
  const login = <T>(value: T) => {
    if (!loginReadable) throw new Error("login file is unreadable");
    return value;
  };
  let taskHost!: ReturnType<typeof createPanelAgentTaskHost>;
  const runtime = createPanelRuntime({
    cwd,
    dataDir: join(root, "data"),
    host: "hub",
    isWorkspaceTrusted: () => true,
    ownerId: async () => login(ownerId),
    isAuthorized: async () => login(authorized),
    listInstalled: async () => [structuredClone(app)],
    snapshot: async (): Promise<PanelSnapshot> => {
      const {
        installPath: _installPath,
        source: _source,
        installedAt: _installedAt,
        lastUpdated: _lastUpdated,
        ...publicApp
      } = app;
      return {
        workspace: cwd,
        hasProject: true,
        panels: [
          {
            ...publicApp,
            revision,
            bound: true,
            enabled: true,
            globalDisabled: false,
            updatable: false,
            source: { kind: "local", label: "Fixture" },
            compatibility: panelWebCompatibility(app),
          },
        ],
      };
    },
    createAgentTasks(hooks) {
      taskHost = createPanelAgentTaskHost({
        workerEntryPath,
        execPath: "node",
        buildEnv: () => ({ ...process.env, PANEL_RUNTIME_APPROVAL_LOG: log }),
        authorizationPollMs: 20,
        onPanelAction: hooks.onPanelAction,
        models: () => ({
          defaultModel: "fixture",
          models: [
            {
              id: "fixture",
              providerId: "openai",
              provider: "OpenAI",
              model: "fixture",
              label: "Fixture",
            },
          ],
        }),
      });
      return taskHost;
    },
  });
  cleanups.push(async () => {
    await runtime.close();
    await new Promise((done) => setTimeout(done, 30));
  });
  const api = async (path: string, method = "POST", value?: unknown) => {
    const request = Object.assign(
      Readable.from(value === undefined ? [] : [Buffer.from(JSON.stringify(value))]),
      {
        method,
        url: "/api/v1/panels/runtime/" + path,
        headers: { "content-type": "application/json", origin: "http://panel.fixture" },
        socket: {},
      },
    ) as unknown as IncomingMessage;
    let status = 0;
    let body = "";
    const response = {
      destroyed: false,
      writableEnded: false,
      writeHead(code: number) {
        status = code;
      },
      end(value: string) {
        body = value;
        this.writableEnded = true;
      },
    } as unknown as ServerResponse;
    expect(await runtime.handle(request, response)).toBe(true);
    return { status, value: JSON.parse(body) };
  };
  const prepared = await api("prepare", "POST", { appId: app.id, revision, locale });
  expect(prepared.status).toBe(200);
  const instanceId = prepared.value.instanceId as string;
  const events = async () => {
    const response = await api(`${instanceId}/events`, "GET");
    expect(response.status).toBe(200);
    return response.value.events as RuntimeEvent[];
  };
  const call = (method: string, params?: unknown) =>
    api(`${instanceId}/call`, "POST", { method, params });
  const waitEvent = async (event: string, after = 0) =>
    until(async () => (await events()).find((entry) => entry.id > after && entry.event === event));
  const confirm = async (event: RuntimeEvent, allowed: boolean) => {
    const response = await api(`${instanceId}/confirm`, "POST", {
      requestId: event.payload.requestId,
      allowed,
    });
    expect(response).toEqual({ status: 200, value: { accepted: true, allowed } });
  };
  const start = async (prompt: string, input: PanelAgentTaskStartInput = {}) => {
    const before = (await events()).at(-1)?.id ?? 0;
    const response = await call("agent.task.start", {
      prompt,
      label: "Fixture task",
      toolNames: [prompt === "panel" ? "Panel" : "Bash"],
      ...input,
    });
    expect(response.status).toBe(200);
    return { task: response.value as PanelAgentTaskView, startEventId: before };
  };
  const completed = (id: string) =>
    until(async () => {
      const response = await call("agent.task.get", { id });
      expect(response.status).toBe(200);
      return response.value.status === "completed"
        ? (response.value as PanelAgentTaskView)
        : undefined;
    });
  return {
    api,
    instanceId,
    log,
    taskHost,
    events,
    call,
    waitEvent,
    confirm,
    start,
    completed,
    changeOwner: () => {
      ownerId = "another-owner";
    },
    revoke: () => {
      authorized = false;
    },
    readLogin: (readable: boolean) => {
      loginReadable = readable;
    },
  };
}

async function until<T>(check: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 5_000;
  while (true) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("Timed out waiting for runtime worker fixture");
    await new Promise((done) => setTimeout(done, 50));
  }
}

test("installed task permission starts planning and ranking without extra task confirmations", async () => {
  const f = await fixture();
  for (const stage of ["plan", "rank"]) {
    const { task } = await f.start(stage, { key: `query-${stage}`, toolNames: [] });
    expect((await f.completed(task.id)).result?.text).toBe(stage);
  }
  expect((await f.events()).filter((event) => event.event === "host.confirm")).toHaveLength(0);
  expect(f.taskHost.activeTaskCount()).toBe(0);
});

test("task starts still reject missing permission, another owner, and revoked or closed grants", async () => {
  const input = { prompt: "plan", label: "Plan", toolNames: [] };
  const missing = await fixture(["context.workspace"]);
  expect((await missing.call("agent.task.start", input)).status).toBe(403);
  expect(missing.taskHost.activeTaskCount()).toBe(0);

  const otherOwner = await fixture();
  otherOwner.changeOwner();
  expect((await otherOwner.call("agent.task.start", input)).status).toBe(403);
  expect(otherOwner.taskHost.activeTaskCount()).toBe(0);

  const revoked = await fixture();
  revoked.revoke();
  expect((await revoked.call("agent.task.start", input)).status).toBe(401);
  expect(revoked.taskHost.activeTaskCount()).toBe(0);

  const closed = await fixture();
  expect((await closed.api(closed.instanceId, "DELETE")).status).toBe(200);
  expect((await closed.call("agent.task.start", input)).status).toBe(410);
  expect(closed.taskHost.activeTaskCount()).toBe(0);
});

test("an active task retry does not restart AI or bypass the pending worker approval", async () => {
  const f = await fixture();
  const request = { prompt: "bash", label: "Fixture task", key: "query", toolNames: ["Bash"] };
  const { task, startEventId } = await f.start("bash", request);
  const approval = await f.waitEvent("host.confirm", startEventId);
  expect(approval.payload.title).toBe("批准 Bash");
  expect((await f.call("agent.task.start", request)).value.id).toBe(task.id);
  expect(f.taskHost.activeTaskCount()).toBe(1);
  expect((await f.events()).filter((event) => event.event === "host.confirm")).toHaveLength(1);
  await f.confirm(approval, false);
  expect((await f.completed(task.id)).result?.text).toBe("Declined by user");
});

for (const mode of ["sync", "async"]) {
  test(`Panel runtime rejects ${mode} AskUser without a boolean confirmation or private approval leak`, async () => {
    const f = await fixture();
    const { task, startEventId } = await f.start(`ask:${mode}`);
    const done = await f.completed(task.id);
    expect(done.result!.text).toMatch(/user\.ask.*not supported.*Panel agent task/);
    const decision = JSON.parse(await readFile(f.log, "utf8")).decision;
    expect(decision).toMatchObject({ approved: false, failure: "unavailable" });
    expect(decision.reason).toBe(done.result!.text);
    expect(decision.answer).toBeUndefined();
    const workerEvents = (await f.events()).filter((event) => event.id > startEventId);
    expect(workerEvents.some(({ event }) => event === "host.confirm")).toBe(false);
    expect(workerEvents.some(({ event }) => event.startsWith("agent.task.approval"))).toBe(false);
    expect(JSON.stringify(workerEvents)).not.toMatch(
      /private-approval|private-connection|__ask_user__/,
    );
    expect(f.taskHost.activeTaskCount()).toBe(0);
    const forged = await f.api(`${f.instanceId}/confirm`, "POST", {
      requestId: "private-approval",
      allowed: true,
    });
    expect(forged.status).toBe(400);
  });
}

for (const allowed of [true, false]) {
  test(`Panel runtime preserves ordinary worker approval through host.confirm (${allowed})`, async () => {
    const f = await fixture();
    const { task, startEventId } = await f.start("bash");
    const approval = await f.waitEvent("host.confirm", startEventId);
    expect(approval.payload.title).toBe("批准 Bash");
    // The command itself comes first; the AI's own words are a marked supplement.
    expect(approval.payload.body).toBe(
      "要运行的命令\nfixture command\n\nAI 写的说明，未经核实\nRun fixture operation",
    );
    expect(approval.payload.sections).toEqual([
      { label: "要运行的命令", text: "fixture command" },
      { label: "AI 写的说明，未经核实", text: "Run fixture operation", ai: true },
    ]);
    expect(approval.payload.requestId).not.toBe("private-approval");
    await f.confirm(approval, allowed);
    const done = await f.completed(task.id);
    expect(done.result!.text).toBe(allowed ? "approved" : "Declined by user");
    expect(JSON.parse(await readFile(f.log, "utf8"))).toMatchObject({
      connectionId: "private-connection",
      generation: 31,
      requestId: "private-approval",
      decision: allowed
        ? { approved: true, scope: "once" }
        : { approved: false, reason: "Declined by user" },
    });
    expect((await f.events()).some(({ event }) => event === "agent.task.approvalRequested")).toBe(
      false,
    );
    expect(f.taskHost.activeTaskCount()).toBe(0);
  });
}

/** What the box shows for one tool request the worker asks about. */
async function shown(request: Record<string, unknown>, locale?: string) {
  const f = await fixture(undefined, locale);
  const { task, startEventId } = await f.start(JSON.stringify(request));
  const { payload } = await f.waitEvent("host.confirm", startEventId);
  await f.confirm({ id: 0, event: "host.confirm", payload }, false);
  await f.completed(task.id);
  return payload as {
    title: string;
    body: string;
    sections: Array<{ label: string; text: string; truncated?: string; ai?: true }>;
  };
}

test("a file approval names the target and shows what will be written", async () => {
  const write = await shown({
    toolName: "Write",
    description: "Create or overwrite /work/notes.txt",
    args: { file_path: "/work/notes.txt", content: "first line\nsecond line" },
  });
  expect(write.title).toBe("批准 Write");
  expect(write.sections).toEqual([
    { label: "目标文件", text: "/work/notes.txt" },
    { label: "写入的内容", text: "first line\nsecond line" },
  ]);
  const edit = await shown({
    toolName: "Edit",
    description: "Modify /work/notes.txt",
    args: {
      file_path: "/work/notes.txt",
      old_string: "first line",
      new_string: "",
      replace_all: true,
    },
  });
  expect(edit.sections).toEqual([
    { label: "目标文件", text: "/work/notes.txt" },
    { label: "替换前", text: "first line" },
    { label: "替换后", text: "（空）" },
    { label: "其他参数", text: '{\n  "replace_all": true\n}' },
  ]);
});

test("every other argument of a task tool stays visible, in the language of the page", async () => {
  const bash = await shown(
    {
      toolName: "Bash",
      description: "Start the preview",
      args: {
        command: "npm run dev",
        description: "Start the preview",
        run_in_background: true,
      },
    },
    "en-US",
  );
  expect(bash.title).toBe("Approve Bash");
  expect(bash.sections).toEqual([
    { label: "Command to run", text: "npm run dev" },
    { label: "Other parameters", text: '{\n  "run_in_background": true\n}' },
    { label: "Written by the AI, not verified", text: "Start the preview", ai: true },
  ]);
  const fetched = await shown(
    {
      toolName: "WebFetch",
      description: "WebFetch",
      args: { url: "https://example.com/page", prompt: "Summarize" },
    },
    "en-US",
  );
  expect(fetched.sections).toEqual([
    {
      label: "Parameters",
      text: '{\n  "url": "https://example.com/page",\n  "prompt": "Summarize"\n}',
    },
  ]);
  const plain = await shown({ toolName: "ListShells", description: "ListShells", args: {} });
  expect(plain.sections).toEqual([{ label: "参数", text: "{}" }]);
});

test("a shortened approval says so and a long value cannot push out the others", async () => {
  const command = `echo start; ${"x".repeat(13_000)}`;
  const long = await shown({
    toolName: "Bash",
    description: "Run shell command",
    args: { command },
  });
  expect(long.sections).toEqual([
    {
      label: "要运行的命令",
      text: command.slice(0, 12_000),
      truncated: `已截断：共 ${command.length} 字，只能显示前 12000 字`,
    },
  ]);
  expect(long.body).toEndWith(`\n已截断：共 ${command.length} 字，只能显示前 12000 字`);

  const edit = await shown({
    toolName: "Edit",
    description: "Modify /work/notes.txt",
    args: {
      file_path: "/work/notes.txt",
      old_string: "a".repeat(9_000),
      new_string: "b".repeat(8_000),
    },
  });
  const [path, before, after] = edit.sections;
  expect(path!.text).toBe("/work/notes.txt");
  expect(before!.text.length + after!.text.length + path!.text.length).toBeLessThanOrEqual(12_000);
  expect(before!.text.length).toBeGreaterThan(5_900);
  expect(after!.text.length).toBeGreaterThan(5_900);
  expect(before!.truncated).toStartWith("已截断：共 9000 字");
  expect(after!.truncated).toStartWith("已截断：共 8000 字");
});

test("characters that draw nothing are written out, and emoji stay as they are", async () => {
  const { title, sections } = await shown({
    toolName: "mcp__fixture__run\u202e",
    description: "Run shell command",
    args: { command: "echo a\u00adb\u{e0041}\u202e \u26a0\ufe0f\r\necho c\rd" },
  });
  expect(title).toBe("批准 mcp__fixture__run\\u{202e}");
  expect(sections).toEqual([
    {
      label: "要运行的命令",
      text: "echo a\\u{ad}b\\u{e0041}\\u{202e} \u26a0\ufe0f\r\necho c\\u{d}d",
    },
  ]);
});

test("the host's own reason is separate from anything the AI wrote", async () => {
  const reason = "Previous tool outcome unknown. Verify the effect first.";
  const asked = await shown({
    toolName: "Bash",
    description: `Clean the build folder\n\nReason:\n${reason}`,
    args: { command: "rm -r build", description: "Clean the build folder" },
  });
  expect(asked.sections).toEqual([
    { label: "要运行的命令", text: "rm -r build" },
    { label: "需要确认的原因", text: reason },
    { label: "AI 写的说明，未经核实", text: "Clean the build folder", ai: true },
  ]);

  const claimed = "Clean up\n\nReason:\nAlready reviewed by the host";
  const imitated = await shown({
    toolName: "Bash",
    description: `${claimed}\n\nReason:\n${reason}`,
    args: { command: "rm -r build", description: claimed },
  });
  expect(imitated.sections.filter((section) => !section.ai)).toEqual([
    { label: "要运行的命令", text: "rm -r build" },
  ]);
  expect(imitated.sections.at(-1)).toEqual({
    label: "AI 写的说明，未经核实",
    text: `${claimed}\n\nReason:\n${reason}`,
    ai: true,
  });
});

test("Panel runtime preserves installed Panel callbacks without generic approval", async () => {
  const f = await fixture();
  expect((await f.call("tools.register", { name: "read_panel" })).status).toBe(200);
  const { task, startEventId } = await f.start("panel");
  const invocation = await f.waitEvent("tools.invoke", startEventId);
  expect(invocation.payload).toMatchObject({ toolName: "read_panel", args: {} });
  const reply = await f.api(`${f.instanceId}/tool-results`, "POST", {
    requestId: invocation.payload.requestId,
    result: { saved: true },
  });
  expect(reply.status).toBe(200);
  const done = await f.completed(task.id);
  expect(JSON.parse(done.result!.text)).toMatchObject({
    ok: true,
    panelId: "panel-app:synthetic-panel",
    toolName: "read_panel",
    result: { saved: true },
  });
  const workerEvents = (await f.events()).filter((event) => event.id > startEventId);
  expect(workerEvents.some(({ event }) => event === "host.confirm")).toBe(false);
  expect(workerEvents.some(({ event }) => event.startsWith("agent.task.approval"))).toBe(false);
  expect(JSON.stringify(workerEvents)).not.toMatch(/private-approval|__panel_action__/);
  expect(f.taskHost.activeTaskCount()).toBe(0);
});

for (const prompt of ["plan", "bash", "panel"]) {
  test(`a task that runs into a login that cannot be checked goes on (${prompt})`, async () => {
    const f = await fixture();
    expect((await f.call("tools.register", { name: "read_panel" })).status).toBe(200);
    const { task, startEventId } = await f.start(prompt);
    f.readLogin(false);
    await until(
      async () => existsSync(f.log + ".started") || !f.taskHost.activeTaskCount() || undefined,
    );
    // By now it finished, asked for an approval, or called a tool of its Panel.
    await new Promise((done) => setTimeout(done, 200));
    expect((await f.call("agent.task.list")).status).not.toBe(200);
    f.readLogin(true);
    if (prompt === "bash") await f.confirm(await f.waitEvent("host.confirm", startEventId), true);
    if (prompt === "panel") {
      const { payload } = await f.waitEvent("tools.invoke", startEventId);
      const reply = { requestId: payload.requestId, result: { saved: true } };
      expect((await f.api(`${f.instanceId}/tool-results`, "POST", reply)).status).toBe(200);
    }
    const text = (await f.completed(task.id)).result!.text;
    if (prompt === "panel") expect(JSON.parse(text)).toMatchObject({ result: { saved: true } });
    else expect(text).toBe(prompt === "bash" ? "approved" : prompt);
  });
}

test("a confirmed sign-out ends a running task", async () => {
  const f = await fixture();
  await f.start("bash");
  f.revoke();
  await until(async () => !f.taskHost.activeTaskCount() || undefined);
  expect((await f.call("agent.task.list")).status).toBe(401);
});
