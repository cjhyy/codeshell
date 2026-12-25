import { afterEach, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MOBILE_UPLOAD_CHUNK_BYTES,
  MAX_MOBILE_LARGE_UPLOAD_BYTES,
} from "../packages/server/src/mobile-remote/mobile-limits";
import { MobileUploadService } from "../packages/server/src/mobile-remote/mobile-upload-service";
import { prepareMobileAttachments } from "../packages/web/src/lib/mobileAttachments";
import {
  MobileUploadError,
  MobileUploadInterrupted,
  type MobileUploadLink,
  type MobileUploadProgress,
} from "../packages/web/src/lib/mobileChunkUpload";

/** The phone's upload loop against the computer's real upload service. */
const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const done of cleanup.splice(0).reverse()) await done();
});
const MiB = 1024 * 1024;
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const key = {
  hostId: "host",
  projectId: "project",
  sessionId: "session",
  inputId: "input",
  operationId: "input",
};

async function setup() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "cs-phone-upload-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const disk = { free: Number.MAX_SAFE_INTEGER };
  const service = new MobileUploadService({ rootDir: root, freeBytes: () => disk.free });
  cleanup.push(() => service.dispose());
  await service.ready();
  const server = createServer(
    (req, res) => void service.acceptPut(req.url!.split("/").pop()!, req, res),
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const { port } = server.address() as { port: number };

  const state = { viewer: 0, puts: [] as string[], progress: [] as MobileUploadProgress[] };
  let line = new AbortController();
  /** Runs before each chunk; the tests break the connection here. */
  let before: (put: number) => void | Promise<void> = () => {};
  /** Runs once the computer issued tickets, before the phone hears of them. */
  let prepared: () => void | Promise<void> = () => {};
  let cancel = new AbortController();
  return {
    root,
    disk,
    service,
    state,
    get cancel() {
      return cancel;
    },
    /** The next send has its own way to stop. */
    again: () => (cancel = new AbortController()),
    onChunk: (run: typeof before) => (before = run),
    onPrepared: (run: typeof prepared) => (prepared = run),
    drop: () => line.abort(),
    owner: () => ({ ...key, viewerId: "viewer-" + state.viewer }),
    send(files: Array<{ name: string; bytes: Uint8Array; sha256?: string }>) {
      return prepareMobileAttachments(
        files.map(({ name, bytes, sha256 }) => ({
          clientId: name,
          kind: "file",
          file: {
            kind: "native-file",
            name,
            type: "application/zip",
            size: bytes.byteLength,
            arrayBuffer: async () => {
              throw new Error("a large file must never be read as a whole");
            },
            chunks: {
              read: async (offset, length) => {
                expect(length).toBeLessThanOrEqual(MOBILE_UPLOAD_CHUNK_BYTES);
                return new Uint8Array(bytes.slice(offset, offset + length));
              },
              sha256: async () => sha256 ?? sha(bytes),
            },
          },
        })),
        {
          beginUpload: async () => {
            throw new Error("unused");
          },
          fetch: async () => {
            throw new Error("unused");
          },
          resumable: {
            maxBytes: MAX_MOBILE_LARGE_UPLOAD_BYTES,
            chunkBytes: MOBILE_UPLOAD_CHUNK_BYTES,
            cancel: cancel.signal,
            onProgress: (progress) => void state.progress.push(progress),
            async connect(): Promise<MobileUploadLink> {
              const mine = (line = new AbortController());
              const viewerId = "viewer-" + ++state.viewer;
              return {
                lost: mine.signal,
                current: () => !mine.signal.aborted,
                async prepare(metadata) {
                  const tickets = service.beginForInput(
                    "phone",
                    { ...key, viewerId },
                    metadata,
                    true,
                  );
                  await prepared();
                  return tickets;
                },
                async fetch(url, init) {
                  if (init?.method === "PUT") {
                    const range = (init.headers as Record<string, string>)["Content-Range"]!;
                    state.puts.push(range);
                    await before(state.puts.length);
                  }
                  return fetch(`http://127.0.0.1:${port}${String(url)}`, init);
                },
              };
            },
          },
        },
      );
    },
  };
}
const content = (size: number) => new Uint8Array(randomBytes(size));

test("several files arrive complete and in order, with progress and one request at a time", async () => {
  const f = await setup();
  const files = [
    { name: "a.zip", bytes: content(5 * MiB + 123) },
    { name: "empty.zip", bytes: new Uint8Array() },
    { name: "b.zip", bytes: content(700_000) },
  ];
  let open = 0;
  f.onChunk(async () => {
    expect(++open).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 1));
    open--;
  });
  const descriptors = await f.send(files);
  for (const [index, { name, bytes }] of files.entries()) {
    const descriptor = descriptors[index]!;
    if (descriptor.transport !== "upload") throw new Error("expected an upload");
    const claim = f.service.claim("phone", descriptor.uploadId, f.owner());
    expect(claim.name).toBe(name);
    expect(sha(readFileSync(claim.path))).toBe(sha(bytes));
  }
  const { progress } = f.state;
  expect(progress.at(-1)).toEqual({
    sent: 5 * MiB + 700_123,
    total: 5 * MiB + 700_123,
    waiting: false,
  });
  expect(progress.map(({ sent }) => sent)).toEqual(
    progress.map(({ sent }) => sent).sort((a, b) => a - b),
  );
});

test("a lost connection pauses the upload, and the next one continues from the confirmed byte", async () => {
  const f = await setup();
  const bytes = content(3 * MiB);
  f.onChunk((put) => {
    if (put === 2 || put === 4) f.drop();
  });
  const [descriptor] = await f.send([{ name: "a.zip", bytes }]);
  expect(f.state.viewer).toBe(3);
  // The first chunk was sent once; nothing started again from zero.
  expect(f.state.puts.filter((range) => range.startsWith("bytes 0-"))).toHaveLength(1);
  expect(f.state.progress.some(({ waiting }) => waiting)).toBe(true);
  if (descriptor?.transport !== "upload") throw new Error("expected an upload");
  expect(() =>
    f.service.claim("phone", descriptor.uploadId, { ...key, viewerId: "viewer-1" }),
  ).toThrow();
  const claim = f.service.claim("phone", descriptor.uploadId, f.owner());
  expect(sha(readFileSync(claim.path))).toBe(sha(bytes));
}, 20_000);

test("cancel stops at once and removes what arrived", async () => {
  const f = await setup();
  f.onChunk((put) => {
    if (put === 2) f.cancel.abort();
  });
  await expect(f.send([{ name: "a.zip", bytes: content(3 * MiB) }])).rejects.toMatchObject({
    problem: "cancelled",
  });
  expect(f.state.puts).toHaveLength(2);
  for (let i = 0; i < 100 && readdirSync(f.root).length; i++)
    await new Promise((resolve) => setTimeout(resolve, 20));
  expect(readdirSync(f.root)).toEqual([]);
});

test("a full disk and a changed file end the upload with their own reason", async () => {
  const f = await setup();
  await expect(
    f.send([{ name: "a.zip", bytes: content(1000), sha256: "0".repeat(64) }]),
  ).rejects.toMatchObject({ problem: "mismatch" });
  f.onChunk(() => {
    f.disk.free = MiB;
  });
  await expect(f.send([{ name: "a.zip", bytes: content(MiB) }])).rejects.toMatchObject({
    problem: "noSpace",
  });
});

test("a line that confirms nothing new is not asked again and again", async () => {
  const f = await setup();
  withoutPauses();
  let requests = 0;
  const answer = globalThis.fetch;
  globalThis.fetch = (async () => {
    if (++requests > 200) throw new MobileUploadError("mismatch");
    return Response.json({ received: 0, complete: false });
  }) as unknown as typeof fetch;
  cleanup.push(() => void (globalThis.fetch = answer));
  await expect(f.send([{ name: "a.zip", bytes: content(10) }])).rejects.toMatchObject({
    problem: "connection",
  });
  expect(requests).toBeLessThan(50);
});

test("a connection that never delivers a byte is given up, and too much is refused before it starts", async () => {
  const f = await setup();
  const over = MAX_MOBILE_LARGE_UPLOAD_BYTES + 1;
  await expect(
    f.send([{ name: "a.zip", bytes: { byteLength: over } as Uint8Array }]),
  ).rejects.toMatchObject({ problem: "tooLarge" });
  expect(f.state.viewer).toBe(0);
  withoutPauses();
  f.onChunk(() => {
    throw new MobileUploadInterrupted("no route");
  });
  await expect(f.send([{ name: "a.zip", bytes: content(10) }])).rejects.toMatchObject({
    problem: "connection",
  });
  expect(f.state.puts).toHaveLength(9);
});

/** Run the pauses between attempts at once, and leave the server's own timers alone. */
function withoutPauses() {
  const pauses = new Set([500, 1000, 2000, 4000, 8000]);
  const timer = globalThis.setTimeout;
  globalThis.setTimeout = ((run: () => void, ms?: number, ...rest: []) =>
    timer(run, ms && pauses.has(ms) ? 0 : ms, ...rest)) as typeof setTimeout;
  cleanup.push(() => void (globalThis.setTimeout = timer));
}

test("an upload given up for its connection keeps what arrived for the same input", async () => {
  const f = await setup();
  withoutPauses();
  const files = [{ name: "a.zip", bytes: content(3 * MiB) }];
  let broken = true;
  f.onChunk((put) => {
    if (broken && put > 2) throw new MobileUploadInterrupted("no route");
  });
  await expect(f.send(files)).rejects.toMatchObject({ problem: "connection" });
  const before = f.state.puts.length;
  broken = false;
  const [descriptor] = await f.send(files);
  expect(f.state.puts.slice(before)[0]).toMatch(/^bytes 786432-/);
  if (descriptor?.transport !== "upload") throw new Error("expected an upload");
  const claim = f.service.claim("phone", descriptor.uploadId, f.owner());
  expect(sha(readFileSync(claim.path))).toBe(sha(files[0]!.bytes));
}, 20_000);

test("progress after the computer restarted counts as progress", async () => {
  const f = await setup();
  withoutPauses();
  const bytes = content(6 * MiB);
  let restarted = false;
  f.onChunk(async (put) => {
    if (!restarted && put === 7) {
      restarted = true;
      await f.service.cancelActiveTransfers();
      f.drop();
    } else if (restarted && put % 2) f.drop();
  });
  const [descriptor] = await f.send([{ name: "a.zip", bytes }]);
  if (descriptor?.transport !== "upload") throw new Error("expected an upload");
  const claim = f.service.claim("phone", descriptor.uploadId, f.owner());
  expect(sha(readFileSync(claim.path))).toBe(sha(bytes));
}, 30_000);

test("an upload the person left keeps its part until it continues or is released", async () => {
  for (const goOn of [true, false]) {
    const f = await setup();
    const files = [{ name: "a.zip", bytes: content(3 * MiB) }];
    f.onChunk((put) => {
      if (put === 3) f.cancel.abort(new MobileUploadError("left"));
    });
    const error: MobileUploadError = await f.send(files).then(
      () => undefined as never,
      (reason) => reason,
    );
    expect(error).toMatchObject({ problem: "left", part: { total: 3 * MiB } });
    expect(error.part!.sent).toBe(768 * 1024);
    expect(f.state.puts).toHaveLength(3);
    expect(readdirSync(f.root)).toHaveLength(1);
    if (goOn) {
      const [ticket] = f.service.beginForInput(
        "phone",
        f.owner(),
        [{ clientId: "a.zip", name: "a.zip", mime: "application/zip", size: 3 * MiB }],
        true,
      );
      expect(ticket!.receivedBytes).toBeGreaterThanOrEqual(error.part!.sent);
    } else {
      error.part!.release();
      for (let i = 0; i < 100 && readdirSync(f.root).length; i++)
        await new Promise((resolve) => setTimeout(resolve, 20));
      expect(readdirSync(f.root)).toEqual([]);
    }
  }
}, 20_000);

test("a part whose next tickets were still on their way is released with them", async () => {
  const f = await setup();
  const files = [{ name: "a.zip", bytes: content(3 * MiB) }];
  const left = () => f.cancel.abort(new MobileUploadError("left"));
  const pause = () =>
    f.send(files).then(
      () => undefined as never,
      (reason: MobileUploadError) => reason,
    );
  f.onChunk((put) => put === 3 && left());
  const before = Date.now();
  const first = await pause();
  expect(first.part!.at).toBeGreaterThanOrEqual(before);
  // The person comes back, sends, and leaves again before the computer answers.
  f.again();
  let answer = () => {};
  f.onPrepared(() => {
    left();
    return new Promise<void>((resolve) => (answer = resolve));
  });
  const second = await pause();
  expect(second).toMatchObject({ problem: "left", part: { at: undefined } });
  second.part!.release();
  answer();
  for (let i = 0; i < 100 && readdirSync(f.root).length; i++)
    await new Promise((resolve) => setTimeout(resolve, 20));
  expect(readdirSync(f.root)).toEqual([]);
}, 20_000);
