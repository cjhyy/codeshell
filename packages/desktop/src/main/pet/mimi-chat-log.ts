import { appendFile, mkdir, open } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  MIMI_CHAT_DIR_NAME,
  MIMI_CHAT_PAGE_DEFAULT,
  MIMI_CHAT_PAGE_MAX,
  applyMimiChatPatch,
  mimiChatEntryFromAdd,
  normalizeMimiChatDelivery,
  normalizeMimiChatEntryInput,
  normalizeMimiChatPatch,
  parseMimiChatLine,
  type MimiChatDelivery,
  type MimiChatDeliveryUpdate,
  type MimiChatEntry,
  type MimiChatLine,
  type MimiChatPage,
  type MimiChatPatch,
} from "@cjhyy/code-shell-pet/browser";

/** Tail bytes scanned once per Session for the ids and delivery keys it holds. */
const INDEX_WINDOW_BYTES = 4 * 1024 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;
const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$/;

type AddLine = Extract<MimiChatLine, { op: "add" }>;
type SetLine = Extract<MimiChatLine, { op: "set" }>;

interface KnownRow {
  delivery?: MimiChatDelivery;
}

interface SessionLog {
  file: string;
  lastSeq: number;
  /** `firstRows` was asked and had nothing: an empty log stays empty. */
  nothingFirst?: true;
  endsWithNewline: boolean;
  /** Rows in the indexed tail plus every row added since. */
  known: Map<string, KnownRow>;
  /** Current delivery key to row id. */
  byKey: Map<string, string>;
}

export interface MimiChatLogOptions {
  sessionsRootDir: string;
  now?: () => number;
  /**
   * Rows a Session's chat starts with, written once before anything else when
   * its log is first used and still empty (the note that older conversation
   * is not shown here). A reader of an empty chat gets them too.
   */
  firstRows?: (petSessionId: string) => Promise<readonly unknown[]>;
  /** Tests only. */
  indexWindowBytes?: number;
  /** Tests only. */
  readChunkBytes?: number;
}

/**
 * The only writer of Mimi's chat logs (one per Mimi Session).
 *
 * Writes are serialized and each is one append of whole lines, so a crash can
 * at most leave a torn last line, which readers skip and the next write closes
 * with a newline. An id is added once: a writer that repeats a row (a retried
 * report, a restarted Host) changes nothing. Ids are remembered from the last
 * few MiB of the file, far more than any retry spans.
 */
export class MimiChatLog {
  private readonly logs = new Map<string, Promise<SessionLog>>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: MimiChatLogOptions) {}

  /**
   * Adds rows whose ids are new; returns the lines written. `commit` runs once,
   * just before anything is written, and may still refuse the write by throwing.
   */
  append(
    petSessionId: string,
    entries: readonly unknown[],
    commit?: () => void,
  ): Promise<MimiChatLine[]> {
    return this.serial(petSessionId, async (log) => {
      const now = this.now();
      const lines: AddLine[] = [];
      const added = new Set<string>();
      let seq = log.lastSeq;
      // The first rows only explain the chat; failing to compute them is not
      // a reason to lose the write that asked.
      const first =
        log.lastSeq === 0 && !log.nothingFirst && this.options.firstRows
          ? await this.options.firstRows(petSessionId).catch(() => [])
          : [];
      if (log.lastSeq === 0 && !first.length) log.nothingFirst = true;
      for (const raw of [...first, ...entries]) {
        const entry = normalizeMimiChatEntryInput(raw);
        if (!entry || log.known.has(entry.id) || added.has(entry.id)) continue;
        added.add(entry.id);
        lines.push({ seq: ++seq, op: "add", entry: { ...entry, at: entry.at ?? now } });
      }
      await this.write(log, lines, commit);
      for (const line of lines) remember(log, line.entry.id, line.entry.delivery);
      return lines;
    });
  }

  /** Patches a known row; returns the line written, if any. */
  update(
    petSessionId: string,
    id: string,
    patch: unknown,
    commit?: () => void,
  ): Promise<MimiChatLine[]> {
    return this.serial(petSessionId, (log) =>
      this.patch(log, id, normalizeMimiChatPatch(patch), commit),
    );
  }

  /** Updates the delivery of the row that carries `key`; unknown keys change nothing. */
  delivery(
    petSessionId: string,
    key: string,
    update: MimiChatDeliveryUpdate,
    commit?: () => void,
  ): Promise<MimiChatLine[]> {
    return this.serial(petSessionId, async (log) => {
      const id = log.byKey.get(key);
      const current = id ? log.known.get(id)?.delivery : undefined;
      if (!id || !current) return [];
      const next = normalizeMimiChatDelivery({
        channel: current.channel,
        key: current.key,
        state: update.state,
        reason: update.reason,
        detail: update.detail,
        sentAt: update.sentAt ?? current.sentAt,
      });
      return next ? this.patch(log, id, { delivery: next }, commit) : [];
    });
  }

  /** Resolves once every write queued so far has settled. */
  async flush(): Promise<void> {
    await this.queue;
  }

  /** Rows added before `beforeSeq` (newest page when absent), oldest first. */
  async read(
    petSessionId: string,
    options: { beforeSeq?: number; limit?: number } = {},
  ): Promise<MimiChatPage> {
    const file = this.fileOf(petSessionId);
    const limit = Math.min(
      MIMI_CHAT_PAGE_MAX,
      Math.max(1, Math.trunc(options.limit ?? MIMI_CHAT_PAGE_DEFAULT)),
    );
    const beforeSeq =
      options.beforeSeq !== undefined && Number.isFinite(options.beforeSeq)
        ? options.beforeSeq
        : undefined;
    const readOnce = () =>
      readPage(file, {
        beforeSeq,
        limit,
        chunkBytes: this.options.readChunkBytes ?? READ_CHUNK_BYTES,
      });
    let page = await readOnce();
    // An empty chat is where the first rows go: a reader never sees it bare.
    if (!page.entries.length && beforeSeq === undefined && this.options.firstRows) {
      if ((await this.append(petSessionId, [])).length) page = await readOnce();
    }
    return { petSessionId, ...page };
  }

  private async patch(
    log: SessionLog,
    id: string,
    patch: MimiChatPatch | undefined,
    commit?: () => void,
  ): Promise<MimiChatLine[]> {
    const known = log.known.get(id);
    if (!known || !patch) return [];
    const kept = keepSentFinal(known, patch);
    if (!kept) return [];
    const line: SetLine = { seq: log.lastSeq + 1, op: "set", id, at: this.now(), patch: kept };
    await this.write(log, [line], commit);
    if ("delivery" in kept) remember(log, id, kept.delivery ?? undefined);
    return [line];
  }

  private serial<T>(petSessionId: string, run: (log: SessionLog) => Promise<T>): Promise<T> {
    const task = this.queue.then(async () => run(await this.load(petSessionId)));
    this.queue = task.catch(() => undefined);
    return task;
  }

  private load(petSessionId: string): Promise<SessionLog> {
    const file = this.fileOf(petSessionId);
    let log = this.logs.get(petSessionId);
    if (!log) {
      log = loadIndex(file, this.options.indexWindowBytes ?? INDEX_WINDOW_BYTES);
      this.logs.set(petSessionId, log);
      log.catch(() => this.logs.delete(petSessionId));
    }
    return log;
  }

  private async write(
    log: SessionLog,
    lines: readonly MimiChatLine[],
    commit?: () => void,
  ): Promise<void> {
    if (!lines.length) return;
    commit?.();
    await mkdir(dirname(log.file), { recursive: true });
    const body = `${log.endsWithNewline ? "" : "\n"}${lines
      .map((line) => JSON.stringify(line))
      .join("\n")}\n`;
    try {
      await appendFile(log.file, body, { encoding: "utf8", mode: 0o600 });
    } catch (error) {
      // A partial append may have left a torn line: close it on the next write.
      log.endsWithNewline = false;
      throw error;
    }
    log.endsWithNewline = true;
    log.lastSeq = lines[lines.length - 1]!.seq;
  }

  private fileOf(petSessionId: string): string {
    if (!SAFE_SESSION_ID.test(petSessionId)) throw new Error("Invalid Mimi Session id");
    return join(this.options.sessionsRootDir, MIMI_CHAT_DIR_NAME, `${petSessionId}.jsonl`);
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }
}

/** A delivered message stays delivered: a late failure report changes nothing. */
function keepSentFinal(known: KnownRow, patch: MimiChatPatch): MimiChatPatch | undefined {
  if (known.delivery?.state !== "sent" || !("delivery" in patch)) return patch;
  if (patch.delivery?.state === "sent") return patch;
  const { delivery: _dropped, ...rest } = patch;
  return Object.keys(rest).length ? rest : undefined;
}

function remember(log: SessionLog, id: string, delivery: MimiChatDelivery | undefined): void {
  const previousKey = log.known.get(id)?.delivery?.key;
  if (previousKey && log.byKey.get(previousKey) === id) log.byKey.delete(previousKey);
  log.known.set(id, delivery ? { delivery } : {});
  if (delivery?.key) log.byKey.set(delivery.key, id);
}

async function loadIndex(file: string, windowBytes: number): Promise<SessionLog> {
  const log: SessionLog = {
    file,
    lastSeq: 0,
    endsWithNewline: true,
    known: new Map(),
    byKey: new Map(),
  };
  const handle = await open(file, "r").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!handle) return log;
  try {
    const size = (await handle.stat()).size;
    if (size === 0) return log;
    let window = Math.min(size, windowBytes);
    for (;;) {
      const start = size - window;
      const buffer = Buffer.alloc(window);
      await handle.read(buffer, 0, window, start);
      log.endsWithNewline = buffer[window - 1] === 0x0a;
      const rawLines = buffer.toString("utf8").split("\n");
      if (start > 0) rawLines.shift();
      for (const raw of rawLines) {
        const line = raw.trim() ? parseMimiChatLine(raw) : undefined;
        if (!line) continue;
        log.lastSeq = Math.max(log.lastSeq, line.seq);
        if (line.op === "add") {
          if (!log.known.has(line.entry.id)) remember(log, line.entry.id, line.entry.delivery);
        } else if (log.known.has(line.id) && "delivery" in line.patch) {
          remember(log, line.id, line.patch.delivery ?? undefined);
        }
      }
      // A window holding no whole line (one huge line) cannot give the last seq.
      if (log.lastSeq > 0 || start === 0) return log;
      window = size;
    }
  } finally {
    await handle.close();
  }
}

async function readPage(
  file: string,
  options: { beforeSeq?: number; limit: number; chunkBytes: number },
): Promise<{ entries: MimiChatEntry[]; hasMore: boolean }> {
  const handle = await open(file, "r").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!handle) return { entries: [], hasMore: false };
  const adds: AddLine[] = [];
  const patches = new Map<string, SetLine[]>();
  let hasMore = false;
  // Returns true once a row beyond the page shows that older rows exist.
  const consume = (bytes: Buffer): boolean => {
    const raw = bytes.toString("utf8").trim();
    const line = raw ? parseMimiChatLine(raw) : undefined;
    if (!line) return false;
    if (line.op === "set") {
      const list = patches.get(line.id);
      if (list) list.push(line);
      else patches.set(line.id, [line]);
      return false;
    }
    if (options.beforeSeq !== undefined && line.seq >= options.beforeSeq) return false;
    if (adds.length >= options.limit) return true;
    adds.push(line);
    return false;
  };
  try {
    let position = (await handle.stat()).size;
    let carry = Buffer.alloc(0);
    // Walk the file backwards. Every patch of a row lies after the row, so by
    // the time the scan reaches a row it has seen all of the row's patches.
    scan: while (position > 0) {
      const length = Math.min(options.chunkBytes, position);
      position -= length;
      const chunk = Buffer.alloc(length);
      await handle.read(chunk, 0, length, position);
      const buffer = carry.length ? Buffer.concat([chunk, carry]) : chunk;
      let end = buffer.length;
      for (let index = buffer.length - 1; index >= 0; index -= 1) {
        if (buffer[index] !== 0x0a) continue;
        if (consume(buffer.subarray(index + 1, end))) {
          hasMore = true;
          break scan;
        }
        end = index;
      }
      carry = buffer.subarray(0, end);
      if (position === 0 && consume(carry)) hasMore = true;
    }
  } finally {
    await handle.close();
  }
  const seen = new Set<string>();
  const entries: MimiChatEntry[] = [];
  for (const line of adds.sort((a, b) => a.seq - b.seq)) {
    if (seen.has(line.entry.id)) continue;
    seen.add(line.entry.id);
    let entry = mimiChatEntryFromAdd(line);
    for (const set of (patches.get(entry.id) ?? []).sort((a, b) => a.seq - b.seq)) {
      entry = applyMimiChatPatch(entry, set.patch, set.seq);
    }
    entries.push(entry);
  }
  return { entries, hasMore };
}
