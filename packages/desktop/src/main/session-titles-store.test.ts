import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSessionTitlesStore } from "@cjhyy/code-shell-server/storage";

describe("session-titles-store", () => {
  let root: string;
  let file: string;
  let store: ReturnType<typeof createSessionTitlesStore>;
  const listTitles = () => store.listTitles();
  const setTitle = (id: string, title: string, beforeCommit?: () => void) =>
    store.setTitle(id, title, { beforeCommit });

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "codeshell-session-titles-"));
    file = join(root, "desktop", "session-titles.json");
    store = createSessionTitlesStore(file, { strictMutations: true });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  test("keeps every concurrent rename and writes atomically owner-only", async () => {
    await Promise.all(
      Array.from({ length: 40 }, (_, index) => setTitle(`session-${index}`, `Title ${index}`)),
    );
    const titles = await listTitles();
    expect(Object.keys(titles)).toHaveLength(40);
    expect(titles["session-23"]).toBe("Title 23");
    const raw = await readFile(file, "utf8");
    expect(() => JSON.parse(raw)).not.toThrow();
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  test("creates a missing registry only after beforeCommit", async () => {
    expect(await listTitles()).toEqual({});
    const beforeCommit = mock(() => expect(existsSync(file)).toBe(false));
    await setTitle("first", "First", beforeCommit);
    expect(beforeCommit).toHaveBeenCalledTimes(1);
    expect(beforeCommit).toHaveBeenCalledWith();
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ first: "First" });
  });

  test.each([
    { raw: '{"old":"Keep"', visible: {} },
    { raw: '["wrong shape"]', visible: {} },
    { raw: '{"old":"Keep","bad":42}', visible: { old: "Keep" } },
  ])("preserves invalid registry %j until repaired", async ({ raw, visible }) => {
    await mkdir(join(root, "desktop"));
    const original = Buffer.from(raw);
    await writeFile(file, original);
    expect(await listTitles()).toEqual(visible);
    const beforeCommit = mock(() => {});
    await expect(setTitle("new", "New", beforeCommit)).rejects.toThrow();
    expect(beforeCommit).not.toHaveBeenCalled();
    expect(await readFile(file)).toEqual(original);

    await writeFile(file, '{"old":"Keep"}');
    await setTitle("new", "New", beforeCommit);
    expect(beforeCommit).toHaveBeenCalledTimes(1);
    expect(await listTitles()).toEqual({ old: "Keep", new: "New" });
  });

  test("a fresh process also refuses to overwrite a partially invalid registry", async () => {
    await mkdir(join(root, "desktop"));
    const original = Buffer.from('{"old":"Keep","constructor":"invalid"}');
    await writeFile(file, original);
    execFileSync(
      process.execPath,
      [
        "-e",
        `import assert from "node:assert/strict";
         import {createSessionTitlesStore} from "@cjhyy/code-shell-server/storage";
         const {listTitles,setTitle}=createSessionTitlesStore(${JSON.stringify(file)},{strictMutations:true});
         assert.deepEqual({ ...await listTitles() }, { old: "Keep" });
         let called = false;
         await assert.rejects(setTitle("new", "New", {beforeCommit:()=>{called=true;}}));
         assert.equal(called, false);`,
      ],
      {
        cwd: import.meta.dir,
        env: { ...process.env, HOME: root, USERPROFILE: root, CODE_SHELL_HOME: root },
      },
    );
    expect(await readFile(file)).toEqual(original);
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "rejects EACCES before commit and keeps old titles when read access returns",
    async () => {
      await setTitle("old", "Keep");
      const original = await readFile(file);
      const beforeCommit = mock(() => {});
      await chmod(file, 0o000);
      try {
        expect(await listTitles()).toEqual({});
        await expect(setTitle("new", "New", beforeCommit)).rejects.toMatchObject({
          code: "EACCES",
        });
      } finally {
        await chmod(file, 0o600);
      }
      expect(beforeCommit).not.toHaveBeenCalled();
      expect(await readFile(file)).toEqual(original);

      await setTitle("new", "New", beforeCommit);
      expect(beforeCommit).toHaveBeenCalledTimes(1);
      expect(await listTitles()).toEqual({ old: "Keep", new: "New" });
    },
  );

  test("rejects traversal-shaped ids and unbounded titles", async () => {
    expect(() => setTitle("../escape", "bad")).toThrow(/session id/);
    expect(() => setTitle("session-ok", "x".repeat(1_025))).toThrow(/session title/);
  });

  test("ignores and refuses to replace a linked title registry", async () => {
    const outside = join(root, "outside.json");
    await mkdir(join(root, "desktop"), { recursive: true });
    await writeFile(outside, JSON.stringify({ "session-outside": "Keep" }));
    await symlink(outside, file);

    expect(await listTitles()).toEqual({});
    await expect(setTitle("session-new", "New")).rejects.toThrow(/regular file/);
    expect(JSON.parse(await readFile(outside, "utf8"))).toEqual({ "session-outside": "Keep" });
  });

  test("bounds title registry reads", async () => {
    await mkdir(join(root, "desktop"), { recursive: true });
    await writeFile(file, "x".repeat(4 * 1024 * 1024 + 1));
    expect(await listTitles()).toEqual({});
  });
});
