import { afterEach, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
  openSync,
  writeSync,
  closeSync,
} from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stageFileFromSpool } from "../attachment-service.js";
import { materializeMobileAttachments } from "./mobile-attachments.js";
import {
  MAX_MOBILE_ATTACHMENT_TOTAL_BYTES,
  MAX_MOBILE_LARGE_UPLOAD_BYTES,
  MOBILE_UPLOAD_CHUNK_BYTES,
  MOBILE_UPLOAD_DISK_MARGIN_BYTES,
  MOBILE_UPLOAD_DISK_RESERVE_BYTES,
} from "./mobile-limits.js";
import { parseMobileClientEvent } from "./mobile-client-event-validator.js";
import {
  MOBILE_UPLOAD_TTL_MS,
  MobileUploadService,
  RESUMABLE_UPLOAD_IDLE_MS,
  RESUMABLE_UPLOAD_MAX_MS,
} from "./mobile-upload-service.js";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const done of cleanup.splice(0).reverse()) await done();
});
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const MiB = 1024 * 1024;
const DEVICE = "phone";
const owner = {
  viewerId: "first-connection",
  hostId: "host",
  projectId: "project",
  sessionId: "session",
  inputId: "input",
  operationId: "input",
};
const file = (size: number, clientId = "file") => ({
  clientId,
  name: clientId + ".zip",
  mime: "application/zip",
  size,
});

async function setup(free: () => number | undefined = () => undefined) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "cs-large-upload-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const clock = { now: Date.now() };
  const rootDir = join(root, "spool");
  const options = { rootDir, now: () => clock.now, cleanupIntervalMs: 0, freeBytes: free };
  const service = new MobileUploadService(options);
  cleanup.push(() => service.dispose());
  await service.ready();
  const server: Server = createServer(
    (req, res) => void service.acceptPut(req.url!.split("/").pop()!, req, res),
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const { port } = server.address() as { port: number };
  const call = async (
    uploadId: string,
    range: string,
    body?: Uint8Array<ArrayBuffer>,
    headers: Record<string, string> = {},
    method = "PUT",
  ) => {
    const response = await fetch(`http://127.0.0.1:${port}/${uploadId}`, {
      method,
      headers: { "content-type": "application/zip", "content-range": range, ...headers },
      body,
    });
    const text = await response.text();
    return { status: response.status, ...(text.startsWith("{") ? JSON.parse(text) : { text }) };
  };
  const chunk = (uploadId: string, bytes: Uint8Array<ArrayBuffer>, start: number, end: number) =>
    call(uploadId, `bytes ${start}-${end - 1}/${bytes.length}`, bytes.slice(start, end));
  const finish = (uploadId: string, size: number, hash: string) =>
    call(uploadId, `bytes */${size}`, undefined, { "x-content-sha256": hash });
  return { root, rootDir, options, clock, service, port, call, chunk, finish };
}
const content = (size: number) => new Uint8Array(randomBytes(size));

test("chunks are confirmed one by one, repeated chunks change nothing, and only the verified file is usable", async () => {
  const f = await setup();
  const bytes = content(300_000);
  const [ticket] = f.service.beginForInput(DEVICE, owner, [file(bytes.length)], true);
  expect(ticket!.receivedBytes).toBe(0);
  const id = ticket!.uploadId;
  expect(await f.chunk(id, bytes, 0, 100_000)).toMatchObject({ status: 200, received: 100_000 });
  expect(await f.chunk(id, bytes, 0, 100_000)).toMatchObject({ status: 409, received: 100_000 });
  expect(await f.chunk(id, bytes, 200_000, 300_000)).toMatchObject({
    status: 409,
    received: 100_000,
  });
  expect(await f.call(id, `bytes */${bytes.length}`)).toMatchObject({
    status: 200,
    received: 100_000,
    complete: false,
  });
  expect(await f.finish(id, bytes.length, sha(bytes))).toMatchObject({ status: 409 });
  expect(await f.chunk(id, bytes, 100_000, 300_000)).toMatchObject({ received: 300_000 });
  expect(() => f.service.claim(DEVICE, id, owner)).toThrow("not ready");
  for (let i = 0; i < 2; i++)
    expect(await f.finish(id, bytes.length, sha(bytes))).toMatchObject({
      status: 200,
      complete: true,
    });
  const claim = f.service.claim(DEVICE, id, owner);
  expect(claim).toMatchObject({ size: bytes.length, sha256: sha(bytes) });
  expect(sha(readFileSync(claim.path))).toBe(sha(bytes));
});

test("a wrong hash deletes the file, and bad requests are refused without harm", async () => {
  const f = await setup();
  const bytes = content(1000);
  const [ticket] = f.service.beginForInput(DEVICE, owner, [file(bytes.length)], true);
  const id = ticket!.uploadId;
  expect((await f.call(id, "bytes 0-9/999", bytes.slice(0, 10))).status).toBe(400);
  expect((await f.call(id, "junk", bytes)).status).toBe(400);
  expect((await f.call(id, "bytes 0-9/1000", bytes.slice(0, 11))).status).toBe(400);
  await f.chunk(id, bytes, 0, 1000);
  expect((await f.finish(id, 1000, "0".repeat(64))).status).toBe(422);
  expect((await f.finish(id, 1000, sha(bytes))).status).toBe(404);
  expect(readdirSync(f.rootDir)).toEqual([]);
  const [big] = f.service.beginForInput(DEVICE, owner, [file(5 * MiB)], true);
  const chunk = content(MOBILE_UPLOAD_CHUNK_BYTES + 1);
  expect(
    (await f.call(big!.uploadId, `bytes 0-${chunk.length - 1}/${5 * MiB}`, chunk)).status,
  ).toBe(413);
});

test("a late request with another hash cannot take a file from a sent message", async () => {
  const f = await setup();
  const bytes = content(1000);
  const queue = { hostId: owner.hostId, sessionId: owner.sessionId };
  const [ticket] = f.service.beginForInput(DEVICE, owner, [file(1000)], true);
  const id = ticket!.uploadId;
  await f.chunk(id, bytes, 0, 1000);
  await f.finish(id, 1000, sha(bytes));
  expect(f.service.holdQueued(DEVICE, queue, new Map([[id, owner.inputId]]))).toBe(true);
  expect((await f.finish(id, 1000, "0".repeat(64))).status).toBe(409);
  const claim = f.service.claim(DEVICE, id, owner);
  expect((await f.finish(id, 1000, "0".repeat(64))).status).toBe(409);
  expect(sha(readFileSync(claim.path))).toBe(sha(bytes));
  await f.service.finalize(DEVICE, id, claim.claimId);
  expect(readdirSync(f.rootDir)).toEqual([]);
});

test("an empty file completes without a chunk", async () => {
  const f = await setup();
  const [ticket] = f.service.beginForInput(DEVICE, owner, [file(0)], true);
  expect(await f.finish(ticket!.uploadId, 0, sha(new Uint8Array()))).toMatchObject({
    complete: true,
  });
  expect(f.service.claim(DEVICE, ticket!.uploadId, owner).size).toBe(0);
});

test("a broken request keeps its confirmed bytes, and the input continues under a new ticket", async () => {
  const f = await setup();
  const bytes = content(400_000);
  const [first] = f.service.beginForInput(DEVICE, owner, [file(bytes.length)], true);
  await f.chunk(first!.uploadId, bytes, 0, 100_000);
  // The connection dies in the middle of the second chunk.
  await new Promise<void>((resolve) => {
    const req = httpRequest({
      port: f.port,
      path: "/" + first!.uploadId,
      method: "PUT",
      headers: {
        "content-type": "application/zip",
        "content-range": `bytes 100000-399999/${bytes.length}`,
        "content-length": 300_000,
      },
    });
    req.on("error", () => resolve());
    req.write(bytes.slice(100_000, 150_000));
    setTimeout(() => req.destroy(), 150);
  });
  const again = { ...owner, viewerId: "second-connection" };
  // Another input, device or file never inherits the bytes.
  expect(() => f.service.beginForInput(DEVICE, again, [file(9)], true)).toThrow("already exist");
  expect(
    f.service.beginForInput(DEVICE, { ...again, inputId: "other" }, [file(bytes.length)], true)[0]!
      .receivedBytes,
  ).toBe(0);
  expect(
    f.service.beginForInput("stranger", again, [file(bytes.length)], true)[0]!.receivedBytes,
  ).toBe(0);
  const [second] = f.service.beginForInput(DEVICE, again, [file(bytes.length)], true);
  expect(second!.uploadId).not.toBe(first!.uploadId);
  const { received } = await f.call(second!.uploadId, `bytes */${bytes.length}`);
  expect(received).toBeGreaterThanOrEqual(100_000);
  expect(received).toBeLessThanOrEqual(150_000);
  expect((await f.chunk(first!.uploadId, bytes, received, 400_000)).status).toBe(404);
  await f.chunk(second!.uploadId, bytes, received, 400_000);
  await f.finish(second!.uploadId, bytes.length, sha(bytes));
  // Complete files move on as well.
  const [third] = f.service.beginForInput(DEVICE, owner, [file(bytes.length)], true);
  expect(third!.receivedBytes).toBe(bytes.length);
  expect(() => f.service.claim(DEVICE, second!.uploadId, again)).toThrow();
  expect(() => f.service.claim(DEVICE, third!.uploadId, again)).toThrow("another work input");
  const claim = f.service.claim(DEVICE, third!.uploadId, owner);
  expect(sha(readFileSync(claim.path))).toBe(sha(bytes));
  expect(() => f.service.beginForInput(DEVICE, owner, [file(bytes.length)], true)).toThrow(
    "already exist",
  );
});

test("a room input resumes the same way, but not once its message is queued", async () => {
  const f = await setup();
  const bytes = content(2000);
  const room = { roomId: "room", inputId: "input" };
  const first = f.service.begin(DEVICE, file(2000), room, true);
  await f.chunk(first.uploadId, bytes, 0, 500);
  const second = f.service.begin(DEVICE, file(2000), room, true);
  expect(second.receivedBytes).toBe(500);
  expect(f.service.begin(DEVICE, file(2000), { ...room, roomId: "x" }, true).receivedBytes).toBe(0);
  await f.chunk(second.uploadId, bytes, 500, 2000);
  await f.finish(second.uploadId, 2000, sha(bytes));
  f.service.retain(DEVICE, second.uploadId, undefined, room);
  expect(f.service.begin(DEVICE, file(2000), room, true).receivedBytes).toBe(0);
  expect((await f.call(second.uploadId, "", undefined, {}, "DELETE")).status).toBe(409);
  expect(f.service.claim(DEVICE, second.uploadId, undefined, room).size).toBe(2000);
});

test("progress keeps every file of the message alive; silence and the hard limit end it", async () => {
  const f = await setup();
  const bytes = content(10_000);
  const [done, slow] = f.service.beginForInput(
    DEVICE,
    owner,
    [file(10_000, "done"), file(10_000, "slow")],
    true,
  );
  await f.chunk(done!.uploadId, bytes, 0, 10_000);
  await f.finish(done!.uploadId, 10_000, sha(bytes));
  for (let i = 0; i < 5; i++) {
    f.clock.now += RESUMABLE_UPLOAD_IDLE_MS - 1000;
    expect((await f.chunk(slow!.uploadId, bytes, i * 100, i * 100 + 100)).status).toBe(200);
    await f.service.cleanupExpired();
  }
  // The finished file is still there for the slow one.
  expect((await f.finish(done!.uploadId, 10_000, sha(bytes))).status).toBe(200);
  f.clock.now += RESUMABLE_UPLOAD_IDLE_MS + 1;
  await f.service.cleanupExpired();
  expect((await f.call(slow!.uploadId, "bytes */10000")).status).toBe(404);
  expect(readdirSync(f.rootDir)).toEqual([]);

  const [long] = f.service.beginForInput(DEVICE, owner, [file(10_000)], true);
  const start = f.clock.now;
  let position = 0;
  let status = 200;
  while (status === 200 && position < 100) {
    status = (await f.chunk(long!.uploadId, bytes, position, ++position)).status;
    f.clock.now += RESUMABLE_UPLOAD_IDLE_MS / 2;
  }
  expect(status).toBe(404);
  expect(f.clock.now - start).toBeLessThan(RESUMABLE_UPLOAD_MAX_MS + RESUMABLE_UPLOAD_IDLE_MS);
});

test("cancel, revocation and restart delete the bytes; a lapsed grant only pauses them", async () => {
  const f = await setup();
  const bytes = content(1000);
  const begin = () => f.service.beginForInput(DEVICE, owner, [file(1000)], true)[0]!;
  const cancelled = begin().uploadId;
  await f.chunk(cancelled, bytes, 0, 500);
  expect((await f.call(cancelled, "", undefined, {}, "DELETE")).status).toBe(204);
  expect(readdirSync(f.rootDir)).toEqual([]);

  const paused = begin().uploadId;
  await f.chunk(paused, bytes, 0, 500);
  await f.service.revokeDevice(DEVICE, true);
  expect((await f.chunk(paused, bytes, 500, 1000)).status).toBe(404);
  expect(begin).toThrow("revoked");
  expect(readdirSync(f.rootDir)).toHaveLength(1);
  f.service.restoreDevice(DEVICE);
  expect(begin().receivedBytes).toBe(500);

  await f.service.revokeDevice(DEVICE, true);
  await f.service.revokeDevice(DEVICE);
  expect(readdirSync(f.rootDir)).toEqual([]);
  f.service.restoreDevice(DEVICE);

  await f.chunk(begin().uploadId, bytes, 0, 500);
  expect(readdirSync(f.rootDir)).toHaveLength(1);
  f.clock.now += RESUMABLE_UPLOAD_IDLE_MS;
  // A computer that restarted knows no tickets; what they left is an orphan.
  const next = new MobileUploadService(f.options);
  cleanup.push(() => next.dispose());
  await next.ready();
  expect(readdirSync(f.rootDir)).toEqual([]);
});

test("disk space is checked with a reserve before accepting and while writing", async () => {
  const size = MAX_MOBILE_ATTACHMENT_TOTAL_BYTES + 1;
  let free = MOBILE_UPLOAD_DISK_RESERVE_BYTES + 2 * size;
  const f = await setup(() => free);
  const bytes = new Uint8Array(size);
  const begin = (size: number) => f.service.beginForInput(DEVICE, owner, [file(size)], true);
  expect(() => begin(size + 1)).toThrow("free disk space");
  const [ticket] = begin(size);
  free -= 1;
  expect((await f.chunk(ticket!.uploadId, bytes, 0, 500)).status).toBe(507);
  free += 1;
  expect((await f.chunk(ticket!.uploadId, bytes, 0, 500)).status).toBe(200);
  // The bytes on disk already count, so continuing needs less.
  free -= 500;
  expect(begin(size)[0]!.receivedBytes).toBe(500);
});

test("a message within 20 MiB needs only its own size and a margin, not the reserve", async () => {
  const size = MAX_MOBILE_ATTACHMENT_TOTAL_BYTES;
  let free = MOBILE_UPLOAD_DISK_MARGIN_BYTES + size;
  const f = await setup(() => free);
  const bytes = new Uint8Array(size);
  // What other messages still send does not count against it.
  free = Number.MAX_SAFE_INTEGER;
  f.service.beginForInput(DEVICE, { ...owner, inputId: "big" }, [file(200 * MiB)], true);
  free = MOBILE_UPLOAD_DISK_MARGIN_BYTES + size;
  const begin = () => f.service.beginForInput(DEVICE, owner, [file(size)], true)[0]!;
  const { uploadId } = begin();
  expect((await f.chunk(uploadId, bytes, 0, 500)).status).toBe(200);
  free -= 500;
  expect(begin().receivedBytes).toBe(500);
  free -= 1;
  expect(begin).toThrow("free disk space");
  free += 1;
  // The files of a room message are asked for one by one and count together.
  const room = { roomId: "room", inputId: "room-input" };
  f.service.begin(DEVICE, file(MiB, "a"), room, true);
  expect(() => f.service.begin(DEVICE, file(size, "b"), room, true)).toThrow("free disk space");
});

test("a phone that knows nothing of resumable uploads is served as before", async () => {
  const f = await setup(() => 0); // It was never asked for free space either.
  const bytes = content(5000);
  const { clientId, ...rest } = file(bytes.length);
  const roomInput = { roomId: "room", inputId: "input" };
  const event = { type: "attachment.upload.begin", clientId, ...rest, roomInput };
  expect(parseMobileClientEvent(event)).toEqual(event as never);
  expect(parseMobileClientEvent({ ...event, size: 20 * MiB + 1 })).toBeUndefined();
  const inRoom = f.service.begin(DEVICE, file(bytes.length), roomInput);
  const [inSession] = f.service.beginForInput(DEVICE, owner, [file(bytes.length)]);
  for (const ticket of [inRoom, inSession!]) {
    expect(Object.keys(ticket).sort()).toEqual(["clientId", "expiresAt", "putUrl", "uploadId"]);
    expect(ticket.expiresAt - f.clock.now).toBe(MOBILE_UPLOAD_TTL_MS);
    const put = (body: Uint8Array<ArrayBuffer>) =>
      fetch(`http://127.0.0.1:${f.port}/${ticket.uploadId}`, {
        method: "PUT",
        headers: { "content-type": "application/zip" },
        body,
      });
    expect((await put(bytes.slice(1))).status).toBe(400);
    const stored = await put(bytes);
    expect([stored.status, await stored.text()]).toEqual([201, "uploaded"]);
    expect((await put(bytes)).status).toBe(409);
  }
  for (const claim of [
    f.service.claim(DEVICE, inRoom.uploadId, undefined, roomInput),
    f.service.claim(DEVICE, inSession!.uploadId, owner),
  ])
    expect([claim.sha256, sha(readFileSync(claim.path))]).toEqual([sha(bytes), sha(bytes)]);
});

test("limits: 200 MiB per file and message, 512 MiB per device, and 20 MiB without resume", async () => {
  const f = await setup();
  const { service } = f;
  const input = (inputId: string) => ({ ...owner, inputId, operationId: inputId });
  const max = MAX_MOBILE_LARGE_UPLOAD_BYTES;
  expect(() => service.beginForInput(DEVICE, owner, [file(20 * MiB + 1)])).toThrow("range");
  expect(() => service.begin(DEVICE, file(20 * MiB + 1))).toThrow("range");
  expect(() => service.beginForInput(DEVICE, owner, [file(max + 1)], true)).toThrow("range");
  expect(() => service.beginForInput(DEVICE, owner, [file(max, "a"), file(1, "b")], true)).toThrow(
    "200 MiB",
  );
  expect(() =>
    service.beginForInput(DEVICE, owner, [{ ...file(10 * MiB + 1), mime: "image/png" }], true),
  ).toThrow("range");
  const [old] = service.beginForInput(DEVICE, input("old"), [file(5)]);
  expect(old).not.toHaveProperty("receivedBytes");
  const legacy = await f.call(old!.uploadId, "", new Uint8Array(5));
  expect(legacy.status).toBe(201);
  // Uploads that move are not paused, so nothing makes room for a third one.
  for (const name of ["one", "two"]) {
    const [ticket] = service.beginForInput(DEVICE, input(name), [file(max)], true);
    const req = httpRequest({
      port: f.port,
      path: "/" + ticket!.uploadId,
      method: "PUT",
      headers: { "content-type": "application/zip", "content-range": `bytes 0-999/${max}` },
    });
    req.on("error", () => {});
    req.write(new Uint8Array(10));
    cleanup.push(() => req.destroy());
  }
  for (let i = 0; i < 200 && readdirSync(f.rootDir).length < 3; i++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  expect(() => service.beginForInput(DEVICE, input("three"), [file(max)], true)).toThrow("wait");
  service.beginForInput("other", input("three"), [file(max)], true);
  // Tickets without resume use up the same allowance: 400 of 512 MiB are held.
  for (let i = 0; i < 5; i++) service.begin(DEVICE, file(20 * MiB, "small" + i));
  expect(() => service.begin(DEVICE, file(20 * MiB, "last"))).toThrow("wait");
});

test("a 200 MiB file is staged by streaming, reused when identical and refused when changed", async () => {
  const f = await setup();
  const cwd = join(f.root, "work");
  mkdirSync(cwd);
  const path = join(f.root, "large.bin");
  const block = content(8 * MiB);
  const hash = createHash("sha256");
  const fd = openSync(path, "w");
  for (let i = 0; i < 25; i++) {
    writeSync(fd, block);
    hash.update(block);
  }
  closeSync(fd);
  const upload = {
    ...file(MAX_MOBILE_LARGE_UPLOAD_BYTES),
    uploadId: "large",
    claimId: "claim",
    path,
    sha256: hash.digest("hex"),
  };
  const { uploadId, clientId, name, mime, size } = upload;
  const stage = () =>
    materializeMobileAttachments({
      deviceId: DEVICE,
      cwd,
      sessionId: "session",
      attachments: [{ transport: "upload", uploadId, clientId, name, mime, size }],
      uploads: { claim: () => upload, release: async () => {} },
    });
  Bun.gc(true);
  const before = process.memoryUsage().rss;
  let peak = before;
  const watch = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 5);
  const first = (await stage()).metas[0]!;
  clearInterval(watch);
  expect(peak - before).toBeLessThan(100 * MiB);
  expect(first).toMatchObject({ kind: "file", size, sha256: upload.sha256, originalName: name });
  expect((await stage()).metas[0]!.absPath).toBe(first.absPath);
  const small = join(f.root, "small.bin");
  writeFileSync(small, "changed");
  await expect(
    stageFileFromSpool(
      { cwd, sessionId: "session", name, mime, origin: "mobile" },
      { path: small, size: 7, sha256: sha(Buffer.from("claimed")) },
    ),
  ).rejects.toThrow("changed after its upload");
  expect(readdirSync(join(cwd, ".code-shell/attachments/session")).sort()).toEqual(
    [first.absPath.split("/").pop()!, "manifest.jsonl"].sort(),
  );
}, 60_000);

test("a new upload releases the longest paused message, whole, and nothing that was sent", async () => {
  const f = await setup();
  const { service } = f;
  const input = (inputId: string) => ({ ...owner, inputId, operationId: inputId });
  const bytes = content(1000);
  const upload = async (name: string, ids: string[], size = bytes.length, complete = false) => {
    f.clock.now += 1000;
    const tickets = service.beginForInput(
      DEVICE,
      input(name),
      ids.map((id) => file(size, id)),
      true,
    );
    for (const { uploadId } of tickets) {
      const end = complete ? size : 500;
      await f.call(uploadId, `bytes 0-${end - 1}/${size}`, bytes.slice(0, end));
      if (complete) await f.finish(uploadId, size, sha(bytes));
    }
    return tickets.map(({ uploadId }) => uploadId);
  };
  const alive = async (id: string, size = bytes.length) =>
    (await f.call(id, `bytes */${size}`)).status === 200;

  const queued = await upload("queued", ["q"], undefined, true);
  service.holdQueued(DEVICE, owner, new Map([[queued[0]!, "queued"]]));
  const submitting = await upload("submitting", ["s"], undefined, true);
  const oldest = await upload("oldest", ["a", "b"], (200 * MiB) / 2);
  const newer = await upload("newer", ["c"], 200 * MiB);
  // 400 MiB are paused. The next one fits once the oldest message is gone.
  const next = await upload("next", ["d"], 200 * MiB);
  expect(await Promise.all(oldest.map((id) => alive(id, 100 * MiB)))).toEqual([false, false]);
  expect(await alive(newer[0]!, 200 * MiB)).toBe(true);
  expect(await alive(next[0]!, 200 * MiB)).toBe(true);
  expect([await alive(queued[0]!), await alive(submitting[0]!)]).toEqual([true, true]);
  // The released message starts again, and its own files never make room for it.
  const again = service.beginForInput(DEVICE, input("oldest"), [file(MiB, "a")], true);
  expect(again[0]!.receivedBytes).toBe(0);

  // The ticket limit works the same way: 5 are held here, and 13 more are asked for.
  for (let i = 0; i < 13; i++)
    service.begin(DEVICE, file(10, "r" + i), { roomId: "room", inputId: "r" + i });
  expect(await alive(newer[0]!, 200 * MiB)).toBe(false);
  expect(await alive(next[0]!, 200 * MiB)).toBe(false);
  expect([await alive(queued[0]!), await alive(submitting[0]!)]).toEqual([true, true]);
  // What arrived whole can be on its way as a message. After a while it is paused too.
  f.clock.now += 3 * 60 * 1000;
  service.begin(DEVICE, file(10, "x"), { roomId: "room", inputId: "x" });
  service.begin(DEVICE, file(10, "y"), { roomId: "room", inputId: "y" });
  expect([await alive(queued[0]!), await alive(submitting[0]!)]).toEqual([true, false]);
  // Nothing paused is left, so the limit holds.
  expect(() => service.begin(DEVICE, file(10, "z"), { roomId: "room", inputId: "z" })).toThrow(
    "too many",
  );
});

test("an older queue reply cannot drop a queued resumable upload before restart", async () => {
  const f = await setup();
  const data = content(1000);
  const [ticket] = f.service.beginForInput(DEVICE, owner, [file(data.length)], true);
  const id = ticket!.uploadId;
  await f.chunk(id, data, 0, data.length);
  await f.finish(id, data.length, sha(data));
  const held = new Map([[id, owner.inputId]]);
  expect(f.service.holdQueued(DEVICE, owner, held)).toBe(true);
  await f.service.followQueue(DEVICE, owner, held, 4);
  await f.service.followQueue(DEVICE, owner, new Map(), 3);
  await f.service.dispose();
  const next = new MobileUploadService(f.options);
  cleanup.push(() => next.dispose());
  await next.ready();
  const later = { ...owner, viewerId: "reconnected" };
  expect(() => next.claim("other", id, later)).toThrow("another device");
  expect(() => next.beginForInput(DEVICE, later, [file(data.length)], true)).toThrow(
    "already exist",
  );
  const claim = next.claim(DEVICE, id, later);
  expect(sha(readFileSync(claim.path))).toBe(sha(data));
  await next.release(DEVICE, id, claim.claimId);
  await next.revokeDevice(DEVICE);
  expect(readdirSync(f.rootDir)).toEqual([]);
});
