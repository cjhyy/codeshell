import { describe, test, expect, afterEach } from "bun:test";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { editTool } from "./edit.js";
import { editText, toLf } from "./eol.js";

// P4: Windows files are CRLF; the model emits LF. Edit/ApplyPatch must match
// across the EOL difference AND preserve the file's original line endings on
// write (so a CRLF file doesn't get silently rewritten to LF → whole-file diff).

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "cs-crlf-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("eol helpers", () => {
  test("toLf collapses CRLF and lone CR", () => {
    expect(toLf("a\r\nb\rc\nd")).toBe("a\nb\nc\nd");
  });
  test.each([
    ["a file without line breaks", "a", 1, 1, "\nb", "a\nb"],
    ["the last line, which has no line break", "a\r\nb", 3, 3, "\nc", "a\r\nb\r\nc"],
    ["a lone CR", "a\rb\r", 2, 3, "B\nC", "a\rB\rC\r"],
    ["a line emptied between a CR and an LF", "a\rb\nc", 2, 3, "", "a\r\r\nc"],
    ["repeated context", "a\r\nb\nc\r\n", 0, 5, "a\nx\nb\nc", "a\r\nx\nb\nc\r\n"],
    ["CRLF from the caller", "a\nb\n", 0, 1, "x\r\ny", "x\ny\nb\n"],
    ["everything", "a\r\nb", 0, 3, "", ""],
  ])("editText: %s", (_name, original, start, end, text, expected) => {
    expect(editText(original, [{ start, end, text }])).toBe(expected);
  });
  test("editText makes several edits in one pass", () => {
    const original = "a\r\na\na\ra";
    const edits = [0, 2, 4, 6].map((start) => ({ start, end: start + 1, text: "b\nc" }));
    expect(editText(original, edits)).toBe("b\r\nc\r\nb\nc\nb\rc\rb\rc");
  });
});

describe("Edit on a CRLF file (P4)", () => {
  test("matches an LF old_string against CRLF content and keeps CRLF on write", async () => {
    const dir = tmp();
    const file = join(dir, "auth.ts");
    // CRLF file (as a Windows editor would save it).
    writeFileSync(file, "function login() {\r\n  return token;\r\n}\r\n");

    // old_string / new_string use LF, like the model emits.
    const res = await editTool(
      { file_path: file, old_string: "  return token;", new_string: "  return refresh();" },
      { cwd: dir } as never,
    );
    expect(res).toContain("Successfully edited");

    const after = readFileSync(file, "utf-8");
    // Edit applied…
    expect(after).toContain("return refresh();");
    // …and the file is STILL CRLF (not silently converted to LF).
    expect(after).toBe("function login() {\r\n  return refresh();\r\n}\r\n");
  });

  test("an LF file stays LF", async () => {
    const dir = tmp();
    const file = join(dir, "x.ts");
    writeFileSync(file, "a\nb\nc\n");
    await editTool({ file_path: file, old_string: "b", new_string: "B" }, { cwd: dir } as never);
    expect(readFileSync(file, "utf-8")).toBe("a\nB\nc\n");
  });
});
