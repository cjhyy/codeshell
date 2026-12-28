import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileVersionRead } from "./desktop-host/workspace-reads.js";
import { registerLocalFilePreviewIpc } from "./local-file-preview-ipc.js";
import {
  createHtmlPreview,
  handleHtmlPreviewRequest,
  htmlPreviewGrantOwner,
  isSameHtmlPreview,
  releaseHtmlPreviewOwner,
} from "./html-preview-protocol.js";

test("single-file preview IPC only accepts a live Desktop main window's main frame", async () => {
  const handlers = new Map<string, (...args: any[]) => unknown>();
  const sender = { mainFrame: {} };
  let live = true;
  registerLocalFilePreviewIpc(
    { handle: (channel, handler) => void handlers.set(channel, handler) },
    (candidate) => live && candidate === (sender as any),
  );
  const exists = handlers.get("fsLocal:exists")!;
  const preview = handlers.get("fsLocal:readPreview")!;
  const root = await mkdtemp(join(tmpdir(), "codeshell-preview-ipc-"));
  const path = join(root, "example.txt");
  await writeFile(path, "example");
  try {
    const main = { sender, senderFrame: sender.mainFrame };
    expect(await exists(main, path)).toBe(true);
    expect(await preview(main, path)).toMatchObject({ text: "example" });

    const other = { mainFrame: {} };
    for (const event of [
      { sender, senderFrame: {} },
      { sender: other, senderFrame: other.mainFrame },
    ]) {
      expect(await exists(event, path)).toBe(false);
      await expect(preview(event, path)).rejects.toThrow("Desktop main window");
    }
    live = false;
    expect(await exists(main, path)).toBe(false);
    await expect(preview(main, path)).rejects.toThrow("Desktop main window");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Host reads versions only within the authorized Session or project root", async () => {
  const reads: string[] = [];
  const [name, route] = fileVersionRead(
    async () => {
      throw Error("An owned session has no historical listing");
    },
    async ({ owner, rootId }) => {
      if (rootId !== "permitted") throw Error("unauthorized");
      const root = "sessionId" in owner ? owner.sessionId : owner.projectId;
      return { path: "/" + root, projectId: "project", revision: 1 };
    },
    async (root) => {
      reads.push(root);
      return { status: "unavailable", reason: "object-missing" };
    },
  );
  expect(name).toBe("files/version");
  const ctx = {
    identity: {
      webContentsId: 1,
      frameGeneration: 1,
      frameToken: "fixture",
      windowKind: "workbench" as const,
    },
    assertCurrent() {},
  };
  const version = async (owner: unknown, rootId = "permitted") =>
    route.run(ctx, { owner, rootId, ref: {} });
  await version({ sessionId: "s-fixture" });
  await version({ projectId: "project" });
  for (const id of ["../bad", "", null]) await expect(version({ sessionId: id })).rejects.toThrow();
  for (const owner of [{ sessionId: "s-fixture" }, { projectId: "project" }])
    await expect(version(owner, "denied")).rejects.toThrow("unauthorized");
  expect(reads).toEqual(["/s-fixture", "/project"]);
});

test("the preview IPC mints an .html origin only for the main window and frees it with the window", async () => {
  const handlers = new Map<string, (...args: any[]) => unknown>();
  const listeners = new Map<string, () => void>();
  const sender = {
    id: 41,
    mainFrame: {},
    once: (name: string, cb: () => void) => listeners.set(name, cb),
  };
  registerLocalFilePreviewIpc(
    { handle: (channel, handler) => void handlers.set(channel, handler) },
    (candidate) => candidate === (sender as any),
  );
  const preview = handlers.get("fsLocal:readPreview")!;
  const root = await realpath(await mkdtemp(join(tmpdir(), "codeshell-preview-ipc-html-")));
  try {
    await writeFile(join(root, "page.html"), "<p>page</p>");
    const main = { sender, senderFrame: sender.mainFrame };
    const minted = (await preview(main, join(root, "page.html"), { html: true })) as {
      htmlPreviewUrl?: string;
    };
    expect(minted.htmlPreviewUrl).toMatch(/^cshtml:\/\/[a-f0-9]{32}\/page\.html$/);
    expect(htmlPreviewGrantOwner(minted.htmlPreviewUrl!)).toBe(41);
    expect(await preview(main, join(root, "missing.html"), { html: true })).toMatchObject({
      reason: "missing",
    });
    expect(await preview(main, join(root, "page.html"))).toMatchObject({ text: "<p>page</p>" });
    await expect(
      preview({ sender, senderFrame: {} }, join(root, "page.html"), { html: true }),
    ).rejects.toThrow("Desktop main window");
    listeners.get("destroyed")!();
    expect(htmlPreviewGrantOwner(minted.htmlPreviewUrl!)).toBeNull();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a browser popout may mint local page origins but reads no other file", async () => {
  const handlers = new Map<string, (...args: any[]) => unknown>();
  const popout = { id: 42, mainFrame: {}, once: () => undefined };
  registerLocalFilePreviewIpc(
    { handle: (channel, handler) => void handlers.set(channel, handler) },
    () => false,
    (candidate) => candidate === (popout as any),
  );
  const preview = handlers.get("fsLocal:readPreview")!;
  const exists = handlers.get("fsLocal:exists")!;
  const root = await realpath(await mkdtemp(join(tmpdir(), "codeshell-preview-ipc-popout-")));
  try {
    await writeFile(join(root, "page.html"), "<p>page</p>");
    const event = { sender: popout, senderFrame: popout.mainFrame };
    const minted = (await preview(event, join(root, "page.html"), { html: true })) as {
      htmlPreviewUrl?: string;
    };
    expect(htmlPreviewGrantOwner(minted.htmlPreviewUrl!)).toBe(42);
    await expect(preview(event, join(root, "page.html"))).rejects.toThrow("Desktop main window");
    expect(await exists(event, join(root, "page.html"))).toBe(false);
    await expect(
      preview({ sender: popout, senderFrame: {} }, join(root, "page.html"), { html: true }),
    ).rejects.toThrow("Desktop main window");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

describe("cshtml:// local HTML previews", () => {
  let base = "";
  let site = "";

  beforeAll(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), "codeshell-html-preview-")));
    site = join(base, "site");
    await mkdir(join(site, "assets"), { recursive: true });
    await writeFile(join(site, "index.html"), '<link rel="stylesheet" href="assets/a.css">');
    await writeFile(join(site, "assets", "a.css"), "body{color:red}");
    await writeFile(join(site, "页面 一.html"), "<p>中文</p>");
    await writeFile(join(base, "secret.txt"), "secret");
    await symlink(join(base, "secret.txt"), join(site, "escape.txt"));
  });

  afterAll(async () => {
    await rm(base, { recursive: true, force: true });
  });

  /** These pages belong to no project, so they run in the offline partition. */
  const get = (url: string) => handleHtmlPreviewRequest(new Request(url), true);

  test("serves the page and files in its directory from a per-grant origin", async () => {
    const url = await createHtmlPreview(7, join(site, "index.html"));
    expect(url).toMatch(/^cshtml:\/\/[a-f0-9]{32}\/index\.html$/);
    const page = await get(url!);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    const css = await get(new URL("assets/a.css", url!).href);
    expect(css.status).toBe(200);
    expect(css.headers.get("content-type")).toContain("text/css");
    expect(await css.text()).toBe("body{color:red}");
    expect(htmlPreviewGrantOwner(url!)).toBe(7);
    expect(isSameHtmlPreview(url!, new URL("other.html", url!).href)).toBe(true);
    const other = await createHtmlPreview(7, join(site, "index.html"));
    expect(isSameHtmlPreview(url!, other!)).toBe(false);
  });

  test("encodes non-ASCII page names and decodes them on request", async () => {
    const url = await createHtmlPreview(8, join(site, "页面 一.html"));
    expect(url).not.toBeNull();
    expect(url!).not.toContain("页面");
    const res = await get(url!);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("中文");
  });

  test("refuses paths outside the page directory, including through symlinks", async () => {
    const url = (await createHtmlPreview(9, join(site, "index.html")))!;
    const origin = `cshtml://${new URL(url).host}`;
    expect((await get(`${origin}/../secret.txt`)).status).not.toBe(200);
    expect((await get(`${origin}/%2e%2e/secret.txt`)).status).not.toBe(200);
    expect((await get(`${origin}/..%2fsecret.txt`)).status).toBe(403);
    expect((await get(`${origin}/escape.txt`)).status).toBe(403);
    expect((await get(`${origin}/missing.css`)).status).toBe(404);
  });

  /** Ask for files the way page code does, keeping dots and escapes as written. */
  const status = async (page: string, path: string) =>
    (await get(`cshtml://${new URL(page).host}/${path}`)).status;

  test("a page never gets hidden files, by name or through a link", async () => {
    const app = join(base, "app");
    await mkdir(join(app, "assets", ".cache"), { recursive: true });
    await mkdir(join(app, ".git"), { recursive: true });
    await mkdir(join(app, "node_modules", ".cache"), { recursive: true });
    await writeFile(join(app, "index.html"), "<p>app</p>");
    await writeFile(join(app, "assets", "app.js"), "ok()");
    const hidden = [
      ".env",
      ".env.local",
      ".npmrc",
      ".netrc",
      ".DS_Store",
      ".git/config",
      "assets/.cache/data.json",
      "node_modules/.cache/data.json",
    ];
    for (const path of hidden) await writeFile(join(app, path), "TOKEN=not-a-real-token");
    await symlink(join(app, ".env"), join(app, "config.js"));
    await symlink(join(app, ".git"), join(app, "assets", "repository"));

    const url = (await createHtmlPreview(12, join(app, "index.html")))!;
    expect(await status(url, "assets/app.js")).toBe(200);
    for (const path of [
      ...hidden,
      "%2eenv",
      "assets/../.env",
      "config.js",
      "assets/repository/config",
    ])
      expect([path, await status(url, path)]).toEqual([path, 403]);
  });

  test("a page in the home folder, above it or in a hidden folder gets only itself", async () => {
    const users = join(base, "users");
    const home = join(users, "person");
    const previousHome = process.env.HOME;
    process.env.HOME = home;
    try {
      for (const folder of [
        home,
        users,
        join(home, ".code-shell"),
        join(home, ".ssh", "backup"),
        join(home, ".config", "settings"),
        join(home, "Downloads"),
      ]) {
        await mkdir(join(folder, "more"), { recursive: true });
        await writeFile(join(folder, "page.html"), "<p>page</p>");
        await writeFile(join(folder, "notes.txt"), "notes");
        await writeFile(join(folder, "more", "notes.txt"), "notes");
      }
      const seen = async (folder: string) => {
        const url = (await createHtmlPreview(13, join(folder, "page.html")))!;
        return Promise.all(
          ["page.html", "notes.txt", "more/notes.txt"].map((path) => status(url, path)),
        );
      };
      for (const folder of [home, users, join(home, ".code-shell"), join(home, ".ssh", "backup"), join(home, ".config", "settings")])
        expect([folder, await seen(folder)]).toEqual([folder, [200, 403, 403]]);
      expect(await seen(join(home, "Downloads"))).toEqual([200, 200, 200]);
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
    }
  });

  test("a page loads scripts from node_modules, where package managers link their stores", async () => {
    const app = join(base, "modules");
    await mkdir(join(app, "node_modules", "plain"), { recursive: true });
    await writeFile(join(app, "index.html"), "<p>app</p>");
    await writeFile(join(app, "node_modules", "plain", "index.js"), "ok()");
    const linked = [".pnpm", ".bun", ".store"];
    for (const store of linked) {
      const real = join(app, "node_modules", store, "chart@1.0.0", "node_modules", "chart");
      await mkdir(real, { recursive: true });
      await writeFile(join(real, "index.js"), "ok()");
      await writeFile(join(real, ".env"), "TOKEN=not-a-real-token");
      await symlink(real, join(app, "node_modules", `chart${store}`));
    }
    const url = (await createHtmlPreview(14, join(app, "index.html")))!;
    expect(await status(url, "node_modules/plain/index.js")).toBe(200);
    for (const store of linked) {
      expect(await status(url, `node_modules/${store}/chart@1.0.0/node_modules/chart/index.js`)).toBe(403);
      expect(await status(url, `node_modules/chart${store}/index.js`)).toBe(200);
      expect(await status(url, `node_modules/chart${store}/.env`)).toBe(403);
    }
  });

  test("only mints grants for absolute .html files and revokes them with the owner", async () => {
    expect(await createHtmlPreview(10, "index.html")).toBeNull();
    expect(await createHtmlPreview(10, join(base, "secret.txt"))).toBeNull();
    expect(await createHtmlPreview(10, join(site, "missing.html"))).toBeNull();
    const url = (await createHtmlPreview(10, join(site, "index.html")))!;
    releaseHtmlPreviewOwner(10);
    expect(htmlPreviewGrantOwner(url)).toBeNull();
    expect((await get(url)).status).toBe(404);
  });

  test("keeps a bounded number of grants per owner", async () => {
    const first = (await createHtmlPreview(11, join(site, "index.html")))!;
    for (let i = 0; i < 40; i++) await createHtmlPreview(11, join(site, "index.html"));
    expect(htmlPreviewGrantOwner(first)).toBeNull();
    expect(
      (await createHtmlPreview(11, join(site, "index.html"))) && (await get(first)).status,
    ).toBe(404);
  });
});
