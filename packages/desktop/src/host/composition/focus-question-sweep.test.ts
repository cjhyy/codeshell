import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LEFTOVER_QUESTION_AGE_MS, removeLeftoverFocusQuestions } from "./focus-question-sweep.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const UUID = "0f0e0d0c-0b0a-4000-8000-000000000001";
const OTHER = "0f0e0d0c-0b0a-4000-8000-000000000002";
const THIRD = "0f0e0d0c-0b0a-4000-8000-000000000003";

test("a hidden Focus question left by a quit or a crash is removed at start; nothing else is", async () => {
  const root = mkdtempSync(join(tmpdir(), "focus-question-sweep-"));
  roots.push(root);
  const now = Date.now();
  const old = (now - LEFTOVER_QUESTION_AGE_MS - 60_000) / 1000;
  const session = (name: string, age = old) => {
    mkdirSync(join(root, name));
    writeFileSync(join(root, name, "transcript.jsonl"), "{}\n");
    utimesSync(join(root, name), age, age);
  };
  session(`pet-focus-${UUID}`);
  // Possibly still being asked, here or in another instance.
  session(`pet-focus-${OTHER}`, now / 1000);
  // Mimi's own Session, a notice reply and anything else that only looks alike.
  session(`pet-${UUID}`);
  session(`pet-reply-${UUID}`);
  session("pet-focus-notes");
  // A file with a question's name is not a question Session.
  writeFileSync(join(root, `pet-focus-${THIRD}`), "{}\n");
  utimesSync(join(root, `pet-focus-${THIRD}`), old, old);
  expect(await removeLeftoverFocusQuestions(root, now)).toEqual([`pet-focus-${UUID}`]);
  expect(readdirSync(root).sort()).toEqual(
    [
      `pet-${UUID}`,
      `pet-focus-${OTHER}`,
      `pet-focus-${THIRD}`,
      "pet-focus-notes",
      `pet-reply-${UUID}`,
    ].sort(),
  );
  expect(await removeLeftoverFocusQuestions(join(root, "missing"), now)).toEqual([]);
});
