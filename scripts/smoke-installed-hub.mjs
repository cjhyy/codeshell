/** Exercises the public CLI and assets of an npm installation outside the checkout. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";

const [installation, revision] = process.argv.slice(2);
assert(
  installation && /^[0-9a-f]{40}$/.test(revision ?? ""),
  "Expected npm consumer directory and source commit",
);
const packages = join(resolve(installation), "node_modules", "@cjhyy");
const serverManifest = join(packages, "code-shell-server", "package.json");
const manifest = JSON.parse(await readFile(serverManifest, "utf8"));
const webRoot = join(packages, "code-shell-web", "dist-app");
const WebSocket = createRequire(serverManifest)("ws");
const root = await mkdtemp(join(tmpdir(), "codeshell-installed-hub-"));
const workspace = join(root, "project");
const data = join(root, "data");

async function seedHistory() {
  const sessions = join(data, "worker", "sessions");
  await mkdir(workspace);
  await mkdir(sessions, { recursive: true });
  for (let start = 0; start < 1000; start += 25) {
    await Promise.all(
      Array.from({ length: 25 }, async (_, i) => {
        const number = start + i;
        const sessionId = "bench-" + String(number).padStart(4, "0");
        const directory = join(sessions, sessionId);
        await mkdir(directory);
        const path = join(directory, "state.json");
        await writeFile(
          path,
          JSON.stringify({
            sessionId,
            title: sessionId,
            cwd: workspace,
            context: "x".repeat(16 * 1024),
          }),
        );
        await utimes(path, 1700000000 + number, 1700000000 + number);
      }),
    );
  }
}

async function verifyAsset(get, path) {
  const response = await get(path);
  assert.equal(response.status, 200, path);
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.deepEqual(bytes, await readFile(join(webRoot, path.slice(1))), path);
  return bytes;
}

async function checkInstalledServer(origin, token) {
  function request(path, body, cookie) {
    return fetch(new URL(path, origin), {
      method: body ? "POST" : "GET",
      headers: {
        origin,
        ...(body && { "content-type": "application/json" }),
        ...(cookie && { cookie }),
      },
      ...(body && { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(15000),
    });
  }
  assert.equal((await request("/api/v1/sessions")).status, 401);
  const response = await request("/");
  assert.equal(response.status, 200);
  const html = await response.text();
  const entry = html.match(/src="(\/assets\/[^"]+\.js)"/)?.[1];
  assert(entry, "Packaged Web entry script");
  const javascript = await verifyAsset(request, entry);
  const routes =
    javascript
      .toString("utf8")
      .match(/(?:\.\/|assets\/)(?:App|CloudChat|AccountSettings|AdminConsole)-[\w-]+\.js/g) ?? [];
  for (const name of ["App", "CloudChat", "AccountSettings", "AdminConsole"]) {
    const asset = routes
      .map((path) => path.split("/").at(-1))
      .find((path) => path.startsWith(name + "-"));
    assert(asset, "Missing packaged route " + name);
    await verifyAsset(request, "/assets/" + asset);
  }

  const credentials = { username: "installed-admin", password: randomBytes(24).toString("hex") };
  assert.equal((await request("/api/v1/auth/setup", { ...credentials, token })).status, 200);
  async function page(cookie, cursor) {
    const path =
      "/api/v1/sessions?limit=50" + (cursor ? "&cursor=" + encodeURIComponent(cursor) : "");
    const response = await request(path, undefined, cookie);
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.sessions.length, 50);
    return result;
  }
  let deepCursor, cookie;
  const samples = [];
  for (let i = 0; i < 6; i++) {
    const start = performance.now();
    const login = await request("/api/v1/auth/login", credentials);
    assert.equal(login.status, 200);
    cookie = login.headers.get("set-cookie").split(";")[0];
    await login.arrayBuffer();
    const first = await page(cookie);
    assert.equal(first.sessions[0].sessionId, "bench-0999");
    const firstMs = performance.now() - start;
    if (!deepCursor) {
      let cursor = first.nextCursor;
      for (let n = 1; n < 18; n++) cursor = (await page(cookie, cursor)).nextCursor;
      assert(cursor, "Cursor after the first 900 records");
      deepCursor = cursor;
    }
    const deepStart = performance.now();
    const deep = await page(cookie, deepCursor);
    assert.equal(deep.sessions[0].sessionId, "bench-0099");
    assert.equal(deep.sessions.at(-1).sessionId, "bench-0050");
    if (i > 0)
      samples.push({
        loginThroughPageMs: Number(firstMs.toFixed(2)),
        deepPageMs: Number((performance.now() - deepStart).toFixed(2)),
      });
  }

  const ws = new WebSocket(origin.replace("http:", "ws:") + "/ws", {
    origin,
    headers: { cookie },
    handshakeTimeout: 10000,
  });
  try {
    await once(ws, "open");
    const closed = once(ws, "close");
    ws.close();
    await closed;
  } finally {
    ws.terminate();
  }
  return {
    revision,
    platform: process.platform,
    architecture: process.arch,
    node: process.version,
    version: manifest.version,
    entrySha256: createHash("sha256").update(javascript).digest("hex"),
    verifiedRouteAssets: 4,
    authenticatedWebSocket: true,
    samples,
  };
}

let server;
try {
  await seedHistory();
  server = spawn(
    process.execPath,
    [
      join(dirname(serverManifest), manifest.bin["code-shell-serve"]),
      "--auth",
      "hub",
      "--host",
      "127.0.0.1",
      "--port",
      "0",
      "--cwd",
      workspace,
      "--data-dir",
      data,
    ],
    {
      cwd: workspace,
      env: { ...process.env, CODESHELL_SELF_UPDATE_CHECK: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let output = "";
  let spawnError;
  server.on("error", (error) => {
    spawnError = error;
  });
  for (const pipe of [server.stdout, server.stderr]) {
    pipe.on("data", (chunk) => {
      output = (output + chunk).slice(-32768);
    });
  }
  let setup;
  for (const deadline = Date.now() + 45000; Date.now() < deadline; ) {
    if (spawnError) throw spawnError;
    assert.equal(server.exitCode, null, "Installed Hub exited before setup");
    setup = output.match(/(http:\/\/127\.0\.0\.1:\d+)\/#setup=([^\s]+)/);
    if (setup) break;
    await delay(50);
  }
  assert(setup, "Installed Hub must expose its setup URL");
  const result = await checkInstalledServer(setup[1], setup[2]);
  console.log(JSON.stringify(result, null, 2));
} finally {
  try {
    if (server?.pid && server.exitCode === null && server.signalCode === null) {
      const exited = once(server, "exit");
      server.kill();
      const force = setTimeout(() => server.kill("SIGKILL"), 10000);
      try {
        await exited;
      } finally {
        clearTimeout(force);
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
}
