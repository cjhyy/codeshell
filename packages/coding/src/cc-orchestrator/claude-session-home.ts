import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readdirSync,
  readSync,
  statSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { encodeCwd } from "./claude-session-paths.js";

/** How far back from a transcript's end a filing-directory cwd is looked for. */
const HOME_CWD_TAIL_BYTES = 256 * 1024;

/**
 * Claude Code files a session under the project directory of the folder it
 * runs in. A session that moves mid-way (EnterWorktree) is re-filed under the
 * new folder while its early records still name the old cwd, so the first
 * recorded cwd and the folder holding the file disagree.
 *
 * The session's home is the recorded cwd whose encoding is the folder the file
 * sits in: the directory Claude itself resumes it from. `recordedCwd` is the
 * first cwd the caller already read; when it encodes to the folder it is the
 * answer without further reads. Otherwise the transcript's tail is searched,
 * newest first, for a record of this session naming such a cwd. Undefined when
 * none is found, so callers fail closed.
 */
export function claudeSessionHomeCwd(
  file: string,
  sessionId: string,
  recordedCwd: string | undefined,
): string | undefined {
  const folder = basename(dirname(file));
  if (recordedCwd !== undefined && isAbsolute(recordedCwd) && encodeCwd(recordedCwd) === folder)
    return recordedCwd;
  let lines: string[];
  try {
    lines = readTail(file, HOME_CWD_TAIL_BYTES);
  } catch {
    return undefined;
  }
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]!;
    if (!line.includes('"cwd"')) continue;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (!record || typeof record !== "object" || Array.isArray(record)) continue;
    const { cwd, sessionId: recordSession } = record as { cwd?: unknown; sessionId?: unknown };
    if (recordSession !== sessionId || typeof cwd !== "string" || !isAbsolute(cwd)) continue;
    if (encodeCwd(cwd) === folder) return cwd;
  }
  return undefined;
}

/**
 * The transcript file of a Claude Code session. The folder `cwd` encodes to is
 * tried first (every session that never moved); only when the file is not
 * there are all project folders checked for `<sessionId>.jsonl`, one stat
 * each. A session id found in more than one folder is ambiguous and yields
 * undefined.
 */
export function findClaudeSessionFile(
  claudeHome: string,
  sessionId: string,
  cwd?: string,
): string | undefined {
  const projects = join(claudeHome, "projects");
  const name = `${sessionId}.jsonl`;
  if (cwd !== undefined) {
    const direct = join(projects, encodeCwd(resolve(cwd)), name);
    if (isRegularFile(direct)) return direct;
  }
  let folders: string[];
  try {
    folders = readdirSync(projects);
  } catch {
    return undefined;
  }
  let found: string | undefined;
  for (const folder of folders) {
    const candidate = join(projects, folder, name);
    if (!isRegularFile(candidate)) continue;
    if (found) return undefined;
    found = candidate;
  }
  return found;
}

function isRegularFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/** The complete lines in the last `maximum` bytes of a regular file. */
function readTail(file: string, maximum: number): string[] {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new Error("Session transcript is not a regular file");
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - maximum);
    const buffer = Buffer.alloc(size - start);
    const count = readSync(fd, buffer, 0, buffer.length, start);
    const lines = buffer.toString("utf-8", 0, count).split("\n");
    // A tail that starts mid-file starts mid-line.
    if (start > 0) lines.shift();
    return lines;
  } finally {
    closeSync(fd);
  }
}
