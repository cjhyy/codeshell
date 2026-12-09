import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeRetiredFocusSummary } from "./retired-focus-summary.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function store(): string {
  const root = mkdtempSync(join(tmpdir(), "retired-focus-summary-"));
  roots.push(root);
  return root;
}
const RECEIPT = `${"a".repeat(64)}.json`;
const OTHER_RECEIPT = `${"b".repeat(64)}.json`;
const sessions = (root: string) => join(root, ".usage-ledger", "sessions");
const receipts = (root: string) => join(sessions(root), "focus-analysis");

test("removes the summary cache, the summary's receipts and their emptied folder", async () => {
  const root = store();
  writeFileSync(join(root, ".focus-summary-v1.json"), "[]");
  mkdirSync(receipts(root), { recursive: true });
  writeFileSync(join(receipts(root), RECEIPT), "{}");
  writeFileSync(join(receipts(root), OTHER_RECEIPT), "{}");
  // Everything else stays: another Session's receipts, the old items file, the log.
  mkdirSync(join(sessions(root), "other"));
  writeFileSync(join(sessions(root), "other", RECEIPT), "{}");
  writeFileSync(join(root, ".focus-v1.json"), "{}");
  writeFileSync(join(root, ".focus-log-v2.jsonl"), "");
  expect(await removeRetiredFocusSummary(root)).toBe(3);
  expect(existsSync(join(root, ".focus-summary-v1.json"))).toBe(false);
  expect(existsSync(receipts(root))).toBe(false);
  expect(readdirSync(sessions(root))).toEqual(["other"]);
  expect(readdirSync(join(sessions(root), "other"))).toEqual([RECEIPT]);
  expect(existsSync(join(root, ".focus-v1.json"))).toBe(true);
  expect(existsSync(join(root, ".focus-log-v2.jsonl"))).toBe(true);
  // The next start finds nothing.
  expect(await removeRetiredFocusSummary(root)).toBe(0);
});

test("keeps whatever is not a receipt file, and the folder holding it", async () => {
  const root = store();
  mkdirSync(receipts(root), { recursive: true });
  writeFileSync(join(receipts(root), RECEIPT), "{}");
  writeFileSync(join(receipts(root), "notes.txt"), "mine");
  mkdirSync(join(receipts(root), OTHER_RECEIPT));
  expect(await removeRetiredFocusSummary(root)).toBe(1);
  expect(readdirSync(receipts(root)).sort()).toEqual([OTHER_RECEIPT, "notes.txt"]);
});

test.skipIf(process.platform === "win32")("never follows or removes a link", async () => {
  const elsewhere = store();
  writeFileSync(join(elsewhere, RECEIPT), "{}");
  writeFileSync(join(elsewhere, "summary.json"), "[]");
  // The cache and the receipt folder are links.
  const linked = store();
  symlinkSync(join(elsewhere, "summary.json"), join(linked, ".focus-summary-v1.json"));
  mkdirSync(sessions(linked), { recursive: true });
  symlinkSync(elsewhere, receipts(linked));
  expect(await removeRetiredFocusSummary(linked)).toBe(0);
  // A folder on the way is a link.
  const parent = store();
  mkdirSync(join(elsewhere, "sessions", "focus-analysis"), { recursive: true });
  writeFileSync(join(elsewhere, "sessions", "focus-analysis", RECEIPT), "{}");
  symlinkSync(elsewhere, join(parent, ".usage-ledger"));
  expect(await removeRetiredFocusSummary(parent)).toBe(0);
  // A receipt inside the real folder is a link.
  const inside = store();
  mkdirSync(receipts(inside), { recursive: true });
  symlinkSync(join(elsewhere, RECEIPT), join(receipts(inside), RECEIPT));
  expect(await removeRetiredFocusSummary(inside)).toBe(0);
  expect(readdirSync(receipts(inside))).toEqual([RECEIPT]);
  expect(readdirSync(elsewhere).sort()).toEqual([RECEIPT, "sessions", "summary.json"]);
  expect(readdirSync(join(elsewhere, "sessions", "focus-analysis"))).toEqual([RECEIPT]);
});

test("a store without any of it, or no store at all, is fine", async () => {
  const root = store();
  expect(await removeRetiredFocusSummary(root)).toBe(0);
  expect(await removeRetiredFocusSummary(join(root, "missing"))).toBe(0);
});
