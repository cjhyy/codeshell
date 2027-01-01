/** Session directory admission and the journal header proof shared by every output reader. */
import { closeSync, constants, fstatSync, lstatSync, openSync } from "node:fs";
import { join } from "node:path";
import { readDescriptorInto } from "../utils/bounded-file.js";
import { isOutputJournalRepairPending } from "./output-journal-repair.js";
import type { OutputHeadPin } from "./output-journal-head.js";
import type { OutputStoragePin } from "./output-journal-storage.js";
import {
  outputJournalAnchorName,
  canonicalOutputRoot,
  validateOutputJournalBinding,
  type OutputJournalBinding,
} from "./output-journal-binding.js";
import { hasHistoricalOutputGap } from "./output-history-gap.js";
import { isProcessLocalSessionState } from "./session-state-shape.js";
import { stampOutputFileStats } from "./output-journal-file-stamp.js";
import {
  JournalError,
  MAX_RECORD_BYTES,
  SAFE_ID,
  digest,
  invalid,
  lines,
} from "./output-journal-records.js";

/** A frozen transcript base has its own budget. */
export const LEGACY_BASE_MAX_BYTES = 32 * 1024 * 1024;

export interface Header {
  version: 1;
  storageScope: string;
  sessionIncarnation: string;
  journalId: string;
  sessionId: string;
  startedAt: number;
  legacyBaseThroughEventId?: string;
  legacyBaseEndOffset?: number;
  legacyBaseSha256?: string;
  durableHead?: 1;
}
export function metadataStamp(path: string): string {
  try {
    const at = lstatSync(path, { bigint: true });
    if (at.isSymbolicLink()) return "symlink";
    return stampOutputFileStats(at);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return "absent";
    throw cause;
  }
}
export function openRegular(path: string, flags: number): number {
  const fd = openSync(
    path,
    flags | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    0o600,
  );
  try {
    if (!fstatSync(fd).isFile())
      throw new JournalError("unavailable", "Output journal is not a regular file");
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/** The opened state is no longer current. Only a fresh read can prove its replacement. */
export class SessionMetadataReplaced extends JournalError {
  constructor() {
    super("cursor_invalid", "Session metadata changed");
  }
}

function readBounded(fd: number, path: string, size: number): string {
  // Allocate exactly the size we checked. A second stat before allocating
  // would allow concurrent growth to bypass the metadata budget.
  const opened = fstatSync(fd, { bigint: true });
  if (opened.size > BigInt(size))
    throw new JournalError("incomplete", "Session metadata exceeds its bound");
  const length = Number(opened.size);
  const buffer = Buffer.alloc(length);
  if (readDescriptorInto(fd, buffer, 0) !== length) invalid("Session metadata changed");
  const named = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  // Atomic state saves replace the file. Missing names, links and in-place
  // mutations must still fail the ordinary integrity check.
  if (!named?.isFile()) invalid("Session metadata changed");
  if (named.dev !== opened.dev || named.ino !== opened.ino) throw new SessionMetadataReplaced();
  // On macOS a lookup can resolve the old inode before rename and return
  // its post-unlink ctime and link count. Require a fresh name lookup to
  // prove a replacement. Never accept bytes from the unlinked descriptor.
  if (named.nlink === 0n) {
    const current = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (current?.isFile() && (current.dev !== opened.dev || current.ino !== opened.ino))
      throw new SessionMetadataReplaced();
    invalid("Session metadata changed");
  }
  if (stampOutputFileStats(named) !== stampOutputFileStats(opened))
    invalid("Session metadata changed");
  return buffer.toString("utf8");
}
export function sessionLocation(root: string, sessionId: string) {
  if (!SAFE_ID.test(sessionId) || sessionId.includes("..")) invalid("Invalid Session id");
  const canonicalRoot = canonicalOutputRoot(root);
  const directory = join(canonicalRoot, sessionId);
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) invalid("Invalid Session directory");
  if (isOutputJournalRepairPending(directory))
    throw new JournalError("incomplete", "Output journal repair is pending");
  const statePath = join(directory, "state.json");
  const stateFd = openRegular(statePath, constants.O_RDONLY);
  let state: {
    sessionId?: string;
    startedAt?: number;
    runId?: string;
    ephemeral?: boolean;
    outputRecoveryIncomplete?: boolean;
    outputJournalIdentity?: string;
    outputJournalHead?: OutputHeadPin;
    outputJournalStorage?: OutputStoragePin;
    outputJournalBinding?: OutputJournalBinding;
  };
  try {
    state = JSON.parse(readBounded(stateFd, statePath, 1024 * 1024));
  } finally {
    closeSync(stateFd);
  }
  if (state.sessionId !== sessionId || !Number.isFinite(state.startedAt))
    invalid("Invalid Session identity");
  if (
    state.outputJournalIdentity !== undefined &&
    !/^[a-f0-9]{64}$/.test(state.outputJournalIdentity)
  )
    throw new JournalError("incomplete", "Invalid output journal identity pin");
  // A Quick Chat is ephemeral but persisted; only a process-local run has no journal.
  if (isProcessLocalSessionState({ sessionId, ephemeral: state.ephemeral }))
    throw Object.assign(
      new JournalError("unavailable", "Ephemeral Session output is process-local"),
      {
        code: "CODESHELL_EPHEMERAL_OUTPUT",
      },
    );
  if (state.outputJournalBinding !== undefined) {
    try {
      validateOutputJournalBinding(canonicalRoot, directory, undefined, state.outputJournalBinding);
    } catch {
      invalid("Output journal persistent Session identity changed");
    }
  }
  if (state.outputJournalBinding?.anchorName && !hasHistoricalOutputGap(state))
    throw new JournalError("incomplete", "Output epoch lost its historical gap receipt");
  return {
    root: canonicalRoot,
    directory,
    statePath,
    state,
    stat,
    file: join(directory, outputJournalAnchorName(state.outputJournalBinding)),
  };
}
export function readHeader(fd: number, location: ReturnType<typeof sessionLocation>) {
  // The header is a few hundred bytes; read it in small chunks, not a full
  // 64 KiB record chunk, since every sibling append re-proves it.
  const first = lines(
    fd,
    0,
    Math.min(fstatSync(fd).size, MAX_RECORD_BYTES + 1),
    MAX_RECORD_BYTES,
    4096,
  ).next();
  if (first.done) throw new JournalError("incomplete", "Missing output journal header");
  const header = JSON.parse(first.value.text) as Header;
  if (
    header.version !== 1 ||
    header.sessionId !== location.state.sessionId ||
    header.startedAt !== location.state.startedAt ||
    !/^[a-f0-9]{64}$/.test(header.storageScope) ||
    typeof header.sessionIncarnation !== "string" ||
    typeof header.journalId !== "string" ||
    (header.durableHead !== undefined && header.durableHead !== 1) ||
    (header.legacyBaseThroughEventId !== undefined &&
      (typeof header.legacyBaseThroughEventId !== "string" ||
        !header.legacyBaseThroughEventId.length ||
        header.legacyBaseThroughEventId.length > 512)) ||
    ((header.legacyBaseEndOffset !== undefined || header.legacyBaseSha256 !== undefined) &&
      (!header.legacyBaseThroughEventId ||
        !Number.isSafeInteger(header.legacyBaseEndOffset) ||
        header.legacyBaseEndOffset! < 1 ||
        header.legacyBaseEndOffset! > LEGACY_BASE_MAX_BYTES ||
        typeof header.legacyBaseSha256 !== "string" ||
        !/^[a-f0-9]{64}$/.test(header.legacyBaseSha256)))
  )
    invalid("Output journal identity changed");
  const file = fstatSync(fd);
  // Chain integrity is intrinsic to the file. Cursor ownership additionally
  // binds its current canonical root and inode: a restored/copied Session can
  // retain its verified output but must restart recovery in a new cursor domain.
  const seed = digest(first.value.text + "\n");
  if (
    location.state.outputJournalIdentity !== undefined &&
    location.state.outputJournalIdentity !== seed
  )
    invalid("Pinned output journal identity changed");
  const legacyIdentity = digest(
    `${digest(location.root)}\n${first.value.text}\n${location.stat.dev}:${location.stat.ino}\n${file.dev}:${file.ino}`,
  );
  const binding = location.state.outputJournalBinding;
  if (binding !== undefined) {
    try {
      validateOutputJournalBinding(location.root, location.directory, fd, binding);
    } catch {
      invalid("Output journal persistent anchor identity changed");
    }
  }
  const identity = binding?.journalIdentity ?? legacyIdentity;
  return { header, identity, start: { sequence: 0, offset: first.value.end, hash: seed } };
}
