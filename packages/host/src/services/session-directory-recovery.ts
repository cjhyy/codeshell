import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { join } from "node:path";
import type { SessionState } from "@cjhyy/code-shell-core";
import { outputCoverageIncarnation } from "@cjhyy/code-shell-core/internal";

const LIMIT = 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX = /^[a-f0-9]{64}$/;
const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");

function privateDirectory(path: string) {
  const stat = fs.lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error("Recovery evidence moved");
}

/** One regular, singly linked file that did not change while it was read. */
function readEvidence(path: string): Buffer {
  const fd = fs.openSync(
    path,
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
  );
  try {
    const before = fs.fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size <= 0n || before.size > BigInt(LIMIT))
      throw Error("Recovery evidence is not a private file");
    const data = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < data.length) {
      const count = fs.readSync(fd, data, offset, data.length - offset, offset);
      if (!count) throw Error("Recovery evidence shrank");
      offset += count;
    }
    const after = fs.fstatSync(fd, { bigint: true });
    const named = fs.lstatSync(path, { bigint: true });
    if (
      after.size !== before.size ||
      after.mtimeNs !== before.mtimeNs ||
      after.ctimeNs !== before.ctimeNs ||
      named.dev !== before.dev ||
      named.ino !== before.ino
    )
      throw Error("Recovery evidence changed");
    return data;
  } finally {
    fs.closeSync(fd);
  }
}

export type RecoveredEpoch = {
  planId: string;
  /** Coverage identity of the state the accepted checkpoint replaced. */
  before: string;
  /** The replaced state itself, as preserved by that checkpoint. */
  previous: SessionState;
};

/**
 * The Core checkpoint's own durable chain, from the published state to the
 * receipt it names and the preserved previous state that receipt hashes.
 * `after` is the identity already verified for the published state. Any
 * missing, changed or inconsistent link returns undefined.
 */
export function recoveredEpoch(
  root: string,
  sessionId: string,
  state: SessionState,
  after: string,
): RecoveredEpoch | undefined {
  try {
    const record = state.outputHistoryRecovery as
      | { version?: unknown; recoveryId?: unknown; planId?: unknown; receiptSha256?: unknown }
      | undefined;
    if (
      record?.version !== 1 ||
      typeof record.recoveryId !== "string" ||
      !UUID.test(record.recoveryId) ||
      typeof record.planId !== "string" ||
      !UUID.test(record.planId) ||
      typeof record.receiptSha256 !== "string" ||
      !HEX.test(record.receiptSha256) ||
      state.outputCoverageIdentity !== after ||
      state.outputCoverage?.incarnation !== after ||
      state.outputCoverage?.unpaired !== false
    )
      return undefined;
    const session = join(fs.realpathSync(root), sessionId);
    const evidenceRoot = join(session, ".output-history-recovery");
    const evidence = join(evidenceRoot, record.recoveryId);
    for (const path of [session, evidenceRoot, evidence]) privateDirectory(path);
    const receiptBytes = readEvidence(join(evidence, "receipt.json"));
    if (sha(receiptBytes) !== record.receiptSha256) return undefined;
    const receipt = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(receiptBytes));
    const source = Array.isArray(receipt?.source)
      ? receipt.source.filter((file: { name?: unknown }) => file?.name === "state.json")
      : [];
    if (
      receipt?.version !== 1 ||
      receipt.recoveryId !== record.recoveryId ||
      receipt.planId !== record.planId ||
      receipt.sessionId !== sessionId ||
      receipt.historicalGap !== true ||
      receipt.epoch?.incarnation !== after ||
      source.length !== 1 ||
      typeof source[0].sha256 !== "string" ||
      !HEX.test(source[0].sha256)
    )
      return undefined;
    const previousBytes = readEvidence(join(evidence, "state.json"));
    if (sha(previousBytes) !== source[0].sha256) return undefined;
    const previous = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(previousBytes),
    ) as SessionState;
    if (
      previous?.sessionId !== sessionId ||
      previous.startedAt !== state.startedAt ||
      previous.cwd !== state.cwd ||
      previous.outputHistoryRecovery?.recoveryId === record.recoveryId
    )
      return undefined;
    // The previous binding still names this same physical Session directory.
    const before = outputCoverageIncarnation(
      root,
      sessionId,
      previous.startedAt,
      previous.outputJournalBinding ?? null,
    );
    return before === after ? undefined : { planId: record.planId, before, previous };
  } catch {
    return undefined;
  }
}
