import {
  closeSync,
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
import { sessionsRoot } from "@cjhyy/code-shell-core/extension/host";
import { isAcpRuntimeSessionId, type ExternalRuntimeKind } from "../index.js";
import { randomUUID } from "node:crypto";
import { dlog } from "./log.js";
import {
  externalRuntimeModelKeyFromProvider,
  isBuiltinRuntimeId,
  parseExternalRuntimeModelKey,
} from "@cjhyy/code-shell-core/browser/session";

const BINDING_FILE = "external-runtime.json";
const CONFIRMATION_FILE = "external-runtime-confirmation.json";
const MAX_BINDING_BYTES = 64 * 1024;

export interface ExternalRuntimeBinding {
  version: 1;
  ownerSessionId?: string;
  kind: ExternalRuntimeKind;
  model?: string;
  runtimeId?: string;
  runtimeRevision?: string;
  cwd: string;
  runtimeSessionId: string;
  /** Digest of the persona this provider thread was instructed with (see profileContinuationBasis). */
  profileBasis?: string;
  /** Last run this provider conversation knows of. Absent in bindings from earlier versions. */
  seenRunId?: string;
  updatedAt: number;
}

function bindingPath(sessionId: string, root = sessionsRoot(), file = BINDING_FILE): string {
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
  const target = join(sessionDir, file);
  const fileInfo = lstatSync(target, { throwIfNoEntry: false });
  if (fileInfo && (fileInfo.isSymbolicLink() || !fileInfo.isFile())) {
    throw new Error("invalid external runtime binding file");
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
  const kind = raw.kind === "claude" ? "claude-code" : raw.kind;
  if (!isBuiltinRuntimeId(kind) && kind !== "acp") {
    dlog("external-runtime", "binding.unknown_runtime", {});
    return undefined;
  }
  if (
    raw.version !== 1 ||
    (raw.ownerSessionId !== undefined && typeof raw.ownerSessionId !== "string") ||
    (kind === "acp" &&
      (typeof raw.runtimeId !== "string" ||
        isBuiltinRuntimeId(raw.runtimeId) ||
        raw.runtimeId === "claude" ||
        raw.runtimeId === "acp" ||
        raw.model !== undefined)) ||
    ((raw.runtimeId !== undefined || raw.runtimeRevision !== undefined) &&
      (typeof raw.runtimeId !== "string" ||
        !/^[a-z][a-z0-9-]{0,62}$/.test(raw.runtimeId) ||
        typeof raw.runtimeRevision !== "string" ||
        !/^[a-f0-9-]{36}$/.test(raw.runtimeRevision))) ||
    typeof raw.cwd !== "string" ||
    !raw.cwd ||
    raw.cwd.length > 32_768 ||
    raw.cwd.includes("\0") ||
    typeof raw.runtimeSessionId !== "string" ||
    (kind === "acp"
      ? !isAcpRuntimeSessionId(raw.runtimeSessionId)
      : !raw.runtimeSessionId ||
        raw.runtimeSessionId.length > 4_096 ||
        raw.runtimeSessionId.includes("\0")) ||
    (raw.model !== undefined &&
      (typeof raw.model !== "string" || raw.model.length > 1_024 || raw.model.includes("\0"))) ||
    (raw.profileBasis !== undefined &&
      (typeof raw.profileBasis !== "string" || !/^[a-f0-9]{64}$/.test(raw.profileBasis))) ||
    typeof raw.updatedAt !== "number" ||
    !Number.isFinite(raw.updatedAt) ||
    raw.updatedAt < 0
  ) {
    return undefined;
  }
  const model =
    typeof raw.model === "string" && !raw.runtimeId
      ? parseExternalRuntimeModelKey(externalRuntimeModelKeyFromProvider(kind, raw.model))?.model
      : raw.model;
  return {
    version: 1,
    ...(typeof raw.ownerSessionId === "string" ? { ownerSessionId: raw.ownerSessionId } : {}),
    kind,
    ...(typeof raw.runtimeId === "string" && typeof raw.runtimeRevision === "string"
      ? { runtimeId: raw.runtimeId, runtimeRevision: raw.runtimeRevision }
      : {}),
    cwd: raw.cwd,
    runtimeSessionId: raw.runtimeSessionId,
    updatedAt: raw.updatedAt,
    ...(typeof model === "string" ? { model } : {}),
    ...(typeof raw.profileBasis === "string" ? { profileBasis: raw.profileBasis } : {}),
    ...(typeof raw.seenRunId === "string" ? { seenRunId: raw.seenRunId } : {}),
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

export function inspectExternalRuntimeBinding(
  sessionId: string,
  root?: string,
): ExternalRuntimeBinding | undefined {
  try {
    const path = bindingPath(sessionId, root);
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

export function readExternalRuntimeBinding(
  sessionId: string,
  root?: string,
): ExternalRuntimeBinding | undefined {
  const binding = inspectExternalRuntimeBinding(sessionId, root);
  if (binding?.ownerSessionId === undefined || binding.ownerSessionId === sessionId) return binding;
}

function writeBindingFile(target: string, value: object): void {
  const content = JSON.stringify(value, null, 2);
  if (Buffer.byteLength(content, "utf8") > MAX_BINDING_BYTES) {
    throw new Error("binding is too large");
  }
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
    renameSync(temporary, target);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function writeExternalRuntimeBinding(
  sessionId: string,
  binding: Omit<ExternalRuntimeBinding, "version" | "updatedAt">,
): void {
  const target = bindingPath(sessionId);
  const validated = parseBinding({ version: 1, ...binding, updatedAt: Date.now() });
  if (
    !validated ||
    (validated.ownerSessionId !== undefined && validated.ownerSessionId !== sessionId)
  ) {
    throw new Error("invalid external runtime binding");
  }
  writeBindingFile(target, validated);
}

export function readExternalRuntimeConfirmation(sessionId: string): unknown {
  try {
    return JSON.parse(readBindingFile(bindingPath(sessionId, undefined, CONFIRMATION_FILE)));
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
    return undefined;
  }
}

export function writeExternalRuntimeConfirmation(sessionId: string, confirmation: object): void {
  writeBindingFile(bindingPath(sessionId, undefined, CONFIRMATION_FILE), confirmation);
}

/** Roll back only the sidecar; failed ACP setup evidence must survive. */
export function removeExternalRuntimeBindingRecord(sessionId: string): void {
  rmSync(bindingPath(sessionId), { force: true });
}

export function removeExternalRuntimeBinding(sessionId: string, strict = false): void {
  try {
    removeExternalRuntimeBindingRecord(sessionId);
    rmSync(bindingPath(sessionId, undefined, CONFIRMATION_FILE), { force: true });
  } catch {
    if (strict) throw new Error("Could not clear the external conversation binding");
    // Deletion of the canonical Session still proceeds; this sidecar is best effort.
  }
}
