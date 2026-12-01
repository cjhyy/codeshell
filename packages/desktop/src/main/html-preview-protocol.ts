import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import {
  HTML_PREVIEW_PARTITION,
  HTML_PREVIEW_SCHEME,
  isHtmlPreviewPath,
} from "../shared/html-preview.js";

/**
 * `cshtml://<token>/<relative path>` serves one explicitly opened local HTML
 * page and the files beside it (css/js/images/fonts/data), the same reach as
 * Codex's workspace HTML preview, which inlines resources from the page's
 * directory. Every grant is its own origin; nothing outside the page's
 * directory is served, symlinks that escape it included.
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

interface HtmlPreviewGrant {
  ownerId: number;
  /** Canonical directory every served file must stay under. */
  root: string;
}

const grants = new Map<string, HtmlPreviewGrant>();

function contained(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function encodeRelative(path: string): string {
  return path.split(sep).map(encodeURIComponent).join("/");
}

/** Mint a preview origin for one absolute `.html` path; null when it is not a readable page. */
export async function createHtmlPreview(ownerId: number, path: unknown): Promise<string | null> {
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
    const owned = [...grants].filter(([, grant]) => grant.ownerId === ownerId);
    // Oldest first (Map keeps insertion order); a long session keeps a bounded set.
    for (const [token] of owned.slice(0, Math.max(0, owned.length - MAX_GRANTS_PER_OWNER + 1)))
      grants.delete(token);
    const token = randomBytes(16).toString("hex");
    grants.set(token, { ownerId, root });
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
  const token = tokenOf(url);
  return token ? (grants.get(token)?.ownerId ?? null) : null;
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

function response(status: number, body?: BodyInit, contentType = "text/plain; charset=utf-8") {
  return new Response(body, {
    status,
    headers: {
      "Content-Type": contentType,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export async function handleHtmlPreviewRequest(request: Request): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") return response(405);
  const token = tokenOf(request.url);
  const grant = token ? grants.get(token) : undefined;
  if (!grant) return response(404, "Preview expired");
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
  if (!contained(grant.root, requested)) return response(403, "Forbidden");
  try {
    // Canonicalize the final target as well: a symlink must not leave the page directory.
    const target = await realpath(requested);
    if (!contained(grant.root, target)) return response(403, "Forbidden");
    const handle = await open(target, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile()) return response(404, "Not Found");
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

let installed = false;

/** Install the protocol on the preview partition; preview pages may request nothing else. */
export function installHtmlPreviewProtocol(
  electronSession: typeof import("electron").session,
): void {
  if (installed) return;
  installed = true;
  const target = electronSession.fromPartition(HTML_PREVIEW_PARTITION, { cache: false });
  target.protocol.handle(HTML_PREVIEW_SCHEME, (request) => handleHtmlPreviewRequest(request));
  target.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
  target.setPermissionCheckHandler(() => false);
}
