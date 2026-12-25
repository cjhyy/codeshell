import type { MobileAttachmentSummary } from "@cjhyy/code-shell-core";

export type MobileUploadProblem =
  | "tooLarge"
  | "noSpace"
  | "connection"
  | "mismatch"
  | "cancelled"
  | "left";

/** What the computer keeps of an upload that paused, for the same message to continue. */
export interface MobileUploadPart {
  sent: number;
  total: number;
  /** When the computer last confirmed `sent`. Missing when it never answered this attempt. */
  at?: number;
  /** Deletes it at once instead of leaving it to expire. Best effort. */
  release(): void;
}

/** Why files did not arrive, where the person can be told plainly. */
export class MobileUploadError extends Error {
  /** Set when the upload paused and the computer can have a part of it. */
  part?: MobileUploadPart;
  constructor(
    readonly problem: MobileUploadProblem,
    message: string = problem,
  ) {
    super(message);
  }
}

/** The connection or its ticket ended. The same input may ask again and continue. */
export class MobileUploadInterrupted extends Error {}

/** Reads one piece at a time, so a large file is never in memory as a whole. */
export interface MobileChunkSource {
  read(offset: number, length: number): Promise<Uint8Array<ArrayBuffer>>;
  sha256(): Promise<string>;
}

export interface MobileUploadTicket {
  clientId: string;
  uploadId: string;
  putUrl: string;
  expiresAt: number;
  /** Bytes the computer already confirmed for a resumable upload. */
  receivedBytes?: number;
}

export type MobileUploadFetch = (...args: Parameters<typeof fetch>) => ReturnType<typeof fetch>;
export type MobileUploadProgress = { sent: number; total: number; waiting: boolean };

/** One authenticated connection an upload can use until it is replaced. */
export interface MobileUploadLink {
  prepare(files: MobileAttachmentSummary[]): Promise<MobileUploadTicket[]>;
  fetch: MobileUploadFetch;
  current(): boolean;
  /** Aborts a request in flight when the connection is lost. */
  lost: AbortSignal;
}

export interface MobileResumableUpload {
  maxBytes: number;
  chunkBytes: number;
  /** Waits for a usable connection. Throws once this message can no longer be sent. */
  connect(): Promise<MobileUploadLink>;
  /** Stops at once. A `MobileUploadError` as its reason says why, otherwise it was cancelled. */
  cancel?: AbortSignal;
  onProgress?(progress: MobileUploadProgress): void;
}

/** Best effort. What is not reached expires on the computer. */
export function discardUploads(fetch: MobileUploadFetch, putUrls: string[]): void {
  for (const putUrl of putUrls)
    void (async () => fetch(putUrl, { method: "DELETE", credentials: "same-origin" }))().catch(
      () => {},
    );
}

const MIN_CHUNK_BYTES = 256 * 1024;
/** Chunks should take about this long: long enough to be efficient, short enough
 *  to leave the line to chat and approvals and to lose little when it breaks. */
const FAST_CHUNK_MS = 1_000;
const SLOW_CHUNK_MS = 4_000;
const REQUEST_TIMEOUT_MS = 120_000;
/** Attempts in a row that confirmed no new byte while the computer was connected. */
const MAX_IDLE_ATTEMPTS = 8;

type Item = { metadata: MobileAttachmentSummary; source: MobileChunkSource };

/**
 * Send files one chunk at a time and return their tickets once the computer
 * verified every one. A lost connection only pauses: the next one continues
 * from the bytes the computer confirmed. So does the next send of the same
 * message after the person left its conversation.
 */
export async function uploadResumable(
  items: Item[],
  upload: MobileResumableUpload,
): Promise<MobileUploadTicket[]> {
  const { cancel } = upload;
  const files = items.map(({ metadata }) => metadata);
  const total = files.reduce((sum, { size }) => sum + size, 0);
  const received = files.map(() => 0);
  const hashes = new Map<Item, Promise<string>>();
  let link: MobileUploadLink | undefined;
  let tickets: MobileUploadTicket[] = [];
  const least = Math.min(MIN_CHUNK_BYTES, upload.chunkBytes);
  let chunk = least;
  const smaller = () => Math.max(Math.floor(chunk / 2), least);
  let confirmed = 0;
  let confirmedAt: number | undefined;
  let idleAttempts = 0;

  const sent = () => received.reduce((sum, bytes) => sum + bytes, 0);
  const report = (waiting: boolean) => upload.onProgress?.({ sent: sent(), total, waiting });
  const stopped = () =>
    cancel?.reason instanceof MobileUploadError
      ? cancel.reason
      : new MobileUploadError("cancelled");
  let stop = () => {};
  const cancelled = new Promise<never>((_, reject) => {
    stop = () => reject(stopped());
  });
  cancelled.catch(() => {});
  cancel?.addEventListener("abort", stop);
  const orCancelled = <T>(work: Promise<T>) => Promise.race([work, cancelled]);
  const discard = (over: MobileUploadLink, unused: MobileUploadTicket[]) =>
    discardUploads(
      over.fetch,
      unused.map(({ putUrl }) => putUrl),
    );
  let discarded = false;

  const put = async (
    over: MobileUploadLink,
    ticket: MobileUploadTicket,
    type: string,
    headers: Record<string, string>,
    body?: Uint8Array<ArrayBuffer>,
  ): Promise<{ status: number; received: number; complete: boolean }> => {
    const request = new AbortController();
    const abort = () => request.abort();
    const timer = setTimeout(abort, REQUEST_TIMEOUT_MS);
    const signals = [over.lost, cancel];
    for (const signal of signals) {
      if (signal?.aborted) abort();
      signal?.addEventListener("abort", abort);
    }
    try {
      const response = await over.fetch(ticket.putUrl, {
        method: "PUT",
        headers: { "Content-Type": type, ...headers },
        // Native fetch takes whole buffers: never send more than this chunk.
        ...(body && {
          body: body.byteLength === body.buffer.byteLength ? body.buffer : body.slice().buffer,
        }),
        credentials: "same-origin",
        signal: request.signal,
      });
      const { status } = response;
      if (status === 200 || status === 409) {
        const reply = (await response.json()) as { received?: unknown; complete?: unknown };
        if (typeof reply?.received !== "number") throw new Error("unexpected upload reply");
        return { status, received: reply.received, complete: reply.complete === true };
      }
      if (status === 413) throw new MobileUploadError("tooLarge");
      if (status === 507) throw new MobileUploadError("noSpace");
      if (status === 422) throw new MobileUploadError("mismatch");
      if (status === 400 || status === 415) throw new MobileUploadError("mismatch");
      throw new Error(`upload failed (${status})`);
    } catch (error) {
      if (cancel?.aborted) throw stopped();
      if (error instanceof MobileUploadError) throw error;
      throw new MobileUploadInterrupted(error instanceof Error ? error.message : String(error));
    } finally {
      clearTimeout(timer);
      for (const signal of signals) signal?.removeEventListener("abort", abort);
    }
  };

  const transfer = async (over: MobileUploadLink, index: number) => {
    const item = items[index]!;
    const { size, mime } = item.metadata;
    const ticket = tickets[index]!;
    const step = (reply: { status: number; received: number }) => {
      if (!Number.isSafeInteger(reply.received) || reply.received < 0 || reply.received > size)
        throw new MobileUploadInterrupted("unexpected upload position");
      // The computer knows better than this side what arrived.
      received[index] = reply.received;
      confirmedAt = Date.now();
      report(false);
    };
    for (let realigned = 0; received[index]! < size; ) {
      if (!over.current()) throw new MobileUploadInterrupted("connection changed");
      const start = received[index]!;
      const end = Math.min(start + chunk, size);
      let bytes: Uint8Array<ArrayBuffer>;
      try {
        bytes = await item.source.read(start, end - start);
      } catch {
        throw new MobileUploadError("mismatch");
      }
      if (bytes.byteLength !== end - start) throw new MobileUploadError("mismatch");
      const began = Date.now();
      const reply = await put(
        over,
        ticket,
        mime,
        { "Content-Range": `bytes ${start}-${end - 1}/${size}` },
        bytes,
      );
      step(reply);
      if (received[index]! <= start && ++realigned > 3)
        throw new MobileUploadInterrupted("nothing new is confirmed");
      const took = Date.now() - began;
      if (took < FAST_CHUNK_MS) chunk = Math.min(chunk * 2, upload.chunkBytes);
      else if (took > SLOW_CHUNK_MS) chunk = smaller();
    }
    let hash = hashes.get(item);
    if (!hash) hashes.set(item, (hash = item.source.sha256()));
    const sha256 = await hash.catch(() => {
      throw new MobileUploadError("mismatch");
    });
    const reply = await put(over, ticket, mime, {
      "Content-Range": `bytes */${size}`,
      "X-Content-SHA256": sha256,
    });
    step(reply);
    if (!reply.complete) throw new MobileUploadInterrupted("upload is not complete");
  };

  try {
    for (;;) {
      if (cancel?.aborted) throw stopped();
      try {
        const over = (link = await orCancelled(upload.connect()));
        const preparing = over.prepare(files);
        cancelled.catch(() =>
          preparing
            .then((late) => {
              // They took the place of the earlier tickets, also for a part that is kept.
              if (discarded) discard(over, late);
              else tickets = late;
            })
            .catch(() => {}),
        );
        tickets = await orCancelled(preparing);
        if (
          tickets.length !== files.length ||
          tickets.some(
            ({ clientId, uploadId, putUrl, receivedBytes }, index) =>
              clientId !== files[index]!.clientId ||
              putUrl !== `/api/mobile/uploads/${uploadId}` ||
              typeof receivedBytes !== "number",
          )
        )
          throw new Error("Invalid work attachment tickets");
        tickets.forEach(({ receivedBytes }, index) => (received[index] = receivedBytes!));
        confirmedAt = Date.now();
        // A computer that restarted begins again. What it takes from here on is progress.
        confirmed = Math.min(confirmed, sent());
        report(false);
        for (const index of items.keys()) await transfer(over, index);
        // Tickets belong to the connection that asked for them.
        if (over.current()) return tickets;
      } catch (error) {
        if (!(error instanceof MobileUploadInterrupted)) throw error;
        if (sent() > confirmed) {
          confirmed = sent();
          idleAttempts = 0;
        }
        if (++idleAttempts > MAX_IDLE_ATTEMPTS) throw new MobileUploadError("connection");
        chunk = smaller();
        report(true);
        await orCancelled(
          new Promise<void>((resolve) =>
            setTimeout(resolve, Math.min(250 * 2 ** idleAttempts, 8_000)),
          ),
        );
      }
    }
  } catch (error) {
    // The same input can still continue after these. Its files expire otherwise.
    const paused =
      error instanceof MobileUploadError &&
      (error.problem === "connection" || error.problem === "left");
    const release = () => {
      discarded = true;
      if (link) discard(link, tickets);
    };
    if (!paused) release();
    // Tickets still on their way already replaced those of an earlier attempt.
    else if (link) error.part = { sent: sent(), total, at: confirmedAt, release };
    throw error;
  } finally {
    cancel?.removeEventListener("abort", stop);
  }
}
