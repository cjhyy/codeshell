import {
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  readdirSync,
  statSync,
  type BigIntStats,
} from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";

// Modern filenames identify possible threads. Older renamed rollouts must still be checked.
const ROLLOUT_THREAD_ID =
  /-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/iu;
type Meta = { id?: string; cwd?: string };
type Candidate = { path: string; stamp?: string; meta?: Meta };
type Lookup = { directories: Map<string, string>; candidates: Candidate[] };
const lookups = new Map<string, Lookup>();

function stamp(st: BigIntStats): string {
  return [st.dev, st.ino, st.ctimeNs, st.mtimeNs, st.size].join(":");
}

function matches(meta: Meta | undefined, cwd: string, threadId: string): boolean {
  return (
    meta?.id === threadId &&
    typeof meta.cwd === "string" &&
    (meta.cwd === cwd ||
      (isAbsolute(meta.cwd) && isAbsolute(cwd) && resolve(meta.cwd) === resolve(cwd)))
  );
}

function collect(root: string, threadId: string): Lookup {
  const directories = new Map<string, string>();
  const candidates: Candidate[] = [];
  function visit(dir: string) {
    try {
      // Record before enumeration, so a concurrent directory change invalidates this scan.
      directories.set(dir, stamp(statSync(dir, { bigint: true })));
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) visit(path);
        else if (
          entry.isFile() &&
          entry.name.startsWith("rollout-") &&
          entry.name.endsWith(".jsonl")
        ) {
          const hinted = ROLLOUT_THREAD_ID.exec(entry.name)?.[1];
          if (!hinted || hinted === threadId) candidates.push({ path });
        }
      }
    } catch {
      // A disappearing/unreadable subtree must be retried on the next lookup.
      directories.set(dir, "");
    }
  }
  visit(root);
  return { directories, candidates };
}

function current({ directories }: Lookup): boolean {
  try {
    for (const [path, saved] of directories) {
      if (stamp(statSync(path, { bigint: true })) !== saved) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Find the newest matching rollout, including renamed and resumed threads. */
export function findCodexRolloutFile(
  codexHome: string,
  cwd: string,
  threadId: string,
): string | undefined {
  const root = resolve(codexHome, "sessions");
  const key = JSON.stringify([root, threadId]);
  let lookup = lookups.get(key);
  lookups.delete(key);
  if (!lookup || !current(lookup)) lookup = collect(root, threadId);
  // Limit retained state for unusually large collections and long-running hosts.
  if (lookup.directories.size + lookup.candidates.length <= 8192) {
    if (lookups.size >= 32) lookups.delete(lookups.keys().next().value!);
    lookups.set(key, lookup);
  }
  let newest: string | undefined;
  let newestTime: bigint | undefined;
  for (const candidate of lookup.candidates) {
    try {
      const stat = lstatSync(candidate.path, { bigint: true });
      if (!stat.isFile()) continue;
      const signature = stamp(stat);
      if (signature !== candidate.stamp) {
        candidate.meta = readSessionMeta(candidate.path);
        candidate.stamp = signature;
      }
      const modified = stat.mtimeNs;
      if (
        (newestTime === undefined || modified > newestTime) &&
        matches(candidate.meta, cwd, threadId)
      ) {
        newest = candidate.path;
        newestTime = modified;
      }
    } catch {
      candidate.stamp = undefined;
    }
  }
  return newest && !isAbsolute(codexHome)
    ? join(codexHome, "sessions", relative(root, newest))
    : newest;
}

/** Stream the snapshot that existed at open, validating its own first line before yielding data. */
export function* codexRolloutLines(path: string, cwd: string, threadId: string): Generator<string> {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const buffer = Buffer.allocUnsafe(64 * 1024);
    const decoder = new StringDecoder("utf8");
    let fragments: string[] = [];
    let first = true;
    for (let offset = 0; offset < size; ) {
      const n = readSync(fd, buffer, 0, Math.min(buffer.length, size - offset), offset);
      if (!n) break;
      offset += n;
      const chunk = decoder.write(buffer.subarray(0, n));
      let start = 0;
      for (let end = chunk.indexOf("\n"); end !== -1; end = chunk.indexOf("\n", start)) {
        fragments.push(chunk.slice(start, end));
        const line = fragments.join("");
        fragments = [];
        if (first) {
          if (!matches(parseMeta(line), cwd, threadId)) return;
          first = false;
        } else yield line;
        start = end + 1;
      }
      fragments.push(chunk.slice(start));
    }
    fragments.push(decoder.end());
    if (!first && fragments.length) yield fragments.join("");
  } finally {
    closeSync(fd);
  }
}

/** Parse the first-line `session_meta` event → `{ id, cwd }`, reading a bounded prefix. */
function readSessionMeta(
  file: string,
  maxBytes = 1 << 16,
): { id?: string; cwd?: string } | undefined {
  const fd = openSync(file, "r");
  let text: string;
  try {
    const buf = Buffer.alloc(maxBytes);
    const n = readSync(fd, buf, 0, maxBytes, 0);
    text = buf.toString("utf-8", 0, n);
  } finally {
    closeSync(fd);
  }
  const nl = text.indexOf("\n");
  const first = (nl === -1 ? text : text.slice(0, nl)).trim();
  if (!first) return undefined;
  return parseMeta(first);
}

function parseMeta(first: string): { id?: string; cwd?: string } | undefined {
  const d = JSON.parse(first) as { type?: string; payload?: { id?: string; cwd?: string } };
  if (d.type !== "session_meta" || !d.payload) return undefined;
  return { id: d.payload.id, cwd: d.payload.cwd };
}
