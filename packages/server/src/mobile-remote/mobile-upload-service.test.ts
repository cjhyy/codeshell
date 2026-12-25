import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  MAX_MOBILE_IMAGE_BYTES,
  MAX_MOBILE_UPLOAD_TICKETS_PER_DEVICE,
  MOBILE_UPLOAD_QUEUE_RETENTION_MS,
  MobileUploadService,
} from "./mobile-upload-service.js";

const roots: string[] = [];
const servers: Server[] = [];
const services: MobileUploadService[] = [];
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

afterEach(async () => {
  await Promise.all(
    servers
      .splice(0)
      .map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
  await Promise.allSettled(services.splice(0).map((service) => service.dispose()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function serveUpload(service: MobileUploadService, uploadId: string): Promise<string> {
  const server = createServer((req, res) => void service.acceptPut(uploadId, req, res));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing test server address");
  return `http://127.0.0.1:${address.port}`;
}

function makeService(now = () => Date.now()): MobileUploadService {
  const rootDir = mkdtempSync(join(tmpdir(), "cs-mobile-upload-"));
  roots.push(rootDir);
  const service = new MobileUploadService({ rootDir, now, cleanupIntervalMs: 0 });
  services.push(service);
  return service;
}

function fakePut(
  service: MobileUploadService,
  uploadId: string,
  mime = "image/png",
  contentLength?: number,
): {
  request: IncomingMessage;
  response: { status?: number; body?: string };
  done: Promise<void>;
} {
  const request = new PassThrough() as unknown as IncomingMessage;
  request.method = "PUT";
  request.headers = {
    "content-type": mime,
    ...(contentLength === undefined ? {} : { "content-length": String(contentLength) }),
  };
  const responseState: { status?: number; body?: string } = {};
  const response = {
    headersSent: false,
    writableEnded: false,
    writeHead(status: number) {
      responseState.status = status;
      this.headersSent = true;
      return this;
    },
    end(body?: string) {
      responseState.body = body;
      this.writableEnded = true;
      return this;
    },
  } as unknown as ServerResponse;
  return {
    request,
    response: responseState,
    done: service.acceptPut(uploadId, request, response),
  };
}

describe("MobileUploadService", () => {
  test("definite work rejection frees four bound uploads per attempt, preserving other intents", async () => {
    const service = makeService();
    await service.ready();
    const owner = {
      viewerId: "viewer-a",
      hostId: "host",
      projectId: "project",
      sessionId: "session",
      inputId: "other",
      operationId: "other",
    };
    const meta = { clientId: "photo", name: "photo.png", mime: "image/png", size: PNG.length };
    const put = async (uploadId: string) => {
      const transfer = fakePut(service, uploadId);
      transfer.request.end(PNG);
      await transfer.done;
      expect(transfer.response.status).toBe(201);
    };
    const legacy = service.begin("device-a", meta);
    await put(legacy.uploadId);
    service.retain("device-a", legacy.uploadId);
    const [other] = service.beginForInput("device-a", owner, [meta]);
    await put(other!.uploadId);
    const [held] = service.beginForInput("device-a", { ...owner, viewerId: "viewer-b" }, [meta]);
    await put(held!.uploadId);
    const assertSpools = (count: number) =>
      expect(readdirSync(roots.at(-1)!).filter((path) => path.endsWith(".upload"))).toHaveLength(
        count,
      );
    for (let attempt = 0; attempt < 4; attempt++) {
      const scope = { ...owner, inputId: "attempt-" + attempt, operationId: "attempt-" + attempt };
      const group = Array.from({ length: 4 }, (_, i) => ({ ...meta, clientId: "part-" + i }));
      const tickets = service.beginForInput("device-a", scope, group);
      const descriptors = tickets.map(({ uploadId }, i) => ({
        ...group[i]!,
        transport: "upload" as const,
        uploadId,
      }));
      for (const ticket of tickets) await put(ticket.uploadId);
      assertSpools(7);
      const first = descriptors[0]!;
      expect(() =>
        service.claim("device-a", first.uploadId, { ...scope, sessionId: "wrong" }),
      ).toThrow();
      expect(() => service.retain("device-a", first.uploadId)).toThrow();
      await service.discard("device-a", first.uploadId);
      const leased = service.claim("device-a", first.uploadId, scope);
      await service.retireRejectedInput("device-a", scope, [first]);
      assertSpools(7);
      await service.release("device-a", first.uploadId, leased.claimId);
      await service.retireRejectedInput("device-a", scope, [first, first]);
      await service.retireRejectedInput("device-a", scope, [{ ...first, name: "wrong.png" }]);
      await service.retireRejectedInput("device-b", scope, descriptors);
      await service.retireRejectedInput("device-a", { ...scope, projectId: "other" }, descriptors);
      await service.retireRejectedInput(
        "device-a",
        scope,
        [legacy, other!].map(({ uploadId }, index) => ({
          ...meta,
          ...(index === 0 ? {} : { clientId: "another-client" }),
          transport: "upload" as const,
          uploadId,
        })),
      );
      await service.retireRejectedInput("device-a", scope, [
        { ...meta, transport: "upload", uploadId: held!.uploadId },
      ]);
      await service.retireRejectedInput("device-a", scope, [
        { ...meta, transport: "upload", uploadId: other!.uploadId },
      ]);
      assertSpools(7);
      await service.retireRejectedInput("device-a", scope, descriptors);
      assertSpools(3);
    }
    const claim = service.claim("device-a", other!.uploadId, owner);
    expect(claim.size).toBe(PNG.length);
    await service.finalize("device-a", other!.uploadId, claim.claimId);
    assertSpools(2);
  });

  test("a work batch fits the existing 16-ticket cap atomically, including unfinished PUTs", async () => {
    const service = makeService();
    await service.ready();
    const owner = {
      viewerId: "viewer",
      hostId: "host",
      projectId: "project",
      sessionId: "session",
      inputId: "input",
      operationId: "op",
    };
    const photo = { clientId: "a", name: "sample.png", mime: "image/png", size: PNG.length };
    for (let i = 0; i < MAX_MOBILE_UPLOAD_TICKETS_PER_DEVICE - 1; i++)
      service.begin("device-a", photo);
    expect(() =>
      service.beginForInput("device-a", owner, [photo, { ...photo, clientId: "b" }]),
    ).toThrow("too many pending attachment uploads");
    expect(() =>
      service.beginForInput("device-a", owner, [photo, { ...photo, clientId: "b", size: -1 }]),
    ).toThrow("MIME or size");
    const [ticket] = service.beginForInput("device-a", owner, [photo]);
    const descriptor = { ...photo, transport: "upload" as const, uploadId: ticket!.uploadId };
    const bad = fakePut(service, ticket!.uploadId, photo.mime, PNG.length + 1);
    bad.request.end(PNG);
    await bad.done;
    expect(bad.response.status).toBe(400);
    await service.retireRejectedInput("device-a", owner, [descriptor]);
    expect(() => service.begin("device-a", photo)).toThrow("too many pending attachment uploads");
    const good = fakePut(service, ticket!.uploadId, photo.mime, PNG.length);
    good.request.end(PNG);
    await good.done;
    expect(good.response.status).toBe(201);
    await service.retireRejectedInput("device-a", owner, [descriptor]);
    service.begin("device-a", photo);
    expect(() => service.begin("device-a", photo)).toThrow("too many pending attachment uploads");
    service.begin("device-b", photo);
    await service.revokeDevice("device-a");
    expect(() => service.beginForInput("device-a", owner, [photo])).toThrow("revoked");
    service.begin("device-b", photo);
  });

  test("a device authorized again can upload; its earlier tickets stay gone", async () => {
    const service = makeService();
    await service.ready();
    const photo = { clientId: "photo", name: "a.png", mime: "image/png", size: PNG.length };
    const old = service.begin("device-a", photo);
    await service.revokeDevice("device-a");
    expect(() => service.begin("device-a", photo)).toThrow("revoked");
    service.restoreDevice("device-a");
    expect(() => service.claim("device-a", old.uploadId)).toThrow();
    expect(service.begin("device-a", photo).uploadId).not.toBe(old.uploadId);
  });

  test("the same input can ask again for uploads that nobody claimed, and only the newest tickets work", async () => {
    let now = Date.now();
    const service = makeService(() => now);
    await service.ready();
    const owner = {
      viewerId: "viewer",
      hostId: "host",
      projectId: "project",
      sessionId: "session",
      inputId: "input",
      operationId: "input",
    };
    const manifest = ["a", "b"].map((clientId) => ({
      clientId,
      name: clientId + ".png",
      mime: "image/png",
      size: PNG.length,
    }));
    const put = async (uploadId: string) => {
      const sent = fakePut(service, uploadId, "image/png", PNG.length);
      sent.request.end(PNG);
      await sent.done;
      return sent.response.status;
    };
    const issue = (scope = owner, uploads = manifest, device = "device-a") =>
      service.beginForInput(device, scope, uploads).map(({ uploadId }) => uploadId);
    // Fill the quota, so any ticket a reissue adds instead of replacing would be refused.
    for (let i = 0; i < MAX_MOBILE_UPLOAD_TICKETS_PER_DEVICE - 2; i++)
      service.begin("device-a", manifest[0]!);

    const first = issue();
    // One arrived, one is on its way: neither has been claimed.
    expect(await put(first[0]!)).toBe(201);
    const moving = fakePut(service, first[1]!, "image/png", PNG.length);
    moving.request.write(PNG.subarray(0, 4));
    for (const change of [{ name: "x.png" }, { size: PNG.length + 1 }, { clientId: "c" }])
      expect(() => issue(owner, [manifest[0]!, { ...manifest[1]!, ...change }])).toThrow(
        "already exist",
      );
    expect(() => issue(owner, [manifest[0]!])).toThrow("already exist");
    const second = issue();
    await moving.done;
    expect(moving.response.status).not.toBe(201);
    expect(second.some((id) => first.includes(id))).toBe(false);
    expect(await Promise.all(first.map(put))).toEqual([404, 404]);
    expect(() => service.claim("device-a", first[0]!, owner)).toThrow("no longer exists");
    expect(() => service.begin("device-a", manifest[0]!)).toThrow("too many pending");
    // Replacing does not wait for the old files to be removed.
    for (let wait = 0; wait < 200 && readdirSync(roots.at(-1)!).length; wait++)
      await new Promise((done) => setTimeout(done, 10));
    expect(readdirSync(roots.at(-1)!)).toEqual([]);

    // Another device or connection never replaces them.
    issue(owner, manifest, "device-b");
    expect(() => issue({ ...owner, viewerId: "later connection" })).toThrow("too many pending");
    expect(await Promise.all(second.map(put))).toEqual([201, 201]);

    // Once claimed they are spent, also after the claim was given back.
    const claim = service.claim("device-a", second[0]!, owner);
    expect(() => issue()).toThrow("already exist");
    await service.release("device-a", second[0]!, claim.claimId);
    expect(() => issue()).toThrow("already exist");
    now += 299_999;
    expect(() => issue()).toThrow("already exist");
  });

  test("revocation fences preparation immediately and waits until no late spool can be created", async () => {
    const service = makeService();
    await service.ready();
    const ticket = service.begin("device-a", {
      clientId: "preparing",
      name: "photo.png",
      mime: "image/png",
      size: PNG.length,
    });
    await service.cleanupExpired();
    let enter!: () => void, resume!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const released = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const internal = service as unknown as { ensurePrivateRoot(): Promise<void> };
    const original = internal.ensurePrivateRoot.bind(service);
    internal.ensurePrivateRoot = async () => {
      enter();
      await released;
      await original();
    };
    const put = fakePut(service, ticket.uploadId, "image/png", PNG.length);
    put.request.end(PNG);
    await entered;
    let settled = false;
    const cleanup = service.revokeDevice("device-a").then(() => {
      settled = true;
    });
    try {
      expect(put.request.destroyed).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(settled).toBe(false);
    } finally {
      resume();
    }
    await cleanup;
    await put.done;
    expect(put.response.status).toBe(404);
    expect(readdirSync(roots.at(-1)!)).toEqual([]);
  });

  test("tickets own their spool paths from issue through cleanup, independent of display names", async () => {
    const service = makeService();
    await service.ready();
    const root = roots.at(-1)!;
    const photo = { clientId: "photo", name: "same.png", mime: "image/png", size: PNG.length };
    const first = service.begin("device-a", photo);
    const second = service.begin("device-b", photo);
    const owned = (id: string) => ({
      partPath: join(root, id + ".part"),
      finalPath: join(root, id + ".upload"),
    });
    for (const ticket of [first, second]) {
      expect(service["uploads"].get(ticket.uploadId)).toMatchObject(owned(ticket.uploadId));
      expect(Object.keys(ticket).sort()).toEqual(["clientId", "expiresAt", "putUrl", "uploadId"]);
      const put = fakePut(service, ticket.uploadId);
      put.request.end(PNG);
      await put.done;
      expect(put.response.status).toBe(201);
      expect(existsSync(owned(ticket.uploadId).partPath)).toBe(false);
    }
    await service.revokeDevice("device-a");
    expect(existsSync(owned(first.uploadId).finalPath)).toBe(false);
    const claim = service.claim("device-b", second.uploadId);
    expect(claim.path).toBe(owned(second.uploadId).finalPath);
    expect(claim.name).toBe(photo.name);
    expect(existsSync(claim.path)).toBe(true);
    await service.finalize("device-b", second.uploadId, claim.claimId);
    expect(readdirSync(root)).toEqual([]);
  });

  test("keeps the first PUT successful when the same ticket is submitted concurrently", async () => {
    const service = makeService();
    await service.ready();
    const ticket = service.begin("device-a", {
      clientId: "duplicate-put",
      name: "photo.png",
      mime: "image/png",
      size: PNG.byteLength,
    });

    const first = fakePut(service, ticket.uploadId, "image/png", PNG.byteLength);
    const duplicate = fakePut(service, ticket.uploadId, "image/png", PNG.byteLength);
    first.request.end(PNG);
    duplicate.request.end(PNG);
    await Promise.all([first.done, duplicate.done]);

    expect([first.response.status, duplicate.response.status].sort()).toEqual([201, 409]);
    const uploaded = service.claim("device-a", ticket.uploadId);
    expect(existsSync(uploaded.path)).toBe(true);
    expect(uploaded.size).toBe(PNG.byteLength);
    await service.finalize("device-a", ticket.uploadId, uploaded.claimId);
  });

  test("atomically claims a ticket, binds the claim to its owner, and finalizes the spool", async () => {
    const service = makeService();
    const bytes = PNG;
    const ticket = service.begin("device-a", {
      clientId: "client-1",
      name: "photo.png",
      mime: "image/png",
      size: bytes.byteLength,
    });
    const base = await serveUpload(service, ticket.uploadId);
    const response = await fetch(`${base}${ticket.putUrl}`, {
      method: "PUT",
      headers: { "content-type": "image/png" },
      body: bytes,
    });
    expect(response.status).toBe(201);

    expect(() => service.claim("device-b", ticket.uploadId)).toThrow(/device/i);
    const claimed = service.claim("device-a", ticket.uploadId);
    expect(claimed.size).toBe(bytes.byteLength);
    expect(claimed.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(existsSync(claimed.path)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(roots.at(-1)!).mode & 0o777).toBe(0o700);
      expect(statSync(claimed.path).mode & 0o777).toBe(0o600);
    }
    expect(() => service.claim("device-a", ticket.uploadId)).toThrow(/claimed|ready/i);
    await expect(service.finalize("device-a", ticket.uploadId, "wrong-owner")).rejects.toThrow(
      /claim/i,
    );

    await service.finalize("device-a", ticket.uploadId, claimed.claimId);
    expect(existsSync(claimed.path)).toBe(false);
    expect(() => service.claim("device-a", ticket.uploadId)).toThrow(/upload/i);
  });

  test("rejects MIME/size mismatches, oversized declarations, and expired tickets", async () => {
    let now = 1000;
    const service = makeService(() => now);
    expect(() =>
      service.begin("device-a", {
        clientId: "too-big",
        name: "huge.png",
        mime: "image/png",
        size: MAX_MOBILE_IMAGE_BYTES + 1,
      }),
    ).toThrow(/size/i);

    const ticket = service.begin("device-a", {
      clientId: "client-1",
      name: "photo.png",
      mime: "image/png",
      size: 4,
    });
    const base = await serveUpload(service, ticket.uploadId);
    const wrongMime = await fetch(`${base}${ticket.putUrl}`, {
      method: "PUT",
      headers: { "content-type": "image/jpeg" },
      body: new Uint8Array(4),
    });
    expect(wrongMime.status).toBe(415);

    now = ticket.expiresAt + 1;
    service.cleanupExpired();
    expect(() => service.claim("device-a", ticket.uploadId)).toThrow(/upload/i);
  });

  test("a queued turn keeps its ready upload past the ticket TTL, within a bound", async () => {
    let now = 1000;
    const service = makeService(() => now);
    await service.ready();
    const ticket = service.begin("device-a", {
      clientId: "queued",
      name: "photo.png",
      mime: "image/png",
      size: PNG.byteLength,
    });
    const put = fakePut(service, ticket.uploadId, "image/png", PNG.byteLength);
    put.request.end(PNG);
    await put.done;
    expect(put.response.status).toBe(201);
    expect(() => service.retain("device-b", ticket.uploadId)).toThrow(/upload/i);
    service.retain("device-a", ticket.uploadId);

    now = ticket.expiresAt + 60_000;
    await service.cleanupExpired();
    const claimed = service.claim("device-a", ticket.uploadId);
    expect(() => service.retain("device-a", ticket.uploadId)).toThrow(/claimed|ready/i);
    await service.release("device-a", ticket.uploadId, claimed.claimId);

    now += MOBILE_UPLOAD_QUEUE_RETENTION_MS + 1;
    await service.cleanupExpired();
    expect(() => service.claim("device-a", ticket.uploadId)).toThrow(/upload/i);
  });

  test("discarding a cancelled queued upload frees it, but never one claimed by a running turn", async () => {
    const service = makeService();
    await service.ready();
    const ticket = service.begin("device-a", {
      clientId: "cancelled",
      name: "photo.png",
      mime: "image/png",
      size: PNG.byteLength,
    });
    const put = fakePut(service, ticket.uploadId, "image/png", PNG.byteLength);
    put.request.end(PNG);
    await put.done;
    const claimed = service.claim("device-a", ticket.uploadId);
    await service.discard("device-a", ticket.uploadId);
    expect(existsSync(claimed.path)).toBe(true);
    await service.release("device-a", ticket.uploadId, claimed.claimId);
    await service.discard("device-b", ticket.uploadId);
    expect(existsSync(claimed.path)).toBe(true);
    await service.discard("device-a", ticket.uploadId);
    expect(existsSync(claimed.path)).toBe(false);
    expect(() => service.claim("device-a", ticket.uploadId)).toThrow(/upload/i);
  });

  test("release permits bounded retry but one ticket cannot be claimed concurrently", async () => {
    const service = makeService();
    const ticket = service.begin("device-a", {
      clientId: "client-replay",
      name: "photo.png",
      mime: "image/png",
      size: 4,
    });
    const base = await serveUpload(service, ticket.uploadId);
    expect(
      (
        await fetch(`${base}${ticket.putUrl}`, {
          method: "PUT",
          headers: { "content-type": "image/png" },
          body: new Uint8Array(4),
        })
      ).status,
    ).toBe(201);

    const first = service.claim("device-a", ticket.uploadId);
    expect(() => service.claim("device-a", ticket.uploadId)).toThrow(/claimed|ready/i);
    await service.release("device-a", ticket.uploadId, first.claimId);
    const second = service.claim("device-a", ticket.uploadId);
    expect(second.claimId).not.toBe(first.claimId);
    await service.release("device-a", ticket.uploadId, second.claimId);
    const third = service.claim("device-a", ticket.uploadId);
    await service.release("device-a", ticket.uploadId, third.claimId);
    expect(() => service.claim("device-a", ticket.uploadId)).toThrow(/retry|upload/i);
  });

  test("caps outstanding tickets per authenticated device", () => {
    const service = makeService();
    for (let index = 0; index < MAX_MOBILE_UPLOAD_TICKETS_PER_DEVICE; index += 1) {
      service.begin("device-a", {
        clientId: `client-${index}`,
        name: `photo-${index}.png`,
        mime: "image/png",
        size: 4,
      });
    }
    expect(() =>
      service.begin("device-a", {
        clientId: "one-too-many",
        name: "photo.png",
        mime: "image/png",
        size: 4,
      }),
    ).toThrow(/too many/i);
    expect(() =>
      service.begin("device-b", {
        clientId: "other-device",
        name: "photo.png",
        mime: "image/png",
        size: 4,
      }),
    ).not.toThrow();
  });

  test("startup removes expired orphan .part/.upload files and dispose awaits recent cleanup", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "cs-mobile-upload-recovery-"));
    roots.push(rootDir);
    const oldPart = join(rootDir, "old-ticket.part");
    const oldUpload = join(rootDir, "old-ticket.upload");
    const recentUpload = join(rootDir, "recent-ticket.upload");
    writeFileSync(oldPart, "partial");
    writeFileSync(oldUpload, "ready");
    writeFileSync(recentUpload, "recent");
    const old = new Date(Date.now() - 10 * 60 * 1000);
    utimesSync(oldPart, old, old);
    utimesSync(oldUpload, old, old);

    const service = new MobileUploadService({ rootDir, cleanupIntervalMs: 0 });
    services.push(service);
    await service.ready();
    expect(existsSync(oldPart)).toBe(false);
    expect(existsSync(oldUpload)).toBe(false);
    expect(existsSync(recentUpload)).toBe(true);

    await service.dispose();
    expect(existsSync(recentUpload)).toBe(false);
  });

  test("rejects chunked actual-size overflow/mismatch and removes interrupted parts", async () => {
    const service = makeService();
    const rootDir = roots.at(-1)!;
    const mismatchTicket = service.begin("device-a", {
      clientId: "mismatch",
      name: "photo.png",
      mime: "image/png",
      size: 4,
    });
    const mismatch = fakePut(service, mismatchTicket.uploadId);
    mismatch.request.end(new Uint8Array(5));
    await mismatch.done;
    expect(mismatch.response.status).toBe(400);

    const largeTicket = service.begin("device-a", {
      clientId: "large",
      name: "photo.png",
      mime: "image/png",
      size: MAX_MOBILE_IMAGE_BYTES,
    });
    const large = fakePut(service, largeTicket.uploadId);
    large.request.end(new Uint8Array(MAX_MOBILE_IMAGE_BYTES + 1));
    await large.done;
    expect(large.response.status).toBe(413);

    const interruptedTicket = service.begin("device-a", {
      clientId: "interrupted",
      name: "photo.png",
      mime: "image/png",
      size: 1024,
    });
    const interrupted = fakePut(service, interruptedTicket.uploadId);
    interrupted.request.write(new Uint8Array(8));
    interrupted.request.destroy();
    await interrupted.done;
    expect(readdirSync(rootDir).some((name) => name.endsWith(".part"))).toBe(false);
  });

  test("expires an upload during its pipeline and dispose waits for active unlink", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "cs-mobile-upload-deadline-"));
    roots.push(rootDir);
    const service = new MobileUploadService({
      rootDir,
      cleanupIntervalMs: 0,
      uploadTtlMs: 25,
    });
    services.push(service);
    const ticket = service.begin("device-a", {
      clientId: "slow",
      name: "photo.png",
      mime: "image/png",
      size: 1024,
    });
    const slow = fakePut(service, ticket.uploadId);
    slow.request.write(new Uint8Array(8));
    await Bun.sleep(50);
    await slow.done;
    expect(slow.response.status).toBe(408);
    expect(() => service.claim("device-a", ticket.uploadId)).toThrow(/upload|expired/i);
    expect(readdirSync(rootDir).some((name) => name.endsWith(".part"))).toBe(false);

    const second = service.begin("device-a", {
      clientId: "dispose",
      name: "photo.png",
      mime: "image/png",
      size: 1024,
    });
    const active = fakePut(service, second.uploadId);
    active.request.write(new Uint8Array(8));
    await Bun.sleep(5);
    await service.dispose();
    await active.done;
    expect(readdirSync(rootDir).filter((name) => /\.(part|upload)$/.test(name))).toEqual([]);
  });
});

test("room uploads are bound across retention, release and retry to the same device, room, thread and input", async () => {
  const service = makeService();
  await service.ready();
  const binding = { roomId: "r", sessionId: "thread", inputId: "i" };
  const { uploadId } = service.begin(
    "a",
    { clientId: "p", name: "p.png", mime: "image/png", size: PNG.length },
    binding,
  );
  const transfer = fakePut(service, uploadId);
  transfer.request.end(PNG);
  await transfer.done;
  for (const other of [
    undefined,
    { ...binding, roomId: "R" },
    { ...binding, inputId: "I" },
    { ...binding, sessionId: "T" },
  ]) {
    expect(() => service.retain("a", uploadId, undefined, other)).toThrow();
    expect(() => service.claim("a", uploadId, undefined, other)).toThrow();
  }
  expect(() => service.claim("b", uploadId, undefined, binding)).toThrow();
  service.retain("a", uploadId, undefined, binding);
  const first = service.claim("a", uploadId, undefined, binding);
  await service.release("a", uploadId, first.claimId);
  const second = service.claim("a", uploadId, undefined, binding);
  expect(second.claimId).not.toBe(first.claimId);
  await service.finalize("a", uploadId, second.claimId);
  expect(() => service.claim("a", uploadId, undefined, binding)).toThrow();
});
