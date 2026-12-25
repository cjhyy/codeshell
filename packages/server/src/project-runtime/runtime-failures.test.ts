import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHubAuth } from "../hub/auth-http.js";
import { startProjectControlServer } from "./control-server.js";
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
async function fixture() {
  const root = fs.mkdtempSync(join(tmpdir(), "cs-runtime-failures-"));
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
  const server = await startProjectControlServer({
    host: "127.0.0.1",
    port: 0,
    dataDir: join(root, "control"),
    provider,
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
      signOut: async () => (await request("/api/v1/auth/logout", "POST", {})).status,
    };
  };
  return { root, server, runtimes, interrupted, refusesLogout, unstoppable, exit, signIn };
}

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
  expect(await phone.use(id)).toBe(200);
  f.refusesLogout.add(id);
  f.unstoppable.add(id);
  expect(await laptop.stop(id)).toMatchObject({ http: 200, status: "error" });
  await until(() => f.interrupted.length > 0);
  const attempts = f.interrupted.length;
  expect(await laptop.signOut()).toBe(200);
  await until(() => f.interrupted.length > attempts);
  expect(f.runtimes.has(id)).toBe(true);

  f.unstoppable.delete(id);
  expect(await phone.start(id)).toMatchObject({ http: 200, status: "running", generation: 2 });
  expect(await phone.use(id)).toBe(200);
  expect(await laptop.use(id)).toBe(401);
});
