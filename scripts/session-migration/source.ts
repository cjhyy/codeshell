import { constants, lstatSync, readdirSync, realpathSync } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import type { SessionState } from "@cjhyy/code-shell-core";
import { sessionV3, unassignedSessionProject } from "@cjhyy/code-shell-core/session-v2";
import {
  readSessionListStateSync,
  statSessionFileSync,
} from "@cjhyy/code-shell-host/session-files";
import {
  creationEvidence,
  inspectSession,
  unconfirmedStart,
  type RegisteredSource,
} from "@cjhyy/code-shell-host/session-v2";

export function sessionBytes(root: string, sessionId: string) {
  if (
    !sessionV3["session-v2/sessions/open"].params.safeParse({ hostId: "offline", sessionId })
      .success
  )
    throw Error("Invalid session id");
  const dir = join(root, sessionId);
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory())
    throw Error("Cannot read state.json (missing or unsafe session directory)");
  // Count regular files only. In particular do not follow workspace links.
  let bytes = 0;
  const pending = [dir];
  while (pending.length) {
    const folder = pending.pop()!;
    for (const file of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, file.name);
      if (file.isDirectory()) pending.push(path);
      else if (file.isFile()) bytes += lstatSync(path).size;
    }
  }
  return bytes;
}

export function readState(root: string, sessionId: string) {
  let raw: string;
  try {
    raw = readSessionListStateSync(root, sessionId, 1024 * 1024);
  } catch (err) {
    throw Error("Cannot read state.json (" + (err as NodeJS.ErrnoException).code + ")", {
      cause: err,
    });
  }
  try {
    const state = JSON.parse(raw) as SessionState;
    if (state && typeof state === "object" && !Array.isArray(state)) return state;
  } catch {
    /* Do not echo JSON contents. */
  }
  throw Error("Invalid state.json");
}

function mounted(path: string, field: string) {
  if (
    typeof path !== "string" ||
    !isAbsolute(path) ||
    path.length > 32768 ||
    !lstatSync(path, { throwIfNoEntry: false })?.isDirectory()
  )
    throw Error("Missing or invalid directory for " + field);
  return realpathSync(path);
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && !!value.trim();
}

export function targetProject(state: SessionState, noRepo: string) {
  const cwd = mounted(state.cwd, "cwd");
  if (state.project === null) throw Error("Invalid project binding");
  if (state.project !== undefined) {
    const { projectId, mainRootId } = state.project;
    if (!nonempty(projectId) || projectId === unassignedSessionProject || projectId.length > 256)
      throw Error("Missing or invalid project.projectId");
    if (!nonempty(mainRootId)) throw Error("Missing or invalid project.mainRootId");
    if (lstatSync(noRepo, { throwIfNoEntry: false })?.isDirectory() && realpathSync(noRepo) === cwd)
      throw Error("Project binding points at the no-repo root");
    return projectId;
  }
  if (state.origin === "automation") throw Error("Automation has no project binding");
  if (!lstatSync(noRepo, { throwIfNoEntry: false })?.isDirectory() || realpathSync(noRepo) !== cwd)
    throw Error("Missing project binding outside Host no-repo root");
  return unassignedSessionProject;
}

export function sourceFor(state: SessionState, automation: boolean): RegisteredSource | undefined {
  const origin: string | undefined = automation ? "automation" : state.origin;
  if (origin !== "desktop" && origin !== "automation" && origin !== "mobile" && origin !== "hub")
    return;
  const { provider } = state;
  return {
    origin,
    runtime:
      provider === "codex" || provider === "claude-code" || provider === "acp"
        ? provider
        : "native",
  };
}

/** Whether the Host left a proof in state.json when it created this Session.
 * One that does not match the Session's files is refused, never passed over. */
export function provenCreation(root: string, sessionId: string, noRepo: string) {
  const found = inspectSession(root, sessionId, (state) => targetProject(state, noRepo));
  const evidence = "state" in found ? creationEvidence(root, found) : found.refusal;
  if (evidence === "unreadable") throw Error("Incomplete state.json");
  if (evidence === "moved") throw Error("Session files are not the ones it was created with");
  if (evidence === "unproven") throw Error("Creation proof does not match the Session files");
  if ("state" in found && unconfirmedStart(found.state)) throw Error("Pending Host creation proof");
  return typeof evidence === "object";
}

export function checkState(state: SessionState, sessionId: string, proven: boolean) {
  if (state.sessionId !== sessionId) throw Error("state.json sessionId mismatch");
  if (state.ephemeral || sessionId.startsWith("qchat-")) throw Error("Ephemeral session");
  if (state.origin === "subagent" || state.subAgentContinuation || state.parentSessionId != null)
    throw Error("Child session");
  if (state.kind !== "work" || (sessionId.startsWith("pet-work-") && !proven))
    throw Error("Missing or ineligible work session kind");
  if (state.parentSessionId !== null) throw Error("Missing top-level parentSessionId marker");
  if (state.outputRecoveryIncomplete) throw Error("Incomplete output recovery");
  if (
    !state.outputJournalIdentity &&
    !state.outputJournalHead &&
    !state.outputJournalBinding &&
    !state.outputJournalStorage
  )
    throw Error("No published output journal (transcript only)");
  if (!state.outputJournalIdentity) throw Error("Missing outputJournalIdentity");
  if (!state.outputJournalHead) throw Error("Missing outputJournalHead");
  if (!state.outputJournalBinding?.coverageIdentity)
    throw Error("Missing outputJournalBinding.coverageIdentity");
  for (const key of ["startedAt", "stateRevision", "turnCount"] as const) {
    const number = state[key];
    if (!Number.isSafeInteger(number) || number! < 0) throw Error("Missing or invalid " + key);
  }
  for (const key of ["provider", "model", "status"] as const)
    if (!nonempty(state[key])) throw Error("Missing or invalid " + key);
  if (state.provider.length > 128 || (state.externalAcpBinding && state.provider !== "acp"))
    throw Error("Invalid runtime binding");
  if (state.title !== undefined && typeof state.title !== "string")
    throw Error("Invalid state title");
  if (
    state.archivedAt !== undefined &&
    (!Number.isSafeInteger(state.archivedAt) || state.archivedAt < 0)
  )
    throw Error("Invalid archivedAt");
  if (!Array.isArray(state.invokedSkills)) throw Error("Missing or invalid invokedSkills");
  for (const key of ["promptTokens", "completionTokens", "totalTokens"] as const)
    if (!Number.isFinite(state.tokenUsage?.[key]))
      throw Error("Missing or invalid tokenUsage." + key);
  if (state.workspace !== undefined) {
    const root = mounted(state.workspace?.root, "workspace.root");
    if (state.workspace.kind === "main") {
      if (state.workspace.worktree || root !== mounted(state.cwd, "cwd"))
        throw Error("Workspace main root differs from cwd");
    } else if (
      state.workspace.kind !== "worktree" ||
      !state.project ||
      root !== mounted(state.workspace.worktree?.path ?? "", "worktree.path") ||
      state.workspace.worktree?.createdBy !== "codeshell" ||
      !nonempty(state.workspace.worktree.baseRef) ||
      !nonempty(state.workspace.worktree.branch) ||
      state.workspace.worktree.branch.length > 512
    )
      throw Error("Invalid workspace or worktree binding");
  }
}

// The run admission path needs the actual committed predecessor. Never use
// SessionManager.resume here: it repairs staging and changes file permissions.
export async function checkTranscript(root: string, state: SessionState) {
  const { sessionId, completedThroughEventId: boundary } = state;
  let seen = false;
  let boundarySeen = false;
  try {
    const stat = statSessionFileSync(root, sessionId, "transcript.jsonl");
    const handle = await open(
      join(root, sessionId, "transcript.jsonl"),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.ino !== stat.ino || opened.dev !== stat.dev) throw Error();
      const stream = handle.createReadStream({ autoClose: false });
      for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
        if (!line.trim()) continue;
        const event = JSON.parse(line);
        if (
          !nonempty(event?.id) ||
          !nonempty(event.type) ||
          !event.data ||
          typeof event.data !== "object" ||
          Array.isArray(event.data) ||
          (event.type === "session_meta" && event.data.sessionId !== sessionId)
        )
          throw Error();
        seen = true;
        if (event.id === boundary) boundarySeen = true;
      }
      if (!seen || stream.bytesRead !== stat.size) throw Error();
    } finally {
      await handle.close();
    }
  } catch {
    throw Error("Missing, invalid or incomplete transcript.jsonl for resume");
  }
  if ((boundary !== undefined || state.completedSnapshotVersion !== undefined) && !boundarySeen)
    throw Error("Transcript missing completedThroughEventId for resume");
}
