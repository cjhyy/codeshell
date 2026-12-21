/** Only the published journal is evidence. Never open a SessionManager or a writer here. */
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { outputHistoryEvents } from "../../../packages/core/src/session/output-history-events.js";
import {
  readOutputJournal,
  type OutputJournalFrame,
} from "../../../packages/core/src/session/output-journal.js";
import type { SessionState, StreamEvent } from "../../../packages/core/src/types.js";
import type { Runtime } from "./validate.js";

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error("incomplete");
}

export function readRuntime(root: string, id: string): Runtime {
  check(
    /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/.test(id) &&
      !id.includes("..") &&
      !id.startsWith("qchat-"),
  );
  const dir = join(root, id);
  check(lstatSync(dir).isDirectory());
  const path = join(dir, "state.json");
  check(lstatSync(path).isFile());
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    check(stat.isFile() && stat.nlink === 1 && stat.size <= 1024 * 1024);
    const bytes = Buffer.alloc(stat.size);
    check(readSync(fd, bytes, 0, stat.size, 0) === stat.size);
    const state: SessionState = JSON.parse(bytes.toString("utf8"));
    check(
      state.sessionId === id &&
        (state.kind === undefined || state.kind === "work") &&
        !state.ephemeral &&
        state.parentSessionId == null &&
        state.origin !== "subagent" &&
        state.outputJournalIdentity &&
        state.outputJournalHead &&
        !state.outputRecoveryIncomplete,
    );
    const provider = state.provider;
    check(typeof provider === "string" && provider.length);
    if (provider === "codex" || provider === "claude-code" || provider === "acp") return provider;
    check(!state.externalAcpBinding);
    return "native";
  } finally {
    closeSync(fd);
  }
}

// A callback is provisional until this entire function returns. Never merge a partial
// session into the public pool, even if a complete turn preceded a bad second page.
export function readCommitted(
  root: string,
  id: string,
  receive: (event: StreamEvent, owner?: string) => void,
  read = readOutputJournal,
): void {
  let after: string | undefined;
  let through: string | undefined;
  let identity: string | undefined;
  let sequence = 0;
  const group: OutputJournalFrame[] = [];
  for (;;) {
    const page = read(root, id, { retainedStart: true, through, after, maxFrames: 2048 });
    check(page.version === 1 && page.status === "ok" && !page.reason && !page.historicalGap);
    check(page.through && page.from && page.next && page.coverageIdentity);
    through ??= page.through;
    identity ??= page.coverageIdentity;
    check(page.through === through && page.coverageIdentity === identity);
    check(page.from === (after ?? page.coverageStart));
    check(page.frames.length <= 2048 && page.complete === (page.next === through));
    check((page.frames.at(-1)?.cursor ?? page.from) === page.next);
    check(page.frames.length ? page.next !== page.from : page.complete);
    for (const frame of page.frames) {
      check(frame.sequence === ++sequence && frame.cursor);
      if (frame.event) {
        check(!frame.fragment && group.length === 0);
        receive(frame.event, frame.runId);
        continue;
      }
      const part = frame.fragment;
      const first = group[0] ?? frame;
      check(part && part.total >= 2 && part.total <= 256 && part.index === group.length);
      check(part.id && part.id === first.fragment?.id && part.total === first.fragment.total);
      check(
        frame.runId === first.runId &&
          frame.producer?.kind === first.producer?.kind &&
          frame.producer?.id === first.producer?.id,
      );
      group.push(frame);
      if (group.length === part.total) {
        // Core verifies canonical base64, 64 KiB per part, 16 MiB total and fatal UTF-8.
        const [event] = outputHistoryEvents(group);
        receive(event, first.runId);
        group.length = 0;
      }
    }
    if (page.complete) {
      check(!group.length);
      return;
    }
    after = page.next;
  }
}
