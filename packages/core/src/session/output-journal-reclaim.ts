/** Offline copy recovery. Never used by a normal read, append or access check. */
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { join } from "node:path";
import type { SessionState } from "../types.js";
import { replaceFileAtomically } from "../utils/file-mutex.js";
import { verifyHistoryArchiveDescriptor } from "./output-history-archive.js";
import { hasHistoricalOutputGap } from "./output-history-gap.js";
import {
  OUTPUT_ANCHOR,
  OUTPUT_HEAD,
  OUTPUT_SEGMENTS,
  parseRepairStorage,
  validIdentity,
  verifyBackupChain,
  type BackupFile,
  type RepairAuthority,
} from "./output-journal-backup-format.js";
import {
  canonicalOutputRoot,
  createOutputJournalBinding,
  isValidOutputJournalBinding,
  outputJournalAnchorName,
} from "./output-journal-binding.js";
import { stampOutputDescriptor } from "./output-journal-file-stamp.js";
import { outputJournalHeadName, readPublishedOutputHead } from "./output-journal-head.js";
import { metadataStamp, openRegular, readHeader } from "./output-journal-location.js";
import { SAFE_ID } from "./output-journal-records.js";
import { isOutputJournalRepairPending } from "./output-journal-repair.js";
import { encodeOutputManifest, HISTORY_ARCHIVE_NAME } from "./output-journal-storage.js";
import {
  capturePersistentFileIdentity,
  matchesPersistentFileIdentity,
} from "./persistent-file-identity.js";
import { acquireStateLock, writeStateAtomically } from "./session-state-file.js";

type Expected = Pick<SessionState, "startedAt" | "stateRevision" | "outputJournalBinding" | "project" | "cwd">;
function physical(path: string, stat = fs.lstatSync(path)) {
  return { dev: stat.dev, ino: stat.ino, stable: capturePersistentFileIdentity(path, stat) };
}

// Physical pins catch accidental substitution, including mixed backups. They cannot
// defend against a local writer who can also rewrite state.json. Only a complete
// content proof against the original logical authority permits updating those pins.
export function reclaimSessionOutput(root: string, sessionId: string, expected?: Expected) {
  if (!SAFE_ID.test(sessionId) || sessionId.includes("..")) throw Error("Invalid Session id");
  root = canonicalOutputRoot(root);
  const directory = join(root, sessionId),
    statePath = join(directory, "state.json");
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error("Invalid Session directory");
  const release = expected && acquireStateLock(statePath);
  if (expected && !release) throw Error("Session state is busy");
  const files = new Map<string, { fd: number; path: string; stamp: string }>();
  const inventory: Omit<BackupFile, "sha256">[] = [];
  function capture(name: string, actual = name) {
    const path = join(directory, actual);
    const fd = openRegular(path, fs.constants.O_RDONLY);
    try {
      const at = fs.fstatSync(fd);
      const stamp = stampOutputDescriptor(fd);
      if (at.nlink !== 1 || stamp !== metadataStamp(path))
        throw Error("Ambiguous restored file " + name);
      const file = physical(path, at);
      inventory.push({ name, bytes: at.size, ...file });
      files.set(name, { fd, path, stamp });
      return { fd, file, bytes: at.size };
    } catch (error) {
      fs.closeSync(fd);
      throw error;
    }
  }
  function check() {
    const current = fs.lstatSync(directory);
    if (
      !current.isDirectory() ||
      current.ino !== stat.ino ||
      current.dev !== stat.dev ||
      isOutputJournalRepairPending(directory)
    )
      throw Error("Session changed during verification");
    for (const { fd, path, stamp } of files.values())
      if (stampOutputDescriptor(fd) !== stamp || metadataStamp(path) !== stamp)
        throw Error("Restored file changed during verification");
  }
  try {
    check();
    const source = capture("state.json");
    if (source.bytes > 1024 * 1024) throw Error("Session state too large");
    const state: SessionState = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(source.fd)),
    );
    const old = state.outputJournalBinding,
      pin = state.outputJournalHead;
    if (
      state.sessionId !== sessionId ||
      !Number.isSafeInteger(state.startedAt) ||
      !isValidOutputJournalBinding(old) ||
      !state.outputJournalIdentity ||
      !pin ||
      ![2, 3].includes(pin.version) ||
      !validIdentity(pin.file!) ||
      pin.identity !== old.journalIdentity ||
      (old.anchorName && !hasHistoricalOutputGap(state))
    )
      throw Error("Restored Session has no valid journal authority");
    if (
      expected &&
      (expected.startedAt !== state.startedAt ||
        expected.stateRevision !== state.stateRevision ||
        expected.cwd !== state.cwd ||
        expected.project?.projectId !== state.project?.projectId ||
        expected.project?.mainRootId !== state.project?.mainRootId ||
        expected.outputJournalBinding?.coverageIdentity !== old.coverageIdentity ||
        expected.outputJournalBinding.journalIdentity !== old.journalIdentity)
    )
      throw Error("Session registration changed during recovery");
    if (old.root === root && matchesPersistentFileIdentity(directory, old.directory)) return;
    const file = outputJournalAnchorName(old);
    const anchor = capture(OUTPUT_ANCHOR, file);
    const binding = createOutputJournalBinding(
      root,
      directory,
      anchor.fd,
      old.journalIdentity,
      old.coverageIdentity,
      old.anchorName,
    );
    const headPin = { ...pin, file: capture(OUTPUT_HEAD, outputJournalHeadName(pin)).file };
    const head = readPublishedOutputHead(directory, headPin);
    const { start } = readHeader(anchor.fd, {
      root,
      directory,
      statePath,
      stat,
      file: join(directory, file),
      state: { ...state, outputJournalBinding: binding },
    });
    const authority: RepairAuthority = {
      root,
      rootFile: physical(root),
      sessionId,
      sessionFile: physical(directory, stat),
      startedAt: state.startedAt,
      anchor: anchor.file,
      identityPin: state.outputJournalIdentity,
      headPin,
      head,
      binding,
    };
    let block: Buffer | undefined,
      floor = start;
    if (state.outputJournalStorage) {
      const storage = capture(OUTPUT_SEGMENTS);
      if (storage.bytes !== 32768 || !validIdentity(state.outputJournalStorage.file))
        throw Error("Invalid restored segment manifest");
      authority.storagePin = { ...state.outputJournalStorage, file: storage.file };
      const manifest = parseRepairStorage(fs.readFileSync(storage.fd), authority);
      floor = manifest.floor;
      for (const segment of manifest.segments) Object.assign(segment, capture(segment.name).file);
      if (manifest.archive) {
        const archive = capture(HISTORY_ARCHIVE_NAME);
        if (!validIdentity(manifest.archive.file)) throw Error("Invalid restored archive pin");
        manifest.archive.file = archive.file;
        verifyHistoryArchiveDescriptor(archive.fd, {
          sessionId,
          identity: head.identity,
          progress: manifest.archive,
          floor,
        });
      }
      block = encodeOutputManifest(manifest);
    }
    verifyBackupChain({ authority, floor, files: inventory }, (name, from, to, consume) => {
      if (name === OUTPUT_SEGMENTS && block) return consume(block.subarray(from, to));
      const { fd } = files.get(name)!;
      for (let at = from; at < to; ) {
        const bytes = Buffer.allocUnsafe(Math.min(to - at, 64 * 1024));
        const count = fs.readSync(fd, bytes, 0, bytes.length, at);
        if (!count) throw Error("Restored output is truncated");
        consume(bytes.subarray(0, count));
        at += count;
      }
    }, true);
    check();
    // No lock, temp file or state change for the CLI's inspect command.
    if (!expected) return state;
    state.outputJournalBinding = binding;
    state.outputJournalHead = headPin;
    state.outputJournalReclaimed = { at: Date.now(), previous: old };
    state.stateRevision = (state.stateRevision ?? 0) + 1;
    if (block && authority.storagePin) {
      // Publish metadata only. If interrupted before state.json, the old directory
      // binding still fails closed and startup can verify the same content again.
      const target = join(directory, OUTPUT_SEGMENTS),
        tmp = target + "." + randomUUID() + ".tmp";
      try {
        fs.writeFileSync(tmp, block, { flag: "wx", mode: 0o600, flush: true });
        check();
        replaceFileAtomically(tmp, target);
        const before = files.get(OUTPUT_SEGMENTS)!;
        files.delete(OUTPUT_SEGMENTS);
        fs.closeSync(before.fd);
        const installed = capture(OUTPUT_SEGMENTS);
        if (installed.bytes !== block.length || !fs.readFileSync(installed.fd).equals(block))
          throw Error("Restored segment metadata changed");
        state.outputJournalStorage = { ...authority.storagePin, file: installed.file };
      } finally {
        fs.rmSync(tmp, { force: true });
      }
    }
    if (Buffer.byteLength(JSON.stringify(state, null, 2)) > 1024 * 1024)
      throw Error("Recovered state too large");
    writeStateAtomically(statePath, state, "reclaim", true, undefined, check);
    return state;
  } finally {
    try {
      for (const file of files.values()) fs.closeSync(file.fd);
    } finally {
      release?.();
    }
  }
}
