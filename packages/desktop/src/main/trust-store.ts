import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as syncFs from "node:fs";
import { constants, readFileSync, realpathSync } from "node:fs";
import * as path from "node:path";
import { codeShellHome } from "@cjhyy/code-shell-core";
import {
  acquireFileLock,
  DamagedFileError,
  keepDamagedFile,
  readBoundedJsonFile,
} from "@cjhyy/code-shell-core/internal";

export type TrustLevel = "trusted" | "untrusted";

interface TrustMap {
  [path: string]: TrustLevel;
}

interface TrustRegistry {
  map: TrustMap;
  /** Entries this version cannot read. Nothing is trusted by them, and writes keep them. */
  carried: [path: string, level: unknown][];
}

const MAX_TRUST_ENTRIES = 20_000;
const MAX_PATH_LENGTH = 32_768;
const MAX_TRUST_FILE_BYTES = 4 * 1024 * 1024;
/** Another process may replace the registry while it is read. */
const READ_ATTEMPTS = 3;

function defaultFile(): string {
  return path.join(codeShellHome(), "desktop", "trust.json");
}

let file = defaultFile();
let cache: TrustMap = {};
let cacheGeneration = 0;
/** Whether `cache` is empty only because the registry could not be used when it was last read. */
let unread = false;
// Separate from the synchronous IPC projection, which can contain pending
// decisions. Only a validated read of a durable file may populate this cache.
let snapshot: { revision: string; registry: TrustRegistry; denials: string[] } | undefined;
const revoking = new Map<string, number>();
let mutationQueue: Promise<void> = Promise.resolve();

/** Test-only isolation hook. */
export function __setTrustFileForTest(next: string | null): void {
  file = next ?? defaultFile();
  snapshot = undefined;
  cacheGeneration++;
  revoking.clear();
  cache = {};
  unread = false;
  mutationQueue = Promise.resolve();
}

function validTrustPath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_PATH_LENGTH &&
    !value.includes("\0") &&
    path.isAbsolute(value)
  );
}

function canonicalTrustPath(projectPath: string): string {
  try {
    return path.resolve(realpathSync(projectPath));
  } catch {
    return path.resolve(projectPath);
  }
}

/** Undefined when the content is not a set of trust decisions at all. */
function parseRegistry(raw: string): (TrustRegistry & { aliased: boolean }) | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const map: TrustMap = {};
  const carried: TrustRegistry["carried"] = [];
  let aliased = false;
  const entries = Object.entries(value);
  if (entries.length > MAX_TRUST_ENTRIES) throw new Error("trust registry is too large");
  for (const [projectPath, level] of entries) {
    if (!validTrustPath(projectPath) || (level !== "trusted" && level !== "untrusted")) {
      carried.push([projectPath, level]);
      continue;
    }
    const canonical = canonicalTrustPath(projectPath);
    aliased ||= canonical !== projectPath;
    // Conflicting legacy aliases fail closed: an explicit untrusted record wins.
    map[canonical] = map[canonical] === "untrusted" ? "untrusted" : level;
  }
  return { map, carried, aliased };
}

function revision(info: syncFs.BigIntStats): string {
  if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_TRUST_FILE_BYTES)
    throw new Error("trust registry must be a bounded regular file");
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
}

function reuse(rev: string): TrustRegistry | undefined {
  if (snapshot?.revision !== rev) return undefined;
  // Lookups always canonicalize the requested path. An explicit denial can
  // also become an alias for another project's path without a registry write.
  if (snapshot.denials.some((key) => canonicalTrustPath(key) !== key)) return undefined;
  return snapshot.registry;
}

/** Publish what was just read. Undefined when it is not a set of trust decisions at all. */
function accept(raw: string, rev: string): TrustRegistry | undefined {
  const registry = parseRegistry(raw);
  cache = registry?.map ?? {};
  unread = !registry;
  // Legacy aliases can be retargeted without changing trust.json. Do not
  // cache their resolved grants or conflicts across independent checks.
  snapshot =
    registry && !registry.aliased
      ? {
          revision: rev,
          registry,
          denials: Object.keys(cache).filter((key) => cache[key] === "untrusted"),
        }
      : undefined;
  return registry;
}

const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

/** A failed read says nothing about any project: trust none, and do not remember it. */
function forget(error: unknown): void {
  snapshot = undefined;
  cache = {};
  unread = !isMissing(error);
}

/**
 * Every read checks the current registry revision, and unchanged bytes are not read again.
 * Only a missing registry is empty. Any other failure throws, and clears trust.
 */
async function load(target = file): Promise<TrustMap> {
  for (let attempt = 1; ; attempt++) {
    const generation = cacheGeneration;
    let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
    try {
      const rev = revision(await fs.lstat(target, { bigint: true }));
      const hit = generation === cacheGeneration ? reuse(rev) : undefined;
      if (hit) return (cache = hit.map);
      handle = await fs.open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      const opened = revision(await handle.stat({ bigint: true }));
      const raw = await handle.readFile("utf8");
      const settled = revision(await fs.lstat(target, { bigint: true }));
      // A registry replaced meanwhile, or a decision made meanwhile, is read again.
      if (opened === rev && settled === rev && generation === cacheGeneration)
        return accept(raw, rev)?.map ?? {};
      if (attempt === READ_ATTEMPTS) throw new Error("trust registry keeps changing");
    } catch (error) {
      if (generation === cacheGeneration) forget(error);
      if (!isMissing(error)) throw error;
      return {};
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }
}

/** The same read for callers that cannot wait. A change starts from the bytes, not the cache. */
function loadSync(target: string, forMutation: boolean): TrustRegistry {
  for (let attempt = 1; ; attempt++) {
    try {
      const rev = revision(syncFs.lstatSync(target, { bigint: true }));
      const hit = forMutation ? undefined : reuse(rev);
      if (hit) {
        cache = hit.map;
        return hit;
      }
      const raw = readBoundedJsonFile(target, MAX_TRUST_FILE_BYTES);
      if (raw !== undefined && revision(syncFs.lstatSync(target, { bigint: true })) === rev) {
        const registry = accept(raw, rev);
        if (!registry && forMutation)
          throw keepDamagedFile(target, "it does not contain trust decisions");
        return registry ?? { map: {}, carried: [] };
      }
      if (attempt === READ_ATTEMPTS) throw new Error("trust registry keeps changing");
    } catch (error) {
      forget(error);
      if (!isMissing(error)) throw error;
      return { map: {}, carried: [] };
    }
  }
}

function assertSafeTrustParent(target: string): void {
  const parent = path.dirname(target);
  syncFs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const parentInfo = syncFs.lstatSync(parent);
  if (parentInfo.isSymbolicLink() || !parentInfo.isDirectory()) {
    throw new Error("trust registry directory must be a real directory");
  }
}

function save(target: string, { map, carried }: TrustRegistry): void {
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try {
    assertSafeTrustParent(target);
    try {
      const targetInfo = syncFs.lstatSync(target);
      if (targetInfo.isSymbolicLink() || !targetInfo.isFile()) {
        throw new Error("trust registry target must be a regular file");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const entries = Object.fromEntries([...Object.entries(map), ...carried]);
    const serialized = `${JSON.stringify(entries, null, 2)}\n`;
    if (Buffer.byteLength(serialized, "utf8") > MAX_TRUST_FILE_BYTES) {
      throw new Error("trust registry is too large");
    }
    syncFs.writeFileSync(temporary, serialized, {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });
    syncFs.renameSync(temporary, target);
  } finally {
    try {
      syncFs.rmSync(temporary, { force: true });
    } catch {
      /* Preserve the original write error. */
    }
  }
}

function serializeMutation(mutation: (target: string) => void): Promise<void> {
  const target = file;
  const result = mutationQueue.then(() => mutation(target));
  mutationQueue = result.catch(() => undefined);
  return result;
}

function decisionIn(map: TrustMap, projectPath: string): TrustLevel | "unknown" {
  if (!validTrustPath(projectPath)) return "unknown";
  const key = canonicalTrustPath(projectPath);
  return revoking.has(key) ? "untrusted" : (map[key] ?? "unknown");
}

/** For gates, which stay closed for every project while the registry cannot be read. */
export async function readProjectTrustSnapshot() {
  await mutationQueue.catch(() => undefined);
  const map = await load().catch((): TrustMap => ({}));
  return (projectPath: string) => decisionIn(map, projectPath);
}

/** "unknown" means nobody decided. A registry that cannot be read cannot tell, so that throws. */
export async function getTrust(projectPath: string): Promise<TrustLevel | "unknown"> {
  if (!validTrustPath(projectPath)) return "unknown";
  await mutationQueue.catch(() => undefined);
  return decisionIn(await load(), projectPath);
}

export function setTrust(
  projectPath: string,
  level: TrustLevel,
  commit?: () => void,
): Promise<void> {
  if (!validTrustPath(projectPath)) throw new Error("invalid trust path");
  if (level !== "trusted" && level !== "untrusted") throw new Error("invalid trust level");
  const canonical = canonicalTrustPath(projectPath);
  return serializeMutation((target) => {
    assertSafeTrustParent(target);
    const release = acquireFileLock(target);
    try {
      // Re-read while holding the cross-process lock. Atomic rename alone does
      // not stop two desktop instances from both writing a stale snapshot.
      // Do not yield: catalog/project writes take the same directory lock
      // synchronously and would otherwise block our release until it is stale.
      commit?.();
      let saved: TrustRegistry;
      try {
        saved = loadSync(target, true);
      } catch (error) {
        // Without its decisions every project is asked about again, which only tightens
        // access. That may replace a damaged registry, once its bytes are kept.
        if (!(error instanceof DamagedFileError) || !error.copy) throw error;
        saved = { map: {}, carried: [] };
      }
      const map = { ...saved.map };
      const carried = saved.carried.filter(
        ([entry]) => !validTrustPath(entry) || canonicalTrustPath(entry) !== canonical,
      );
      if (!(canonical in map) && Object.keys(map).length + carried.length >= MAX_TRUST_ENTRIES) {
        throw new Error("trust registry is full");
      }
      map[canonical] = level;
      // Only publish trusted state to the sync path after durable persistence.
      save(target, { map, carried });
      snapshot = undefined;
      unread = false;
      cacheGeneration++;
      cache = map;
    } finally {
      release();
    }
  });
}

/** A detached worker has no Main-process trust cache. Read the latest durable decision. */
export function getPersistedTrustSync(projectPath: string): TrustLevel | "unknown" {
  if (!validTrustPath(projectPath)) return "unknown";
  const key = canonicalTrustPath(projectPath);
  if (revoking.has(key)) return "untrusted";
  try {
    return loadSync(file, false).map[key] ?? "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * Synchronous, fail-closed lookup used by the agent bridge's ordered IPC path. A failed read
 * closes every gate, and they open again as soon as the registry can be read.
 */
export function getTrustCachedSync(projectPath: string): TrustLevel | "unknown" {
  return unread ? getPersistedTrustSync(projectPath) : decisionIn(cache, projectPath);
}

/**
 * `getTrustCachedSync` for a caller that also stops running work, which a registry it cannot
 * read must not do: throws then. Reading it again refills a cache that a failed read emptied.
 */
export function readTrustSync(projectPath: string): TrustLevel | "unknown" {
  const cached = getTrustCachedSync(projectPath);
  if (cached !== "unknown" || !validTrustPath(projectPath)) return cached;
  return loadForMutation(file).map[canonicalTrustPath(projectPath)] ?? "unknown";
}

/** While an untrust intent is unresolved every synchronous Native gate fails closed. */
export function holdProjectTrust(projectPath: string, level: TrustLevel) {
  const key = canonicalTrustPath(projectPath);
  if (level === "untrusted") revoking.set(key, (revoking.get(key) ?? 0) + 1);
  return (confirmed: TrustLevel | "unknown") => {
    cacheGeneration++;
    snapshot = undefined;
    cache = { ...cache };
    if (confirmed === "unknown") delete cache[key];
    else cache[key] = confirmed;
    if (level !== "untrusted") return;
    const count = (revoking.get(key) ?? 1) - 1;
    if (count === 0) revoking.delete(key);
    else revoking.set(key, count);
  };
}

/** Prime the cache from disk before accepting renderer run requests. */
export async function warmTrustCache(): Promise<void> {
  await mutationQueue.catch(() => undefined);
  await load().catch(() => undefined);
}

/**
 * Summary of dangerous config a project would apply if trusted. This reads raw
 * project files deliberately so malformed configuration is still surfaced.
 */
export interface ProjectTrustRisks {
  permissionRules: number;
  envKeys: string[];
  hooks: number;
  mcpServers: string[];
  setupScripts: boolean;
}

function readJsonObject(target: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(target, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function summarizeProjectTrustRisks(cwd: string): ProjectTrustRisks {
  const dir = path.join(cwd, ".code-shell");
  const merged: Record<string, unknown> = {
    ...readJsonObject(path.join(dir, "settings.json")),
    ...readJsonObject(path.join(dir, "settings.local.json")),
  };
  const perms = merged.permissions as { rules?: unknown[] } | undefined;
  const env = merged.env as Record<string, unknown> | undefined;
  const hooks = merged.hooks as unknown[] | undefined;
  const mcp = merged.mcpServers as Record<string, unknown> | undefined;
  const localEnv = merged.localEnvironment as { setupScripts?: unknown } | undefined;
  return {
    permissionRules: Array.isArray(perms?.rules) ? perms.rules.length : 0,
    envKeys: env && typeof env === "object" ? Object.keys(env) : [],
    hooks: Array.isArray(hooks) ? hooks.length : 0,
    mcpServers: mcp && typeof mcp === "object" ? Object.keys(mcp) : [],
    setupScripts: Boolean(localEnv && typeof localEnv === "object" && localEnv.setupScripts),
  };
}
