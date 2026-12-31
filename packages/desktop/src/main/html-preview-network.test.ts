import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { HTML_PREVIEW_OFFLINE_PARTITION, HTML_PREVIEW_PARTITION } from "../shared/html-preview.js";
import { installHtmlPreviewProtocol } from "./html-preview-protocol.js";
import { registerLocalFilePreviewIpc } from "./local-file-preview-ipc.js";
import { getProjectStore } from "./project-store.js";
import { setTrust } from "@cjhyy/code-shell-host/project-trust";

interface Minted {
  htmlPreviewUrl: string;
  htmlPreviewOffline?: boolean;
}

/** What Main installed on one partition of the preview pages. */
interface Partition {
  serve?: (request: Request) => Promise<Response>;
  beforeRequest?: (
    details: { url: string; webContents?: { getURL(): string } },
    callback: (response: { cancel?: boolean }) => void,
  ) => void;
  proxy?: Electron.ProxyConfig;
}

const partitions = new Map<string, Partition>();
let base = "";
let preview: (path: string, options?: object, popout?: boolean) => Promise<Minted>;

beforeAll(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "codeshell-preview-network-")));
  installHtmlPreviewProtocol({
    fromPartition(name: string) {
      const partition: Partition = {};
      partitions.set(name, partition);
      return {
        protocol: {
          handle: (_scheme: string, serve: Partition["serve"]) => void (partition.serve = serve),
        },
        webRequest: {
          onBeforeRequest: (listener: Partition["beforeRequest"]) =>
            void (partition.beforeRequest = listener),
        },
        setProxy: async (proxy: Electron.ProxyConfig) => void (partition.proxy = proxy),
        setPermissionRequestHandler() {},
        setPermissionCheckHandler() {},
      };
    },
  } as never);
  const handlers = new Map<string, (...args: any[]) => unknown>();
  const sender = (id: number) => ({ id, mainFrame: {}, once: () => undefined });
  const main = sender(51);
  const popout = sender(52);
  registerLocalFilePreviewIpc(
    { handle: (channel, handler) => void handlers.set(channel, handler) },
    (candidate) => candidate === (main as any),
    (candidate) => candidate === (popout as any),
  );
  preview = (path, options = {}, fromPopout = false) => {
    const from = fromPopout ? popout : main;
    return handlers.get("fsLocal:readPreview")!(
      { sender: from, senderFrame: from.mainFrame },
      path,
      { html: true, ...options },
    ) as Promise<Minted>;
  };
});

afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

async function page(...parts: string[]): Promise<string> {
  const path = join(base, ...parts, "page.html");
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, "<p>page</p>");
  return path;
}

async function project(name: string, trust?: "trusted" | "untrusted"): Promise<string> {
  const root = join(base, name);
  await page(name, "docs");
  await getProjectStore().createFromPath(root);
  if (trust) await setTrust(root, trust);
  return root;
}

const served = async (partition: string, url: string) =>
  (await partitions.get(partition)?.serve?.(new Request(url)))?.status;

/** Whether a request made by the page at `from` leaves the partition. */
function letsOut(partition: string, url: string, from?: string): boolean {
  let cancelled: boolean | undefined;
  partitions
    .get(partition)
    ?.beforeRequest?.(
      { url, ...(from ? { webContents: { getURL: () => from } } : {}) },
      ({ cancel }) => (cancelled = cancel === true),
    );
  return cancelled !== true;
}

test("only a page of a trusted project uses the network", async () => {
  const trusted = await project("trusted", "trusted");
  await project("undecided");
  await project("view-only", "untrusted");
  await project(join("trusted", "vendor", "view-only"), "untrusted");
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["-C", trusted, "-c", "user.name=Fixture", "-c", "user.email=f@x", ...args],
      {
        stdio: "ignore",
        env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
      },
    );
  git("init", "-q");
  git("add", "docs");
  git("commit", "-qm", "fixture");
  git("worktree", "add", "-q", join(base, ".worktrees", "feature"));

  for (const [where, offline] of [
    [["trusted", "docs"], undefined],
    [[".worktrees", "feature", "docs"], undefined],
    [["undecided", "docs"], true],
    [["view-only", "docs"], true],
    [["trusted", "vendor", "view-only", "docs"], true],
    [["downloads"], true],
  ] as const) {
    const path = await page(...where);
    await writeFile(join(dirname(path), "style.css"), "p{}");
    for (const popout of [false, true]) {
      const minted = await preview(path, {}, popout);
      expect([where, minted.htmlPreviewOffline]).toEqual([where, offline]);
      expect(await served(HTML_PREVIEW_OFFLINE_PARTITION, minted.htmlPreviewUrl)).toBe(200);
      expect([
        where,
        await served(
          HTML_PREVIEW_OFFLINE_PARTITION,
          new URL("style.css", minted.htmlPreviewUrl).href,
        ),
      ]).toEqual([where, 200]);
      // An offline page is never served where requests can leave.
      expect(await served(HTML_PREVIEW_PARTITION, minted.htmlPreviewUrl)).toBe(offline ? 404 : 200);
    }
  }
});

test("nothing leaves the partition of an offline page", async () => {
  const { htmlPreviewUrl: url } = await preview(await page("offline"));
  await writeFile(join(base, "offline", "worker.js"), "ok()");
  for (const target of [
    "https://example.test/",
    "http://127.0.0.1:8080/",
    "ws://example.test/",
    "wss://example.test/",
    "ftp://example.test/",
    "file:///etc/hosts",
    "not a url",
  ])
    expect([target, letsOut(HTML_PREVIEW_OFFLINE_PARTITION, target, url)]).toEqual([target, false]);
  for (const target of [url, "data:text/css,a{}", "blob:cshtml://token/1"])
    expect([target, letsOut(HTML_PREVIEW_OFFLINE_PARTITION, target, url)]).toEqual([target, true]);
  // Requests that never reach the listener end at a port nothing serves, this computer's included.
  expect(partitions.get(HTML_PREVIEW_OFFLINE_PARTITION)?.proxy).toEqual({
    proxyRules: "http://127.0.0.1:1",
    proxyBypassRules: "<-loopback>",
  });

  // The page's own document, worker or frame carries the policy, whatever the answer was.
  for (const path of ["page.html", "worker.js", "missing.js", ".env"]) {
    const { headers } = (await partitions
      .get(HTML_PREVIEW_OFFLINE_PARTITION)
      ?.serve?.(new Request(new URL(path, url))))!;
    expect(headers.get("connection-allowlist")).toBe("(response-origin)");
    const policy = headers.get("content-security-policy");
    expect(policy).toStartWith("default-src 'self' data: blob: 'unsafe-inline' 'unsafe-eval';");
    expect(policy).toContain("form-action 'self'");
  }
});

test("a page of a trusted project keeps the network, and still gets no hidden file", async () => {
  await project("online", "trusted");
  await writeFile(join(base, "online", "docs", ".env"), "TOKEN=not-a-real-token");
  const { htmlPreviewUrl: url } = await preview(await page("online", "docs"));
  const { headers } = (await partitions.get(HTML_PREVIEW_PARTITION)?.serve?.(new Request(url)))!;
  expect(headers.get("connection-allowlist")).toBeNull();
  expect(headers.get("content-security-policy")).toBeNull();
  expect(letsOut(HTML_PREVIEW_PARTITION, "https://example.test/", url)).toBe(true);
  expect(partitions.get(HTML_PREVIEW_PARTITION)?.proxy).toBeUndefined();
  expect(await served(HTML_PREVIEW_PARTITION, new URL(".env", url).href)).toBe(403);
});

test("allowing the network once is for that one preview", async () => {
  const path = await page("once");
  const before = await preview(path);
  const allowed = await preview(path, { allowNetwork: true });
  const after = await preview(path);
  expect([before, allowed, after].map((minted) => minted.htmlPreviewOffline)).toEqual([
    true,
    undefined,
    true,
  ]);
  expect(await served(HTML_PREVIEW_PARTITION, allowed.htmlPreviewUrl)).toBe(200);
  for (const other of [before, after])
    expect(await served(HTML_PREVIEW_PARTITION, other.htmlPreviewUrl)).toBe(404);
  // Only the word itself allows it.
  for (const allowNetwork of ["true", 1, {}])
    expect((await preview(path, { allowNetwork })).htmlPreviewOffline).toBe(true);
});

test("an open page loses the network when its project is no longer trusted", async () => {
  const root = await project("withdrawn", "trusted");
  const path = join(root, "docs", "page.html");
  const trusted = await preview(path);
  const allowed = await preview(path, { allowNetwork: true });
  const reaches = (minted: Minted) =>
    letsOut(HTML_PREVIEW_PARTITION, "https://example.test/", minted.htmlPreviewUrl);
  expect([reaches(trusted), reaches(allowed)]).toEqual([true, true]);

  await setTrust(root, "untrusted");
  expect([reaches(trusted), reaches(allowed)]).toEqual([false, true]);
  expect(await served(HTML_PREVIEW_PARTITION, trusted.htmlPreviewUrl)).toBe(404);
  expect(await served(HTML_PREVIEW_PARTITION, allowed.htmlPreviewUrl)).toBe(200);
  expect((await preview(path)).htmlPreviewOffline).toBe(true);
});
