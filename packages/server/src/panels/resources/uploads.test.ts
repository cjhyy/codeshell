import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { chmod, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ResourceUploadIngest, type ResourceUploadSession } from "./uploads.js";
import { ResourceLibrary } from "./library.js";
import { mediaScopeKey } from "./storage.js";
import type { ResourceScope } from "./types.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test("expiry cleanup preserves an acknowledged write that renewed while cleanup awaited its lock", async () => {
  const directory = await mkdtemp(join(tmpdir(), "resource-upload-expiry-"));
  let now = 1000,
    calls = 0,
    block = false;
  const entered = deferred(),
    release = deferred();
  const scope = { appId: "test-app", projectPath: directory };
  const options = {
    rootDirectory: join(directory, "resources"),
    now: () => now,
    isScopeAuthorized: async () => {
      if (block && ++calls === 3) {
        entered.resolve();
        await release.promise;
      }
      return true;
    },
  };
  const uploads = new ResourceUploadIngest({
    ...options,
    library: new ResourceLibrary(options),
    ttlMs: 100,
  });
  try {
    const upload = await uploads.begin(scope, { name: "data.bin", expectedBytes: 2 });
    now = upload.expiresAt - 1;
    block = true;
    const writing = uploads.write(scope, {
      sessionId: upload.sessionId,
      sequence: 0,
      offset: 0,
      dataBase64: "eA==",
    });
    await entered.promise;
    now = upload.expiresAt + 1;
    const cleanup = uploads.cleanupExpired();
    await new Promise((resolve) => setTimeout(resolve, 10));
    release.resolve();
    const ack = await writing;
    expect(ack.expiresAt).toBeGreaterThan(now);
    await cleanup;
    expect(await uploads.get(scope, { sessionId: upload.sessionId })).toMatchObject({
      receivedBytes: 1,
      nextSequence: 1,
    });
    await uploads.write(scope, {
      sessionId: upload.sessionId,
      sequence: 1,
      offset: 1,
      dataBase64: "eQ==",
    });
    const result = await uploads.finish(scope, { sessionId: upload.sessionId });
    expect(result.asset.bytes).toBe(2);
  } finally {
    release.resolve();
    await uploads.shutdown();
    await rm(directory, { recursive: true, force: true });
  }
});

test("cleanup waiting on another upload does not abort a renewed upload's active finalization", async () => {
  const directory = await mkdtemp(join(tmpdir(), "resource-upload-finish-expiry-"));
  let now = 1000,
    block = false;
  const aEntered = deferred(),
    aRelease = deferred(),
    bEntered = deferred(),
    bRelease = deferred();
  const finishEntered = deferred(),
    finishRelease = deferred(),
    finishAborted = deferred();
  const calls = new Map<string, number>();
  const a: ResourceScope = { appId: "first-app", projectPath: directory };
  const b: ResourceScope = { appId: "second-app", projectPath: directory };
  const options = {
    rootDirectory: join(directory, "resources"),
    now: () => now,
    isScopeAuthorized: async (scope: ResourceScope) => {
      if (block) {
        const count = (calls.get(scope.appId) ?? 0) + 1;
        calls.set(scope.appId, count);
        if (count === 3) {
          const [entered, release] =
            scope.appId === a.appId ? [aEntered, aRelease] : [bEntered, bRelease];
          entered.resolve();
          await release.promise;
        }
      }
      return true;
    },
  };
  const library = new ResourceLibrary(options);
  const importFile = library.importFile.bind(library);
  let finishSignal: AbortSignal | undefined;
  library.importFile = async (scope, path, input = {}) => {
    finishSignal = input.signal;
    input.signal?.addEventListener("abort", finishAborted.resolve, { once: true });
    finishEntered.resolve();
    await Promise.race([finishRelease.promise, finishAborted.promise]);
    input.signal?.throwIfAborted();
    return importFile(scope, path, input);
  };
  const uploads = new ResourceUploadIngest({ ...options, library, ttlMs: 100 });
  let finishing: Promise<unknown> | undefined;
  try {
    const first = await uploads.begin(a, { name: "a.bin", expectedBytes: 1 });
    const second = await uploads.begin(b, { name: "b.bin", expectedBytes: 1 });
    now = first.expiresAt - 1;
    block = true;
    const writingA = uploads.write(a, {
      sessionId: first.sessionId,
      sequence: 0,
      offset: 0,
      dataBase64: "YQ==",
    });
    const writingB = uploads.write(b, {
      sessionId: second.sessionId,
      sequence: 0,
      offset: 0,
      dataBase64: "Yg==",
    });
    await Promise.all([aEntered.promise, bEntered.promise]);
    now = first.expiresAt + 1;
    const cleanup = uploads.cleanupExpired();
    await new Promise((resolve) => setTimeout(resolve, 10));
    bRelease.resolve();
    await writingB;
    finishing = uploads.finish(b, { sessionId: second.sessionId });
    void finishing.catch(() => {});
    await finishEntered.promise;
    aRelease.resolve();
    await writingA;
    await Promise.race([cleanup, finishAborted.promise]);
    expect(finishSignal?.aborted).toBe(false);
    finishRelease.resolve();
    await finishing;
    await cleanup;
    expect(await uploads.get(b, { sessionId: second.sessionId })).toMatchObject({
      state: "finished",
    });
    // Truly expired receipts are still reclaimed once their latest TTL passes.
    now += 101;
    await uploads.cleanupExpired();
    await expect(uploads.get(b, { sessionId: second.sessionId })).rejects.toThrow(
      "Unknown resource upload",
    );
  } finally {
    aRelease.resolve();
    bRelease.resolve();
    finishRelease.resolve();
    await finishing?.catch(() => {});
    await uploads.shutdown();
    await rm(directory, { recursive: true, force: true });
  }
});

test("cleanup aborts a truly expired finalization before reclaiming its upload", async () => {
  const directory = await mkdtemp(join(tmpdir(), "resource-upload-expired-finish-"));
  let now = 1000;
  const entered = deferred(),
    aborted = deferred();
  const scope = { appId: "test-app", projectPath: directory };
  const options = {
    rootDirectory: join(directory, "resources"),
    now: () => now,
    isScopeAuthorized: () => true,
  };
  const library = new ResourceLibrary(options);
  library.importFile = async (_scope, _path, input = {}) => {
    input.signal?.addEventListener("abort", aborted.resolve, { once: true });
    entered.resolve();
    await aborted.promise;
    input.signal?.throwIfAborted();
    throw new Error("Fixture expected cleanup to cancel the expired finish");
  };
  const uploads = new ResourceUploadIngest({ ...options, library, ttlMs: 100 });
  let finishing: Promise<unknown> | undefined;
  try {
    const upload = await uploads.begin(scope, { name: "data.bin", expectedBytes: 1 });
    await uploads.write(scope, {
      sessionId: upload.sessionId,
      sequence: 0,
      offset: 0,
      dataBase64: "eA==",
    });
    finishing = uploads.finish(scope, { sessionId: upload.sessionId });
    void finishing.catch(() => {});
    await entered.promise;
    now = upload.expiresAt + 1;
    await uploads.cleanupExpired();
    await expect(finishing).rejects.toThrow();
    await expect(uploads.get(scope, { sessionId: upload.sessionId })).rejects.toThrow(
      "Unknown resource upload",
    );
  } finally {
    aborted.resolve();
    await finishing?.catch(() => {});
    await uploads.shutdown();
    await rm(directory, { recursive: true, force: true });
  }
});

describe("uploads while storage fails", () => {
  const cleanups: Array<() => unknown> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });
  async function fixture(now = Date.now) {
    const directory = await mkdtemp(join(tmpdir(), "resource-upload-recovery-"));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const scope: ResourceScope = { appId: "test-app", projectPath: directory };
    const options = {
      rootDirectory: join(directory, "resources"),
      isScopeAuthorized: () => true,
      now,
    };
    const library = new ResourceLibrary(options);
    const open = () => {
      const uploads = new ResourceUploadIngest({ ...options, library });
      cleanups.push(() => uploads.shutdown());
      return uploads;
    };
    const scopeDirectory = (owner = scope) =>
      join(options.rootDirectory, "scopes", mediaScopeKey(owner), "uploads");
    /** The mode is restored even when an assertion fails first. */
    const restrict = async (path: string, mode: number, normal: number) => {
      await chmod(path, mode);
      const restore = () => chmod(path, normal).catch(() => {});
      cleanups.push(restore);
      return restore;
    };
    /** "xy" is expected; only `text` has been acknowledged when the Host stops. */
    const interrupted = async (text: "x" | "xy", owner = scope) => {
      const uploads = open();
      const { sessionId } = await uploads.begin(owner, { name: "data.bin", expectedBytes: 2 });
      const session = await uploads.write(owner, chunk(sessionId, 0, text));
      await uploads.shutdown();
      return { session, path: join(scopeDirectory(owner), sessionId) };
    };
    return { scope, library, open, scopeDirectory, restrict, interrupted };
  }
  const chunk = (sessionId: string, offset: number, text: string) => ({
    sessionId,
    sequence: offset,
    offset,
    dataBase64: Buffer.from(text).toString("base64"),
  });
  const only = ({ sessionId }: ResourceUploadSession) => ({ sessionId });
  /** Existing files can be read and deleted, but no new state can be saved. */
  const fullDisk = () =>
    spyOn(fs, "rename").mockRejectedValue(
      Object.assign(new Error("no space left on device"), { code: "ENOSPC" }),
    );

  test("a restart that cannot read an upload keeps it, and a later use resumes it", async () => {
    const f = await fixture();
    const { session, path } = await f.interrupted("x");
    const restore = await f.restrict(join(path, "session.json"), 0o000, 0o600);
    const uploads = f.open();
    await expect(uploads.get(f.scope, only(session))).rejects.toMatchObject({ code: "EACCES" });
    expect(await readFile(join(path, "content.partial"), "utf8")).toBe("x");
    await restore();
    expect(await uploads.get(f.scope, only(session))).toMatchObject({ receivedBytes: 1 });
    await uploads.write(f.scope, chunk(session.sessionId, 1, "y"));
    expect((await uploads.finish(f.scope, only(session))).asset.bytes).toBe(2);
  });

  test("a restart on a full disk keeps an upload whose finish was interrupted", async () => {
    const f = await fixture();
    const { session, path } = await f.interrupted("xy");
    const manifest = join(path, "session.json");
    const stored = JSON.parse(await readFile(manifest, "utf8"));
    await writeFile(manifest, JSON.stringify({ ...stored, state: "finishing" }));
    const full = fullDisk();
    const uploads = f.open();
    try {
      expect(await uploads.get(f.scope, only(session))).toMatchObject({ state: "uploading" });
      expect(full).not.toHaveBeenCalled();
    } finally {
      full.mockRestore();
    }
    expect((await uploads.finish(f.scope, only(session))).asset.bytes).toBe(2);
  });

  test("an upload can be cancelled on a full disk", async () => {
    const f = await fixture();
    const uploads = f.open();
    const session = await uploads.begin(f.scope, { name: "data.bin" });
    const full = fullDisk();
    try {
      expect(await uploads.cancel(f.scope, only(session))).toEqual({ cancelled: true });
    } finally {
      full.mockRestore();
    }
    expect(await uploads.get(f.scope, only(session))).toMatchObject({ state: "cancelled" });
  });

  test("an unreadable upload is removed only after its time is up", async () => {
    const f = await fixture();
    const { path } = await f.interrupted("x");
    await writeFile(join(path, "session.json"), "{broken");
    await f.open().initialize();
    expect((await stat(path)).isDirectory()).toBe(true);
    const longAgo = new Date(Date.now() - 25 * 60 * 60 * 1000);
    await utimes(path, longAgo, longAgo);
    await f.open().initialize();
    await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("a failed start is not remembered", async () => {
    const f = await fixture();
    const { session } = await f.interrupted("x");
    const restore = await f.restrict(join(f.scopeDirectory(), "..", ".."), 0o000, 0o700);
    const uploads = f.open();
    await expect(uploads.initialize()).rejects.toMatchObject({ code: "EACCES" });
    await restore();
    expect(await uploads.get(f.scope, only(session))).toMatchObject({ receivedBytes: 1 });
  });

  test("a project that cannot be read or cleaned up does not stop the others", async () => {
    let now = Date.now();
    const f = await fixture(() => now);
    const unreadable = { ...f.scope, appId: "unreadable" };
    const { path } = await f.interrupted("x");
    await f.interrupted("x", unreadable);
    await f.restrict(path, 0o500, 0o700);
    await f.restrict(f.scopeDirectory(unreadable), 0o000, 0o700);
    now += 25 * 60 * 60 * 1000;
    const uploads = f.open();
    const next = await uploads.begin(f.scope, { name: "data.bin" });
    // The same holds for one that expires while the Host is running.
    await f.restrict(join(f.scopeDirectory(), next.sessionId), 0o500, 0o700);
    now += 25 * 60 * 60 * 1000;
    const other = { ...f.scope, appId: "other-app" };
    expect(await uploads.begin(other, { name: "data.bin" })).toMatchObject({ receivedBytes: 0 });
  });

  test("a finish whose failure cannot be recorded reports that failure and can be repeated", async () => {
    const f = await fixture();
    const { session, path } = await f.interrupted("xy");
    const importFile = f.library.importFile.bind(f.library);
    let restore: (() => Promise<void>) | undefined;
    f.library.importFile = async () => {
      restore = await f.restrict(path, 0o500, 0o700);
      throw new Error("import failed");
    };
    const uploads = f.open();
    await expect(uploads.finish(f.scope, only(session))).rejects.toThrow("import failed");
    expect(await uploads.get(f.scope, only(session))).toMatchObject({ state: "uploading" });
    await restore!();
    f.library.importFile = importFile;
    expect((await uploads.finish(f.scope, only(session))).asset.bytes).toBe(2);
  });
});
