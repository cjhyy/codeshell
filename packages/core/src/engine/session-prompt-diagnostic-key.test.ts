import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Transcript } from "../session/transcript.js";
import { sessionPromptDiagnosticKey } from "./session-prompt-diagnostic-key.js";

test("a persisted Session owns a stable private diagnostics key", () => {
  const root = mkdtempSync(join(tmpdir(), "session-diagnostics-key-"));
  try {
    const path = join(root, "source", "transcript.jsonl");
    const a = sessionPromptDiagnosticKey(new Transcript(path));
    const reopened = sessionPromptDiagnosticKey(new Transcript(path));
    const b = sessionPromptDiagnosticKey(new Transcript(join(root, "other", "transcript.jsonl")));
    expect(a).toEqual(reopened);
    expect(a).not.toEqual(b);
    const keyFile = join(root, "source", "prompt-cache-diagnostics.key");
    expect(readFileSync(keyFile, "utf8")).toBe(Buffer.from(a).toString("hex"));
    if (process.platform !== "win32") expect(statSync(keyFile).mode & 0o777).toBe(0o600);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32")("a symlink cannot supply a Session key", () => {
  const root = mkdtempSync(join(tmpdir(), "session-diagnostics-link-"));
  try {
    const path = join(root, "transcript.jsonl");
    const transcript = new Transcript(path);
    const target = join(root, "other-key");
    const externalKey = "09".repeat(32);
    writeFileSync(target, externalKey);
    symlinkSync(target, join(root, "prompt-cache-diagnostics.key"));
    const generated = sessionPromptDiagnosticKey(transcript);
    expect(Buffer.from(generated).toString("hex")).not.toBe(externalKey);
    expect(sessionPromptDiagnosticKey(transcript)).toEqual(generated);
    expect(readFileSync(target, "utf8")).toBe(externalKey);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
