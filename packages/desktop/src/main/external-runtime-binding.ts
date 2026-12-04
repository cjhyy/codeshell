import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { sessionsRoot } from "@cjhyy/code-shell-core";
import type { ExternalRuntimeKind } from "@cjhyy/code-shell-capability-coding/external-runtimes";
import { randomUUID } from "node:crypto";

const BINDING_FILE = "external-runtime.json";
const MAX_BINDING_BYTES = 64 * 1024;

export interface ExternalRuntimeBinding {
  version: 1;
  kind: ExternalRuntimeKind;
  model?: string;
  cwd: string;
  runtimeSessionId: string;
  updatedAt: number;
}

function bindingPath(sessionId: string): string {
  if (
    typeof sessionId !== "string" ||
    sessionId.length === 0 ||
    sessionId.length > 128 ||
    sessionId === "." ||
    sessionId === ".." ||
    sessionId.includes("..") ||
    !/^[A-Za-z0-9._-]+$/.test(sessionId)
  ) {
    throw new Error("invalid external session id");
  }
  const root = sessionsRoot();
  const rootInfo = lstatSync(root);
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    throw new Error("invalid sessions root");
  }
  const rootReal = realpathSync(root);
  const sessionDir = join(root, sessionId);
  const sessionInfo = lstatSync(sessionDir);
  if (sessionInfo.isSymbolicLink() || !sessionInfo.isDirectory()) {
    throw new Error("invalid external session directory");
  }
  const sessionReal = realpathSync(sessionDir);
  const rel = relative(rootReal, sessionReal);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error("external session directory escapes sessions root");
  }
  const target = join(sessionDir, BINDING_FILE);
  if (existsSync(target)) {
    const fileInfo = lstatSync(target);
    if (fileInfo.isSymbolicLink() || !fileInfo.isFile()) {
      throw new Error("invalid external runtime binding file");
    }
  }
  return target;
}

function readBindingFile(path: string): string {
  const fd = openSync(path, "r");
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > MAX_BINDING_BYTES) throw new Error("binding is too large");
    const buffer = Buffer.allocUnsafe(MAX_BINDING_BYTES + 1);
    let total = 0;
    while (total < buffer.byteLength) {
      const count = readSync(fd, buffer, total, buffer.byteLength - total, total);
      if (count === 0) break;
      total += count;
    }
    if (total > MAX_BINDING_BYTES) throw new Error("binding is too large");
    return buffer.subarray(0, total).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

function parseBinding(value: unknown): ExternalRuntimeBinding | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (
    raw.version !== 1 ||
    (raw.kind !== "codex" && raw.kind !== "claude-code") ||
    typeof raw.cwd !== "string" ||
    !raw.cwd ||
    raw.cwd.length > 32_768 ||
    raw.cwd.includes("\0") ||
    typeof raw.runtimeSessionId !== "string" ||
    !raw.runtimeSessionId ||
    raw.runtimeSessionId.length > 4_096 ||
    raw.runtimeSessionId.includes("\0") ||
    (raw.model !== undefined &&
      (typeof raw.model !== "string" || raw.model.length > 1_024 || raw.model.includes("\0"))) ||
    typeof raw.updatedAt !== "number" ||
    !Number.isFinite(raw.updatedAt) ||
    raw.updatedAt < 0
  ) {
    return undefined;
  }
  return {
    version: 1,
    kind: raw.kind,
    cwd: raw.cwd,
    runtimeSessionId: raw.runtimeSessionId,
    updatedAt: raw.updatedAt,
    ...(typeof raw.model === "string" ? { model: raw.model } : {}),
  };
}

const MAX_CACHED_BINDINGS = 256;
/** Parsed bindings keyed by sessions root and id, valid while the file keeps its stamp. */
const bindingCache = new Map<
  string,
  { stamp: string; value: ExternalRuntimeBinding | undefined }
>();
function bindingStamp(path: string): string | undefined {
  try {
    const at = lstatSync(path, { bigint: true });
    if (at.isSymbolicLink() || !at.isFile()) return undefined;
    return `${at.dev}:${at.ino}:${at.size}:${at.mtimeNs}:${at.ctimeNs}`;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return "absent";
    return undefined;
  }
}

export function readExternalRuntimeBinding(sessionId: string): ExternalRuntimeBinding | undefined {
  try {
    const path = bindingPath(sessionId);
    const stamp = bindingStamp(path);
    const cached = bindingCache.get(path);
    if (cached && cached.stamp === stamp) return cached.value && { ...cached.value };
    const value =
      stamp === "absent" ? undefined : parseBinding(JSON.parse(readBindingFile(path)) as unknown);
    if (stamp !== undefined) {
      bindingCache.delete(path);
      bindingCache.set(path, { stamp, value });
      if (bindingCache.size > MAX_CACHED_BINDINGS)
        bindingCache.delete(bindingCache.keys().next().value!);
    }
    return value && { ...value };
  } catch {
    return undefined;
  }
}

export function writeExternalRuntimeBinding(
  sessionId: string,
  binding: Omit<ExternalRuntimeBinding, "version" | "updatedAt">,
): void {
  const target = bindingPath(sessionId);
  const validated = parseBinding({ version: 1, ...binding, updatedAt: Date.now() });
  if (!validated) throw new Error("invalid external runtime binding");
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(validated, null, 2), {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });
    renameSync(temporary, target);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function removeExternalRuntimeBinding(sessionId: string, strict = false): void {
  try {
    rmSync(bindingPath(sessionId), { force: true });
  } catch {
    if (strict) throw new Error("Could not clear the external conversation binding");
    // Deletion of the canonical Session still proceeds; this sidecar is best effort.
  }
}
