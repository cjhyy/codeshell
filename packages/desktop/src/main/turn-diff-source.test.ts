import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sessionsRoot } from "@cjhyy/code-shell-core";
import { readOutputJournal } from "@cjhyy/code-shell-core/internal";
import { captureTurn } from "./__tests__/turn-diff-fixture";
import { getSessionTranscriptPage } from "./transcript-reader";
import { project, type Frame } from "../../scripts/session-items-fixture";
import type { SessionItemOf } from "@cjhyy/code-shell-core/session-v2";

function reopened(sid: string) {
  const page = readOutputJournal(sessionsRoot(), sid);
  expect(page.complete).toBe(true);
  const { open } = project(
    page.frames.map(({ event }) => event as Frame),
    sid,
  );
  return open.turns
    .flatMap((t) => t.items ?? [])
    .find((i): i is SessionItemOf<"fileChange"> => i.type === "fileChange" && i.scope === "turn");
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
let root: string, main: string, topic: string, commit: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "turn-origin-")));
  main = join(root, "main");
  topic = join(root, "linked");
  mkdirSync(main);
  git(main, "init", "-qb", "main");
  git(main, "config", "user.email", "local@example.test");
  git(main, "config", "user.name", "fixture");
  git(main, "commit", "--allow-empty", "-qm", "initial");
  commit = git(main, "rev-parse", "HEAD");
  git(main, "worktree", "add", "-qb", "topic", topic);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("live, paged journal, cold fold and resume keep the linked checkout at capture time", async () => {
  const sid = "turn-" + crypto.randomUUID();
  const live = (await captureTurn(topic, sid))[0]!;
  const source = {
    kind: "git",
    scope: "turn-files",
    worktree: topic,
    repository: main,
    branch: "topic",
    commit,
  } as const;
  expect(live.captureSource).toEqual(source);
  expect(live.files[0]!.diff).toContain("+original patch");
  git(topic, "add", "same.txt");
  git(topic, "commit", "-qm", "later");
  git(topic, "switch", "-qc", "changed");
  writeFileSync(join(topic, "same.txt"), "new contents");
  writeFileSync(join(main, "same.txt"), "other tree");
  let after: string | undefined;
  const snapshots: (typeof live)[] = [];
  do {
    const page = readOutputJournal(sessionsRoot(), sid, { after, maxFrames: 1 });
    if (page.status !== "ok") throw new Error(page.status);
    for (const { event } of page.frames) if (event?.type === "turn_diff") snapshots.push(event);
    after = page.complete ? undefined : page.next;
  } while (after);
  expect(snapshots).toHaveLength(1);
  expect(snapshots[0]?.captureSource).toEqual(source);
  const tail = await getSessionTranscriptPage(sid, { maxBytes: 100 });
  expect(tail.hasMore).toBe(true);
  const full = await getSessionTranscriptPage(sid, { maxBytes: 1024 * 1024 });
  expect(full.hasMore).toBe(false);
  const card = reopened(sid);
  expect(card?.files?.[0]?.diff?.text).toBe(live.files[0]!.diff);
  expect(card?.captureSource).toEqual(source);
  let calls = 0;
  const resumed = await captureTurn(topic, sid, {
    injected: true,
    replayOnly: true,
    authorize: () => {
      calls++;
      return false;
    },
  });
  expect(calls).toBe(0);
  expect(resumed[0]?.captureSource).toEqual(source);
  expect(resumed[0]?.files).toEqual(live.files);
  const changed = await captureTurn(topic, sid, { injected: true, content: "continuation" });
  expect(changed.at(-1)?.captureSource).toEqual({ kind: "unavailable", reason: "changed" });
});

test("detached and non-Git targets do not invent a branch or range", async () => {
  git(main, "switch", "--detach", "-q");
  expect((await captureTurn(main, crypto.randomUUID()))[0]?.captureSource).toEqual({
    kind: "git",
    scope: "turn-files",
    worktree: main,
    repository: main,
    branch: null,
    commit,
  });
  expect((await captureTurn(root, crypto.randomUUID()))[0]?.captureSource).toEqual({
    kind: "unavailable",
    reason: "not-git",
  });
});

for (const reason of ["unauthorized", "changed", "outside"] as const) {
  test("an unprovable snapshot keeps only the patch: " + reason, async () => {
    let count = 0;
    const events = await captureTurn(topic, crypto.randomUUID(), {
      path: reason === "outside" ? join(main, "same.txt") : "same.txt",
      authorize() {
        count++;
        if (reason === "changed" && count === 2) git(topic, "switch", "-qc", "other");
        return reason !== "unauthorized" || count === 1;
      },
    });
    expect(events[0]?.files[0]?.diff).toContain("+original patch");
    expect(events[0]?.captureSource).toEqual({ kind: "unavailable", reason });
  });
}

test("a nested repository and a revoked final grant cannot be attributed to the active tree", async () => {
  const nested = join(main, "nested");
  mkdirSync(nested);
  git(nested, "init", "-q");
  const [outside] = await captureTurn(main, crypto.randomUUID(), {
    path: join(nested, "same.txt"),
  });
  expect(outside?.captureSource).toEqual({ kind: "unavailable", reason: "outside" });
  let calls = 0;
  const [revoked] = await captureTurn(topic, crypto.randomUUID(), { authorize: () => ++calls < 3 });
  expect(revoked?.captureSource).toEqual({ kind: "unavailable", reason: "unauthorized" });
  expect(revoked?.files[0]?.diff).toContain("+original patch");
});

test("a legacy Session uses its active linked root even though the Host grant names main", async () => {
  const [live] = await captureTurn(main, crypto.randomUUID(), {
    active: { root: topic, branch: "topic" },
  });
  expect(live?.cwd).toBe(topic);
  expect(live?.captureSource).toMatchObject({
    kind: "git",
    worktree: topic,
    repository: main,
    branch: "topic",
    commit,
  });
});

test("a copied Git link cannot lend another checkout its identity", async () => {
  const copy = join(root, "copy");
  mkdirSync(copy);
  copyFileSync(join(topic, ".git"), join(copy, ".git"));
  expect(git(copy, "rev-parse", "HEAD")).toBe(commit);
  const [live] = await captureTurn(copy, crypto.randomUUID());
  expect(live?.files[0]?.diff).toContain("+original patch");
  expect(live?.captureSource).toEqual({ kind: "unavailable", reason: "unverified" });
});

test.skipIf(process.platform === "win32")(
  "literal backslashes and subdirectories keep separate patches on cold replay",
  async () => {
    const sid = crypto.randomUUID();
    mkdirSync(join(topic, "lib"));
    await captureTurn(topic, sid, { path: "lib\\same.txt", content: "literal\n" });
    const latest = (
      await captureTurn(topic, sid, { injected: true, path: "lib/same.txt", content: "nested\n" })
    ).at(-1)!;
    const paths = [join(topic, "lib\\same.txt"), join(topic, "lib", "same.txt")];
    expect(latest.files.map((file) => file.path)).toEqual(paths);
    const card = reopened(sid);
    const patches = card?.files ?? [];
    expect(patches.map((file) => file.path)).toEqual(paths);
    expect(card?.captureSource).toEqual(latest.captureSource);
    for (const file of latest.files) {
      const selected = patches.filter((entry) => entry.path === file.path);
      expect(selected).toHaveLength(1);
      expect(selected[0]?.diff?.text).toBe(file.diff);
    }
  },
);
