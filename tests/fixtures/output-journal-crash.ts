/**
 * One run's output as the Engine records it, and (as a script) a process that
 * dies while recording it: before its n-th change to an output file, or halfway
 * through that change.
 */
import { spyOn } from "bun:test";
import * as fs from "node:fs";
import { basename } from "node:path";
import {
  buildWrappedOnStream,
  createRunOutputJournalPolicy,
} from "../../packages/core/src/engine/run-stream.js";
import { SessionManager } from "../../packages/core/src/session/session-manager.js";
import type { StreamEvent } from "../../packages/core/src/types.js";

/** Claims the Session for a new user message, then streams and finishes a reply. */
export function recordRun(
  root: string,
  id: string,
  input: string,
  reply: string,
  hooks: { deliver?: (event: StreamEvent) => void; beforeReply?: () => void } = {},
): void {
  const manager = new SessionManager(root);
  const session = manager.exists(id)
    ? manager.resume(id)
    : manager.create(root, "fixture", "fixture", id);
  const run = session.transcript.appendMessage("user", input).id;
  manager.startSessionRun(session.state, run);
  const stream = buildWrappedOnStream({
    userOnStream: hooks.deliver,
    getSession: () => session,
    setLatestTodos() {},
    outputJournal: createRunOutputJournalPolicy(
      manager,
      () => session,
      () => run,
    ),
  });
  stream({ type: "session_started", sessionId: id, promptTokens: 0 });
  hooks.beforeReply?.();
  stream({ type: "text_delta", text: reply });
  stream({ type: "turn_complete", reason: "completed" });
  stream.finish();
  manager.updateSessionState(id, { status: "completed" }, run);
}

/** What a killed process wrote survives it with or without a flush. */
export const skipFlushes = () => spyOn(fs, "fsyncSync").mockImplementation(() => {});

/** Kills this process at the n-th step counted from the returned call. */
function dieAt(step: number): () => void {
  const files = new Map<number, string>();
  const watched = (path: unknown) =>
    /^\.?(output-|history-archive)/.test(basename(String(path ?? "")));
  let steps = Number.NEGATIVE_INFINITY;
  const reach = (half = () => {}) => {
    if (++steps !== step) return;
    half();
    process.kill(process.pid, "SIGKILL");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  };
  const { openSync, writeSync, renameSync, ftruncateSync, unlinkSync, rmSync } = { ...fs };
  spyOn(fs, "openSync").mockImplementation(((path: fs.PathLike, flags: number, ...rest: any[]) => {
    if (watched(path) && Number(flags) & fs.constants.O_CREAT) reach();
    const fd = (openSync as any)(path, flags, ...rest);
    files.set(fd, String(path));
    return fd;
  }) as typeof fs.openSync);
  spyOn(fs, "writeSync").mockImplementation(((
    fd: number,
    data: Buffer,
    offset = 0,
    length = data.length - offset,
    position?: number,
  ) => {
    if (watched(files.get(fd))) {
      reach();
      // The 4 KiB watermark is one page, which a killed process never tears.
      if (length !== 4096)
        reach(() => writeSync(fd, data, offset, Math.floor(length / 2), position));
    }
    return writeSync(fd, data, offset, length, position);
  }) as typeof fs.writeSync);
  for (const [name, call] of Object.entries({ renameSync, ftruncateSync, unlinkSync, rmSync }))
    spyOn(fs, name as "rmSync").mockImplementation(((target: any, ...rest: any[]) => {
      if (watched(typeof target === "number" ? files.get(target) : target)) reach();
      return (call as any)(target, ...rest);
    }) as typeof fs.rmSync);
  return () => {
    steps = 0;
  };
}

if (import.meta.main) {
  const [root, delivered, size, from, step] = process.argv.slice(2);
  skipFlushes();
  const count = dieAt(Number(step));
  if (from === "run") count();
  recordRun(root!, "session", "interrupted question", "x".repeat(Number(size)), {
    deliver(event) {
      if (event.outputCursor) fs.appendFileSync(delivered!, event.outputCursor + "\n");
    },
    beforeReply: from === "reply" ? count : undefined,
  });
}
