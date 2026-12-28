import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installReviewedLocalPanelApp, previewLocalPanelApp } from "@cjhyy/code-shell-core";
import { createPanelHttp } from "./http.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Works until it is told to finish, then hands over one file. */
const TOOL = `import{existsSync,writeFileSync}from"node:fs";import{createHash}from"node:crypto";
let text="";process.stdin.setEncoding("utf8");for await(const c of process.stdin)text+=c;const{begun,finish}=JSON.parse(text);
writeFileSync(begun,String(process.pid));while(!existsSync(finish))await new Promise(r=>setTimeout(r,20));
writeFileSync("report.txt","done");const sha256=createHash("sha256").update("done").digest("hex");
console.log(JSON.stringify({type:"result",result:{artifacts:[{file:"report.txt",assetId:"asset-"+sha256,sha256,bytes:4,mimeType:"text/plain"}]}}));`;

interface ToolFiles {
  begun: string;
  finish: string;
}
/** The tool never ends by itself, so once this is true it finished or was stopped. */
function ended({ begun }: ToolFiles): boolean {
  try {
    return !process.kill(Number(readFileSync(begun, "utf8")), 0);
  } catch {
    return true;
  }
}

async function until(ready: () => unknown, what: string) {
  const deadline = Date.now() + 20_000;
  while (!(await ready())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cs-unreadable-settings-")));
  const previous = { HOME: process.env.HOME, CODE_SHELL_HOME: process.env.CODE_SHELL_HOME };
  process.env.HOME = join(root, "home");
  process.env.CODE_SHELL_HOME = join(root, "home", ".code-shell");
  cleanups.push(() => {
    for (const [name, value] of Object.entries(previous))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    rmSync(root, { recursive: true, force: true });
  });
  const source = join(root, "source"),
    project = join(root, "project"),
    settings = join(project, ".code-shell", "settings.json"),
    userSettings = join(root, "home", ".code-shell", "settings.json");
  for (const path of [
    join(source, ".codeshell-panel"),
    join(source, "app/tools"),
    join(project, ".code-shell"),
    join(root, "home", ".code-shell"),
  ])
    mkdirSync(path, { recursive: true });
  writeFileSync(join(source, "app/tools/tool.mjs"), TOOL);
  writeFileSync(join(source, "app/index.html"), "<!doctype html><body>Fixture</body>");
  writeFileSync(
    join(source, ".codeshell-panel/panel.json"),
    JSON.stringify({
      schemaVersion: 1,
      id: "fixture",
      title: { default: "Fixture" },
      version: "1.0.0",
      entry: "app/index.html",
      icon: "panel",
      placement: "right-dock",
      singleton: true,
      permissions: ["context.workspace", "process", "resources"],
      nativeEntries: {
        tool: {
          entry: "app/tools/tool.mjs",
          sha256: createHash("sha256").update(TOOL).digest("hex"),
        },
      },
    }),
  );
  const input = { kind: "dir" as const, path: source };
  const preview = await previewLocalPanelApp(input);
  await installReviewedLocalPanelApp(input, preview.reviewToken, new Date().toISOString());
  const save = (value: unknown) => writeFileSync(settings, JSON.stringify(value));
  save({ panelAppBindings: ["fixture"] });

  const api = createPanelHttp({
    cwd: project,
    dataDir: join(root, "data"),
    host: "hub",
    isWorkspaceTrusted: (path) => path === project,
    ownerId: async () => "owner",
    isAuthorized: async () => true,
  });
  const server = createServer((request, response) => {
    void api
      .handle(request, response)
      .then((handled) => {
        if (!handled) response.writeHead(404).end();
      })
      .catch(() => response.writeHead(500).end());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => {
    await api.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const request = async (path: string, body?: unknown) => {
    const response = await fetch(base + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { origin: base, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() };
  };
  const open = async () => {
    const [panel] = (await request("/api/v1/panels")).body.panels;
    const page = await request("/api/v1/panels/runtime/prepare", {
      appId: "fixture",
      revision: panel.revision,
    });
    expect(page.status).toBe(200);
    return `/api/v1/panels/runtime/${page.body.instanceId}`;
  };
  let route = await open();
  const call = (method: string, params: unknown = {}) =>
    request(`${route}/call`, { method, params });
  const answered = new Set<string>();
  /** Start the tool as the page does, with the owner agreeing when asked. */
  async function start(name: string) {
    const files = { begun: join(root, `${name}-begun`), finish: join(root, `${name}-finish`) };
    let settled = false;
    const pending = call("tasks.start", {
      entry: "tool",
      input: { request: files },
      recovery: "retry",
    }).finally(() => (settled = true));
    await until(async () => {
      if (settled) return true;
      const { body } = await request(`${route}/events?after=0`);
      for (const { event, payload } of body.events ?? []) {
        if (event !== "host.confirm" || answered.has(payload.requestId)) continue;
        answered.add(payload.requestId);
        await request(`${route}/confirm`, { requestId: payload.requestId, allowed: true });
      }
      return false;
    }, "the task to be accepted");
    return { response: await pending, files };
  }
  const task = async (id: string) => (await call("tasks.get", { id })).body;
  /** What the page has heard of a task by itself, without asking for it. */
  const heard = async (id: string) =>
    (await request(`${route}/events?after=0`)).body.events.findLast(
      ({ event, payload }: any) => event === "tasks.changed" && payload.id === id,
    )?.payload.status;
  const reopen = async () => {
    route = await open();
  };
  return { settings, userSettings, save, call, start, task, heard, reopen };
}

/** Half a file, as an editor or an unresolved merge leaves it. */
const HALF = '{"panelAppBindings": ["fixture"';
/** Longer than one round of the checks that running work goes through. */
const oneRound = () => new Promise((resolve) => setTimeout(resolve, 1_500));

test("a running task outlives settings that cannot be read, and still ends when its panel is unbound", async () => {
  const f = await fixture();
  const first = await f.start("first");
  expect(first.response.status).toBe(200);
  await until(() => existsSync(first.files.begun), "the tool to begin");

  writeFileSync(f.settings, HALF);
  await oneRound();
  const refused = await f.start("refused");
  expect(refused.response).toMatchObject({
    status: 503,
    body: { error: expect.stringContaining("读不出来") },
  });
  writeFileSync(first.files.finish, "");
  await until(
    async () => (await f.heard(first.response.body.id)) !== "running",
    "the task to be recorded",
  );

  f.save({ panelAppBindings: ["fixture"] });
  expect(await f.task(first.response.body.id)).toMatchObject({
    status: "succeeded",
    result: { artifacts: [{ file: "report.txt", asset: { bytes: 4 } }] },
  });

  const second = await f.start("second");
  expect(second.response.status).toBe(200);
  await until(() => existsSync(second.files.begun), "the second tool to begin");
  f.save({ panelAppBindings: [] });
  await until(() => ended(second.files), "the second tool to be stopped");
  expect((await f.call("tasks.get", { id: second.response.body.id })).status).toBe(410);
  f.save({ panelAppBindings: ["fixture"] });
  await f.reopen();
  await until(
    async () => (await f.task(second.response.body.id)).status === "failed",
    "the second task to be recorded",
  );
}, 120_000);

test("queued work waits for the settings, and running work can still be cancelled", async () => {
  const f = await fixture();
  const running = [await f.start("one"), await f.start("two")];
  for (const { files } of running)
    await until(() => existsSync(files.begun), "both tools to begin");
  const waiting = await f.start("three");
  expect((await f.task(waiting.response.body.id)).status).toBe("queued");

  writeFileSync(f.settings, HALF);
  const cancelled = await f.call("tasks.cancel", { id: running[0]!.response.body.id });
  expect(cancelled).toMatchObject({ status: 200, body: { status: "cancelled" } });
  // Its place is free now, and nothing may take it yet.
  await oneRound();
  expect(existsSync(waiting.files.begun)).toBe(false);

  f.save({ panelAppBindings: ["fixture"] });
  await until(() => existsSync(waiting.files.begun), "the waiting tool to begin");
  for (const { files } of [running[1]!, waiting]) writeFileSync(files.finish, "");
  for (const { response } of [running[1]!, waiting])
    await until(
      async () => (await f.task(response.body.id)).status === "succeeded",
      "the remaining tasks to finish",
    );
}, 120_000);

test("the user's own settings that cannot be read stop nothing, and what the other file says still counts", async () => {
  const f = await fixture();
  const first = await f.start("first");
  await until(() => existsSync(first.files.begun), "the tool to begin");
  writeFileSync(f.userSettings, "{");
  await oneRound();
  expect((await f.start("refused")).response.status).toBe(503);
  writeFileSync(f.userSettings, "{}");
  expect((await f.task(first.response.body.id)).status).toBe("running");

  // Turned off by the user: a project file that cannot be read does not undo that.
  writeFileSync(f.settings, HALF);
  writeFileSync(f.userSettings, JSON.stringify({ disabledPanelApps: ["fixture"] }));
  await until(() => ended(first.files), "the tool to be stopped");
  writeFileSync(f.userSettings, "{}");
  f.save({ panelAppBindings: ["fixture"] });
  await f.reopen();
  await until(
    async () => (await f.task(first.response.body.id)).status === "failed",
    "the task to be recorded",
  );
}, 120_000);
