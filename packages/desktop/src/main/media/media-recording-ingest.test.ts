import { afterEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import {
  appendFile,
  chmod,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MediaRecordingIngest,
  type RecordingIngestOptions,
  type RecordingSession,
} from "./media-recording-ingest.js";
import { MediaLibrary } from "./media-library.js";
import { mediaDirectory, mediaScopeKey, writeMediaJson } from "./media-storage.js";

const scope = { appId: "video-studio", projectPath: "/recording-project-a" };
const roots: string[] = [],
  managers: MediaRecordingIngest[] = [],
  restores: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const restore of restores.splice(0)) await restore();
  for (const manager of managers.splice(0)) await manager.shutdown();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function fixture(extra: Partial<RecordingIngestOptions> = {}) {
  const root = await mkdtemp(join(tmpdir(), "recording-ingest-"));
  roots.push(root);
  const library = new MediaLibrary({ rootDirectory: root });
  const options = {
    rootDirectory: root,
    library,
    isScopeAuthorized: () => true,
    maxChunkBytes: 4096,
    ...extra,
  };
  const manager = new MediaRecordingIngest(options);
  managers.push(manager);
  await manager.initialize();
  return { root, library, manager, options };
}
async function directory(root: string, session: RecordingSession) {
  return mediaDirectory(
    root,
    ["scopes", mediaScopeKey(scope), "recordings", session.sessionId],
    false,
  );
}
async function tone(): Promise<Buffer> {
  return readFile(
    new URL("../../../../core/src/panel-apps/fixtures/static-tone.wav", import.meta.url),
  );
}
function chunk(
  session: RecordingSession,
  bytes: Buffer,
  sequence = session.nextSequence,
  offset = session.receivedBytes,
) {
  return { sessionId: session.sessionId, sequence, offset, dataBase64: bytes.toString("base64") };
}
async function upload(manager: MediaRecordingIngest, bytes: Buffer, mimeType = "audio/wav") {
  let session = await manager.begin(scope, {
    mimeType,
    name: "测试录制.wav",
    expectedBytes: bytes.length,
  });
  for (let offset = 0; offset < bytes.length; offset += session.maxChunkBytes)
    session = await manager.write(
      scope,
      chunk(session, bytes.subarray(offset, offset + session.maxChunkBytes)),
    );
  return session;
}

test("recording begin enforces MIME, file and active-session budgets without accepting paths", async () => {
  const { manager } = await fixture({
    maxFileBytes: 50,
    maxActivePerScope: 2,
    maxActiveSessions: 3,
  });
  for (const input of [
    { mimeType: "text/html" },
    { mimeType: "image/svg+xml" },
    { mimeType: "audio/wav", expectedBytes: 51 },
    { mimeType: "audio/wav", expectedBytes: 0 },
    { mimeType: "audio/wav", path: "/private/secret" },
  ])
    await expect(manager.begin(scope, input)).rejects.toThrow();
  const attempts = await Promise.allSettled(
    [0, 1, 2].map(() =>
      manager.begin(scope, { mimeType: "video/webm;codecs=vp9,opus", name: "../record.html" }),
    ),
  );
  expect(attempts.filter((attempt) => attempt.status === "fulfilled")).toHaveLength(2);
  const first = (
    attempts.find(
      (attempt) => attempt.status === "fulfilled",
    ) as PromiseFulfilledResult<RecordingSession>
  ).value;
  expect(first.mimeType).toBe("video/webm");
  expect(Object.keys(first)).not.toContain("path");
  await manager.begin({ ...scope, projectPath: "/b" }, { mimeType: "audio/wav" });
  await expect(
    manager.begin({ ...scope, projectPath: "/c" }, { mimeType: "audio/wav" }),
  ).rejects.toThrow("Too many");
  await manager.cancel(scope, { sessionId: first.sessionId });
  await expect(manager.begin(scope, { mimeType: "audio/wav" })).resolves.toMatchObject({
    receivedBytes: 0,
  });
});

test("writes serialize concurrent chunks, reject gaps and allow only an identical most-recent retry", async () => {
  const { manager, root } = await fixture({ maxFileBytes: 12, maxChunkBytes: 4 });
  const session = await manager.begin(scope, { mimeType: "audio/wav" });
  await expect(manager.write(scope, chunk(session, Buffer.from("5678"), 1, 4))).rejects.toThrow(
    "sequence",
  );
  const writes = await Promise.all([
    manager.write(scope, chunk(session, Buffer.from("1234"), 0, 0)),
    manager.write(scope, chunk(session, Buffer.from("5678"), 1, 4)),
  ]);
  expect(writes.map((write) => write.receivedBytes)).toEqual([4, 8]);
  expect(
    (await manager.write(scope, chunk(session, Buffer.from("5678"), 1, 4))).receivedBytes,
  ).toBe(8);
  await expect(manager.write(scope, chunk(session, Buffer.from("1234"), 0, 0))).rejects.toThrow();
  await expect(manager.write(scope, chunk(session, Buffer.from("nope"), 1, 4))).rejects.toThrow();
  for (const dataBase64 of ["not base64!", "Zg=", "Zh==", "", Buffer.alloc(5).toString("base64")])
    await expect(
      manager.write(scope, { sessionId: session.sessionId, sequence: 2, offset: 8, dataBase64 }),
    ).rejects.toThrow();
  const end = await manager.write(scope, chunk(session, Buffer.from("9012"), 2, 8));
  await expect(manager.write(scope, chunk(end, Buffer.from("x")))).rejects.toThrow("budget");
  expect(await readFile(join(await directory(root, session), "content.partial"), "utf8")).toBe(
    "123456789012",
  );
});

test("every session action is isolated by project and app and revocation can cancel without a guest", async () => {
  let authorized = true;
  const { manager, root } = await fixture({ isScopeAuthorized: () => authorized });
  const session = await manager.begin(scope, { mimeType: "audio/wav" });
  const another = await manager.begin({ ...scope, appId: "other-app" }, { mimeType: "audio/wav" });
  for (const wrongScope of [
    { ...scope, projectPath: "/recording-project-b" },
    { ...scope, appId: "other-app" },
  ]) {
    await expect(manager.write(wrongScope, chunk(session, Buffer.from("x")))).rejects.toThrow(
      "Unknown",
    );
    await expect(manager.get(wrongScope, { sessionId: session.sessionId })).rejects.toThrow(
      "Unknown",
    );
    await expect(manager.finish(wrongScope, { sessionId: session.sessionId })).rejects.toThrow(
      "Unknown",
    );
    await expect(manager.cancel(wrongScope, { sessionId: session.sessionId })).rejects.toThrow(
      "Unknown",
    );
  }
  await manager.write(scope, chunk(session, Buffer.from("x")));
  const path = await directory(root, session);
  authorized = false;
  await expect(manager.write(scope, chunk(session, Buffer.from("x"), 1, 1))).rejects.toThrow(
    "authorized",
  );
  await manager.cancelApp("video-studio");
  expect(await stat(path).catch(() => null)).toBeNull();
  authorized = true;
  expect(
    (await manager.get({ ...scope, appId: "other-app" }, { sessionId: another.sessionId })).state,
  ).toBe("uploading");
});

test("acknowledged data survives restart, unacknowledged crash tails are discarded, and finish is idempotent", async () => {
  const bytes = await tone(),
    { manager, root, library, options } = await fixture();
  let session = await manager.begin(scope, {
    mimeType: "audio/wav",
    name: "最终录音.wav",
    expectedBytes: bytes.length,
  });
  session = await manager.write(scope, chunk(session, bytes.subarray(0, 4096)));
  await manager.shutdown();
  await appendFile(join(await directory(root, session), "content.partial"), "unacknowledged tail");
  const restored = new MediaRecordingIngest(options);
  managers.push(restored);
  await restored.initialize();
  expect(await restored.get(scope, { sessionId: session.sessionId })).toEqual(session);
  for (let offset = 4096; offset < bytes.length; offset += 4096)
    session = await restored.write(scope, chunk(session, bytes.subarray(offset, offset + 4096)));
  const [first, repeated] = await Promise.all([
    restored.finish(scope, { sessionId: session.sessionId }),
    restored.finish(scope, { sessionId: session.sessionId }),
  ]);
  expect(repeated).toEqual(first);
  expect(first.asset.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
  expect(first.asset.name).toBe("最终录音.wav");
  expect(first.inspection).toBeUndefined();
  expect(first.provenance).toEqual({ kind: "recording" });
  expect(await readFile(await library.resolvePath(scope, first.asset.id))).toEqual(
    Buffer.from(bytes),
  );
  expect(await readdir(await directory(root, session))).toEqual(["session.json"]);
  expect(await library.list(scope)).toHaveLength(1);
  expect(JSON.stringify(first)).not.toContain(root);
  await restored.shutdown();
  const reopened = new MediaRecordingIngest(options);
  managers.push(reopened);
  expect(await reopened.finish(scope, { sessionId: session.sessionId })).toEqual(first);
}, 10000);

test("incomplete uploads fail, while complete opaque recording bytes are preserved without format analysis", async () => {
  const { manager, library } = await fixture();
  const partial = await manager.begin(scope, { mimeType: "audio/wav", expectedBytes: 20 });
  await manager.write(scope, chunk(partial, Buffer.from("abc")));
  await expect(manager.finish(scope, { sessionId: partial.sessionId })).rejects.toThrow(
    "incomplete",
  );
  const bytes = Buffer.from("opaque recording bytes; analysis belongs to the Panel");
  const session = await upload(manager, bytes);
  const result = await manager.finish(scope, { sessionId: session.sessionId });
  expect(result.inspection).toBeUndefined();
  expect(await readFile(await library.resolvePath(scope, result.asset.id))).toEqual(bytes);
});

test("cancel and expiry remove partial bytes; symlinks cannot redirect writes outside the session", async () => {
  let now = 100;
  const { root, manager } = await fixture({ now: () => now, ttlMs: 1000 });
  const expired = await manager.begin(scope, { mimeType: "audio/wav" });
  await manager.write(scope, chunk(expired, Buffer.from("private recording")));
  const expiredPath = await directory(root, expired);
  now = 1101;
  await manager.cleanupExpired();
  expect(await stat(expiredPath).catch(() => null)).toBeNull();
  await expect(manager.get(scope, { sessionId: expired.sessionId })).rejects.toThrow("Unknown");
  const cancelled = await manager.begin(scope, { mimeType: "audio/wav" });
  await manager.write(scope, chunk(cancelled, Buffer.from("partial")));
  await manager.cancel(scope, { sessionId: cancelled.sessionId });
  expect(await readdir(await directory(root, cancelled))).toEqual(["session.json"]);
  expect(await manager.cancel(scope, { sessionId: cancelled.sessionId })).toEqual({
    cancelled: true,
  });
  const linked = await manager.begin(scope, { mimeType: "audio/wav" });
  const target = join(root, "keep-private");
  await writeFile(target, "unchanged");
  const partial = join(await directory(root, linked), "content.partial");
  await rm(partial);
  await symlink(target, partial);
  await expect(manager.write(scope, chunk(linked, Buffer.from("overwrite")))).rejects.toThrow();
  expect(await readFile(target, "utf8")).toBe("unchanged");
});

test("interrupted finish is explicitly resumable, while an invalid manifest is kept until it expires", async () => {
  const { root, manager, options } = await fixture();
  const session = await upload(manager, await tone());
  const path = await directory(root, session);
  await manager.shutdown();
  const stored = JSON.parse(await readFile(join(path, "session.json"), "utf8"));
  await writeMediaJson(join(path, "session.json"), { ...stored, state: "finishing" });
  const restored = new MediaRecordingIngest(options);
  managers.push(restored);
  expect((await restored.get(scope, { sessionId: session.sessionId })).state).toBe("uploading");
  const result = await restored.finish(scope, { sessionId: session.sessionId });
  expect(result.asset.id).toMatch(/^asset-/);
  const corrupt = await restored.begin(scope, { mimeType: "audio/wav" }),
    corruptPath = await directory(root, corrupt);
  await restored.shutdown();
  await writeFile(join(corruptPath, "session.json"), "{broken");
  await reopen(options).initialize();
  expect((await stat(corruptPath)).isDirectory()).toBe(true);
  const longAgo = new Date(Date.now() - 25 * 60 * 60 * 1000);
  await utimes(corruptPath, longAgo, longAgo);
  await reopen(options).initialize();
  expect(await stat(corruptPath).catch(() => null)).toBeNull();
}, 10000);

function reopen(options: RecordingIngestOptions) {
  const manager = new MediaRecordingIngest(options);
  managers.push(manager);
  return manager;
}
/** The mode is restored even when an assertion fails first. */
async function restrict(path: string, mode: number, normal: number) {
  await chmod(path, mode);
  const restore = () => chmod(path, normal).catch(() => {});
  restores.push(restore);
  return restore;
}

/** Existing files can be read and deleted, but no new state can be saved. */
const fullDisk = () =>
  spyOn(fs, "rename").mockRejectedValue(
    Object.assign(new Error("no space left on device"), { code: "ENOSPC" }),
  );

test("a restart that cannot read a recording keeps it, and a later use resumes it", async () => {
  const { root, manager, options } = await fixture();
  const bytes = Buffer.from("recorded before the restart");
  const session = await upload(manager, bytes);
  const path = await directory(root, session);
  await manager.shutdown();
  const restore = await restrict(join(path, "session.json"), 0o000, 0o600);
  const restored = reopen(options);
  const id = { sessionId: session.sessionId };
  await expect(restored.get(scope, id)).rejects.toMatchObject({ code: "EACCES" });
  expect(await readFile(join(path, "content.partial"))).toEqual(bytes);
  await restore();
  expect(await restored.get(scope, id)).toMatchObject({ receivedBytes: bytes.length });
  expect((await restored.finish(scope, id)).asset.bytes).toBe(bytes.length);
});

test("a restart on a full disk keeps a recording whose finish was interrupted", async () => {
  const { root, manager, options } = await fixture();
  const session = await upload(manager, await tone());
  const manifest = join(await directory(root, session), "session.json");
  await manager.shutdown();
  const stored = JSON.parse(await readFile(manifest, "utf8"));
  await writeMediaJson(manifest, { ...stored, state: "finishing" });
  const full = fullDisk();
  const restored = reopen(options);
  const id = { sessionId: session.sessionId };
  try {
    expect(await restored.get(scope, id)).toMatchObject({ state: "uploading" });
    expect(full).not.toHaveBeenCalled();
  } finally {
    full.mockRestore();
  }
  expect((await restored.finish(scope, id)).asset.id).toMatch(/^asset-/);
});

test("a recording can be cancelled on a full disk", async () => {
  const { manager } = await fixture();
  const session = await upload(manager, Buffer.from("unwanted"));
  const id = { sessionId: session.sessionId };
  const full = fullDisk();
  try {
    expect(await manager.cancel(scope, id)).toEqual({ cancelled: true });
  } finally {
    full.mockRestore();
  }
  expect(await manager.get(scope, id)).toMatchObject({ state: "cancelled" });
});

test("a failed start is not remembered", async () => {
  const { root, manager, options } = await fixture();
  const session = await upload(manager, Buffer.from("kept"));
  await manager.shutdown();
  const restore = await restrict(join(root, "scopes"), 0o000, 0o700);
  const restored = reopen(options);
  await expect(restored.initialize()).rejects.toMatchObject({ code: "EACCES" });
  await restore();
  expect(await restored.get(scope, { sessionId: session.sessionId })).toMatchObject({
    receivedBytes: 4,
  });
});

test("a project that cannot be read or cleaned up does not stop the others", async () => {
  let now = 100;
  const { root, manager, options } = await fixture({ now: () => now, ttlMs: 1000 });
  const stuck = await upload(manager, Buffer.from("expired"));
  await manager.begin({ ...scope, appId: "unreadable" }, { mimeType: "audio/wav" });
  await manager.shutdown();
  await restrict(await directory(root, stuck), 0o500, 0o700);
  const unreadable = mediaScopeKey({ ...scope, appId: "unreadable" });
  await restrict(join(root, "scopes", unreadable, "recordings"), 0o000, 0o700);
  now = 2000;
  const restored = reopen(options);
  const next = await restored.begin(scope, { mimeType: "audio/wav" });
  // The same holds for one that expires while the Host is running.
  await restrict(await directory(root, next), 0o500, 0o700);
  now = 4000;
  const other = { ...scope, appId: "other-app" };
  expect(await restored.begin(other, { mimeType: "audio/wav" })).toMatchObject({
    receivedBytes: 0,
  });
});

test("a finish whose failure cannot be recorded reports that failure and can be repeated", async () => {
  const { root, manager, library } = await fixture();
  const session = await upload(manager, await tone());
  const path = await directory(root, session);
  const importFile = library.importFile.bind(library);
  let restore: (() => Promise<void>) | undefined;
  library.importFile = async () => {
    restore = await restrict(path, 0o500, 0o700);
    throw new Error("import failed");
  };
  const id = { sessionId: session.sessionId };
  await expect(manager.finish(scope, id)).rejects.toThrow("import failed");
  expect(await manager.get(scope, id)).toMatchObject({ state: "uploading" });
  await restore!();
  library.importFile = importFile;
  expect((await manager.finish(scope, id)).asset.id).toMatch(/^asset-/);
});

test("expiry cleanup keeps a recording that a running write renews meanwhile", async () => {
  let now = 100;
  let whileWriting: (() => void) | undefined;
  const { manager } = await fixture({
    now: () => now,
    ttlMs: 1000,
    isScopeAuthorized: () => {
      whileWriting?.();
      return true;
    },
  });
  const session = await manager.begin(scope, { mimeType: "audio/wav" });
  let calls = 0;
  let cleanup: Promise<void> | undefined;
  whileWriting = () => {
    // The first two checks precede the session lock; the write holds it from the third on.
    if (++calls !== 3) return;
    now = session.expiresAt + 1;
    cleanup = manager.cleanupExpired();
  };
  await manager.write(scope, chunk(session, Buffer.from("still recording")));
  whileWriting = undefined;
  await cleanup;
  expect(cleanup).toBeDefined();
  expect(await manager.get(scope, { sessionId: session.sessionId })).toMatchObject({
    receivedBytes: 15,
    expiresAt: now + 1000,
  });
});

test("cancellation immediately after finish also cancels work waiting for its session lock", async () => {
  for (const cancelAll of [false, true]) {
    const { manager, library } = await fixture();
    const session = await upload(manager, await tone());
    const completion = manager.finish(scope, { sessionId: session.sessionId }).then(
      () => null,
      (error) => error as Error,
    );
    if (cancelAll) await manager.cancelScope(scope);
    else await manager.cancel(scope, { sessionId: session.sessionId });
    expect(await completion).toBeInstanceOf(Error);
    expect(await library.list(scope)).toHaveLength(0);
  }
});
