import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  appendFile,
  copyFile,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, extname, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { sanitizeImageBytes } from "./image-byte-probe.js";

export type InputAttachmentKind = "image" | "file" | "directory";

export type InputAttachmentOrigin =
  | "paste"
  | "os-drop"
  | "file-panel"
  | "picker"
  | "mention"
  | "generated"
  | "mobile"
  | "im-gateway"
  | "tool";

export interface InputAttachmentMeta {
  id: string;
  sessionId: string;
  kind: InputAttachmentKind;
  origin: InputAttachmentOrigin;
  path: string;
  absPath: string;
  relPath?: string;
  mime?: string;
  size: number;
  sha256: string;
  originalName?: string;
  createdAt: number;
  sourcePath?: string;
  width?: number;
  height?: number;
  vision?: {
    include: boolean;
    mediaPath?: string;
    detail?: "low" | "standard" | "high";
  };
  directory?: {
    treePath?: string;
    truncated?: boolean;
    entryCount?: number;
  };
}

export interface StageImageDataUrlInput {
  cwd: string;
  sessionId: string;
  name?: string;
  mime?: string;
  dataUrl: string;
  origin: InputAttachmentOrigin;
}

export interface StageImageBytesInput {
  cwd: string;
  sessionId: string;
  name?: string;
  mime: string;
  bytes?: Uint8Array;
  sourceFile?: string;
  origin: InputAttachmentOrigin;
}

export interface StageFileBytesInput {
  cwd: string;
  sessionId: string;
  name?: string;
  mime?: string;
  bytes: Uint8Array;
  origin: InputAttachmentOrigin;
}

export interface AttachmentInspectInput {
  cwd: string;
  sessionId?: string;
  /** Host policy for project-wide enumeration. */
  includeSession?: (sessionId: string) => boolean;
}

export interface AttachmentCleanupInput extends AttachmentInspectInput {
  now?: number;
}

interface ManifestRecord {
  event: "staged" | "sent" | "removedFromDraft" | "cleanup";
  id?: string;
  sessionId: string;
  kind?: InputAttachmentKind;
  origin?: InputAttachmentOrigin;
  path?: string;
  absPath?: string;
  relPath?: string;
  mime?: string;
  size?: number;
  sha256?: string;
  originalName?: string;
  createdAt?: number;
  sentAt?: number;
  removedAt?: number;
  cleanedAt?: number;
  status?: "draft" | "sent";
}

const CODE_SHELL_DIR = ".code-shell";
const ATTACHMENTS_DIR = "attachments";
const MANIFEST_FILE = "manifest.jsonl";
/** Keeps the attachments, and this rule itself, out of the project's repository. */
const GITIGNORE_CONTENT = "*\n";
/** Written one level up by earlier versions, where it hid the project's own files as well. */
const OLD_GITIGNORE_CONTENT = "*\n!.gitignore\n";
/** What is left of it: the files of one person, for which core adds this same rule. */
const PRIVATE_FILES_RULE = "/credentials.json\n/settings.local.json\n";
export const DRAFT_ATTACHMENT_TTL_MS = 24 * 60 * 60 * 1000;
export const SENT_ATTACHMENT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_STAGED_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_STAGED_FILE_BYTES = 20 * 1024 * 1024;
/** A copy nobody has written to for this long was left by a process that ended. */
const ABANDONED_COPY_MS = 60 * 60 * 1000;
const ABANDONED_COPY = /^\.[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp$/;
const MAX_ATTACHMENT_NAME_CHARS = 1_024;
const MAX_ATTACHMENT_MIME_CHARS = 256;
const MAX_MANIFEST_LINE_BYTES = 128 * 1024;
const MAX_MANIFEST_SCAN_BYTES = 32 * 1024 * 1024;
const MAX_MANIFEST_RECORDS = 50_000;
const MAX_ATTACHMENT_SESSION_DIRS = 10_000;

const ATTACHMENT_ORIGINS = new Set<InputAttachmentOrigin>([
  "paste",
  "os-drop",
  "file-panel",
  "picker",
  "mention",
  "generated",
  "mobile",
  "im-gateway",
  "tool",
]);

function assertAttachmentLabels(input: {
  name?: string;
  mime?: string;
  origin: InputAttachmentOrigin;
}): void {
  if (
    (input.name !== undefined &&
      (typeof input.name !== "string" ||
        input.name.length > MAX_ATTACHMENT_NAME_CHARS ||
        input.name.includes("\0"))) ||
    (input.mime !== undefined &&
      (typeof input.mime !== "string" ||
        input.mime.length > MAX_ATTACHMENT_MIME_CHARS ||
        input.mime.includes("\0"))) ||
    !ATTACHMENT_ORIGINS.has(input.origin)
  ) {
    throw new Error("invalid attachment metadata");
  }
}

const IMAGE_MIME_EXT: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
};

const ALLOWED_IMAGE_MIMES = new Set(Object.keys(IMAGE_MIME_EXT));

/** Whether image staging accepts this MIME type (after normalization). */
export function isStageableImageMime(mime: string): boolean {
  return ALLOWED_IMAGE_MIMES.has(normalizeMime(mime));
}

export async function stageImageDataUrl(
  input: StageImageDataUrlInput,
  beforeCommit?: () => void,
): Promise<InputAttachmentMeta> {
  const parsed = parseDataUrl(input.dataUrl);
  if (!parsed || !ALLOWED_IMAGE_MIMES.has(parsed.mime)) {
    throw new Error(`unsupported image data URL MIME`);
  }
  if (input.mime && normalizeMime(input.mime) !== parsed.mime) {
    throw new Error(`data URL MIME ${parsed.mime} does not match declared MIME ${input.mime}`);
  }
  return stageImageBuffer(input, parsed.mime, parsed.buffer, { beforeCommit });
}

type PrefixMismatchPolicy = "skip" | "reject";

/**
 * Stage already-transferred bytes without expanding them back through base64.
 * Only the host can opt into rejecting prefix conflicts, independently of upload metadata.
 */
export async function stageImageBytes(
  input: StageImageBytesInput,
  options?: { onPrefixMismatch?: PrefixMismatchPolicy },
): Promise<InputAttachmentMeta> {
  assertAttachmentLabels(input);
  const mime = normalizeMime(input.mime);
  if (!ALLOWED_IMAGE_MIMES.has(mime)) throw new Error(`unsupported image MIME ${input.mime}`);
  if ((input.bytes === undefined) === (input.sourceFile === undefined)) {
    throw new Error("exactly one of bytes or sourceFile is required");
  }
  const buffer =
    input.sourceFile !== undefined
      ? await readAttachmentSpool(input.sourceFile, MAX_STAGED_IMAGE_BYTES)
      : Buffer.from(input.bytes!);
  return stageImageBuffer(input, mime, buffer, options);
}

async function readAttachmentSpool(sourceFile: string, limit: number): Promise<Buffer> {
  if (
    typeof sourceFile !== "string" ||
    !sourceFile ||
    sourceFile.length > 32_768 ||
    sourceFile.includes("\0")
  )
    throw new Error("attachment source path is invalid");
  const handle = await open(sourceFile, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error("attachment source must be a regular file");
    if (info.size > limit) throw new Error(`attachment exceeds size limit (${formatBytes(limit)})`);
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

async function stageImageBuffer(
  input: {
    cwd: string;
    sessionId: string;
    name?: string;
    origin: InputAttachmentOrigin;
  },
  mime: string,
  buffer: Buffer,
  options?: { beforeCommit?: () => void; onPrefixMismatch?: PrefixMismatchPolicy },
): Promise<InputAttachmentMeta> {
  assertAttachmentLabels(input);
  const cwd = await resolveExistingDirectory(input.cwd, "cwd");
  assertSafeSessionId(input.sessionId);
  if (buffer.byteLength > MAX_STAGED_IMAGE_BYTES) {
    throw new Error(`image attachment exceeds size limit (${formatBytes(MAX_STAGED_IMAGE_BYTES)})`);
  }
  const sanitized = sanitizeImageBytes(mime, buffer);
  buffer = sanitized.bytes;
  const image = sanitized.image;

  const attachmentsRoot = await ensureAttachmentsRoot(cwd, options?.beforeCommit);
  const sessionDir = await ensureSessionDir(attachmentsRoot, input.sessionId);
  const ext = IMAGE_MIME_EXT[mime] ?? ".bin";
  const safeBase = safeSlug(input.name, "image");
  const { id, absPath, sha256 } = await stageSessionFile(
    sessionDir,
    buffer,
    safeBase,
    ext,
    options?.onPrefixMismatch,
  );

  const relPath = normalizePath(relative(cwd, absPath));
  const createdAt = Date.now();
  const meta: InputAttachmentMeta = {
    id,
    sessionId: input.sessionId,
    kind: "image",
    origin: input.origin,
    path: relPath,
    absPath,
    relPath,
    mime,
    size: buffer.byteLength,
    sha256,
    ...(input.name ? { originalName: input.name } : {}),
    createdAt,
    width: image.width,
    height: image.height,
    vision: { include: true },
  };
  await appendManifest(sessionDir, { event: "staged", status: "draft", ...meta });
  return meta;
}

/**
 * Stage a file the host upload service already received and verified. It is
 * copied in small pieces and never held in memory, so the upload service's own
 * limit applies here instead of `MAX_STAGED_FILE_BYTES`.
 */
export async function stageFileFromSpool(
  input: Omit<StageFileBytesInput, "bytes">,
  source: VerifiedSpool,
): Promise<InputAttachmentMeta> {
  return stageFile(input, source);
}

/** Stage an untrusted non-image file inside the canonical attachment root. */
export async function stageFileBytes(input: StageFileBytesInput): Promise<InputAttachmentMeta> {
  const buffer = Buffer.from(input.bytes);
  if (buffer.byteLength > MAX_STAGED_FILE_BYTES) {
    throw new Error(`file attachment exceeds size limit (${formatBytes(MAX_STAGED_FILE_BYTES)})`);
  }
  return stageFile(input, buffer);
}

async function stageFile(
  input: Omit<StageFileBytesInput, "bytes">,
  content: Buffer | VerifiedSpool,
): Promise<InputAttachmentMeta> {
  assertAttachmentLabels(input);
  const cwd = await resolveExistingDirectory(input.cwd, "cwd");
  assertSafeSessionId(input.sessionId);

  const attachmentsRoot = await ensureAttachmentsRoot(cwd);
  const sessionDir = await ensureSessionDir(attachmentsRoot, input.sessionId);
  const safeBase = safeSlug(input.name, "file");
  const rawExt = extname(basename(input.name ?? ""));
  const originalExt = /^\.[A-Za-z0-9]{1,15}$/.test(rawExt) ? rawExt : "";
  const { id, absPath, sha256 } = await stageSessionFile(
    sessionDir,
    content,
    safeBase,
    originalExt,
  );

  const relPath = normalizePath(relative(cwd, absPath));
  const createdAt = Date.now();
  const meta: InputAttachmentMeta = {
    id,
    sessionId: input.sessionId,
    kind: "file",
    origin: input.origin,
    path: relPath,
    absPath,
    relPath,
    mime: normalizeMime(input.mime) || "application/octet-stream",
    size: Buffer.isBuffer(content) ? content.byteLength : content.size,
    sha256,
    ...(input.name ? { originalName: basename(input.name) } : {}),
    createdAt,
  };
  await appendManifest(sessionDir, { event: "staged", status: "draft", ...meta });
  return meta;
}

/** The authorized Session chooses the directory. Queue payloads supply only IDs. */
export async function retainQueuedAttachments(
  cwd: string,
  sessionId: string,
  attachments: readonly unknown[],
  assertCurrent: () => void,
): Promise<void> {
  const ids = new Set<string>();
  for (const file of attachments) {
    if (
      file &&
      typeof file === "object" &&
      "sessionId" in file &&
      file.sessionId === sessionId &&
      "id" in file &&
      typeof file.id === "string"
    )
      ids.add(file.id);
  }
  if (!ids.size) return;
  assertSafeSessionId(sessionId);
  const root = await resolveAttachmentsRoot(await resolveExistingDirectory(cwd, "cwd"));
  if (!root) return;
  const dir = await safeJoin(root, sessionId, root);
  const staged = latestAttachmentState(await readManifest(dir));
  const files: InputAttachmentMeta[] = [];
  for (const id of ids) {
    const entry = staged.get(id);
    const meta = entry && recordToMeta(entry);
    if (meta && meta.sessionId === sessionId && (await pathExistsInside(meta.absPath, dir)))
      files.push(meta);
  }
  await markAttachmentsSent(cwd, sessionId, files, assertCurrent);
}

export async function markAttachmentsSent(
  cwd: string,
  sessionId: string,
  attachments: InputAttachmentMeta[],
  beforeCommit?: () => void,
): Promise<void> {
  if (attachments.length === 0) return;
  const resolvedCwd = await resolveExistingDirectory(cwd, "cwd");
  assertSafeSessionId(sessionId);
  const sessionDir = await ensureSessionDir(
    await ensureAttachmentsRoot(resolvedCwd, beforeCommit),
    sessionId,
  );
  const sentAt = Date.now();
  for (const attachment of attachments) {
    if (attachment.sessionId !== sessionId) continue;
    await appendManifest(sessionDir, {
      event: "sent",
      id: attachment.id,
      sessionId,
      kind: attachment.kind,
      origin: attachment.origin,
      path: attachment.path,
      absPath: attachment.absPath,
      relPath: attachment.relPath,
      mime: attachment.mime,
      size: attachment.size,
      sha256: attachment.sha256,
      originalName: attachment.originalName,
      sentAt,
      status: "sent",
    });
  }
}

export async function listRecentAttachments(
  // An exact match from an authorized chat row narrows the manifest before
  // the recent-list limit, and avoids stat'ing unrelated attachments.
  input: AttachmentInspectInput & { matchFile?: string },
): Promise<InputAttachmentMeta[]> {
  const cwd = await resolveExistingDirectory(input.cwd, "cwd");
  const root = await resolveAttachmentsRoot(cwd);
  if (!root) return [];
  const sessionIds = input.sessionId
    ? [input.sessionId]
    : await listSafeSessionDirs(root, input.includeSession);
  const staged = new Map<string, InputAttachmentMeta>();
  const sent = new Set<string>();
  for (const sessionId of sessionIds) {
    assertSafeSessionId(sessionId);
    const sessionDir = await safeJoin(root, sessionId, root).catch(() => null);
    if (!sessionDir) continue;
    const records = await readManifest(sessionDir);
    for (const record of records) {
      if (record.event === "staged") {
        if (input.matchFile !== undefined && record.absPath !== input.matchFile) continue;
        const meta = recordToMeta(record);
        if (meta && (await pathExistsInside(meta.absPath, sessionDir))) {
          staged.set(meta.id, meta);
        }
      } else if (record.event === "sent" && record.id) {
        sent.add(record.id);
      } else if ((record.event === "removedFromDraft" || record.event === "cleanup") && record.id) {
        staged.delete(record.id);
      }
    }
  }
  return [...staged.values()]
    .filter((meta) => sent.has(meta.id) || meta.kind !== "image")
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 50);
}

export async function cleanupAttachments(
  input: AttachmentCleanupInput,
  beforeCommit?: () => void,
): Promise<{
  removed: string[];
  sessionsRemoved: string[];
}> {
  const cwd = await resolveExistingDirectory(input.cwd, "cwd");
  const root = await resolveAttachmentsRoot(cwd);
  if (!root) return { removed: [], sessionsRemoved: [] };
  const now = input.now ?? Date.now();
  const sessionIds = input.sessionId
    ? [input.sessionId]
    : await listSafeSessionDirs(root, input.includeSession);
  const removed: string[] = [];
  const sessionsRemoved: string[] = [];

  for (const sessionId of sessionIds) {
    assertSafeSessionId(sessionId);
    const sessionDir = await safeJoin(root, sessionId, root).catch(() => null);
    if (!sessionDir) continue;
    const records = await readManifest(sessionDir);
    if (input.sessionId) {
      const files = await manifestFilesInside(records, sessionDir);
      beforeCommit?.();
      for (const file of files) {
        await rm(file, { force: true }).catch(() => undefined);
        removed.push(file);
      }
      await rm(sessionDir, { recursive: true, force: true }).catch(() => undefined);
      sessionsRemoved.push(sessionId);
      continue;
    }

    removed.push(...(await removeAbandonedCopies(sessionDir, now, beforeCommit)));
    const byPath = new Map<string, ManifestRecord[]>();
    for (const state of latestAttachmentState(records).values()) {
      if (!state.absPath) continue;
      const references = byPath.get(state.absPath) ?? [];
      references.push(state);
      byPath.set(state.absPath, references);
    }
    for (const [absPath, references] of byPath) {
      const expired = references.filter((state) => {
        const isSent = typeof state.sentAt === "number";
        const ttl = isSent ? SENT_ATTACHMENT_TTL_MS : DRAFT_ATTACHMENT_TTL_MS;
        const basis = isSent ? state.sentAt! : (state.createdAt ?? 0);
        return !!basis && now - basis >= ttl;
      });
      if (expired.length === 0 || !(await pathExistsInside(absPath, sessionDir))) continue;
      // Staging deduplicates image bytes across IDs at this same canonical path.
      // Retire expired IDs independently; a live or unknown-age reference keeps the file.
      beforeCommit?.();
      if (expired.length === references.length) {
        await rm(absPath, { force: true }).catch(() => undefined);
        removed.push(absPath);
      }
      for (const state of expired) {
        await appendManifest(sessionDir, {
          event: "cleanup",
          id: state.id,
          sessionId,
          absPath: state.absPath,
          relPath: state.relPath,
          path: state.path,
          sha256: state.sha256,
          cleanedAt: now,
        });
      }
    }
  }

  return { removed, sessionsRemoved };
}

/** Partial copies are in no manifest, and one can be as large as the largest upload. */
async function removeAbandonedCopies(
  sessionDir: string,
  now: number,
  beforeCommit?: () => void,
): Promise<string[]> {
  const removed: string[] = [];
  for (const entry of await readdir(sessionDir, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isFile() || !ABANDONED_COPY.test(entry.name)) continue;
    const path = join(sessionDir, entry.name);
    const info = await lstat(path).catch(() => undefined);
    if (!info || now - info.mtimeMs < ABANDONED_COPY_MS) continue;
    beforeCommit?.();
    await rm(path, { force: true }).catch(() => undefined);
    removed.push(path);
  }
  return removed;
}

export async function cleanupSessionAttachments(cwd: string, sessionId: string): Promise<void> {
  await cleanupAttachments({ cwd, sessionId }).catch(() => undefined);
}

function normalizeMime(mime: string | undefined): string {
  return String(mime ?? "")
    .trim()
    .toLowerCase();
}

function parseDataUrl(dataUrl: string): { mime: string; buffer: Buffer } | null {
  if (typeof dataUrl !== "string") return null;
  const match = /^data:([^;,]+);base64,([\s\S]*)$/.exec(dataUrl);
  if (!match) return null;
  const mime = normalizeMime(match[1]);
  const base64 = (match[2] ?? "").replace(/\s+/g, "");
  const decodedSize = byteLengthFromBase64(base64);
  if (decodedSize > MAX_STAGED_IMAGE_BYTES) {
    throw new Error(
      `image attachment exceeds decoded size limit (${formatBytes(MAX_STAGED_IMAGE_BYTES)})`,
    );
  }
  try {
    const buffer = Buffer.from(base64, "base64");
    if (buffer.byteLength > MAX_STAGED_IMAGE_BYTES) {
      throw new Error(
        `image attachment exceeds decoded size limit (${formatBytes(MAX_STAGED_IMAGE_BYTES)})`,
      );
    }
    return { mime, buffer };
  } catch (error) {
    if (String((error as Error).message).includes("decoded size limit")) throw error;
    return null;
  }
}

function byteLengthFromBase64(base64: string): number {
  if (!base64) return 0;
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((base64.length * 3) / 4) - padding);
}

function formatBytes(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(0)} MB`;
}

async function resolveExistingDirectory(path: string, label: string): Promise<string> {
  if (typeof path !== "string" || path.length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  const resolved = resolve(path);
  const info = await stat(resolved);
  if (!info.isDirectory()) throw new Error(`${label} must be a directory`);
  return realpath(resolved);
}

export function assertSafeSessionId(sessionId: unknown): asserts sessionId is string {
  if (typeof sessionId !== "string" || sessionId.length === 0) {
    throw new Error(`invalid session id: must be a non-empty string`);
  }
  if (sessionId.includes("/") || sessionId.includes("\\")) {
    throw new Error(`invalid session id: contains path separator`);
  }
  if (sessionId === "." || sessionId === ".." || sessionId.includes("..")) {
    throw new Error(`invalid session id: contains parent-dir token`);
  }
  if (!/^[A-Za-z0-9_.-]+$/.test(sessionId)) {
    throw new Error(`invalid session id: unexpected characters`);
  }
  if (sessionId.length > 128) {
    throw new Error(`invalid session id: too long`);
  }
}

async function ensureAttachmentsRoot(cwd: string, beforeCommit?: () => void): Promise<string> {
  const codeShellDir = await safeJoin(cwd, CODE_SHELL_DIR, cwd);
  await rejectSymlinkIfExists(codeShellDir, "CodeShell state directory");
  beforeCommit?.();
  await mkdir(codeShellDir, { recursive: true });
  const codeShellReal = await realDirectoryInside(codeShellDir, cwd, {
    label: "CodeShell state directory",
    allowSame: false,
  });
  const attachmentsRoot = await safeJoin(codeShellReal, ATTACHMENTS_DIR, codeShellReal);
  await rejectSymlinkIfExists(attachmentsRoot, "attachments root");
  await mkdir(attachmentsRoot, { recursive: true });
  const attachmentsReal = await realDirectoryInside(attachmentsRoot, codeShellReal, {
    label: "attachments root",
    allowSame: false,
  });
  try {
    await writeFile(join(attachmentsReal, ".gitignore"), GITIGNORE_CONTENT, { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  await narrowOldGitignore(codeShellReal);
  return attachmentsReal;
}

/** Only an untouched copy that was never added to the repository, and only if git can tell. */
async function narrowOldGitignore(codeShellDir: string): Promise<void> {
  const path = join(codeShellDir, ".gitignore");
  try {
    const original = await lstat(path, { bigint: true });
    if (!original.isFile() || original.nlink !== 1n) return;
    if ((await readFile(path, "utf-8")) !== OLD_GITIGNORE_CONTENT) return;
    // An argument, not the cwd, which is where Windows looks for a program first.
    const args = ["-c", "core.fsmonitor=false", "-C", codeShellDir, "ls-files", "--", ".gitignore"];
    const { stdout } = await promisify(execFile)("git", args, {
      timeout: 10_000,
      windowsHide: true,
    });
    if (stdout) return;
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, PRIVATE_FILES_RULE, { flag: "wx" });
      // Running Git and writing the replacement can take long enough for a
      // user to edit or replace this file. Only narrow the one we inspected.
      const current = await lstat(path, { bigint: true });
      if (
        !current.isFile() ||
        current.dev !== original.dev ||
        current.ino !== original.ino ||
        current.ctimeNs !== original.ctimeNs ||
        current.mtimeNs !== original.mtimeNs ||
        current.nlink !== 1n ||
        current.size !== original.size ||
        (await readFile(path, "utf-8")) !== OLD_GITIGNORE_CONTENT
      )
        return;
      await rename(temporary, path);
    } finally {
      await rm(temporary, { force: true });
    }
  } catch {
    // None there, no git, or no repository: nothing to narrow.
  }
}

async function resolveAttachmentsRoot(cwd: string): Promise<string | null> {
  const root = join(cwd, CODE_SHELL_DIR, ATTACHMENTS_DIR);
  try {
    const info = await lstat(root);
    if (info.isSymbolicLink()) throw new Error(`attachments root must not be a symlink`);
    if (!info.isDirectory()) return null;
    return realDirectoryInside(root, join(cwd, CODE_SHELL_DIR), {
      label: "attachments root",
      allowSame: false,
    });
  } catch {
    return null;
  }
}

async function ensureSessionDir(attachmentsRoot: string, sessionId: string): Promise<string> {
  const sessionDir = await safeJoin(attachmentsRoot, sessionId, attachmentsRoot);
  await rejectSymlinkIfExists(sessionDir, "attachment session directory");
  await mkdir(sessionDir, { recursive: true });
  return realDirectoryInside(sessionDir, attachmentsRoot, {
    label: "attachment session directory",
    allowSame: false,
  });
}

async function safeJoin(root: string, child: string, containmentRoot: string): Promise<string> {
  const parent = await realpath(root);
  const normalizedContainment = await realpath(containmentRoot);
  const target = resolve(parent, child);
  assertInside(target, normalizedContainment, {
    label: "attachment path",
    allowSame: false,
  });
  assertInside(target, parent, {
    label: "attachment path",
    allowSame: false,
  });
  try {
    const info = await lstat(target);
    if (info.isSymbolicLink()) throw new Error(`attachment path must not be a symlink`);
    const targetReal = await realpath(target);
    assertInside(targetReal, normalizedContainment, {
      label: "attachment path",
      allowSame: false,
    });
    assertInside(targetReal, parent, {
      label: "attachment path",
      allowSame: false,
    });
    return targetReal;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return target;
    throw error;
  }
}

async function rejectSymlinkIfExists(path: string, label: string): Promise<void> {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink()) throw new Error(`${label} must not be a symlink`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

async function realDirectoryInside(
  path: string,
  containmentRoot: string,
  opts: { label: string; allowSame: boolean },
): Promise<string> {
  const info = await lstat(path);
  if (info.isSymbolicLink()) throw new Error(`${opts.label} must not be a symlink`);
  if (!info.isDirectory()) throw new Error(`${opts.label} must be a directory`);
  const real = await realpath(path);
  const rootReal = await realpath(containmentRoot);
  assertInside(real, rootReal, opts);
  return real;
}

function assertInside(
  target: string,
  containmentRoot: string,
  opts: { label: string; allowSame: boolean },
): void {
  const rel = relative(containmentRoot, target);
  if (
    rel === ".." ||
    rel.startsWith(`..${sep}`) ||
    (!opts.allowSame && resolve(target) === resolve(containmentRoot))
  ) {
    throw new Error(`path escapes attachment root`);
  }
}

async function pathExistsInside(absPath: string, root: string): Promise<boolean> {
  try {
    const info = await lstat(absPath);
    if (info.isSymbolicLink()) return false;
    const fileReal = await realpath(absPath);
    const rootReal = await realpath(root);
    const rel = relative(rootReal, fileReal);
    return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`);
  } catch {
    return false;
  }
}

function safeSlug(name: string | undefined, fallback: string): string {
  const base = basename(String(name ?? fallback));
  const noExt = base.slice(0, base.length - extname(base).length) || fallback;
  const slug = noExt
    .normalize("NFKC")
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/^\.+|\.+$/g, "")
    .replace(/-+/g, "-")
    .slice(0, 80)
    // Half an emoji is stored under another name than the one recorded here.
    .replace(/\p{Cs}/gu, "")
    .replace(/[-. ]+$/g, "");
  return slug || fallback;
}

/** A complete private file whose size and hash its receiver has checked. */
export interface VerifiedSpool {
  path: string;
  size: number;
  sha256: string;
}

/** Hash a file from its start in one pass, optionally copying what was read. */
async function streamSha256(
  from: Awaited<ReturnType<typeof open>>,
  to?: Awaited<ReturnType<typeof open>>,
): Promise<string> {
  const hash = createHash("sha256");
  const chunk = Buffer.allocUnsafe(1024 * 1024);
  for (let position = 0; ; ) {
    const { bytesRead } = await from.read(chunk, 0, chunk.length, position);
    if (!bytesRead) return hash.digest("hex");
    const bytes = chunk.subarray(0, bytesRead);
    hash.update(bytes);
    for (let written = 0; to && written < bytesRead; )
      written += (await to.write(bytes, written, bytesRead - written, position + written))
        .bytesWritten;
    position += bytesRead;
  }
}

/** The bytes that were copied are the verified ones, or the copy fails. */
async function copyVerifiedSpool(
  source: VerifiedSpool,
  target: Awaited<ReturnType<typeof open>>,
): Promise<void> {
  const file = await open(source.path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new Error("attachment source must be a regular file");
    if (info.size !== source.size || (await streamSha256(file, target)) !== source.sha256)
      throw new Error("attachment source changed after its upload");
  } finally {
    await file.close();
  }
}

// An exclusive copy can expose an incomplete file to both scans and competing uploads.
const pendingCopies = new Map<string, Promise<boolean>>();

async function matchesAttachment(path: string, expected: Buffer | VerifiedSpool): Promise<boolean> {
  const pending = pendingCopies.get(path);
  if (pending) await pending;
  const file = await open(
    path,
    fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0),
  );
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new Error("existing attachment must be a regular file");
    if (Buffer.isBuffer(expected)) {
      if (info.size !== expected.length) return false;
      const chunk = Buffer.allocUnsafe(Math.min(expected.length, 64 * 1024));
      let offset = 0;
      while (offset < expected.length) {
        const length = Math.min(chunk.length, expected.length - offset);
        const { bytesRead } = await file.read(chunk, 0, length, offset);
        if (bytesRead === 0) return false;
        const actual = chunk.subarray(0, bytesRead);
        if (!actual.equals(expected.subarray(offset, offset + bytesRead))) return false;
        offset += bytesRead;
      }
    } else if (info.size !== expected.size || (await streamSha256(file)) !== expected.sha256)
      return false;
    const current = await lstat(path);
    return (
      current.isFile() &&
      current.dev === info.dev &&
      current.ino === info.ino &&
      current.size === info.size &&
      current.mtimeMs === info.mtimeMs
    );
  } finally {
    await file.close();
  }
}

async function publishAttachment(tmpPath: string, absPath: string): Promise<boolean> {
  try {
    // Publish complete bytes atomically when the workspace supports hard links.
    await link(tmpPath, absPath);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") return false;
    if (code !== "ENOTSUP" && code !== "EOPNOTSUPP" && code !== "ENOSYS") throw error;
  }

  if (pendingCopies.has(absPath)) return false;
  const copy = copyFile(tmpPath, absPath, fsConstants.COPYFILE_EXCL).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
      return false;
    },
  );
  pendingCopies.set(absPath, copy);
  try {
    return await copy;
  } finally {
    pendingCopies.delete(absPath);
  }
}

async function stageSessionFile(
  sessionDir: string,
  content: Buffer | VerifiedSpool,
  base: string,
  ext: string,
  onPrefixMismatch: PrefixMismatchPolicy = "skip",
) {
  const sha256 = Buffer.isBuffer(content)
    ? createHash("sha256").update(content).digest("hex")
    : content.sha256;
  const sha16 = sha256.slice(0, 16);
  const id = `att_${sha16}_${randomUUID()}`;
  const candidates = (await readdir(sessionDir, { withFileTypes: true })).filter((entry) =>
    entry.name.startsWith(`${sha16}-`),
  );
  // Reject unsafe entries even when a valid copy happens to come first.
  if (candidates.some((entry) => entry.isSymbolicLink() || !entry.isFile())) {
    throw new Error("existing attachment hash entry must be a regular file, not a symlink");
  }

  async function canReuse(absPath: string): Promise<boolean> {
    const matches = await matchesAttachment(absPath, content);
    if (!matches && onPrefixMismatch === "reject") {
      throw new Error("existing attachment does not match staged content");
    }
    return matches;
  }

  const names = new Set(candidates.map((entry) => entry.name).sort());
  let existing: string | undefined;
  for (const name of names) {
    const absPath = await safeJoin(sessionDir, name, sessionDir);
    if (!(await canReuse(absPath))) continue;
    existing ??= absPath;
    // A valid copy must not mask a later conflict during a strict handoff.
    if (onPrefixMismatch === "skip") break;
  }
  if (existing) return { id, absPath: existing, sha256 };

  const tmpPath = await safeJoin(sessionDir, `.${randomUUID()}.tmp`, sessionDir);
  const tmp = await open(tmpPath, "wx");
  try {
    await (
      Buffer.isBuffer(content) ? tmp.writeFile(content) : copyVerifiedSpool(content, tmp)
    ).finally(() => tmp.close());
    for (let index = 0; ; index++) {
      const suffix = index === 0 ? "" : `-${index}`;
      const name = `${sha16}-${base}${suffix}${ext}`;
      if (names.has(name)) continue;
      const absPath = await safeJoin(sessionDir, name, sessionDir);
      const published = await publishAttachment(tmpPath, absPath);
      if (published || (await canReuse(absPath))) {
        return { id, absPath, sha256 };
      }
    }
  } finally {
    await rm(tmpPath, { force: true });
  }
}

async function appendManifest(sessionDir: string, record: ManifestRecord): Promise<void> {
  const manifest = await safeJoin(sessionDir, MANIFEST_FILE, sessionDir);
  const serialized = JSON.stringify(record);
  if (Buffer.byteLength(serialized, "utf8") > MAX_MANIFEST_LINE_BYTES) {
    throw new Error("attachment manifest record exceeds the size limit");
  }
  await appendFile(manifest, `${serialized}\n`, { encoding: "utf-8", mode: 0o600 });
}

async function readManifest(sessionDir: string): Promise<ManifestRecord[]> {
  try {
    const manifest = await safeJoin(sessionDir, MANIFEST_FILE, sessionDir);
    const handle = await open(manifest, "r");
    let raw: string;
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) return [];
      const length = Math.min(stat.size, MAX_MANIFEST_SCAN_BYTES);
      const start = stat.size - length;
      const buffer = Buffer.allocUnsafe(length);
      let total = 0;
      while (total < length) {
        const { bytesRead } = await handle.read(buffer, total, length - total, start + total);
        if (bytesRead === 0) break;
        total += bytesRead;
      }
      let window = buffer.subarray(0, total);
      if (start > 0) {
        const newline = window.indexOf(0x0a);
        if (newline < 0) return [];
        window = window.subarray(newline + 1);
      }
      raw = window.toString("utf8");
    } finally {
      await handle.close();
    }
    return raw
      .split("\n")
      .filter(
        (line) => line.length > 0 && Buffer.byteLength(line, "utf8") <= MAX_MANIFEST_LINE_BYTES,
      )
      .map((line) => {
        try {
          return parseManifestRecord(JSON.parse(line) as unknown);
        } catch {
          return null;
        }
      })
      .filter((record): record is ManifestRecord => !!record)
      .slice(-MAX_MANIFEST_RECORDS);
  } catch {
    return [];
  }
}

function parseManifestRecord(value: unknown): ManifestRecord | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (
    (raw.event !== "staged" &&
      raw.event !== "sent" &&
      raw.event !== "removedFromDraft" &&
      raw.event !== "cleanup") ||
    typeof raw.sessionId !== "string"
  ) {
    return null;
  }
  try {
    assertSafeSessionId(raw.sessionId);
  } catch {
    return null;
  }
  for (const field of [
    "id",
    "path",
    "absPath",
    "relPath",
    "mime",
    "sha256",
    "originalName",
  ] as const) {
    const item = raw[field];
    if (
      item !== undefined &&
      (typeof item !== "string" || item.length > 32_768 || item.includes("\0"))
    ) {
      return null;
    }
  }
  if (
    raw.kind !== undefined &&
    raw.kind !== "image" &&
    raw.kind !== "file" &&
    raw.kind !== "directory"
  ) {
    return null;
  }
  if (raw.origin !== undefined && !ATTACHMENT_ORIGINS.has(raw.origin as InputAttachmentOrigin)) {
    return null;
  }
  for (const field of ["size", "createdAt", "sentAt", "removedAt", "cleanedAt"] as const) {
    const item = raw[field];
    if (item !== undefined && (typeof item !== "number" || !Number.isFinite(item))) return null;
  }
  return raw as unknown as ManifestRecord;
}

async function listSafeSessionDirs(
  root: string,
  include?: (id: string) => boolean,
): Promise<string[]> {
  let entries: import("node:fs").Dirent[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory() && (!include || include(entry.name)))
    .slice(0, MAX_ATTACHMENT_SESSION_DIRS)
    .map((entry) => entry.name)
    .filter((name) => {
      try {
        assertSafeSessionId(name);
        return true;
      } catch {
        return false;
      }
    });
}

function normalizePath(p: string): string {
  return sep === "\\" ? p.replace(/\\/g, "/") : p;
}

function recordToMeta(record: ManifestRecord): InputAttachmentMeta | null {
  if (
    !record.id ||
    !record.sessionId ||
    !record.kind ||
    !record.origin ||
    !record.path ||
    !record.absPath ||
    typeof record.size !== "number" ||
    !record.sha256 ||
    typeof record.createdAt !== "number"
  ) {
    return null;
  }
  return {
    id: record.id,
    sessionId: record.sessionId,
    kind: record.kind,
    origin: record.origin,
    path: record.path,
    absPath: record.absPath,
    relPath: record.relPath,
    mime: record.mime,
    size: record.size,
    sha256: record.sha256,
    originalName: record.originalName,
    createdAt: record.createdAt,
    vision: record.kind === "image" ? { include: true } : undefined,
  };
}

async function manifestFilesInside(records: ManifestRecord[], root: string): Promise<string[]> {
  const files = new Set<string>();
  for (const record of records) {
    if (!record.absPath) continue;
    if (await pathExistsInside(record.absPath, root)) files.add(record.absPath);
  }
  return [...files];
}

function latestAttachmentState(records: ManifestRecord[]): Map<string, ManifestRecord> {
  const latest = new Map<string, ManifestRecord>();
  for (const record of records) {
    if (!record.id) continue;
    if (record.event === "staged") latest.set(record.id, record);
    if (record.event === "sent") {
      const prev = latest.get(record.id) ?? record;
      latest.set(record.id, { ...prev, ...record, status: "sent" });
    }
    if (record.event === "removedFromDraft" || record.event === "cleanup") latest.delete(record.id);
  }
  return latest;
}
