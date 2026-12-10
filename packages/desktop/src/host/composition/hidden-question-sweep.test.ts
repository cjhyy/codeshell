import { afterEach, expect, test } from "bun:test";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NOTICE_REPLY_QUESTION_PREFIX } from "../../shared/hidden-questions.js";
import {
  LEFTOVER_QUESTION_AGE_MS,
  removeLeftoverHiddenQuestions,
} from "./hidden-question-sweep.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const UUID = "0f0e0d0c-0b0a-4000-8000-000000000001";
const OTHER = "0f0e0d0c-0b0a-4000-8000-000000000002";
const THIRD = "0f0e0d0c-0b0a-4000-8000-000000000003";

/** A Sessions folder; `session` adds a Session last written `age` seconds into the epoch. */
function sessionsFolder() {
  const root = mkdtempSync(join(tmpdir(), "hidden-question-sweep-"));
  roots.push(root);
  const now = Date.now();
  const old = (now - LEFTOVER_QUESTION_AGE_MS - 60_000) / 1000;
  const session = (name: string, age = old) => {
    mkdirSync(join(root, name));
    writeFileSync(join(root, name, "transcript.jsonl"), "{}\n");
    utimesSync(join(root, name), age, age);
  };
  return { root, now, old, session };
}

test("hidden Focus questions and notice replies left behind are removed at start; nothing else is", async () => {
  const { root, now, old, session } = sessionsFolder();
  session(`pet-focus-${UUID}`);
  // A notice reply's Session stays after its question even when its runtime stopped cleanly.
  session(`pet-reply-${UUID}`);
  // Possibly still being asked, here or in another instance.
  session(`pet-focus-${OTHER}`, now / 1000);
  session(`pet-reply-${OTHER}`, now / 1000);
  // Mimi's own Session and anything else that only looks alike.
  session(`pet-${UUID}`);
  session("pet-focus-notes");
  session("pet-reply-notes");
  // A file with a question's name is not a question Session.
  writeFileSync(join(root, `pet-reply-${THIRD}`), "{}\n");
  utimesSync(join(root, `pet-reply-${THIRD}`), old, old);
  expect((await removeLeftoverHiddenQuestions(root, now)).sort()).toEqual([
    `pet-focus-${UUID}`,
    `pet-reply-${UUID}`,
  ]);
  expect(readdirSync(root).sort()).toEqual([
    `pet-${UUID}`,
    `pet-focus-${OTHER}`,
    "pet-focus-notes",
    `pet-reply-${OTHER}`,
    `pet-reply-${THIRD}`,
    "pet-reply-notes",
  ]);
  expect(await removeLeftoverHiddenQuestions(join(root, "missing"), now)).toEqual([]);
});

test("a sweep can be given its own prefixes", async () => {
  const { root, now, session } = sessionsFolder();
  session(`pet-focus-${UUID}`);
  session(`pet-reply-${UUID}`);
  expect(await removeLeftoverHiddenQuestions(root, now, [NOTICE_REPLY_QUESTION_PREFIX])).toEqual([
    `pet-reply-${UUID}`,
  ]);
  expect(readdirSync(root)).toEqual([`pet-focus-${UUID}`]);
});

test.skipIf(process.platform === "win32")(
  "a link with a question's name is neither followed nor removed",
  async () => {
    const { root, now, old } = sessionsFolder();
    const elsewhere = mkdtempSync(join(tmpdir(), "hidden-question-elsewhere-"));
    roots.push(elsewhere);
    const receipt = `${"a".repeat(64)}.json`;
    mkdirSync(join(elsewhere, "usage"));
    writeFileSync(join(elsewhere, "usage", receipt), "{}\n");
    utimesSync(elsewhere, old, old);
    symlinkSync(elsewhere, join(root, `pet-reply-${UUID}`));
    expect(await removeLeftoverHiddenQuestions(root, now)).toEqual([]);
    expect(lstatSync(join(root, `pet-reply-${UUID}`)).isSymbolicLink()).toBe(true);
    // Removing the Session would first move its receipts into the ledger, out of the link's target.
    expect(readdirSync(join(elsewhere, "usage"))).toEqual([receipt]);
  },
);
