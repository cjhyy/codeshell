import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  opendirSync,
  readSync,
  realpathSync,
  type Stats,
} from "node:fs";
import { join } from "node:path";
import type { ExternalSessionReaders, ExternalSessionScope } from "./mimi-external-readers.js";
import {
  codexLineEvents,
  includeCodexSession,
  MIMI_EXTERNAL_TAIL_BYTES,
} from "./mimi-recent-sessions.js";

const META_BYTES = 64 * 1024;
const META_PROBE_BYTES = META_BYTES + 2; // Look ahead for LF or CRLF without increasing the body limit.
const MAX_SCAN_ENTRIES = 16_384;
const MAX_DIRECTORY_DEPTH = 32;
const MAX_ROLLOUTS = 6;
const OPEN_HISTORY = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

interface RolloutIdentity {
  sessionId: string;
  cwd: string;
  originator?: string;
}

interface Rollout extends RolloutIdentity {
  file: string;
  stat: Stats;
}

function readBytes(fd: number, start: number, length: number): Buffer {
  const bytes = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const count = readSync(fd, bytes, offset, length - offset, start + offset);
    if (!count) throw Error("Codex history changed while reading");
    offset += count;
  }
  return bytes;
}

function identity(prefix: Buffer, fileBytes: number): RolloutIdentity | null {
  const head = prefix.subarray(0, META_PROBE_BYTES);
  const newline = head.indexOf(10);
  if (newline < 0 && head.length !== fileBytes) return null;
  const end = newline < 0 ? head.length : newline - Number(head[newline - 1] === 13);
  if (end > META_BYTES) return null;
  try {
    // Match discovery's outer whitespace handling after checking the raw byte limit.
    const record = JSON.parse(head.toString("utf8", 0, end).trim());
    const meta = record?.payload;
    if (
      record?.type !== "session_meta" ||
      typeof meta?.cwd !== "string" ||
      !meta.cwd ||
      typeof meta.id !== "string" ||
      !/^[A-Za-z0-9_.-]{1,256}$/u.test(meta.id) ||
      meta.id === "." ||
      meta.id === ".."
    )
      return null;
    return {
      sessionId: meta.id,
      cwd: meta.cwd,
      originator: typeof meta.originator === "string" ? meta.originator : undefined,
    };
  } catch {
    return null;
  }
}

function openRollout(file: string): number {
  if (realpathSync(file) !== file) throw Error("Codex history path changed");
  return openSync(file, OPEN_HISTORY);
}

function readRolloutIdentity(file: string): Rollout | null {
  const fd = openRollout(file);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return null;
    const prefix = readBytes(fd, 0, Math.min(stat.size, META_PROBE_BYTES));
    if (!sameFile(stat, fstatSync(fd))) throw Error("Codex rollout changed");
    const meta = identity(prefix, stat.size);
    return meta ? { ...meta, file, stat } : null;
  } finally {
    closeSync(fd);
  }
}

function sameFile(before: Stats, after: Stats): boolean {
  return (
    before.dev === after.dev &&
    before.ino === after.ino &&
    before.size === after.size &&
    before.mtimeMs === after.mtimeMs &&
    before.ctimeMs === after.ctimeMs
  );
}

function readEvidence(readers: ExternalSessionReaders, rollout: Rollout, deadline: number) {
  const lineEvents = (line: string) => codexLineEvents(readers, line);
  const fd = openRollout(rollout.file);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || !sameFile(rollout.stat, stat)) throw Error("Codex rollout changed");
    const length = Math.min(stat.size, MIMI_EXTERNAL_TAIL_BYTES);
    const prefix = readBytes(fd, 0, length);
    const meta = identity(prefix, stat.size);
    if (
      meta?.sessionId !== rollout.sessionId ||
      meta.cwd !== rollout.cwd ||
      meta.originator !== rollout.originator
    )
      throw Error("Codex rollout identity changed");
    const suffixStart = Math.max(length, stat.size - MIMI_EXTERNAL_TAIL_BYTES);
    if (performance.now() >= deadline) throw Error("Codex history budget expired");
    const suffix = readBytes(fd, suffixStart, stat.size - suffixStart);
    if (!sameFile(stat, fstatSync(fd))) throw Error("Codex rollout changed");

    if (suffixStart === length) {
      // Contiguous windows can share one record, including multi-byte text at the join.
      const events = Buffer.concat([prefix, suffix])
        .toString("utf8")
        .split("\n")
        .flatMap(lineEvents);
      return { head: events, tail: events, gap: false };
    }
    const head = prefix.toString("utf8").split("\n");
    const tail = suffix.toString("utf8").split("\n");
    head.pop();
    tail.shift();
    return { head: head.flatMap(lineEvents), tail: tail.flatMap(lineEvents), gap: true };
  } finally {
    closeSync(fd);
  }
}

export function readCodexRolloutDirectory(
  readers: ExternalSessionReaders,
  home: string,
  scope: ExternalSessionScope,
  deadline: number,
  include: (identity: RolloutIdentity) => boolean = () => true,
) {
  let incomplete = false;
  let entries = 0;
  const rollouts: Rollout[] = [];
  const scan = (directory: string, depth: number) => {
    if (depth > MAX_DIRECTORY_DEPTH) {
      incomplete = true;
      return;
    }
    const handle = opendirSync(directory);
    try {
      for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
        if (++entries > MAX_SCAN_ENTRIES || performance.now() >= deadline) {
          incomplete = true;
          break;
        }
        const file = join(directory, entry.name);
        try {
          if (entry.isDirectory()) scan(file, depth + 1);
          else if (entry.isFile() && /^rollout-.*\.jsonl$/u.test(entry.name)) {
            const metadata = readRolloutIdentity(file);
            if (
              metadata &&
              includeCodexSession(metadata) &&
              readers.externalSessionCwdEnabled(metadata.cwd, scope) &&
              include(metadata)
            )
              rollouts.push(metadata);
          } else if (entry.isSymbolicLink()) {
            // Traversing aliases cannot prove the census stayed inside the provider's history.
            incomplete = true;
          }
        } catch {
          incomplete = true;
        }
      }
    } finally {
      handle.closeSync();
    }
  };
  try {
    const sessions = join(realpathSync(home), "sessions");
    if (realpathSync(sessions) === sessions) scan(sessions, 0);
    else incomplete = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") incomplete = true;
  }
  rollouts.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs || a.file.localeCompare(b.file));
  const byThread = new Map<string, Rollout[]>();
  for (const rollout of rollouts) {
    const group = byThread.get(rollout.sessionId);
    if (group) group.push(rollout);
    else byThread.set(rollout.sessionId, [rollout]);
  }
  return { byThread, incomplete };
}

export function readCodexThreadEvidence(
  readers: ExternalSessionReaders,
  group: Rollout[],
  incomplete: boolean,
  deadline: number,
) {
  const newest = group[0]!;
  const sameProject = group.filter(({ cwd }) => cwd === newest.cwd);
  const newestTied = group[1]?.stat.mtimeMs === newest.stat.mtimeMs;
  // A tie across projects leaves no defensible choice of the visible representative.
  const projectTied = group.some(
    ({ cwd, stat }) => cwd !== newest.cwd && stat.mtimeMs === newest.stat.mtimeMs,
  );
  const olderOmitted = sameProject.length > MAX_ROLLOUTS;
  const retained = sameProject.slice(0, MAX_ROLLOUTS);
  const tied = retained.map((rollout, index) =>
    [retained[index - 1], retained[index + 1]].some(
      (neighbor) => neighbor?.stat.mtimeMs === rollout.stat.mtimeMs,
    ),
  );
  let truncated = incomplete || olderOmitted || newestTied || tied.some(Boolean);
  const parts = projectTied
    ? []
    : retained.map((rollout) => {
        if (performance.now() < deadline) {
          try {
            const evidence = readEvidence(readers, rollout, deadline);
            truncated ||= evidence.gap;
            return evidence;
          } catch {
            // An unreadable rollout still occupies its original position.
          }
        }
        truncated = true;
        return null;
      });
  return {
    newest,
    parts,
    truncated,
    firstCertain: !incomplete && !olderOmitted && !projectTied,
    tied,
    latestCertain: !incomplete && !newestTied,
  };
}
