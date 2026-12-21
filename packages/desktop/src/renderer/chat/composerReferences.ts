import type { FileSearchHit, InputAttachmentMeta } from "../../preload/types";
import type { ImageAttachment } from "./attachments";

/** Composer helpers: slash-command detection and file references for a run. */
export function detectSlashCommand(value: string, caret: number): { query: string } | null {
  if (!value.startsWith("/")) return null;
  const beforeCaret = value.slice(0, caret);
  if (!beforeCaret.startsWith("/") || /\s/.test(beforeCaret)) return null;
  const firstWhitespace = value.search(/\s/);
  if (firstWhitespace !== -1 && caret > firstWhitespace) return null;
  return { query: beforeCaret.slice(1).toLowerCase() };
}

export function toRunAttachments(images: ImageAttachment[]): InputAttachmentMeta[] {
  return images
    .filter((img) => !!img.path && !!img.absPath)
    .map((img) => ({
      id: img.id,
      sessionId: img.sessionId ?? "",
      kind: "image" as const,
      origin: img.origin ?? "paste",
      path: img.path!,
      absPath: img.absPath!,
      relPath: img.relPath,
      mime: img.mime,
      size: img.size,
      sha256: img.sha256 ?? "",
      originalName: img.name,
      createdAt: img.createdAt ?? Date.now(),
      sourcePath: img.sourcePath,
      vision: { include: true },
    }));
}

export function referenceFromFileHit(
  hit: FileSearchHit,
  cwd: string | null | undefined,
  sessionId: string | null | undefined,
): InputAttachmentMeta | null {
  if (!cwd) return null;
  const absPath = joinCwdPath(cwd, hit.path);
  return {
    id: `ref_${hit.kind}_${hashKey(hit.path)}_${Date.now().toString(36)}`,
    sessionId: sessionId || "mention",
    kind: hit.kind === "dir" ? "directory" : "file",
    origin: "mention",
    path: hit.path,
    absPath,
    relPath: hit.path,
    mime: hit.mime,
    size: hit.size ?? 0,
    sha256: "",
    originalName: hit.name,
    createdAt: Date.now(),
  };
}

export function referenceFromAbsPath(
  absPath: string,
  cwd: string | null | undefined,
  sessionId: string | null | undefined,
  origin: InputAttachmentMeta["origin"] = "file-panel",
): InputAttachmentMeta | null {
  if (!cwd || !sessionId) return null;
  const relPath = relativeBrowserPath(cwd, absPath);
  // Keep an outside-workspace selection as a literal path only. A structured
  // attachment would make the engine reject the turn before the agent can ask
  // for normal filesystem permission to inspect the selected path.
  if (!relPath) return null;
  return {
    id: `ref_file_${hashKey(absPath)}_${Date.now().toString(36)}`,
    sessionId,
    kind: "file",
    origin,
    path: relPath,
    absPath,
    relPath,
    size: 0,
    sha256: "",
    originalName: absPath.split(/[\\/]/).pop() || absPath,
    createdAt: Date.now(),
  };
}

function joinCwdPath(cwd: string, relPath: string): string {
  if (/^(?:[A-Za-z]:[\\/]|\/)/.test(relPath)) return relPath;
  return `${cwd.replace(/[\\/]+$/, "")}/${relPath.replace(/^\/+/, "")}`;
}

function relativeBrowserPath(cwd: string, absPath: string): string | null {
  const base = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
  const target = absPath.replace(/\\/g, "/");
  if (!target.startsWith(`${base}/`)) return null;
  return target.slice(base.length + 1);
}

function hashKey(value: string): string {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

export function appendReference(
  refs: InputAttachmentMeta[],
  ref: InputAttachmentMeta | null,
): InputAttachmentMeta[] {
  if (!ref) return refs;
  if (refs.some((item) => item.kind === ref.kind && item.path === ref.path)) return refs;
  return [...refs, ref];
}
