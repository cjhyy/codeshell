import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileTools, patch } from "./fixtures/file-tools.js";

let cwd: string;

beforeEach(() => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), "file-tool-text-")));
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

const write = (name: string, content: string | Uint8Array) =>
  writeFileSync(join(cwd, name), content);
const read = (name: string) => readFileSync(join(cwd, name));

describe("a file that is not UTF-8", () => {
  const latin1 = (text: string) => Buffer.from(text, "latin1");

  test.each([
    ["Edit", { file_path: "notes.txt", old_string: "size = 1", new_string: "size = 2" }],
    ["Write", { file_path: "notes.txt", content: "size = 2\n" }],
    ["ApplyPatch", patch("*** Update File: notes.txt", "-size = 1", "+size = 2")],
  ])("%s leaves it as it is and names the problem", async (tool, args) => {
    // Longer than what Read looks at to tell text from binary files.
    const original = latin1(`size = 1\n${"plain text\n".repeat(1000)}city = K\xf6ln\n`);
    write("notes.txt", original);

    const result = await fileTools({ cwd })(tool, args);

    expect(result.isError).toBe(true);
    expect(result.error).toContain("UTF-8");
    expect(result.error).toContain("notes.txt");
    expect(read("notes.txt").equals(original)).toBe(true);
    expect(readdirSync(cwd)).toEqual(["notes.txt"]);
  });

  test("NotebookEdit leaves it as it is and names the problem", async () => {
    const cell = { cell_type: "markdown", metadata: {}, source: ["K\xf6ln"] };
    const original = latin1(
      JSON.stringify({ nbformat: 4, nbformat_minor: 4, metadata: {}, cells: [cell, cell] }),
    );
    write("notes.ipynb", original);

    const result = await fileTools({ cwd })("NotebookEdit", {
      file_path: "notes.ipynb",
      action: "delete",
      cell_index: 1,
    });

    expect(result.isError).toBe(true);
    expect(result.error).toContain("UTF-8");
    expect(read("notes.ipynb").equals(original)).toBe(true);
  });

  test("ApplyPatch can still delete it", async () => {
    write("photo.bin", Uint8Array.from([0xff, 0xd8, 0x00]));

    const result = await fileTools({ cwd })("ApplyPatch", patch("*** Delete File: photo.bin"));

    expect(result.error).toBeUndefined();
    expect(readdirSync(cwd)).toEqual([]);
  });
});

test("ApplyPatch keeps a blank line at the end of the file", async () => {
  write("notes.txt", "first\nlast\n\n");

  await fileTools({ cwd })("ApplyPatch", patch("*** Update File: notes.txt", "-first", "+1"));

  expect(read("notes.txt").toString()).toBe("1\nlast\n\n");
});

describe("a file with several kinds of line breaks", () => {
  const original = "one\r\ntwo\r\nthree\nfour\nfive\rsix\r\n";

  test.each([
    ["one line", ["three"], ["3"], "one\r\ntwo\r\n3\nfour\nfive\rsix\r\n"],
    [
      "added lines",
      ["three", "four"],
      ["3", "3.5", "four"],
      "one\r\ntwo\r\n3\n3.5\nfour\nfive\rsix\r\n",
    ],
    [
      "added CRLF lines",
      ["one", "two"],
      ["one", "1.5", "two"],
      "one\r\n1.5\r\ntwo\r\nthree\nfour\nfive\rsix\r\n",
    ],
    [
      "a removed line",
      ["one", "two", "three"],
      ["one", "three"],
      "one\r\nthree\nfour\nfive\rsix\r\n",
    ],
  ])("changes only what it has to: %s", async (_name, oldLines, newLines, expected) => {
    const run = fileTools({ cwd });
    write("edited.txt", original);
    write("patched.txt", original);

    const edited = await run("Edit", {
      file_path: "edited.txt",
      old_string: oldLines.join("\n"),
      new_string: newLines.join("\n"),
    });
    const patched = await run(
      "ApplyPatch",
      patch(
        "*** Update File: patched.txt",
        ...oldLines.map((line) => `-${line}`),
        ...newLines.map((line) => `+${line}`),
      ),
    );

    expect(edited.error ?? patched.error).toBeUndefined();
    expect(read("edited.txt").toString()).toBe(expected);
    expect(read("patched.txt").toString()).toBe(expected);
  });
});
