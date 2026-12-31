import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { pageFiles } from "@cjhyy/code-shell-host/workspace-files";
import {
  HTML_PREVIEW_SCHEME,
  htmlPreviewPartition,
  isHtmlPreviewPath,
} from "../shared/html-preview.js";
import { previewRootsOfFile } from "./renderer-project-path.js";
import { getTrust, getTrustCachedSync } from "@cjhyy/code-shell-host/project-trust";

/**
 * `cshtml://<token>/<relative path>` serves one explicitly opened local HTML
 * page and the files beside it (css/js/images/fonts/data), the same reach as
 * Codex's workspace HTML preview, which inlines resources from the page's
 * directory. Every grant is its own origin; nothing outside the page's
 * directory is served, symlinks that escape it included, and no hidden file.
 *
 * A page can run anything and read those files, so only a page of a trusted
 * project may use the network. Any other page runs offline, in a partition of
 * its own, until the person allows the network for that one preview.
 */

const MAX_GRANTS_PER_OWNER = 32;
const MAX_FILE_BYTES = 64 * 1024 * 1024;

const MIME_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/plain; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".wasm": "application/wasm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".vtt": "text/vtt; charset=utf-8",
  ".pdf": "application/pdf",
};

/**
 * What an offline page may reach: its own origin. The first header covers what
 * the page loads and sends; the second everything else that opens a connection,
 * such as going to another address or a call to another computer.
 */
const OFFLINE_HEADERS = {
  "Content-Security-Policy":
    "default-src 'self' data: blob: 'unsafe-inline' 'unsafe-eval'; form-action 'self'",
  "Connection-Allowlist": "(response-origin)",
};

interface HtmlPreviewGrant {
  ownerId: number;
  /** Canonical directory every served file must stay under. */
  root: string;
  /** Whether the page may load a file, by its path below that directory. */
  mayLoad: ReturnType<typeof pageFiles>;
  /** Registered root of the project the page belongs to. */
  project: string | undefined;
  /** The person let this one preview use the network. */
  networkAllowed: boolean;
}

const grants = new Map<string, HtmlPreviewGrant>();

function contained(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function mayServe({ root, mayLoad }: HtmlPreviewGrant, path: string, resolvedModule = false): boolean {
  return contained(root, path) && mayLoad(relative(root, path).split(sep), resolvedModule);
}

function encodeRelative(path: string): string {
  return path.split(sep).map(encodeURIComponent).join("/");
}

/** Mint a preview origin for one absolute `.html` path; null when it is not a readable page. */
export async function createHtmlPreview(
  ownerId: number,
  path: unknown,
  networkAllowed = false,
): Promise<string | null> {
  if (
    typeof path !== "string" ||
    !path ||
    path.length > 32_768 ||
    path.includes("\0") ||
    !isAbsolute(path) ||
    !isHtmlPreviewPath(path)
  )
    return null;
  try {
    const file = await realpath(path);
    if (!(await stat(file)).isFile() || !isHtmlPreviewPath(file)) return null;
    const root = dirname(file);
    const roots = await previewRootsOfFile(file).catch(() => undefined);
    const project = roots?.project;
    // Read the decision again; every later check uses what this leaves in the cache.
    if (project) await getTrust(project);
    const owned = [...grants].filter(([, grant]) => grant.ownerId === ownerId);
    // Oldest first (Map keeps insertion order); a long session keeps a bounded set.
    for (const [token] of owned.slice(0, Math.max(0, owned.length - MAX_GRANTS_PER_OWNER + 1)))
      grants.delete(token);
    const token = randomBytes(16).toString("hex");
    grants.set(token, {
      ownerId,
      root,
      mayLoad: pageFiles(file, roots?.workspace),
      project,
      networkAllowed,
    });
    return `${HTML_PREVIEW_SCHEME}://${token}/${encodeRelative(basename(file))}`;
  } catch {
    return null;
  }
}

export function releaseHtmlPreviewOwner(ownerId: number): void {
  for (const [token, grant] of grants) if (grant.ownerId === ownerId) grants.delete(token);
}

/** The grant a preview URL belongs to, for webview attach and navigation checks. */
export function htmlPreviewGrantOwner(url: string): number | null {
  return grantOf(url)?.ownerId ?? null;
}

function grantOf(url: string): HtmlPreviewGrant | undefined {
  const token = tokenOf(url);
  return token ? grants.get(token) : undefined;
}

function mayUseNetwork(grant: HtmlPreviewGrant): boolean {
  return (
    grant.networkAllowed ||
    (grant.project !== undefined && getTrustCachedSync(grant.project) === "trusted")
  );
}

/** Asked again for every request: the project's trust can be withdrawn while the page is open. */
export function htmlPreviewMayUseNetwork(url: string): boolean {
  const grant = grantOf(url);
  return grant !== undefined && mayUseNetwork(grant);
}

function isPreviewUrl(url: string): boolean {
  return url.startsWith(`${HTML_PREVIEW_SCHEME}:`);
}

function tokenOf(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== `${HTML_PREVIEW_SCHEME}:` || parsed.username || parsed.password)
      return null;
    return /^[a-f0-9]{32}$/.test(parsed.hostname) ? parsed.hostname : null;
  } catch {
    return null;
  }
}

/** True when `to` stays inside the same preview origin as `from`. */
export function isSameHtmlPreview(from: string, to: string): boolean {
  const token = tokenOf(to);
  return token !== null && token === tokenOf(from) && grants.has(token);
}

/** `offline` says which partition asks. */
export async function handleHtmlPreviewRequest(
  request: Request,
  offline: boolean,
): Promise<Response> {
  // Every answer carries the policy: any of them can become a document or a worker.
  const response = (status: number, body?: BodyInit, contentType = "text/plain; charset=utf-8") =>
    new Response(body, {
      status,
      headers: {
        "Content-Type": contentType,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        ...(offline ? OFFLINE_HEADERS : {}),
      },
    });
  if (request.method !== "GET" && request.method !== "HEAD") return response(405);
  const grant = grantOf(request.url);
  if (!grant || (!offline && !mayUseNetwork(grant))) return response(404, "Preview expired");
  let relativePath: string;
  try {
    const { pathname } = new URL(request.url);
    if (/%2f|%5c|%00/i.test(pathname)) return response(403, "Forbidden");
    relativePath = decodeURIComponent(pathname).replace(/^\/+/, "");
  } catch {
    return response(400, "Bad Request");
  }
  if (relativePath.includes("\0") || relativePath.includes("\\")) return response(403, "Forbidden");
  if (relativePath === "" || relativePath.endsWith("/")) relativePath += "index.html";
  const requested = resolve(grant.root, ...relativePath.split("/"));
  if (!mayServe(grant, requested)) return response(403, "Forbidden");
  try {
    // Judge the final target as well: a symlink must not lead out of the page
    // directory or to a hidden file.
    const target = await realpath(requested);
    const moduleLink = requested !== target && relative(grant.root, requested).split(sep).includes("node_modules");
    if (!mayServe(grant, target, moduleLink)) return response(403, "Forbidden");
    const handle = await open(target, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
    try {
      const info = await handle.stat();
      if (!info.isFile()) return response(404, "Not Found");
      // Revalidate the path against the open handle after resolving intermediate directories.
      const current = await stat(target);
      if (info.dev !== current.dev || info.ino !== current.ino || (await realpath(requested)) !== target)
        return response(403, "Forbidden");
      if (info.size > MAX_FILE_BYTES) return response(413, "Too Large");
      const mime = MIME_TYPES[extname(target).toLowerCase()] ?? "application/octet-stream";
      if (request.method === "HEAD") return response(200, undefined, mime);
      return response(200, new Uint8Array(await handle.readFile()), mime);
    } finally {
      await handle.close();
    }
  } catch {
    return response(404, "Not Found");
  }
}

/** Requests that stay on this computer. */
const LOCAL_REQUEST = new RegExp(`^(?:${HTML_PREVIEW_SCHEME}|data|blob|devtools):`, "i");

let installed = false;

/** Install the protocol, and what holds pages to it, on both preview partitions. */
export function installHtmlPreviewProtocol(
  electronSession: typeof import("electron").session,
): void {
  if (installed) return;
  installed = true;
  for (const offline of [false, true]) {
    const target = electronSession.fromPartition(htmlPreviewPartition(offline), { cache: false });
    target.protocol.handle(HTML_PREVIEW_SCHEME, (request) =>
      handleHtmlPreviewRequest(request, offline),
    );
    target.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
    target.setPermissionCheckHandler(() => false);
    target.webRequest.onBeforeRequest(({ url, webContents }, callback) => {
      const page = webContents?.getURL() ?? "";
      const blocked = offline || (isPreviewUrl(page) && !htmlPreviewMayUseNetwork(page));
      callback({ cancel: blocked && !LOCAL_REQUEST.test(url) });
    });
    // WebTransport and WebRTC never reach the listener above. Send whatever an
    // offline page still tries, this computer's own servers included, to a port
    // that nothing listens on.
    if (offline)
      void target.setProxy({
        proxyRules: "http://127.0.0.1:1",
        proxyBypassRules: "<-loopback>",
      });
  }
}
