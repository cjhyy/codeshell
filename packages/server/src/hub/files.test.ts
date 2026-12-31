import { afterEach, expect, spyOn, test } from "bun:test";
import { createServer, type Server } from "node:http";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  symlinkSync,
  renameSync,
  openSync,
  ftruncateSync,
  closeSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { open } from "node:fs/promises";
import { createHubFiles } from "./files.js";

const fixtures: Array<{ root: string; server: Server; close: () => void }> = [];
afterEach(async () => {
  for (const { root, server, close } of fixtures.splice(0)) {
    close();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
    rmSync(root, { recursive: true, force: true });
  }
});

async function fixture(onAuthorize?: (cwd: string, call: number) => boolean, folder = "workspace") {
  const root = mkdtempSync(join(tmpdir(), "cs-hub-files-"));
  const cwd = join(root, folder);
  mkdirSync(cwd, { recursive: true });
  let authorizationCalls = 0;
  const service = createHubFiles({
    cwd,
    isAuthorized: async (req) =>
      req.headers.authorization === "Bearer fixture" &&
      (onAuthorize?.(cwd, ++authorizationCalls) ?? true),
  });
  const server = createServer((req, res) => {
    // Hosts route preview capabilities before their cookie gate, like this.
    void (async () =>
      (await service.servePreview(req, res)) || (await service.handle(req, res)))().then(
      (handled) => {
        if (!handled) {
          res.writeHead(404);
          res.end();
        }
      },
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  fixtures.push({ root, server, close: service.close });
  const port = (server.address() as { port: number }).port;
  const request = (path: string, options = "", authorized = true, init: RequestInit = {}) =>
    fetch(
      `http://127.0.0.1:${port}/api/v1/files${options.startsWith("content") ? "/content" : ""}?path=${encodeURIComponent(path)}&${options.replace(/^content&?/, "")}`,
      {
        ...init,
        headers: { ...(authorized ? { authorization: "Bearer fixture" } : {}), ...init.headers },
      },
    );
  const origin = `http://127.0.0.1:${port}`;
  return { root, cwd, request, origin };
}

test("HTTP file routes accept slash paths independently of the sender's native separator", async () => {
  const f = await fixture();
  mkdirSync(join(f.cwd, "docs"));
  writeFileSync(join(f.cwd, "docs", "notes.txt"), "fixture");
  writeFileSync(join(f.root, "outside.txt"), "sibling");
  const file = await f.request("docs/notes.txt", "content");
  expect(file.status).toBe(200);
  expect(await file.text()).toBe("fixture");
  const directory = await f.request("docs");
  expect(directory.status).toBe(200);
  expect(await directory.json()).toMatchObject({
    files: [{ path: "docs/notes.txt", kind: "file" }],
  });
  expect((await f.request(String.raw`docs\notes.txt`, "content")).status).toBe(400);
  expect((await f.request("../outside.txt", "content")).status).toBe(403);
});

test("workspace mentions return relative names, follow directory prefixes and recheck the read grant", async () => {
  let authorized = true;
  const { cwd, origin } = await fixture(() => authorized);
  mkdirSync(join(cwd, "src", "views"), { recursive: true });
  writeFileSync(join(cwd, "src", "views", "Account Panel.tsx"), "private file contents");
  writeFileSync(join(cwd, "Account.ts"), "source");
  writeFileSync(join(cwd, "共享 名称.md"), "body-only-marker");
  writeFileSync(join(cwd, ".env"), "private");
  const find = (q: string, grant = true) =>
    fetch(origin + "/api/v1/files/mentions?q=" + encodeURIComponent(q), {
      headers: grant ? { authorization: "Bearer fixture" } : {},
    });
  const result = await (await find("account")).json();
  expect(result.files).toEqual([
    { path: "Account.ts", kind: "file" },
    { path: "src/views/Account Panel.tsx", kind: "file" },
  ]);
  expect((await (await find("src/views/")).json()).files).toEqual([result.files[1]]);
  expect((await (await find("env")).json()).files).toEqual([]);
  expect((await (await find("共享 名称")).json()).files).toEqual([
    { path: "共享 名称.md", kind: "file" },
  ]);
  expect((await (await find("body-only-marker")).json()).files).toEqual([]);
  expect((await find("account", false)).status).toBe(401);
  authorized = false;
  expect((await find("account")).status).toBe(401);
});

test("mention revocation at the final HTTP authorization check returns no names", async () => {
  const { cwd, origin } = await fixture((_cwd, call) => call === 1);
  writeFileSync(join(cwd, "private-report.txt"), "");
  const response = await fetch(origin + "/api/v1/files/mentions?q=report", {
    headers: { authorization: "Bearer fixture" },
  });
  expect(response.status).toBe(401);
  const body = await response.text();
  expect(body).not.toContain("private-report.txt");
  expect(JSON.parse(body)).not.toHaveProperty("files");
});

test.skipIf(process.platform === "win32")(
  "mentions exclude control names and symlinks",
  async () => {
    const { cwd, origin } = await fixture();
    writeFileSync(join(cwd, "report\nname.txt"), "");
    symlinkSync(join(cwd, "report\nname.txt"), join(cwd, "report-link.txt"));
    const find = (query: string) =>
      fetch(origin + "/api/v1/files/mentions?q=" + encodeURIComponent(query), {
        headers: { authorization: "Bearer fixture" },
      });
    expect(await (await find("report")).json()).toEqual({ files: [], truncated: false });
    expect((await find("report\nname")).status).toBe(400);
  },
);

test("mention selection is bounded and stays within its server-selected workspace", async () => {
  const { cwd, origin } = await fixture();
  for (let i = 0; i < 18; ++i) writeFileSync(join(cwd, "report-" + i), "document");
  const url = origin + "/api/v1/files/mentions?q=report";
  const result = await (await fetch(url, { headers: { authorization: "Bearer fixture" } })).json();
  expect(result.truncated).toBe(true);
  expect(result.files).toHaveLength(12);
  expect(result.files.every((item: { path: string }) => /^report-[0-9]+$/.test(item.path))).toBe(
    true,
  );
});

function sparseFile(path: string, bytes: number, tail = "") {
  const fd = openSync(path, "w");
  try {
    ftruncateSync(fd, bytes);
    if (tail) writeSync(fd, tail, bytes - Buffer.byteLength(tail));
  } finally {
    closeSync(fd);
  }
}

test("computer video larger than 100 MiB remains previewable and can be downloaded in ranges", async () => {
  const f = await fixture();
  const size = 100 * 1024 * 1024 + 128;
  sparseFile(join(f.cwd, "电脑视频.mp4"), size, "video-tail");
  const preview = await f.request("电脑视频.mp4", "content&preview=true");
  expect(preview.status).toBe(200);
  expect(await preview.json()).toMatchObject({ kind: "binary", size });
  const head = await f.request("电脑视频.mp4", "content", true, { method: "HEAD" });
  expect(head.status).toBe(200);
  expect(head.headers.get("content-length")).toBe(String(size));
  expect(head.headers.get("accept-ranges")).toBe("bytes");
  expect(await head.text()).toBe("");
  const tail = await f.request("电脑视频.mp4", "content", true, {
    headers: { Range: "bytes=-10" },
  });
  expect(tail.status).toBe(206);
  expect(tail.headers.get("content-range")).toBe(`bytes ${size - 10}-${size - 1}/${size}`);
  expect(await tail.text()).toBe("video-tail");
  expect(tail.headers.get("content-disposition")).toContain("attachment;");
});

test("workspace downloads implement single byte ranges and HEAD while rejecting malformed ranges", async () => {
  const f = await fixture();
  writeFileSync(join(f.cwd, "file.txt"), "0123456789");
  for (const [range, expected] of [
    ["bytes=2-5", "2345"],
    ["bytes=7-", "789"],
    ["bytes=-3", "789"],
    ["bytes=8-99", "89"],
  ]) {
    const response = await f.request("file.txt", "content", true, { headers: { Range: range } });
    expect(response.status).toBe(206);
    expect(await response.text()).toBe(expected);
    const head = await f.request("file.txt", "content", true, {
      method: "HEAD",
      headers: { Range: range },
    });
    expect(head.status).toBe(206);
    expect(head.headers.get("content-length")).toBe(String(expected.length));
    expect(await head.text()).toBe("");
  }
  for (const range of [
    "bytes=10-",
    "bytes=5-2",
    "bytes=-0",
    "bytes=0-1,4-5",
    "items=1-2",
    "bytes=9007199254740992-",
  ]) {
    const response = await f.request("file.txt", "content", true, { headers: { Range: range } });
    expect(response.status).toBe(416);
    expect(response.headers.get("content-range")).toBe("bytes */10");
    expect(await response.text()).toBe("");
  }
  const conditioned = await f.request("file.txt", "content", true, {
    headers: { Range: "bytes=3-5", "If-Range": '"unknown-version"' },
  });
  expect(conditioned.status).toBe(200);
  expect(await conditioned.text()).toBe("0123456789");
  const denied = await f.request("file.txt", "content", false, {
    method: "HEAD",
    headers: { Range: "bytes=0-2" },
  });
  expect(denied.status).toBe(401);
});

test("empty files and the 2 GiB limit remain bounded with HEAD and Range", async () => {
  const f = await fixture();
  writeFileSync(join(f.cwd, "empty.txt"), "");
  const empty = await f.request("empty.txt", "content", true, { method: "HEAD" });
  expect(empty.status).toBe(200);
  expect(empty.headers.get("content-length")).toBe("0");
  const invalid = await f.request("empty.txt", "content", true, { headers: { Range: "bytes=0-" } });
  expect(invalid.status).toBe(416);
  expect(invalid.headers.get("content-range")).toBe("bytes */0");
  const limit = 2 * 1024 * 1024 * 1024;
  sparseFile(join(f.cwd, "at-limit.mp4"), limit, "end");
  const tail = await f.request("at-limit.mp4", "content", true, { headers: { Range: "bytes=-3" } });
  expect(tail.status).toBe(206);
  expect(await tail.text()).toBe("end");
  sparseFile(join(f.cwd, "too-large.mp4"), limit + 1);
  for (const method of ["GET", "HEAD"]) {
    const response = await f.request("too-large.mp4", "content", true, {
      method,
      headers: { Range: "bytes=0-0" },
    });
    expect(response.status).toBe(413);
  }
});

test("files page lists workspace entries, previews text and downloads exact bytes", async () => {
  const f = await fixture();
  mkdirSync(join(f.cwd, "documents"));
  writeFileSync(join(f.cwd, "documents/报告 #1.txt"), "Hello <script>not executable</script>\n");
  expect((await f.request("", "", false)).status).toBe(401);
  const listing = (await (await f.request("documents")).json()) as any;
  expect(listing.files[0]).toMatchObject({
    name: "报告 #1.txt",
    path: "documents/报告 #1.txt",
    kind: "file",
  });
  const preview = (await (
    await f.request("documents/报告 #1.txt", "content&preview=true")
  ).json()) as any;
  expect(preview.kind).toBe("text");
  expect(preview.content).toContain("<script>not executable</script>");
  const download = await f.request(join(f.cwd, "documents/报告 #1.txt"), "content");
  expect(download.status).toBe(200);
  expect(download.headers.get("content-disposition")).toContain("attachment;");
  expect(download.headers.get("content-disposition")).toContain("filename*=UTF-8''");
  expect(download.headers.get("cache-control")).toBe("no-store");
  expect(download.headers.get("content-security-policy")).toContain("sandbox");
  expect(await download.text()).toBe(preview.content);
});

test("directory traversal, foreign paths, symlinks and private configuration cannot be read", async () => {
  const f = await fixture();
  const outside = join(f.root, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "secret.txt"), "fixture secret");
  symlinkSync(outside, join(f.cwd, "escape"));
  symlinkSync(join(outside, "secret.txt"), join(f.cwd, "linked.txt"));
  mkdirSync(join(f.cwd, ".code-shell"));
  writeFileSync(join(f.cwd, ".code-shell/settings.local.json"), '{"apiKey":"fixture-secret"}');
  writeFileSync(join(f.cwd, ".env"), "KEY=fixture");
  for (const path of [
    "../outside/secret.txt",
    join(outside, "secret.txt"),
    "escape/secret.txt",
    "linked.txt",
    ".code-shell/settings.local.json",
    ".env",
  ]) {
    expect((await f.request(path, "content")).status).toBe(403);
  }
  const listing = (await (await f.request("")).json()) as any;
  expect(listing.files).toHaveLength(0);
});

test("large text previews are bounded, binary files do not become executable inline content", async () => {
  const f = await fixture();
  writeFileSync(join(f.cwd, "large.txt"), "a".repeat(600 * 1024));
  const preview = (await (await f.request("large.txt", "content&preview=true")).json()) as any;
  expect(preview.truncated).toBe(true);
  expect(preview.content.length).toBe(512 * 1024);
  writeFileSync(join(f.cwd, "page.html"), "<script>parent.alert(1)</script>");
  const html = await f.request("page.html", "content&inline=true");
  expect(html.headers.get("content-type")).toBe("application/octet-stream");
  expect(html.headers.get("content-disposition")).toContain("attachment;");
  writeFileSync(join(f.cwd, "image.svg"), '<svg onload="alert(1)"/>');
  expect(
    (await f.request("image.svg", "content&inline=true")).headers.get("content-disposition"),
  ).toContain("attachment;");
  writeFileSync(join(f.cwd, "binary.bin"), Buffer.from([0, 1, 2, 3]));
  expect(((await (await f.request("binary.bin", "content&preview=true")).json()) as any).kind).toBe(
    "binary",
  );
  writeFileSync(join(f.cwd, "empty.txt"), "");
  expect(await (await f.request("empty.txt", "content")).text()).toBe("");
});

test("staged attachments remain reachable without exposing workspace settings", async () => {
  const f = await fixture();
  mkdirSync(join(f.cwd, ".code-shell/attachments/session"), { recursive: true });
  writeFileSync(join(f.cwd, ".code-shell/attachments/session/file.txt"), "Uploaded file");
  expect(
    await (await f.request(".code-shell/attachments/session/file.txt", "content")).text(),
  ).toBe("Uploaded file");
});

test("large directories return a bounded, explicitly truncated page and private names are case-insensitive", async () => {
  const f = await fixture();
  for (let index = 0; index < 520; index++) writeFileSync(join(f.cwd, `file-${index}.txt`), "ok");
  mkdirSync(join(f.cwd, ".CODE-SHELL"));
  writeFileSync(join(f.cwd, ".CODE-SHELL/settings.json"), "private");
  writeFileSync(join(f.cwd, ".ENV.production"), "private");
  const listing = await (await f.request("")).json();
  expect(listing.files).toHaveLength(500);
  expect(listing.truncated).toBe(true);
  expect(listing.files.every((entry: any) => entry.name.startsWith("file-"))).toBe(true);
  expect((await f.request(".CODE-SHELL/settings.json", "content")).status).toBe(403);
  expect((await f.request(".ENV.production", "content")).status).toBe(403);
});

test("a directory replaced during the authorization recheck cannot redirect an opened file", async () => {
  const f = await fixture((cwd, call) => {
    if (call === 2) {
      renameSync(join(cwd, "documents"), join(cwd, "parked"));
      symlinkSync(join(cwd, "outside"), join(cwd, "documents"));
    }
    return true;
  });
  mkdirSync(join(f.cwd, "documents"));
  mkdirSync(join(f.cwd, "outside"));
  writeFileSync(join(f.cwd, "documents/file.txt"), "safe bytes");
  writeFileSync(join(f.cwd, "outside/file.txt"), "must not leak");
  const response = await f.request("documents/file.txt", "content");
  expect(response.status).toBe(409);
  expect(await response.text()).not.toContain("must not leak");
});

test("revocation before bytes are returned rejects the download", async () => {
  const f = await fixture((_cwd, call) => call === 1);
  writeFileSync(join(f.cwd, "file.txt"), "private bytes");
  const response = await f.request("file.txt", "content");
  expect(response.status).toBe(401);
  expect(await response.text()).not.toContain("private bytes");
});

test("workspace revocation while a preview read is pending cannot return its buffered contents", async () => {
  let allowed = true;
  const f = await fixture(() => allowed);
  const path = join(f.cwd, "private.txt");
  writeFileSync(path, "private-preview-marker");
  const temporary = await open(path, "r");
  const prototype = Object.getPrototypeOf(temporary);
  await temporary.close();
  let started!: () => void;
  const reading = new Promise<void>((resolve) => {
    started = resolve;
  });
  let release!: () => void;
  const paused = new Promise<void>((resolve) => {
    release = resolve;
  });
  const read = prototype.read;
  const mock = spyOn(prototype, "read").mockImplementation(async function (
    this: unknown,
    ...args: unknown[]
  ) {
    const result = await read.apply(this, args);
    started();
    await paused;
    return result;
  });
  try {
    const pending = f.request("private.txt", "content&preview=true");
    await reading;
    allowed = false;
    release();
    const response = await pending;
    expect(response.status).toBe(401);
    expect(await response.text()).not.toContain("private-preview-marker");
  } finally {
    release();
    mock.mockRestore();
  }
});

test("directory and HEAD metadata recheck workspace authorization after final path verification", async () => {
  for (const kind of ["directory", "head"]) {
    const f = await fixture((_cwd, call) => call < 3);
    writeFileSync(join(f.cwd, "private-name.txt"), "private-marker");
    const response =
      kind === "directory"
        ? await f.request("")
        : await f.request("private-name.txt", "content", true, { method: "HEAD" });
    expect(response.status).toBe(401);
    expect(await response.text()).not.toContain("private-name");
    expect(response.headers.get("content-disposition")).toBeNull();
  }
});

test("HTML grants, downloads and directory reads keep the same workspace root identity", async () => {
  const f = await fixture();
  writeFileSync(join(f.cwd, "page.html"), "<p>original</p>");
  const mint = () =>
    fetch(f.origin + "/api/v1/files/html-preview?path=page.html", {
      headers: { authorization: "Bearer fixture" },
    });
  const granted = await mint();
  expect(granted.status).toBe(200);
  const { url } = (await granted.json()) as { url: string };
  expect(await (await fetch(f.origin + url)).text()).toBe("<p>original</p>");

  renameSync(f.cwd, join(f.root, "moved"));
  mkdirSync(f.cwd);
  writeFileSync(join(f.cwd, "page.html"), "<p>replacement</p>");
  expect((await f.request("")).status).toBe(409);
  expect((await f.request("page.html", "content")).status).toBe(409);
  expect((await mint()).status).toBe(409);
  expect((await fetch(f.origin + url)).status).toBe(409);
});

test("an .html page renders from a sandboxed capability scoped to its own directory", async () => {
  let allowed = true;
  const f = await fixture(() => allowed);
  mkdirSync(join(f.cwd, "site", "assets"), { recursive: true });
  writeFileSync(join(f.cwd, "site", "页面.html"), '<link rel="stylesheet" href="assets/a.css">');
  writeFileSync(join(f.cwd, "site", "assets", "a.css"), "h1{color:red}");
  writeFileSync(join(f.cwd, "site", "index.html"), "<p>index</p>");
  writeFileSync(join(f.cwd, "top.txt"), "outside the page directory");
  writeFileSync(join(f.cwd, "site", ".env"), "SECRET=1");
  symlinkSync(join(f.cwd, "top.txt"), join(f.cwd, "site", "link.txt"));
  const mint = (path: string, authorized = true) =>
    fetch(`${f.origin}/api/v1/files/html-preview?path=${encodeURIComponent(path)}`, {
      headers: authorized ? { authorization: "Bearer fixture" } : {},
    });

  expect((await mint("site/页面.html", false)).status).toBe(401);
  expect((await mint("top.txt")).status).toBe(400);
  expect((await mint("site/missing.html")).status).toBe(404);
  const minted = await mint("site/页面.html");
  expect(minted.status).toBe(200);
  const { url, path } = (await minted.json()) as { url: string; path: string };
  expect(path).toBe("site/页面.html");
  expect(url).toMatch(/^\/api\/v1\/files\/html-preview\/[A-Za-z0-9_-]{43}\/%E9%A1%B5/);

  // No cookie, no authorization header: the frame carries only its capability.
  const page = await fetch(f.origin + url);
  expect(page.status).toBe(200);
  expect(page.headers.get("content-type")).toContain("text/html");
  expect(page.headers.get("content-security-policy")).toStartWith("sandbox allow-scripts");
  expect(page.headers.get("content-security-policy")).not.toContain("allow-same-origin");
  expect(page.headers.get("access-control-allow-origin")).toBe("*");
  const base = new URL(url, f.origin);
  const css = await fetch(new URL("assets/a.css", base));
  expect(css.status).toBe(200);
  expect(css.headers.get("content-type")).toContain("text/css");
  expect(await css.text()).toBe("h1{color:red}");
  expect(await (await fetch(new URL("./", base))).text()).toBe("<p>index</p>");
  const capability = url.split("/").slice(0, 6).join("/");
  // fetch normalizes %2e%2e before sending; either way nothing outside is served.
  expect((await fetch(`${f.origin}${capability}/%2e%2e/top.txt`)).status).not.toBe(200);
  for (const escape of ["/..%2Ftop.txt", "/a%5Cb.txt"])
    expect((await fetch(`${f.origin}${capability}${escape}`)).status).toBe(400);
  expect((await fetch(`${f.origin}${capability}/link.txt`)).status).toBe(403);
  expect((await fetch(`${f.origin}${capability}/.env`)).status).toBe(403);
  expect((await fetch(`${f.origin}${capability}/x.css`, { method: "POST" })).status).toBe(405);
  expect(
    (await fetch(`${f.origin}/api/v1/files/html-preview/${"A".repeat(43)}/a.html`)).status,
  ).toBe(404);

  // Signing out (or revoking the device) ends every page it opened.
  allowed = false;
  expect((await fetch(f.origin + url)).status).toBe(410);
  allowed = true;
  expect((await fetch(f.origin + url)).status).toBe(404);
});

/** Open the page at `path` and answer with the status of any file beside it. */
async function openPage(f: Awaited<ReturnType<typeof fixture>>, path: string) {
  const minted = await fetch(
    `${f.origin}/api/v1/files/html-preview?path=${encodeURIComponent(path)}`,
    { headers: { authorization: "Bearer fixture" } },
  );
  expect(minted.status).toBe(200);
  const base = new URL(((await minted.json()) as { url: string }).url, f.origin);
  return async (file: string) => (await fetch(new URL(file, base))).status;
}

test.each([
  ".worktrees/topic",
  ".claude/worktrees/topic",
  ".codex/worktrees/topic",
  ".code-shell/no-repo",
])("preview in %s shares assets only outside hidden workspace folders", async (folder) => {
  const f = await fixture(undefined, folder);
  mkdirSync(join(f.cwd, ".private"));
  for (const path of ["page.html", "a.css", "b.js", ".private/page.html", ".private/a.css"])
    writeFileSync(join(f.cwd, path), "fixture");
  const load = await openPage(f, "page.html");
  expect([await load("a.css"), await load("b.js")]).toEqual([200, 200]);
  expect(await (await openPage(f, ".private/page.html"))("a.css")).toBe(403);
});

test("a rendered page gets no hidden file, not even one the file list shows", async () => {
  const f = await fixture();
  const hidden = [".htpasswd", ".vscode/settings.json", "data/.cache/tokens.json"];
  for (const path of [...hidden, "data/chart.json", "page.html", "node_modules/a/index.js"]) {
    mkdirSync(dirname(join(f.cwd, "site", path)), { recursive: true });
    writeFileSync(join(f.cwd, "site", path), "fixture");
  }
  const load = await openPage(f, "site/page.html");
  expect([await load("page.html"), await load("data/chart.json")]).toEqual([200, 200]);
  for (const path of [...hidden, "node_modules/a/index.js"])
    expect([path, await load(path)]).toEqual([path, 403]);
  // The person can still open or download one by name.
  for (const path of hidden) expect((await f.request(`site/${path}`, "content")).status).toBe(200);
});

test("a rendered page in the home folder gets only itself", async () => {
  const f = await fixture();
  mkdirSync(join(f.cwd, "site"));
  for (const path of ["page.html", "notes.txt", "site/page.html", "site/a.css"])
    writeFileSync(join(f.cwd, path), "fixture");
  const home = process.env.HOME;
  process.env.HOME = f.cwd;
  try {
    const load = await openPage(f, "page.html");
    expect(await load("page.html")).toBe(200);
    for (const path of ["notes.txt", "site/a.css"])
      expect([path, await load(path)]).toEqual([path, 403]);
    expect(await (await openPage(f, "site/page.html"))("a.css")).toBe(200);
  } finally {
    if (home === undefined) delete process.env.HOME;
    else process.env.HOME = home;
  }
});

test("a page among the chat's attachments still loads the files beside it", async () => {
  const f = await fixture();
  mkdirSync(join(f.cwd, ".code-shell/attachments/session"), { recursive: true });
  for (const name of ["page.html", "a.css"])
    writeFileSync(join(f.cwd, ".code-shell/attachments/session", name), "fixture");
  const load = await openPage(f, ".code-shell/attachments/session/page.html");
  expect(await load("a.css")).toBe(200);
});
