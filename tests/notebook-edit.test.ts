import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileTools } from "./fixtures/file-tools.js";

let cwd: string;

beforeEach(() => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), "notebook-edit-")));
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

const save = (cells: object[], nbformat_minor = 5) =>
  writeFileSync(
    join(cwd, "book.ipynb"),
    JSON.stringify({ nbformat: 4, nbformat_minor, metadata: {}, cells }),
  );
const saved = () => JSON.parse(readFileSync(join(cwd, "book.ipynb"), "utf8")).cells;

async function edit(action: string, args: Record<string, unknown> = {}): Promise<unknown> {
  const run = fileTools({ cwd });
  const result = await run("NotebookEdit", { file_path: "book.ipynb", action, ...args });
  expect(result.error).toBeUndefined();
  return result.result;
}

const picture = { "plot.png": { "image/png": "AAAA" } };
const printed = [{ output_type: "stream", name: "stdout", text: ["1\n"] }];

test("replace puts new text into a cell and keeps what else belongs to it", async () => {
  const text = {
    cell_type: "markdown",
    id: "intro",
    metadata: { tags: ["keep"] },
    attachments: picture,
    source: ["old"],
  };
  const code = {
    cell_type: "code",
    id: "params",
    metadata: { tags: ["parameters"] },
    execution_count: 3,
    outputs: printed,
    source: ["x = 1"],
  };
  save([text, code]);

  await edit("replace", { cell_index: 0, source: "new\ntext" });
  await edit("replace", { cell_index: 1, source: "x = 2" });

  expect(saved()).toEqual([
    { ...text, source: ["new\n", "text"] },
    { ...code, source: ["x = 2"], outputs: [], execution_count: null },
  ]);
});

test("replace without source keeps the text, whatever the type becomes", async () => {
  const code = {
    cell_type: "code",
    id: "c",
    metadata: {},
    execution_count: 1,
    outputs: printed,
    source: ["print(1)"],
  };
  save([
    {
      cell_type: "markdown",
      id: "a",
      metadata: { tags: ["t"] },
      attachments: picture,
      source: "x",
    },
    { ...code, id: "b" },
    code,
  ]);

  await edit("replace", { cell_index: 0, cell_type: "code" });
  await edit("replace", { cell_index: 1, cell_type: "markdown" });
  await edit("replace", { cell_index: 2 });

  expect(saved()).toEqual([
    {
      cell_type: "code",
      id: "a",
      metadata: { tags: ["t"] },
      source: "x",
      outputs: [],
      execution_count: null,
    },
    { cell_type: "markdown", id: "b", metadata: {}, source: ["print(1)"] },
    code,
  ]);
});

test("a source may be one string instead of a list of lines", async () => {
  const cell = { cell_type: "markdown", id: "a", metadata: {}, source: "first\nsecond" };
  save([cell, { ...cell, id: "b" }]);

  expect(await edit("read")).toContain("[0] markdown: first\nsecond");
  await edit("delete", { cell_index: 1 });

  expect(saved()).toEqual([cell]);
});

test("an inserted cell has an id where the format asks for one", async () => {
  await edit("insert", { source: "a" });
  await edit("insert", { source: "b", cell_type: "markdown" });
  const ids = saved().map((cell: { id: string }) => cell.id);
  expect(new Set(ids).size).toBe(2);
  for (const id of ids) expect(id).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);

  // Before 4.5 the format allows no such field.
  save([], 4);
  await edit("insert", { source: "a", cell_type: "raw" });
  expect(saved()).toEqual([{ cell_type: "raw", metadata: {}, source: ["a"] }]);
});
