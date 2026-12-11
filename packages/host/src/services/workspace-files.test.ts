import { expect, spyOn, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorkspaceFileScope } from "@cjhyy/code-shell-host/workspace-files";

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

      // The iterator and the child lookup both started before close.
      expect((await listing.next()).done).toBe(false);
      await listing.return(undefined);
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
