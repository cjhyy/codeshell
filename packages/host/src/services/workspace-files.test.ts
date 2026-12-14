import { expect, spyOn, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorkspaceFileScope } from "@cjhyy/code-shell-host/workspace-files";

test("scoped scan does linear directory work and keeps the filtered depth-first cutoff", async () => {
  const cwd = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "cs-workspace-scan-")));
  const readdir = fs.readdir;
  const trackReads = spyOn(fs, "readdir");
  const trackStats = spyOn(fs, "lstat");
  const trackOpens = spyOn(fs, "open");
  try {
    for (const parts of [["a", "b"], ["c"], ["ignored"]])
      await fs.mkdir(join(cwd, ...parts), { recursive: true });
    for (const parts of [
      ["a", "b", "one"],
      ["a", "two"],
      ["c", "three"],
      ["ignored", "four"],
    ])
      await fs.writeFile(join(cwd, ...parts), "");
    const base = await createWorkspaceFileScope(cwd).locate("");
    const allowEntry = ({ name }: { name: string }) => name !== "ignored";
    const top = await readdir(cwd, { withFileTypes: true });
    const nested = await readdir(join(cwd, "a"), { withFileTypes: true });
    const branches: Record<string, string[]> = {
      a: ["a", ...nested.flatMap(({ name }) => (name === "b" ? ["a/b", "a/b/one"] : ["a/two"]))],
      c: ["c", "c/three"],
    };
    const scanned = await base.scanTree({ maxEntries: 6, allowEntry });
    expect(scanned.map(({ path }) => path)).toEqual(
      top.flatMap(({ name }) => branches[name] ?? []),
    );
    expect(trackReads).toHaveBeenCalledTimes(4);
    expect(trackStats.mock.calls.length).toBeLessThanOrEqual(2 * 4 + 2);
    expect(trackOpens.mock.calls.length).toBeLessThanOrEqual(4);

    trackReads.mockClear();
    const bounded = await base.scanTree({ maxEntries: 2, allowEntry });
    expect(bounded).toEqual(scanned.slice(0, 2));
    expect(trackReads).toHaveBeenCalledTimes(2);

    const abort = new AbortController();
    trackReads.mockImplementation((async (...args: Parameters<typeof readdir>) => {
      const children = await readdir(...args);
      abort.abort(new Error("document revoked"));
      return children;
    }) as typeof readdir);
    trackReads.mockClear();
    await expect(base.scanTree({ maxEntries: 6, signal: abort.signal })).rejects.toThrow(
      "document revoked",
    );
    expect(trackReads).toHaveBeenCalledTimes(1);
  } finally {
    trackReads.mockRestore();
    trackStats.mockRestore();
    trackOpens.mockRestore();
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test("scoped scan checks the located root and revalidates staged directory names", async () => {
  const cwd = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "cs-workspace-scan-identity-")));
  const workspace = join(cwd, "workspace");
  const original = join(cwd, "original");
  const readdir = fs.readdir;
  try {
    await fs.mkdir(join(workspace, "nested"), { recursive: true });
    await fs.writeFile(join(workspace, "nested", "report.txt"), "");
    const location = await createWorkspaceFileScope(workspace).locate("");
    await fs.rename(workspace, original);
    await fs.mkdir(workspace);
    const track = spyOn(fs, "readdir");
    try {
      await expect(location.scanTree({ maxEntries: 10 })).rejects.toThrow("directory changed");
      expect(track).not.toHaveBeenCalled();

      await fs.rmdir(workspace);
      await fs.rename(original, workspace);
      track.mockImplementationOnce((async (...args: Parameters<typeof readdir>) => {
        const children = await readdir(...args);
        await fs.rename(join(workspace, "nested"), join(workspace, "moved"));
        return children;
      }) as typeof readdir);
      await expect(location.scanTree({ maxEntries: 10 })).rejects.toThrow("directory changed");
      expect((await location.scanTree({ maxEntries: 10 })).map(({ path }) => path)).toEqual([
        "moved",
        "moved/report.txt",
      ]);
    } finally {
      track.mockRestore();
    }
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "linux")(
  "deep scans bound and release anchored directory handles",
  async () => {
    const cwd = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "cs-workspace-scan-depth-")));
    const nested = Array.from({ length: 24 }, (_, index) => `level-${index}`);
    const open = fs.open;
    const handles: fs.FileHandle[] = [];
    let peak = 0;
    const track = spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      handles.push(handle);
      peak = Math.max(peak, handles.filter(({ fd }) => fd !== -1).length);
      return handle;
    });
    try {
      await fs.mkdir(join(cwd, ...nested), { recursive: true });
      await fs.writeFile(join(cwd, ...nested, "last"), "");
      const location = await createWorkspaceFileScope(cwd).locate("");
      expect((await location.scanTree({ maxEntries: 100 })).at(-1)?.path).toBe(
        [...nested, "last"].join("/"),
      );
      expect(peak).toBeLessThanOrEqual(13);
      expect(handles.every(({ fd }) => fd === -1)).toBe(true);
      await expect(
        location.scanTree({
          maxEntries: 100,
          allowEntry: ({ name }) => {
            if (name === "last") throw new Error("filter stopped");
            return true;
          },
        }),
      ).rejects.toThrow("filter stopped");
      expect(handles.every(({ fd }) => fd === -1)).toBe(true);
    } finally {
      track.mockRestore();
      await fs.rm(cwd, { recursive: true, force: true });
    }
  },
);

test("workspace close drains directory iteration and child metadata and rejects new I/O", async () => {
  const cwd = await fs.mkdtemp(join(tmpdir(), "cs-workspace-dir-lifetime-"));
  try {
    await fs.writeFile(join(cwd, "one.txt"), "one");
    await fs.writeFile(join(cwd, "two.txt"), "two");
    const scope = createWorkspaceFileScope(cwd);
    const location = await scope.locate("");
    const handles: fs.FileHandle[] = [];
    const open = fs.open;
    const track = spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      handles.push(handle);
      return handle;
    });
    const directory = await location.open("directory").finally(() => track.mockRestore());
    expect(handles).toHaveLength(1);
    const listing = directory.entries(1);
    const notStarted = directory.entries();
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const lstat = fs.lstat;
    async function delayedLstat(...args: Parameters<typeof lstat>) {
      started.resolve();
      await resume.promise;
      return lstat(...args);
    }
    const pauseChild = spyOn(fs, "lstat").mockImplementationOnce(delayedLstat as typeof lstat);
    const child = directory.lstatChild("one.txt");
    let closed = false;
    try {
      await started.promise;
      expect((await listing.next()).done).toBe(false);
      const closing = directory.close();
      expect(directory.close()).toBe(closing);
      void closing.then(() => {
        closed = true;
      });

      await expect(notStarted.next()).rejects.toMatchObject({ reason: "closed" });
      await expect(directory.entries().next()).rejects.toMatchObject({ reason: "closed" });
      await expect(directory.lstatChild("two.txt")).rejects.toMatchObject({ reason: "closed" });
      await expect(directory.verify()).rejects.toMatchObject({ reason: "closed" });
      expect(closed).toBe(false);

      // The idle iterator ends while the previously started lookup drains.
      expect((await listing.next()).done).toBe(true);
      expect(closed).toBe(false);
      expect(handles[0]!.fd).toBeGreaterThanOrEqual(0);
      resume.resolve();
      expect((await child).size).toBe(3);
      await closing;

      expect(closed).toBe(true);
      expect(handles[0]!.fd).toBe(-1);
      expect(directory.close()).toBe(closing);
      await expect(directory.entries().next()).rejects.toMatchObject({ reason: "closed" });
      await expect(directory.lstatChild("one.txt")).rejects.toMatchObject({ reason: "closed" });
    } finally {
      resume.resolve();
      await listing.return(undefined);
      await Promise.allSettled([child, directory.close()]);
      pauseChild.mockRestore();
    }
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test("workspace file loans stay valid until the callback completes and then close", async () => {
  const cwd = await fs.mkdtemp(join(tmpdir(), "cs-workspace-file-lifetime-"));
  try {
    await fs.writeFile(join(cwd, "notes.txt"), "contents");
    const scope = createWorkspaceFileScope(cwd);
    const location = await scope.locate("notes.txt");
    const opened = await location.open("file");
    const borrowed = Promise.withResolvers<fs.FileHandle>();
    const resume = Promise.withResolvers<void>();
    const read = opened.withFile(async (file) => {
      borrowed.resolve(file);
      await resume.promise;
      return file.readFile("utf8");
    });
    try {
      const file = await borrowed.promise;
      const closing = opened.close();
      await expect(opened.withFile((handle) => handle.stat())).rejects.toMatchObject({
        reason: "closed",
      });
      expect(file.fd).toBeGreaterThanOrEqual(0);
      resume.resolve();
      expect(await read).toBe("contents");
      await closing;
      expect(file.fd).toBe(-1);
      await expect(opened.withFile((handle) => handle.stat())).rejects.toMatchObject({
        reason: "closed",
      });
      expect(await location.isFile()).toBe(true);
    } finally {
      resume.resolve();
      await Promise.allSettled([read, opened.close()]);
    }
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test("workspace close ends an idle directory iterator without another next", async () => {
  const cwd = await fs.mkdtemp(join(tmpdir(), "cs-workspace-idle-listing-"));
  try {
    await fs.writeFile(join(cwd, "one.txt"), "one");
    await fs.writeFile(join(cwd, "two.txt"), "two");
    const directory = await (await createWorkspaceFileScope(cwd).locate("")).open("directory");
    const listing = directory.entries(1);
    try {
      expect((await listing.next()).done).toBe(false);
      const closing = directory.close();
      expect(directory.close()).toBe(closing);
      const completed = await Promise.race([
        closing.then(() => true),
        Bun.sleep(1000).then(() => false),
      ]);
      expect(completed).toBe(true);
      expect((await listing.next()).done).toBe(true);
    } finally {
      await listing.return(undefined);
      await directory.close();
    }
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test("Windows desktop access only opens the file or enumerates the requested directory", async () => {
  const cwd = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "cs-workspace-windows-access-")));
  const parent = join(cwd, "search-only");
  const directory = join(parent, "readable");
  const file = join(directory, "notes.txt");
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const open = fs.open;
  try {
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(file, "known entry");
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    const watch = spyOn(fs, "open").mockImplementation(async (...args) => {
      if (args[0] === cwd || args[0] === parent)
        throw Object.assign(new Error("fixture directory cannot be opened for reading"), {
          code: "EACCES",
        });
      return open(...args);
    });
    try {
      const scope = createWorkspaceFileScope(cwd, { searchOnlyAncestors: true });
      const location = await scope.locate(file);
      expect(await location.isFile()).toBe(true);
      const opened = await location.open("file");
      try {
        expect(await opened.withFile((handle) => handle.readFile("utf8"))).toBe("known entry");
        await opened.verify();
      } finally {
        await opened.close();
      }
      const openedDirectory = await (await scope.locate(directory)).open("directory");
      try {
        const names = [];
        for await (const entry of openedDirectory.entries()) names.push(entry.name);
        expect(names).toEqual(["notes.txt"]);
        await openedDirectory.verify();
      } finally {
        await openedDirectory.close();
      }
      expect(watch.mock.calls.map(([path]) => path)).toEqual([file]);

      const strict = createWorkspaceFileScope(cwd);
      await expect((await strict.locate(file)).open("file")).rejects.toMatchObject({
        code: "EACCES",
      });
    } finally {
      watch.mockRestore();
    }
  } finally {
    Object.defineProperty(process, "platform", platform);
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test("workspace close waits for a directory read already underway with another next queued", async () => {
  const cwd = await fs.mkdtemp(join(tmpdir(), "cs-workspace-active-listing-"));
  try {
    await fs.writeFile(join(cwd, "one.txt"), "one");
    await fs.writeFile(join(cwd, "two.txt"), "two");
    const opened = await (await createWorkspaceFileScope(cwd).locate("")).open("directory");
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const opendir = fs.opendir;
    let reads = 0;
    let closes = 0;
    const watch = spyOn(fs, "opendir").mockImplementation(async (...args) => {
      const dir = await opendir(...args);
      const read = dir.read.bind(dir);
      const close = dir.close.bind(dir);
      spyOn(dir, "read").mockImplementation((async () => {
        ++reads;
        started.resolve();
        await resume.promise;
        return read();
      }) as typeof dir.read);
      spyOn(dir, "close").mockImplementation((async () => {
        ++closes;
        await close();
      }) as typeof dir.close);
      return dir;
    });
    const listing = opened.entries(1);
    const pending = listing.next();
    try {
      await Promise.race([
        started.promise,
        pending.then(() => {
          throw new Error("Fixture did not intercept the directory read");
        }),
      ]);
      const queued = listing.next();
      const closing = opened.close();
      let closed = false;
      void closing.then(() => {
        closed = true;
      });
      await expect(opened.lstatChild("one.txt")).rejects.toMatchObject({ reason: "closed" });
      expect(closed).toBe(false);
      expect(closes).toBe(0);
      resume.resolve();
      expect((await pending).done).toBe(false);
      expect((await queued).done).toBe(true);
      await closing;
      expect(reads).toBe(1);
      expect(closes).toBe(1);
      expect(closed).toBe(true);
    } finally {
      resume.resolve();
      await Promise.allSettled([pending, listing.return(undefined), opened.close()]);
      watch.mockRestore();
    }
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test("workspace iteration releases native directories on break, throw and exhaustion", async () => {
  const cwd = await fs.mkdtemp(join(tmpdir(), "cs-workspace-listing-release-"));
  try {
    await fs.writeFile(join(cwd, "one.txt"), "one");
    const opened = await (await createWorkspaceFileScope(cwd).locate("")).open("directory");
    const opendir = fs.opendir;
    let closes = 0;
    const watch = spyOn(fs, "opendir").mockImplementation(async (...args) => {
      const dir = await opendir(...args);
      const close = dir.close.bind(dir);
      spyOn(dir, "close").mockImplementation((async () => {
        ++closes;
        await close();
      }) as typeof dir.close);
      return dir;
    });
    try {
      const neverStarted = opened.entries();
      expect((await neverStarted.return(undefined)).done).toBe(true);
      expect(watch).not.toHaveBeenCalled();
      for await (const entry of opened.entries()) {
        expect(entry.name).toBe("one.txt");
        break;
      }
      expect(closes).toBe(1);
      async function visit() {
        for await (const entry of opened.entries()) throw new Error(entry.name);
      }
      await expect(visit()).rejects.toThrow("one.txt");
      expect(closes).toBe(2);
      const completed = opened.entries();
      expect((await completed.next()).done).toBe(false);
      expect((await completed.next()).done).toBe(true);
      expect(closes).toBe(3);
      await opened.close();
      expect((await completed.next()).done).toBe(true);
      expect(closes).toBe(3);
    } finally {
      await opened.close();
      watch.mockRestore();
    }
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});
