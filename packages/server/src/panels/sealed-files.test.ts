import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { materializePanelConnections } from "./connections.js";
import { createPanelRuntime } from "./runtime.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
async function eventually(check: () => Promise<boolean>) {
  const deadline = Date.now() + 30_000;
  while (!(await check())) {
    if (Date.now() >= deadline) throw new Error("sealed file fixture timed out");
    await Bun.sleep(20);
  }
}
const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );
const local = (name: string) => JSON.stringify(new URL(name, import.meta.url).href);
async function abandoned(path: string, hoursAgo: number) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, "{}");
  const time = new Date(Date.now() - hoursAgo * 60 * 60 * 1000);
  await utimes(dirname(path), time, time);
  return path;
}

test("a starting Hub removes the secrets of a killed one, not those still in use", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "panel-sealed-files-")));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const data = join(root, "data");
  const home = join(root, "home");
  await mkdir(home);
  await writeFile(
    join(home, "settings.json"),
    JSON.stringify({
      modelConnections: [
        { id: "model", catalogId: "openai", tag: "text", model: "fixture", credentialId: "key" },
      ],
      credentials: [{ id: "key", catalogId: "openai", apiKey: "test-sealed-secret" }],
    }),
  );
  const previousHome = process.env.CODE_SHELL_HOME;
  process.env.CODE_SHELL_HOME = home;
  cleanups.push(() => {
    if (previousHome === undefined) delete process.env.CODE_SHELL_HOME;
    else process.env.CODE_SHELL_HOME = previousHome;
  });

  // Another Host hands a configured key and a login to its programs, then is killed.
  const ready = join(root, "ready.json");
  const source = `
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
const { materializePanelConnections } = await import(${local("./connections.ts")});
const { PanelTaskCookieHost } = await import(${local("./task-cookie-host.ts")});
const data = ${JSON.stringify(data)}, projectPath = ${JSON.stringify(root)};
const paths = [];
for (const directory of ["panel-sealed", "panel-app-sealed"])
  paths.push((await materializePanelConnections(join(data, directory), projectPath, ["model"])).path);
const cookies = new PanelTaskCookieHost({
  rootDirectory: join(data, "panel-task-cookies"),
  authorize: async () => {},
  credentials: async () => [{
    id: "cookie", type: "cookie", label: "Fixture", meta: { domain: "example.com" },
    secret: JSON.stringify([{ domain: ".example.com", name: "session", value: "test-sealed-secret" }]),
  }],
});
const scope = { appId: "fixture", projectPath, revision: "r1" }, url = "https://example.com";
const [{ id, revision }] = (await cookies.list(scope, url)).accounts;
paths.push((await cookies.materialize(scope, { credentialId: id, revision, url })).path);
await writeFile(${JSON.stringify(ready)}, JSON.stringify(paths));
setInterval(() => {}, 1000);`;
  const child = Bun.spawn([process.execPath, "--eval", source], {
    env: { ...process.env },
    stdout: "ignore",
    stderr: "inherit",
  });
  cleanups.push(async () => {
    child.kill("SIGKILL");
    await child.exited;
  });
  await eventually(() => exists(ready));
  child.kill("SIGKILL");
  await child.exited;
  const killed = JSON.parse(await readFile(ready, "utf8")) as string[];
  const inUse = await materializePanelConnections(join(data, "panel-app-sealed"), root, ["model"]);
  for (const path of [...killed, inUse.path])
    expect(await readFile(path, "utf8")).toContain("test-sealed-secret");
  // Older versions did not record who wrote a file, so only its age can tell.
  const sealed = join(data, "panel-app-sealed");
  const expired = await abandoned(join(sealed, "connections-aaaaaa", "connections.json"), 25);
  const recent = await abandoned(join(sealed, "originals-bbbbbb", "originals.json"), 1);
  const unrelated = await abandoned(join(sealed, "something-else", "file.json"), 25);

  const runtime = createPanelRuntime({
    cwd: root,
    dataDir: data,
    host: "hub",
    isWorkspaceTrusted: () => false,
    snapshot: async () => ({ workspace: root, hasProject: true, panels: [] }),
    ownerId: async () => undefined,
    isAuthorized: async () => false,
  });
  cleanups.push(() => runtime.close());
  for (const path of [...killed, expired]) await eventually(async () => !(await exists(path)));
  for (const path of [inUse.path, recent, unrelated]) expect(await exists(path)).toBe(true);
}, 90_000);
