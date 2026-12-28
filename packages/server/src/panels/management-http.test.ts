import { afterEach, beforeEach, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPanelHttp } from "./http.js";
import { createPanelManagementHttp } from "./management-http.js";
import { publicPanelError } from "./management.js";
import { installReviewedLocalPanelApp, previewLocalPanelApp } from "@cjhyy/code-shell-core";

let root: string;
let previousHome: string | undefined;
let server: Server;
let url: string;
let owner: string | undefined;
let api: ReturnType<typeof createPanelManagementHttp>;
let commitFailure: Error | undefined;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "cs-panel-http-"));
  previousHome = process.env.HOME;
  process.env.HOME = join(root, "home");
  const cwd = join(root, "workspace");
  mkdirSync(cwd);
  owner = "device-a";
  commitFailure = undefined;
  api = createPanelManagementHttp({
    cwd,
    projectPackages: true,
    ownerId: async () => owner,
    isAuthorized: async () => Boolean(owner),
    resolveCommit: async () => {
      if (commitFailure) throw commitFailure;
      return "a".repeat(40);
    },
  });
  server = createServer((request, response) => {
    void api.handle(request, response).then((handled) => {
      if (!handled) {
        response.writeHead(404);
        response.end();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterEach(async () => {
  api.close();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  rmSync(root, { recursive: true, force: true });
});

function request(path: string, method = "GET", body?: unknown) {
  return fetch(url + path, {
    method,
    ...(body === undefined
      ? {}
      : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
}

test("management reads are authenticated and never cached", async () => {
  const response = await request("/api/v1/panels");
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toMatchObject({ panels: [], hasProject: true });
  owner = undefined;
  expect((await request("/api/v1/panels")).status).toBe(401);
});

test("HTTP rejects local source paths, overwrite flags, unsafe IDs and oversized bodies", async () => {
  expect(
    (await request("/api/v1/panels/preview", "POST", { source: { kind: "dir", path: root } }))
      .status,
  ).toBe(400);
  expect(
    (await request("/api/v1/panels/install", "POST", { reviewToken: "anything", overwrite: true }))
      .status,
  ).toBe(400);
  expect(
    (await request("/api/v1/panels/bad%2Fpath", "DELETE", { expectedRevision: "a".repeat(64) }))
      .status,
  ).toBe(400);
  expect(
    (await request("/api/v1/panels/preview", "POST", { source: "x".repeat(20_000) })).status,
  ).toBe(413);
  expect(
    (await request("/api/v1/panels/missing", "DELETE", { expectedRevision: "a".repeat(64) }))
      .status,
  ).toBe(404);
});

test("closed HTTP services cannot return an authenticated catalog", async () => {
  api.close();
  const response = await request("/api/v1/panels");
  expect(response.status).toBe(401);
  expect(await response.json()).toMatchObject({ code: "login_required" });
});

test("restore review cancellation is authenticated, strict and idempotent over HTTP", async () => {
  const path = "/api/v1/panels/restore/review";
  const response = await request(path, "DELETE", { reviewToken: "expired-review" });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ cancelled: true });
  expect((await request(path, "DELETE", { appId: "arbitrary" })).status).toBe(400);
  owner = undefined;
  expect((await request(path, "DELETE", { reviewToken: "expired-review" })).status).toBe(401);
});

async function installPanel(id: string) {
  const sourceRoot = join(root, `${id}-source`);
  mkdirSync(join(sourceRoot, ".codeshell-panel"), { recursive: true });
  mkdirSync(join(sourceRoot, "app"));
  writeFileSync(
    join(sourceRoot, ".codeshell-panel/panel.json"),
    JSON.stringify({
      schemaVersion: 1,
      id,
      title: { default: id },
      version: "1.0.0",
      entry: "app/index.html",
      placement: "right-dock",
      icon: "panel",
      singleton: true,
      permissions: [],
    }),
  );
  writeFileSync(join(sourceRoot, "app/index.html"), `<!doctype html><body>${id}</body>`);
  const source = { kind: "dir" as const, path: sourceRoot };
  const preview = await previewLocalPanelApp(source);
  await installReviewedLocalPanelApp(source, preview.reviewToken, new Date().toISOString());
}

test("a Panel named restore can cancel its version review and still be uninstalled through HTTP", async () => {
  await installPanel("restore");
  const installed = (await (await request("/api/v1/panels")).json()).panels[0];
  const binding = await request("/api/v1/panels/restore/binding", "PATCH", {
    bound: true,
    expectedRevision: installed.revision,
  });
  expect(binding.status).toBe(200);
  const bound = (await binding.json()).panels[0];
  const reviewed = await request("/api/v1/panels/restore/restore-preview", "POST", {
    packageDigest: bound.packageDigest,
    expectedRevision: bound.revision,
  });
  expect(reviewed.status).toBe(200);
  const { reviewToken } = await reviewed.json();
  const cancelled = await request("/api/v1/panels/restore/review", "DELETE", { reviewToken });
  expect(cancelled.status).toBe(200);
  expect(await cancelled.json()).toEqual({ cancelled: true });
  expect((await (await request("/api/v1/panels")).json()).panels).toMatchObject([
    { id: "restore", version: "1.0.0", bound: true },
  ]);
  const staleRestore = await request("/api/v1/panels/restore", "POST", { reviewToken });
  expect(staleRestore.status).toBe(409);
  expect(await staleRestore.json()).toMatchObject({ code: "review_expired" });
  const removed = await request("/api/v1/panels/restore", "DELETE", {
    expectedRevision: bound.revision,
  });
  expect(removed.status).toBe(200);
  expect(await removed.json()).toEqual({ removed: true });
  expect((await (await request("/api/v1/panels")).json()).panels).toEqual([]);
});

test("a saved change succeeds and is announced although stopping the panel's tasks fails", async () => {
  await installPanel("sample");
  const changes: string[] = [];
  api.close();
  api = createPanelHttp({
    cwd: join(root, "workspace"),
    dataDir: join(root, "data"),
    host: "desktop",
    isWorkspaceTrusted: (path) => path === join(root, "workspace"),
    projectPackages: true,
    ownerId: async () => owner,
    isAuthorized: async () => Boolean(owner),
    sharedToolJobs: {
      bind: async () => {
        throw new Error("no task is started here");
      },
      activeCount: () => 0,
      invalidate: async () => {
        throw new Error("task storage is unavailable");
      },
    },
    onChanged: (id, kind) => {
      changes.push(`${kind} ${id}`);
    },
  });
  const installed = (await (await request("/api/v1/panels")).json()).panels[0];
  const binding = await request("/api/v1/panels/sample/binding", "PATCH", {
    bound: true,
    expectedRevision: installed.revision,
  });
  expect(binding.status).toBe(200);
  const bound = (await binding.json()).panels[0];
  expect(bound.bound).toBe(true);
  const removed = await request("/api/v1/panels/sample", "DELETE", {
    expectedRevision: bound.revision,
  });
  expect(removed.status).toBe(200);
  expect((await (await request("/api/v1/panels")).json()).panels).toEqual([]);
  expect(changes).toEqual(["binding sample", "remove sample"]);
});

test("GitHub rate limits remain actionable in the real HTTP discovery response", async () => {
  commitFailure = new Error("GitHub API 速率限制（每小时 60 次未鉴权请求），稍后再试");
  const response = await request("/api/v1/panels/github/discover", "POST", {
    url: "https://github.com/cjhyy/codeshell-panel-apps",
  });
  expect(response.status).toBe(429);
  expect(await response.json()).toMatchObject({
    code: "github_rate_limit",
    error: expect.stringContaining("GitHub 请求次数已达到限制"),
  });
});

test("known GitHub failures distinguish timeouts, unavailable repositories, upstream errors and networking", () => {
  const cases: Array<[Error, number, string]> = [
    [Object.assign(new Error("aborted"), { name: "AbortError" }), 504, "github_timeout"],
    [
      Object.assign(new TypeError("fetch failed"), { cause: { code: "UND_ERR_CONNECT_TIMEOUT" } }),
      504,
      "github_timeout",
    ],
    [new Error("找不到仓库（404）"), 404, "github_not_found"],
    [new Error("GitHub source download returned HTTP 404 Not Found"), 404, "github_not_found"],
    [new Error("GitHub 拒绝访问（403）"), 403, "github_forbidden"],
    [new Error("GitHub API 429 Too Many Requests"), 429, "github_rate_limit"],
    [new Error("GitHub API 503 Service Unavailable"), 503, "github_unavailable"],
    [
      Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } }),
      502,
      "github_network",
    ],
    [new Error("GitHub source download failed: fetch failed"), 502, "github_network"],
    [new Error("GitHub source ref lookup failed: fetch failed"), 502, "github_network"],
    [
      new Error("GitHub source ref lookup failed: GitHub source ref lookup timed out"),
      504,
      "github_timeout",
    ],
  ];
  for (const [error, status, code] of cases)
    expect(publicPanelError(error)).toMatchObject({ status, code });
  const internal = publicPanelError(new Error("Unable to open /private/secret.json"));
  expect(internal.status).toBe(503);
  expect(internal.message).not.toContain("/private/");
});
