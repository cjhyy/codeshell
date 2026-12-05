import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readBoundedRegularFile } from "./bounded-file.js";

test("bounded reads allow an exact byte limit and reject an additional byte", () => {
  const directory = mkdtempSync(join(tmpdir(), "bounded-file-"));
  try {
    const file = join(directory, "state");
    writeFileSync(file, "中文");
    expect(readBoundedRegularFile(file, 6).toString("utf8")).toBe("中文");
    expect(() => readBoundedRegularFile(file, 5)).toThrow("bounded regular file");
    writeFileSync(file, "");
    expect(readBoundedRegularFile(file, 0)).toHaveLength(0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
