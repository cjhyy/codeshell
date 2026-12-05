import { constants } from "node:fs";
import { randomBytes } from "node:crypto";
import { lstat, open, opendir, realpath, type FileHandle } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { streamAuthorizedDownload } from "../http-authorized-download.js";
import { rangeBounds } from "../http-byte-range.js";
import { searchFileMentions, type FileMention } from "./file-mentions.js";
import { hubJson } from "./uploads.js";

const MAX_DOWNLOAD_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_PREVIEW_BYTES = 512 * 1024;
const IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

/** Authenticated route that mints a rendered-page capability for one .html file. */
export const HTML_PREVIEW_ROUTE = "/api/v1/files/html-preview";
/** Capability-only asset route; opaque-origin preview frames send no cookies. */
export const HTML_PREVIEW_ASSETS = `${HTML_PREVIEW_ROUTE}/`;
export const HTML_PREVIEW_ASSET_PATH = /^\/api\/v1\/files\/html-preview\/([A-Za-z0-9_-]{43})\//;
const PREVIEW_TTL_MS = 30 * 60_000;
const MAX_PREVIEW_GRANTS = 64;
const MAX_PREVIEW_ASSET_BYTES = 16 * 1024 * 1024;
const PREVIEW_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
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
};
/**
 * The page runs as an opaque origin even when opened directly: it cannot read
 * the app's cookies or storage, and its requests are cross-site to the API.
 * No `'self'` source: WebKit does not resolve it inside an opaque sandbox.
 */
const PREVIEW_SANDBOX =
  "sandbox allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads";

interface HtmlPreviewGrant {
  /** Workspace-relative parts of the page's directory; nothing above it is served. */
  directory: string[];
  expiresAt: number;
  isAuthorized: () => Promise<boolean>;
}

class FileRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Authenticated, read-only workspace files. Downloads never execute as Hub pages. */
export function createHubFiles(options: {
  cwd: string;
  isAuthorized: (request: IncomingMessage) => Promise<boolean>;
}) {
  const lexicalRoot = resolve(options.cwd);
  let canonicalRoot: string | undefined;
  let rootIdentity: { dev: number; ino: number } | undefined;
  const active = new Set<ServerResponse>();
  const previews = new Map<string, HtmlPreviewGrant>();
  let closed = false;

  function allowedPath(parts: string[]): boolean {
    return (
      !parts.some(
        (part) =>
          [".git", "node_modules", ".ssh", ".aws", ".npmrc", ".netrc"].includes(
            part.toLowerCase(),
          ) || /^\.env(?:\.|$)/i.test(part),
      ) &&
      (!parts.some((part) => part.toLowerCase() === ".code-shell") ||
        (parts[0] === ".code-shell" &&
          parts[1] === "attachments" &&
          !parts.slice(2).some((part) => part.toLowerCase() === ".code-shell")))
    );
  }

  async function locate(input: string) {
    if (input.length > 4096 || input.includes("\0") || input.includes("\\"))
      throw new FileRequestError(400, "文件路径无效。");
    const root = canonicalRoot ?? (canonicalRoot = await realpath(lexicalRoot));
    const target = resolve(isAbsolute(input) ? input : join(root, input || "."));
    // The configured workspace may itself be an alias (for example /var on macOS).
    let rel = relative(root, target);
    if (isAbsolute(input) && (rel === ".." || rel.startsWith(`..${sep}`))) {
      const lexical = relative(lexicalRoot, target);
      if (lexical !== ".." && !lexical.startsWith(`..${sep}`) && !isAbsolute(lexical))
        rel = lexical;
    }
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel))
      throw new FileRequestError(403, "只能访问当前服务器工作区内的文件。");
    const parts = rel.split(sep).filter(Boolean);
    if (parts.length > 128) throw new FileRequestError(400, "文件路径层级过深。");
    if (!allowedPath(parts))
      throw new FileRequestError(403, "这个位置包含服务配置或内部数据，不能从文件页面读取。");
    const path = join(root, ...parts);
    await checkSegments(root, parts);
    return { root, path, relativePath: parts.join("/"), parts };
  }

  async function openLocation(location: Awaited<ReturnType<typeof locate>>, directory: boolean) {
    const held: Array<{ handle: FileHandle; path: string; dev: number; ino: number }> = [];
    const close = async () => {
      await Promise.all(held.map((entry) => entry.handle.close().catch(() => undefined)));
    };
    try {
      let path = location.root;
      for (let index = -1; index < location.parts.length; index++) {
        if (index >= 0) path = join(path, location.parts[index]!);
        const parent = held.at(-1);
        // Linux exposes stable directory descriptors; each child is opened relative
        // to its held parent. Other Node hosts keep all ancestor descriptors and
        // reject replaced paths before returning bytes or directory metadata.
        const openPath =
          process.platform === "linux" && parent
            ? `/proc/self/fd/${parent.handle.fd}/${location.parts[index]}`
            : path;
        const isDirectory = index < location.parts.length - 1 || directory;
        const handle = await open(
          openPath,
          constants.O_RDONLY |
            (constants.O_NOFOLLOW ?? 0) |
            (constants.O_NONBLOCK ?? 0) |
            (isDirectory ? (constants.O_DIRECTORY ?? 0) : 0),
        );
        const info = await handle.stat().catch(async (error) => {
          await handle.close().catch(() => undefined);
          throw error;
        });
        held.push({ handle, path, dev: info.dev, ino: info.ino });
        if (isDirectory ? !info.isDirectory() : !info.isFile())
          throw new FileRequestError(
            400,
            isDirectory ? "这个路径不是文件夹。" : "只能读取普通文件。",
          );
        if (index === -1) {
          rootIdentity ??= { dev: info.dev, ino: info.ino };
          if (info.dev !== rootIdentity.dev || info.ino !== rootIdentity.ino)
            throw new FileRequestError(409, "服务器工作目录已经改变，请重新启动服务。");
        }
      }
      const handle = held.at(-1)!.handle;
      const verify = async () => {
        for (const entry of held) {
          const info = await lstat(entry.path);
          if (info.isSymbolicLink() || info.dev !== entry.dev || info.ino !== entry.ino)
            throw new FileRequestError(409, "文件或所在目录正在变化，请刷新后重试。");
        }
      };
      await verify();
      return {
        handle,
        close,
        verify,
        readPath: process.platform === "linux" ? `/proc/self/fd/${handle.fd}` : location.path,
      };
    } catch (error) {
      await close();
      throw error;
    }
  }

  function failureOf(cause: unknown): FileRequestError {
    const code = (cause as NodeJS.ErrnoException).code;
    return cause instanceof FileRequestError
      ? cause
      : code === "ENOENT"
        ? new FileRequestError(404, "文件不存在或已移动。")
        : ["ELOOP", "ENOTDIR"].includes(code ?? "")
          ? new FileRequestError(409, "文件或所在目录正在变化，请刷新后重试。")
          : code === "EACCES" || code === "EPERM"
            ? new FileRequestError(403, "服务器没有读取这个文件的权限。")
            : new FileRequestError(500, "无法读取这个文件，请刷新后重试。");
  }

  /** Mint a capability that renders one workspace .html page with its directory. */
  async function mintPreview(req: IncomingMessage, res: ServerResponse, url: URL) {
    try {
      if (closed) throw new FileRequestError(503, "服务正在关闭。");
      if (req.method !== "GET") throw new FileRequestError(405, "文件页面只支持读取。");
      if (!(await options.isAuthorized(req))) throw new FileRequestError(401, "请重新登录。");
      const location = await locate(url.searchParams.get("path") ?? "");
      if (!location.parts.length || !/\.html?$/i.test(location.path))
        throw new FileRequestError(400, "只能渲染 .html 文件。");
      const opened = await openLocation(location, false);
      await opened.close();
      if (!(await options.isAuthorized(req))) throw new FileRequestError(401, "请重新登录。");
      const now = Date.now();
      for (const [token, grant] of previews) if (grant.expiresAt <= now) previews.delete(token);
      while (previews.size >= MAX_PREVIEW_GRANTS) previews.delete(previews.keys().next().value!);
      const token = randomBytes(32).toString("base64url");
      const expiresAt = now + PREVIEW_TTL_MS;
      previews.set(token, {
        directory: location.parts.slice(0, -1),
        expiresAt,
        // The minting request keeps its own session binding; a signed-out or
        // revoked device loses every page it opened on the next read.
        isAuthorized: () => options.isAuthorized(req),
      });
      hubJson(res, 200, {
        path: location.relativePath,
        url: `${HTML_PREVIEW_ASSETS}${token}/${encodeURIComponent(location.parts.at(-1)!)}`,
        expiresAt,
      });
    } catch (cause) {
      const failure = failureOf(cause);
      if (res.headersSent) res.destroy();
      else hubJson(res, failure.status, { error: failure.message });
    }
    return true;
  }

  function ownsPreview(req: IncomingMessage): boolean {
    const token = HTML_PREVIEW_ASSET_PATH.exec(
      new URL(req.url ?? "/", "http://localhost").pathname,
    )?.[1];
    return !!token && previews.has(token);
  }

  /**
   * Serve a minted preview by capability alone. Callers route here before any
   * cookie or origin gate; the grant rechecks its minting session on every read.
   */
  async function servePreview(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    if (!pathname.startsWith(HTML_PREVIEW_ASSETS)) return false;
    const [token = "", ...segments] = pathname.slice(HTML_PREVIEW_ASSETS.length).split("/");
    const grant = previews.get(token);
    const headers = {
      "access-control-allow-origin": "*",
      "cross-origin-resource-policy": "cross-origin",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    };
    let release: (() => Promise<void>) | undefined;
    try {
      if (closed) throw new FileRequestError(503, "服务正在关闭。");
      if (!grant) throw new FileRequestError(404, "页面预览已失效，请重新打开。");
      if (!["GET", "HEAD", "OPTIONS"].includes(req.method ?? ""))
        throw new FileRequestError(405, "页面预览只读。");
      if (req.method === "OPTIONS") {
        res.writeHead(204, { ...headers, "access-control-allow-methods": "GET, HEAD, OPTIONS" });
        res.end();
        return true;
      }
      if (grant.expiresAt <= Date.now() || !(await grant.isAuthorized())) {
        previews.delete(token);
        throw new FileRequestError(410, "页面预览已失效，请重新打开。");
      }
      const parts = segments.map((segment) => {
        let part: string;
        try {
          part = decodeURIComponent(segment);
        } catch {
          throw new FileRequestError(400, "文件路径无效。");
        }
        if (part === "." || part === ".." || /[/\\\0]/.test(part))
          throw new FileRequestError(400, "文件路径无效。");
        return part;
      });
      if (!parts.length || parts.at(-1) === "") parts.splice(-1, 1, "index.html");
      if (parts.some((part) => part === "")) throw new FileRequestError(400, "文件路径无效。");
      if (active.size >= 16) throw new FileRequestError(429, "正在读取的文件过多，请稍后重试。");
      active.add(res);
      // `locate` re-applies the workspace boundary, hidden-path and symlink rules.
      const location = await locate([...grant.directory, ...parts].join("/"));
      if (
        location.parts.length !== grant.directory.length + parts.length ||
        grant.directory.some((part, index) => location.parts[index] !== part)
      )
        throw new FileRequestError(403, "只能读取页面所在目录里的文件。");
      const opened = await openLocation(location, false);
      release = opened.close;
      const info = await opened.handle.stat();
      if (info.size > MAX_PREVIEW_ASSET_BYTES)
        throw new FileRequestError(413, "文件超过页面预览的大小上限。");
      const bytes = req.method === "HEAD" ? undefined : await opened.handle.readFile();
      await opened.verify();
      if (!(await grant.isAuthorized())) {
        previews.delete(token);
        throw new FileRequestError(410, "页面预览已失效，请重新打开。");
      }
      grant.expiresAt = Date.now() + PREVIEW_TTL_MS;
      const type = PREVIEW_TYPES[extname(location.path).toLowerCase()];
      res.writeHead(200, {
        ...headers,
        "content-type": type ?? "application/octet-stream",
        "content-length": bytes?.length ?? info.size,
        ...(type?.startsWith("text/html") || type === "image/svg+xml"
          ? { "content-security-policy": PREVIEW_SANDBOX }
          : {}),
      });
      res.end(bytes);
    } catch (cause) {
      const failure = failureOf(cause);
      if (res.headersSent) res.destroy();
      else {
        res.writeHead(failure.status, {
          ...headers,
          "content-type": "application/json; charset=utf-8",
        });
        res.end(JSON.stringify({ error: failure.message }));
      }
    } finally {
      await release?.();
      active.delete(res);
    }
    return true;
  }

  async function mentionDirectory(folder: string, budget: number) {
    const location = await locate(folder);
    const opened = await openLocation(location, true);
    const entries: FileMention[] = [];
    let examined = 0;
    let truncated = false;
    try {
      const listing = await opendir(opened.readPath, { bufferSize: 32 });
      for await (const entry of listing) {
        if (examined >= budget) {
          truncated = true;
          break;
        }
        ++examined;
        const parts = [...location.parts, entry.name];
        if (
          (!entry.isFile() && !entry.isDirectory()) ||
          !allowedPath(parts) ||
          /[\u0000-\u001f\u007f\\]/u.test(entry.name)
        )
          continue;
        entries.push({ path: parts.join("/"), kind: entry.isDirectory() ? "directory" : "file" });
      }
      await opened.verify();
      return { entries, examined, truncated };
    } finally {
      await opened.close();
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === HTML_PREVIEW_ROUTE) return mintPreview(req, res, url);
    if (
      !["/api/v1/files", "/api/v1/files/content", "/api/v1/files/mentions"].includes(url.pathname)
    )
      return false;
    let handle: FileHandle | undefined;
    let release: (() => Promise<void>) | undefined;
    try {
      if (closed) throw new FileRequestError(503, "服务正在关闭。");
      if (req.method !== "GET" && !(req.method === "HEAD" && url.pathname.endsWith("/content")))
        throw new FileRequestError(405, "文件页面只支持读取。");
      if (!(await options.isAuthorized(req))) throw new FileRequestError(401, "请重新登录。");
      if (active.size >= 16) throw new FileRequestError(429, "正在读取的文件过多，请稍后重试。");
      active.add(res);
      if (url.pathname === "/api/v1/files/mentions") {
        const query = url.searchParams.get("q") ?? "";
        if (
          query.length > 80 ||
          query.startsWith("/") ||
          /^[a-z]:/i.test(query) ||
          /[\u0000-\u001f\u007f\\]/u.test(query) ||
          query.split("/").some((part) => part === "." || part === "..")
        )
          throw new FileRequestError(400, "请输入工作区内的文件名或相对目录。");
        const result = await searchFileMentions(
          query,
          async (folder, budget) => {
            try {
              return await mentionDirectory(folder, budget);
            } catch (error) {
              const failure = failureOf(error);
              if (![403, 404, 409].includes(failure.status)) throw failure;
              return { entries: [], examined: 0, truncated: false };
            }
          },
          () => !closed && !res.destroyed,
        );
        if (closed || res.destroyed) return true;
        if (!(await options.isAuthorized(req))) throw new FileRequestError(401, "请重新登录。");
        hubJson(res, 200, result);
        return true;
      }
      const location = await locate(url.searchParams.get("path") ?? "");
      const directory = url.pathname === "/api/v1/files";
      if (!directory && !location.parts.length) throw new FileRequestError(400, "请选择一个文件。");
      const opened = await openLocation(location, directory);
      handle = opened.handle;
      release = opened.close;
      const info = await handle.stat();
      if (directory) {
        const files: Array<{
          name: string;
          path: string;
          kind: "directory" | "file";
          size: number;
          modifiedAt: number;
        }> = [];
        let examined = 0;
        let truncated = false;
        const listing = await opendir(opened.readPath, { bufferSize: 64 });
        try {
          for await (const entry of listing) {
            if (++examined > 4096) {
              truncated = true;
              break;
            }
            if (
              !(entry.isFile() || entry.isDirectory()) ||
              !allowedPath([...location.parts, entry.name])
            )
              continue;
            if (files.length >= 500) {
              truncated = true;
              break;
            }
            try {
              const child = await lstat(join(opened.readPath, entry.name));
              if (!child.isFile() && !child.isDirectory()) continue;
              files.push({
                name: entry.name,
                path: [...location.parts, entry.name].join("/"),
                kind: child.isDirectory() ? "directory" : "file",
                size: child.size,
                modifiedAt: child.mtimeMs,
              });
            } catch {
              /* A concurrent rename must not hide the remaining directory. */
            }
          }
        } finally {
          try {
            await listing.close();
          } catch {
            /* The async iterator also closes on completion or early return. */
          }
        }
        files.sort(
          (a, b) =>
            Number(b.kind === "directory") - Number(a.kind === "directory") ||
            a.name.localeCompare(b.name),
        );
        if (!(await options.isAuthorized(req))) throw new FileRequestError(401, "请重新登录。");
        await opened.verify();
        if (!(await options.isAuthorized(req))) throw new FileRequestError(401, "请重新登录。");
        hubJson(res, 200, { path: location.relativePath, files, truncated });
      } else {
        if (!(await options.isAuthorized(req))) throw new FileRequestError(401, "请重新登录。");
        await opened.verify();
        if (!(await options.isAuthorized(req))) throw new FileRequestError(401, "请重新登录。");
        const imageType = IMAGE_TYPES[extname(location.path).toLowerCase()];
        const preview = url.searchParams.get("preview") === "true";
        if (preview) {
          const buffer = Buffer.alloc(Math.min(info.size, MAX_PREVIEW_BYTES));
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
          const bytes = buffer.subarray(0, bytesRead);
          const binary = bytes.includes(0) || !!imageType;
          await opened.verify();
          if (!(await options.isAuthorized(req))) throw new FileRequestError(401, "请重新登录。");
          hubJson(res, 200, {
            path: location.relativePath,
            name: basename(location.path),
            size: info.size,
            kind: imageType ? "image" : binary ? "binary" : "text",
            ...(imageType ? { mime: imageType } : {}),
            ...(!binary
              ? { content: bytes.toString("utf8"), truncated: info.size > MAX_PREVIEW_BYTES }
              : {}),
          });
        } else {
          if (info.size > MAX_DOWNLOAD_BYTES)
            throw new FileRequestError(413, "文件超过 2 GiB 下载上限。");
          const inline = url.searchParams.get("inline") === "true" && !!imageType;
          const filename = basename(location.path);
          const encoded = encodeURIComponent(filename).replace(
            /[!'()*]/g,
            (value) => `%${value.charCodeAt(0).toString(16).toUpperCase()}`,
          );
          // Workspace outputs are mutable; without a matching validator an
          // If-Range request must receive the complete current representation.
          const range = req.headers["if-range"] === undefined ? req.headers.range : undefined;
          const bounds =
            range === undefined ? { start: 0, end: info.size - 1 } : rangeBounds(range, info.size);
          const headers = {
            "content-type": inline ? imageType : "application/octet-stream",
            "content-disposition": `${inline ? "inline" : "attachment"}; filename="download${extname(filename).replace(/[^.A-Za-z0-9]/g, "")}"; filename*=UTF-8''${encoded}`,
            "accept-ranges": "bytes",
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
            "content-security-policy": "default-src 'none'; sandbox",
            "referrer-policy": "no-referrer",
          };
          if (!bounds) {
            res.writeHead(416, {
              ...headers,
              "content-range": `bytes */${info.size}`,
              "content-length": 0,
            });
            res.end();
            return true;
          }
          res.writeHead(range === undefined ? 200 : 206, {
            ...headers,
            "content-length": bounds.end - bounds.start + 1,
            ...(range === undefined
              ? {}
              : { "content-range": `bytes ${bounds.start}-${bounds.end}/${info.size}` }),
          });
          if (req.method === "HEAD" || info.size === 0) res.end();
          else {
            const input = handle.createReadStream({ autoClose: false, ...bounds });
            const authorize = async () => {
              if (closed || res.destroyed || !(await options.isAuthorized(req)))
                throw new FileRequestError(401, "下载授权已失效。");
            };
            await streamAuthorizedDownload(input, res, authorize);
          }
        }
      }
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException).code;
      const failure =
        cause instanceof FileRequestError
          ? cause
          : code === "ENOENT"
            ? new FileRequestError(404, "文件不存在或已移动。")
            : ["ELOOP", "ENOTDIR"].includes(code ?? "")
              ? new FileRequestError(409, "文件或所在目录正在变化，请刷新后重试。")
              : code === "EACCES" || code === "EPERM"
                ? new FileRequestError(403, "服务器没有读取这个文件的权限。")
                : new FileRequestError(500, "无法读取这个文件，请刷新后重试。");
      if (res.headersSent) res.destroy();
      else hubJson(res, failure.status, { error: failure.message });
    } finally {
      if (release) await release();
      else await handle?.close().catch(() => undefined);
      active.delete(res);
    }
    return true;
  }
  return {
    handle,
    ownsPreview,
    servePreview,
    close() {
      closed = true;
      previews.clear();
      for (const response of active) response.destroy();
      active.clear();
    },
  };
}

async function checkSegments(root: string, parts: readonly string[]): Promise<void> {
  const rootInfo = await lstat(root);
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory())
    throw new FileRequestError(403, "工作目录已经改变，请重新连接。");
  let path = root;
  for (let index = 0; index < parts.length; index++) {
    path = join(path, parts[index]!);
    const info = await lstat(path);
    if (info.isSymbolicLink() || (index < parts.length - 1 && !info.isDirectory()))
      throw new FileRequestError(403, "不能从文件页面访问符号链接。");
  }
}
