import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import { shell } from "electron";
import type { OpenPathOptions, OpenPathResult } from "../../shared/open-path.js";
import { checkedExternalUrl } from "../app-renderer-navigation.js";
import { editorCandidates, splitTarget, buildEditorInvocation } from "../editor.js";
import { resolveTargetPath } from "../paths.js";

const execFileAsync = promisify(execFile);

/**
 * Types whose default app only shows them. Which other types can run depends on the
 * computer, so a list of those is never complete.
 */
const OPENED_DIRECTLY = new Set(
  (
    ".css .csv .docx .json .log .md .pdf .pptx .tsv .txt .xlsx .yaml .yml " +
    ".avif .bmp .gif .heic .jpeg .jpg .png .tif .tiff .webp " +
    ".aac .flac .m4a .m4v .mkv .mov .mp3 .mp4 .ogg .wav .webm"
  ).split(" "),
);
const WEB_PAGES = new Set([".html", ".htm"]);

/**
 * Whether macOS opens an item in the app it uses for that type, or a folder in the app it
 * uses for folders. It does not for an application and other folders that act as one item,
 * for a Finder alias, or for a file bound to an app of its own.
 */
const OPENS_LIKE_ITS_TYPE = `ObjC.import("AppKit");
function run([path, extension]) {
  $.NSBundle.bundleWithPath("/System/Library/Frameworks/UniformTypeIdentifiers.framework").load;
  const types = $.NSClassFromString("UTType");
  const apps = $.NSWorkspace.sharedWorkspace;
  const location = (app) => (app.isNil() ? "" : ObjC.unwrap(app.path));
  const type = extension
    ? types.typeWithFilenameExtension(extension)
    : types.typeWithIdentifier("public.folder");
  return (
    location(apps.URLForApplicationToOpenURL($.NSURL.fileURLWithPath(path))) ===
    location(apps.URLForApplicationToOpenContentType(type))
  );
}`;

export async function openExternal(url: string): Promise<void> {
  // Local files use the separately authorized open/reveal file IPCs.
  await shell.openExternal(checkedExternalUrl(url));
}

/**
 * Reveal a file in Finder / Explorer WITHOUT opening it. Accepts a relative
 * path + `cwd` and a `:line` suffix (resolved/stripped here) so the renderer's
 * "在文件夹中显示" action no longer has to round-trip through `openPath` — which
 * would launch the file in its default app as a side effect (#bug).
 */
export async function revealInFinder(targetPath: string, cwd?: string): Promise<void> {
  const absolute = resolveTargetPath(targetPath, cwd);
  // showItemInFolder silently does nothing for a missing path (no window, no
  // error), leaving the user with no feedback. Check first and throw so the
  // renderer can surface a toast (e.g. file was deleted/renamed since the
  // message referenced it).
  try {
    await fs.access(absolute);
  } catch {
    throw new Error(`文件不存在:${absolute}`);
  }
  shell.showItemInFolder(absolute);
}

/**
 * Whether the default app may open this file or folder right away. Takes the real path:
 * the name of a link says nothing about what would open.
 */
export async function opensDirectly(realPath: string, webPage = false): Promise<boolean> {
  const stats = await fs.stat(realPath);
  const extension = stats.isDirectory() ? "" : path.extname(realPath).toLowerCase();
  if (stats.isFile()) {
    if (!OPENED_DIRECTLY.has(extension) && !(webPage && WEB_PAGES.has(extension))) return false;
  } else if (!stats.isDirectory()) return false;
  if (process.platform !== "darwin") return true;
  try {
    const { stdout } = await execFileAsync(
      "/usr/bin/osascript",
      ["-l", "JavaScript", "-e", OPENS_LIKE_ITS_TYPE, realPath, extension.slice(1)],
      { timeout: 5_000 },
    );
    return stdout.trim() === "true";
  } catch {
    return false;
  }
}

/**
 * Open a file or folder with the system default application, but never start a program:
 * whatever is not opened directly is left to a caller that shows files itself, or shown
 * in its folder. Chat, the terminal, Panels and Mimi notices all come through here.
 */
export async function openAbsolutePath(
  absolute: string,
  { requireFile, inApp, webPage }: OpenPathOptions = {},
): Promise<OpenPathResult> {
  const target = await fs.realpath(absolute);
  const isFile = (await fs.stat(target)).isFile();
  if (requireFile && !isFile) throw new Error("Expected a file");
  if (await opensDirectly(target, webPage)) {
    const err = await shell.openPath(target);
    if (err) throw new Error(`openPath failed: ${err}`);
    return "opened";
  }
  if (inApp && isFile) return "in-app";
  shell.showItemInFolder(absolute);
  return "revealed";
}

/**
 * openAbsolutePath for a path as tools and assistant text write it: relative to `cwd`,
 * and with a `:line` suffix, which is discarded (shell.openPath has no line numbers).
 *
 * If the file doesn't exist on disk we fall through to revealing the
 * containing directory in Finder, which is what people usually want
 * when a generated file moved or was renamed.
 */
export async function openPath(
  targetPath: string,
  cwd?: string,
  options: OpenPathOptions = {},
): Promise<OpenPathResult> {
  const absolute = resolveTargetPath(targetPath, cwd);
  // A chat link names one confirmed file. If it disappeared after the
  // renderer check, never reveal its parent or open a replacement directory.
  if (!options.requireFile) {
    try {
      await fs.access(absolute);
    } catch {
      // Best-effort: show the parent directory so the user can find it.
      shell.showItemInFolder(path.dirname(absolute));
      return "revealed";
    }
  }
  return openAbsolutePath(absolute, options);
}

/**
 * Open a file in an external editor (Cursor / VS Code by default, overridable
 * via `CODE_SHELL_EDITOR`). Honors a trailing `:line[:col]` suffix via the
 * editor's `--goto` flag. Tries each candidate in priority order and returns
 * the command that launched; throws if none are on PATH so the renderer can
 * fall back to the OS "open".
 */
export async function openInEditor(targetPath: string, cwd?: string): Promise<string> {
  const { path: rel, line, col } = splitTarget(targetPath);
  const absolute = path.isAbsolute(rel) ? rel : path.resolve(cwd ?? process.cwd(), rel);
  const candidates = editorCandidates(process.env.CODE_SHELL_EDITOR);
  let lastErr: unknown = null;
  for (const candidate of candidates) {
    const { command, args } = buildEditorInvocation(candidate, absolute, line, col);
    try {
      // detached so closing the app doesn't take the editor down; the editor
      // CLIs return immediately anyway.
      await execFileAsync(command, args);
      return command;
    } catch (e) {
      lastErr = e;
    }
  }
  throw new Error(
    `no editor found (tried ${candidates.join(", ")})` +
      (lastErr ? `: ${String(lastErr instanceof Error ? lastErr.message : lastErr)}` : ""),
  );
}
