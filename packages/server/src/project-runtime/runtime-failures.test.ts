import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { createHubAuth } from "../hub/auth-http.js";
import { HubAuthStore } from "../hub/auth-store.js";
import { startProjectControlServer, type ProjectControlServerOptions } from "./control-server.js";
import { initializeManagedProjectAuth } from "./managed-entry.js";
import type { ProjectRuntimeProvider } from "./types.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function until(check: () => boolean | Promise<boolean>, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  while (!(await check())) {
    if (Date.now() >= deadline) throw new Error("condition did not settle");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/**
 * The real control server. Only Docker is replaced: each runtime is an in-process server that
 * prepares its login store on every start and answers sign-ins the way a project's container does.
 */
async function fixture(
  options: Partial<ProjectControlServerOptions> = {},
  root = fs.mkdtempSync(join(tmpdir(), "cs-runtime-failures-")),
) {
  const runtimes = new Map<string, { url: string; close(): Promise<void> }>();
  /** Runtimes the provider was asked to stop while they were still running. */
  const interrupted: string[] = [];
  const refusesLogout = new Set<string>();
  const unstoppable = new Set<string>();
  const exit = async (id: string) => {
    const runtime = runtimes.get(id);
    runtimes.delete(id);
    await runtime?.close();
  };
  const provider: ProjectRuntimeProvider = {
    availability: async () => ({ available: true }),
    async ensure(project, { publicOrigin }) {
      if (runtimes.has(project.id)) throw new Error("Another generation is still running");
      const dataDir = join(root, "runtimes", project.id);
      const { runtimeUsername: username, runtimePassword: password, generation } = project;
      await initializeManagedProjectAuth(
        {
          version: 1,
          projectId: project.id,
          ownerId: project.ownerId,
          generation,
          username,
          password,
          publicOrigin,
          publicPathPrefix: `/p/${project.id}`,
        },
        dataDir,
      );
      const auth = await createHubAuth({ dataDir, publicOrigin });
      const server = createServer((req, res) => {
        void (async () => {
          if (req.url === "/api/v1/auth/logout" && refusesLogout.has(project.id)) {
            res.writeHead(503).end();
            return;
          }
          if (await auth.handle(req, res)) return;
          res.writeHead((await auth.authenticate(req)) ? 200 : 401).end("{}");
        })();
      });
      const pages = new WebSocketServer({ noServer: true });
      server.on("upgrade", (req, socket, head) => {
        void auth.authenticate(req).then((session) => {
          if (!session) return void socket.destroy();
          pages.handleUpgrade(req, socket, head, (page) => {
            page.on("message", (data) => page.send(String(data)));
          });
        });
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      runtimes.set(project.id, {
        url,
        close: async () => {
          server.closeAllConnections();
          await new Promise<void>((resolve) => server.close(() => resolve()));
        },
      });
      return { url, username, password, generation };
    },
    async stop(project) {
      if (runtimes.has(project.id)) interrupted.push(project.id);
      if (unstoppable.has(project.id)) throw new Error("Docker did not answer");
      await exit(project.id);
    },
    async status(project) {
      const runtime = runtimes.get(project.id);
      return runtime ? { state: "running", url: runtime.url } : { state: "stopped" };
    },
    close: async () => {},
  };
  const dataDir = join(root, "control");
  const server = await startProjectControlServer({
    host: "127.0.0.1",
    port: 0,
    dataDir,
    provider,
    ...options,
  });
  cleanups.push(async () => {
    unstoppable.clear();
    await server.close();
    for (const id of [...runtimes.keys()]) await exit(id);
    fs.rmSync(root, { recursive: true, force: true });
  });

  const signIn = async (deviceName: string) => {
    let cookie = "";
    const request = async (path: string, method = "GET", body?: unknown) => {
      const response = await fetch(server.url + path, {
        method,
        headers: { Origin: server.url, Cookie: cookie, "Content-Type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const granted = response.headers.get("set-cookie")?.split(";", 1)[0];
      return { status: response.status, granted, body: await response.json().catch(() => null) };
    };
    const first = deviceName === "laptop";
    const grant = await request(`/api/v1/auth/${first ? "setup" : "login"}`, "POST", {
      ...(first ? { token: server.bootstrapToken } : {}),
      username: "alice",
      password: "Test-password-23940",
      deviceName,
    });
    expect(grant.status).toBe(200);
    cookie = grant.granted!;
    const act = async (id: string, action: "start" | "stop") => {
      const answer = await request(`/api/v1/projects/${id}/${action}`, "POST", {});
      return { http: answer.status, error: answer.body.error, ...answer.body.project };
    };
    return {
      request,
      sessionId: grant.body.session.id as string,
      create: async (name: string): Promise<string> =>
        (await request("/api/v1/projects", "POST", { name })).body.project.id,
      start: (id: string) => act(id, "start"),
      stop: (id: string) => act(id, "stop"),
      project: async (id: string) => (await request(`/api/v1/projects/${id}`)).body.project,
      /** The status of an ordinary signed-in request that reaches the project's runtime. */
      use: async (id: string) => (await request(`/p/${id}/api/v1/sessions`)).status,
      /** An open project page. The runtime answers what the page sends with the same text. */
      open: async (id: string) => {
        const page = new WebSocket(`${server.url.replace("http", "ws")}/p/${id}/ws`, {
          headers: { Origin: server.url, Cookie: cookie },
        });
        cleanups.push(() => page.terminate());
        page.on("error", () => {});
        await once(page, "open");
        let received = "";
        page.on("message", (data) => (received = String(data)));
        return {
          connected: () => page.readyState === WebSocket.OPEN,
          async answers(text: string) {
            page.send(text);
            await until(() => received === text || page.readyState !== WebSocket.OPEN);
            return received === text;
          },
        };
      },
      signOut: async () => (await request("/api/v1/auth/logout", "POST", {})).status,
    };
  };
  const registryFile = join(dataDir, "project-control", "registry.json");
  return {
    root,
    dataDir,
    server,
    provider,
    runtimes,
    interrupted,
    refusesLogout,
    unstoppable,
    exit,
    signIn,
    registryFile,
    lock: join(dataDir, "project-control.lock"),
    /** The project as another process would find it on disk. */
    saved: (id: string) =>
      JSON.parse(fs.readFileSync(registryFile, "utf8")).projects.find((row: any) => row.id === id),
  };
}

/** `method` fails for paths that start with `prefix` while `fails` says so. */
function breakCall(
  method: "openSync" | "readdirSync",
  prefix: string,
  code: string,
  fails: () => boolean = () => true,
) {
  const original = fs[method] as (...args: unknown[]) => unknown;
  const spy = spyOn(fs, method).mockImplementation(((...args: unknown[]) => {
    if (String(args[0]).startsWith(prefix) && fails())
      throw Object.assign(new Error("simulated I/O failure"), { code });
    return original(...args);
  }) as never);
  cleanups.push(() => spy.mockRestore());
  return () => spy.mockRestore();
}
const breakOpen = breakCall.bind(null, "openSync");

test("a project whose runtime exited by itself can be started again", async () => {
  const f = await fixture();
  const laptop = await f.signIn("laptop");
  const id = await laptop.create("Work");
  expect((await laptop.start(id)).status).toBe("running");
  expect(await laptop.use(id)).toBe(200);
  await f.exit(id);
  await until(async () => (await laptop.project(id)).status !== "running");
  expect(await laptop.start(id)).toMatchObject({ http: 200, status: "running", generation: 2 });
  expect(await laptop.use(id)).toBe(200);
});

test("signing out after one runtime exited by itself leaves the other projects running", async () => {
  const f = await fixture();
  const laptop = await f.signIn("laptop");
  const phone = await f.signIn("phone");
  const [gone, healthy] = [await laptop.create("Gone"), await laptop.create("Healthy")];
  for (const id of [gone, healthy]) {
    await laptop.start(id);
    expect(await laptop.use(id)).toBe(200);
  }
  await f.exit(gone);
  await until(async () => (await laptop.project(gone)).status !== "running");
  expect(await laptop.signOut()).toBe(200);
  expect(await laptop.use(healthy)).toBe(401);
  await phone.request("/api/v1/projects");
  expect(f.interrupted).toEqual([]);
  expect((await phone.project(healthy)).status).toBe("running");
  expect(await phone.use(healthy)).toBe(200);
});

test("only the runtime that cannot end a removed device's login is stopped", async () => {
  const f = await fixture();
  const laptop = await f.signIn("laptop");
  const phone = await f.signIn("phone");
  const [stuck, healthy] = [await laptop.create("Stuck"), await laptop.create("Healthy")];
  for (const id of [stuck, healthy]) {
    await laptop.start(id);
    expect(await laptop.use(id)).toBe(200);
  }
  f.refusesLogout.add(stuck);
  expect(
    (await phone.request(`/api/v1/auth/sessions/${laptop.sessionId}`, "DELETE", {})).status,
  ).toBe(200);
  await until(async () => (await phone.project(stuck)).status === "stopped");
  expect(f.interrupted).toEqual([stuck]);
  expect(await laptop.use(stuck)).toBe(401);
  expect(await laptop.use(healthy)).toBe(401);
  expect(await phone.use(healthy)).toBe(200);
  expect(await phone.start(stuck)).toMatchObject({ http: 200, status: "running" });
  expect(await phone.use(stuck)).toBe(200);
  expect(await laptop.use(stuck)).toBe(401);
});

test("an unconfirmed stop is repeated for later sign-outs and before the next start", async () => {
  const f = await fixture();
  const laptop = await f.signIn("laptop");
  const phone = await f.signIn("phone");
  const id = await laptop.create("Work");
  await laptop.start(id);
  expect(await laptop.use(id)).toBe(200);
  f.refusesLogout.add(id);
  f.unstoppable.add(id);
  expect(await laptop.stop(id)).toMatchObject({ http: 200, status: "error" });
  expect(f.interrupted).toEqual([id]);
  expect(await laptop.signOut()).toBe(200);
  await until(() => f.interrupted.length === 2);

  const refused = await phone.start(id);
  expect(refused).toMatchObject({ http: 503, error: "项目尚未确认停止，请检查 Docker 后重试。" });
  expect((await phone.project(id)).generation).toBe(1);
  expect(f.runtimes.has(id)).toBe(true);
  f.unstoppable.delete(id);
  expect(await phone.start(id)).toMatchObject({ http: 200, status: "running", generation: 2 });
  expect(await phone.use(id)).toBe(200);
  expect(await laptop.use(id)).toBe(401);
});

test("a full disk cannot keep a project running, and its status is saved once there is space", async () => {
  const f = await fixture();
  const laptop = await f.signIn("laptop");
  const id = await laptop.create("Work");
  await laptop.start(id);
  const freeSpace = breakOpen(join(f.dataDir, "project-control", ".registry-"), "ENOSPC");

  const stopped = await laptop.stop(id);
  expect(stopped).toMatchObject({ http: 200, status: "stopped" });
  expect(stopped.error).toContain("磁盘已满");
  expect(f.runtimes.size).toBe(0);
  expect(f.saved(id).status).toBe("running");
  const refused = await laptop.start(id);
  expect(refused).toMatchObject({ http: 507 });
  expect(refused.error).toContain("磁盘已满");

  freeSpace();
  const listed = (await laptop.request("/api/v1/projects")).body.projects[0];
  expect(listed.status).toBe("stopped");
  expect(listed.error).toBeUndefined();
  expect(f.saved(id).status).toBe("stopped");
});

test("a runtime that cannot end a device's login is stopped on a full disk as well", async () => {
  const f = await fixture();
  const laptop = await f.signIn("laptop");
  const phone = await f.signIn("phone");
  const id = await laptop.create("Work");
  await laptop.start(id);
  expect(await laptop.use(id)).toBe(200);
  f.refusesLogout.add(id);
  breakOpen(join(f.dataDir, "project-control", ".registry-"), "ENOSPC");
  expect(await laptop.signOut()).toBe(200);
  await until(() => f.runtimes.size === 0);
  await until(async () => (await phone.project(id)).status === "stopped");
});

test("a controller lock that cannot be read for a moment costs only the request at hand", async () => {
  const f = await fixture();
  const laptop = await f.signIn("laptop");
  const id = await laptop.create("Work");
  await laptop.start(id);
  let unreadable = true;
  breakCall("readdirSync", f.lock, "EMFILE", () => unreadable);
  expect((await laptop.request("/api/v1/projects")).status).toBe(503);
  unreadable = false;
  expect((await laptop.request("/api/v1/projects")).status).toBe(200);

  const { stop, ensure } = f.provider;
  f.provider.stop = async (project) => {
    unreadable = true;
    await stop(project);
  };
  expect(await laptop.stop(id)).toMatchObject({ http: 200, status: "stopped" });
  unreadable = false;
  expect((await laptop.project(id)).status).toBe("stopped");

  f.provider.stop = stop;
  f.provider.ensure = (...args) => {
    unreadable = true;
    return ensure(...args);
  };
  expect((await laptop.start(id)).http).toBe(503);
  unreadable = false;
  expect((await laptop.project(id)).status).toBe("stopped");
  expect(f.runtimes.size).toBe(0);
  f.provider.ensure = ensure;
  expect(await laptop.start(id)).toMatchObject({ http: 200, status: "running" });
});

test("closing the control server stops every runtime when its records cannot be saved or read", async () => {
  for (const damage of ["full", "replaced", "unreadable lock"]) {
    const f = await fixture();
    const laptop = await f.signIn("laptop");
    for (const name of ["One", "Two"]) await laptop.start(await laptop.create(name));
    if (damage === "full") breakOpen(join(f.dataDir, "project-control", ".registry-"), "ENOSPC");
    else if (damage === "replaced") fs.writeFileSync(f.registryFile, "{}");
    else breakCall("readdirSync", f.lock, "EMFILE");
    await f.server.close();
    expect(f.runtimes.size).toBe(0);
  }
});

test("closing waits for every project to stop when a task's last record cannot be written", async () => {
  let created = false;
  const f = await fixture({
    oneShotTasks: {
      image: `sha256:${"a".repeat(64)}`,
      owners: ["alice"],
      async command(args, signal) {
        if (args[0] === "create") return "a".repeat(64);
        if (args[0] !== "start") return "";
        created = true;
        return new Promise((_resolve, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
        );
      },
    },
  });
  const laptop = await f.signIn("laptop");
  await laptop.start(await laptop.create("Work"));
  const task = await laptop.request(`/api/v1/one-shot-tasks/${crypto.randomUUID()}`, "POST", {
    prompt: "work",
  });
  expect(task.status).toBe(202);
  await until(() => created);
  const receipts = join(f.dataDir, "one-shot-tasks");
  const owner = join(receipts, fs.readdirSync(receipts)[0]!);
  fs.rmSync(owner, { recursive: true });
  fs.writeFileSync(owner, "");
  const stop = f.provider.stop;
  f.provider.stop = async (project) => {
    await new Promise((resolve) => setTimeout(resolve, 200));
    await stop(project);
  };
  await f.server.close();
  expect(f.runtimes.size).toBe(0);
});

test("a login file that cannot be read signs nobody out, and a removed login still ends", async () => {
  const f = await fixture();
  const laptop = await f.signIn("laptop");
  const id = await laptop.create("Work");
  await laptop.start(id);
  const page = await laptop.open(id);
  const logins = join(f.dataDir, "hub", "auth.json");
  let reads = 0;
  // The regular check reads the file for all devices together, then for each of them.
  for (const failing of [1, 2]) {
    reads = 0;
    const recover = breakOpen(logins, "EIO", () => ++reads === failing);
    await until(() => reads >= failing);
    recover();
    expect(await page.answers(`check ${failing}`)).toBe(true);
    expect(await laptop.use(id)).toBe(200);
  }
  // One failed read at each point of a request may cost that request, but nothing else.
  for (let failing = 1, status = 0; status !== 200; failing += 1) {
    reads = 0;
    const recover = breakOpen(logins, "EIO", () => ++reads === failing);
    status = await laptop.use(id);
    recover();
    expect(await page.answers(`request ${failing}`)).toBe(true);
  }

  // A start that could not check the login again is undone, and does not blame Docker for it.
  const second = await laptop.create("Second");
  const { ensure } = f.provider;
  let recover = () => {};
  f.provider.ensure = (...args) => {
    recover = breakOpen(logins, "EIO");
    return ensure(...args);
  };
  const reason = "登录记录暂时无法读取，请稍后重试。";
  expect(await laptop.start(second)).toMatchObject({ http: 503, error: reason });
  recover();
  expect(await laptop.project(second)).toMatchObject({ status: "stopped", error: reason });

  new HubAuthStore({ dataDir: f.dataDir }).revoke(laptop.sessionId);
  await until(() => !page.connected());
  expect(await laptop.use(id)).toBe(401);
});

test("a damaged task record is set aside, is not run again and affects no other task", async () => {
  let created = 0;
  const oneShotTasks: ProjectControlServerOptions["oneShotTasks"] = {
    image: `sha256:${"a".repeat(64)}`,
    owners: ["alice"],
    command: async (args) => {
      if (args[0] === "create") created += 1;
      return { create: "a".repeat(64), inspect: "0" }[args[0]!] ?? "";
    },
  };
  const task = (digit: string) => `${digit.repeat(8)}-0000-4000-8000-000000000000`;
  const before = await fixture({ oneShotTasks });
  const laptop = await before.signIn("laptop");
  await laptop.request(`/api/v1/one-shot-tasks/${task("1")}`, "POST", { prompt: "work" });
  const states = async (device: typeof laptop) => {
    const { status, body } = await device.request("/api/v1/one-shot-tasks");
    expect(status).toBe(200);
    return Object.fromEntries(body.tasks.map((row: any) => [row.id, row.state]));
  };
  await until(async () => (await states(laptop))[task("1")] === "succeeded");
  await before.server.close();

  const receipts = join(before.dataDir, "one-shot-tasks");
  const owner = join(receipts, fs.readdirSync(receipts)[0]!);
  const record = (digit: string) => join(owner, `${task(digit)}.json`);
  const saved = JSON.parse(fs.readFileSync(record("1"), "utf8"));
  for (const digit of ["0", "9"])
    fs.writeFileSync(
      record(digit),
      JSON.stringify({ ...saved, id: task(digit), state: "running" }),
    );
  const damaged = {
    [task("5")]: JSON.stringify(saved).slice(0, 40),
    [task("6")]: JSON.stringify({ ...saved, id: undefined }),
    [task("7")]: JSON.stringify({ ...saved, id: task("7"), state: "unknown" }),
  };
  for (const [id, text] of Object.entries(damaged))
    fs.writeFileSync(join(owner, `${id}.json`), text);

  const after = await fixture({ oneShotTasks }, before.root);
  const phone = await after.signIn("phone");
  const settled = { [task("0")]: "failed", [task("1")]: "succeeded", [task("9")]: "failed" };
  expect(await states(phone)).toEqual(settled);
  for (const [id, text] of Object.entries(damaged)) {
    const kept = fs.readdirSync(owner).filter((name) => name.startsWith(id));
    expect(kept).toEqual([expect.not.stringMatching(/\.json$/)]);
    expect(fs.readFileSync(join(owner, kept[0]!), "utf8")).toBe(text);
    const again = await phone.request(`/api/v1/one-shot-tasks/${id}`, "POST", { prompt: "work" });
    expect(again.status).toBe(409);
  }
  expect(created).toBe(1);

  fs.writeFileSync(record("5"), "");
  expect(await states(phone)).toEqual(settled);
});
