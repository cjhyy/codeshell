import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { SessionManager, type SessionState } from "@cjhyy/code-shell-core";
import { withMemoryClosureLease } from "@cjhyy/code-shell-core/internal";
import { __setTrustFileForTest } from "../../main/trust-store.js";
import { recoverStartupMemory } from "./startup-memory.js";

const now = Math.floor(Date.now() / 1000) * 1000;
const minute = 60_000;
const week = 7 * 24 * 60 * minute;
let directory: string, storage: string, project: string, trustFile: string, userSettings: string;
let sessions: SessionManager;
let previousHome: string | undefined;
beforeEach(() => {
  previousHome = process.env.HOME;
  directory = mkdtempSync(join(tmpdir(), "startup-memory-"));
  process.env.HOME = directory;
  storage = join(directory, "sessions");
  project = join(directory, "project");
  trustFile = join(directory, "trust.json");
  __setTrustFileForTest(trustFile);
  mkdirSync(join(project, ".code-shell"), { recursive: true });
  mkdirSync(join(directory, ".code-shell"));
  userSettings = join(directory, ".code-shell", "settings.json");
  sessions = new SessionManager(storage);
});
afterEach(() => {
  __setTrustFileForTest(null);
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  rmSync(directory, { recursive: true, force: true });
});

function seed(
  id: string,
  age = 40 * minute,
  fields: Partial<SessionState> = {},
  count = 8,
  human = true,
) {
  const { transcript } = sessions.create(project, "fixture", "openai", id);
  let last = "";
  for (let i = 0; i < count; i++) {
    last = transcript.append("message", {
      role: i % 2 ? "assistant" : "user",
      content: id + " " + i,
      ...(!human && { injected: true }),
    }).id;
  }
  const path = join(storage, id, "transcript.jsonl");
  const stateFile = join(storage, id, "state.json");
  writeFileSync(
    stateFile,
    JSON.stringify({
      ...JSON.parse(readFileSync(stateFile, "utf8")),
      startedAt: now - age - 60_000,
      runActivityAt: now - age,
      ...fields,
    }),
  );
  const events = transcript
    .getEvents()
    .map((event) => JSON.stringify({ ...event, timestamp: now - age - 100 + event.turnNumber }));
  writeFileSync(path, events.join("\n") + "\n");
  utimesSync(path, (now - age) / 1000, (now - age) / 1000);
  return { last, path };
}
type Execute = NonNullable<NonNullable<Parameters<typeof recoverStartupMemory>[1]>["execute"]>;
function recover(execute: Execute, signal = new AbortController().signal) {
  return recoverStartupMemory(signal, { now, storage, execute });
}
test("only eligible quiet human work from the last seven days reaches extraction", async () => {
  seed("week", week);
  seed("idle", 30 * minute);
  seed("old", week + minute);
  seed("fresh", 29 * minute);
  seed("short", 40 * minute, {}, 7);
  seed("injected", 40 * minute, {}, 8, false);
  seed("specialized", 40 * minute, { kind: "extension-session" });
  seed("pet", 40 * minute, { kind: "pet" });
  seed("special-origin", 40 * minute, { origin: "background-service" });
  seed("automatic", 40 * minute, { origin: "automation" });
  seed("child", 40 * minute, { parentSessionId: "parent" });
  seed("private", 40 * minute, { ephemeral: true });
  seed("busy", 40 * minute, { runId: "ongoing", status: "active" });
  seed("waiting", 40 * minute, { status: "paused" });
  seed("recent-run", 40 * minute, { runActivityAt: now - minute });
  seed("incomplete", 40 * minute, { outputRecoveryIncomplete: true });
  const copied = seed("restored-recent-events");
  appendFileSync(
    copied.path,
    JSON.stringify({
      id: "recent",
      type: "message",
      timestamp: now,
      data: { role: "user", content: "new" },
    }) + "\n",
  );
  utimesSync(copied.path, (now - 40 * minute) / 1000, (now - 40 * minute) / 1000);
  const broken = seed("malformed");
  appendFileSync(broken.path, "incomplete event\n");
  utimesSync(broken.path, (now - 40 * minute) / 1000, (now - 40 * minute) / 1000);
  const closed = seed("closed");
  sessions.updateSessionState("closed", {
    memoryCursor: { v: 1, eventId: closed.last, at: Date.now(), closedAt: now },
  });
  const ids: string[] = [];
  const n = await recover(async (s, _signal, options) => {
    s.assertCurrent();
    ids.push(s.sessionId);
    options?.onAttempt?.();
    return true;
  });
  expect(ids).toEqual(["idle", "week"]);
  expect(n).toBe(2);
});
test("at most five model attempts run serially, including a failed request; skipped candidates do not count", async () => {
  for (let i = 0; i < 9; i++) seed("session-" + i, (40 + i) * minute);
  const ids: string[] = [];
  let inFlight = 0,
    peak = 0;
  const n = await recover(async (s, _signal, options) => {
    ids.push(s.sessionId);
    if (s.sessionId === "session-0") return false;
    options?.onAttempt?.();
    peak = Math.max(peak, ++inFlight);
    await wait(2);
    inFlight--;
    if (s.sessionId === "session-1") throw new Error("Fixture model failed");
    return true;
  });
  expect(n).toBe(5);
  expect(peak).toBe(1);
  expect(ids).toEqual(Array.from({ length: 6 }, (_, i) => "session-" + i));
});
test("model selection honors workspace trust, the original native model and external session boundaries", async () => {
  const settings = (model: string) => ({
    modelConnections: [
      {
        id: model,
        catalogId: "deepseek",
        credentialId: "fixture",
        tag: "text",
        model: "deepseek-v4-flash",
      },
    ],
    credentials: [{ id: "fixture", catalogId: "deepseek", apiKey: "fixture" }],
    defaults: { text: model },
  });
  writeFileSync(userSettings, JSON.stringify(settings("user")));
  writeFileSync(join(project, ".code-shell", "settings.json"), JSON.stringify(settings("project")));
  seed("legacy", 40 * minute, { model: "deepseek-v4-flash" });
  seed("different", 40 * minute, { model: "unrelated" });
  seed("explicit", 40 * minute, { modelConnectionId: "selected" });
  seed("external", 40 * minute, { provider: "codex", modelConnectionId: "selected" });
  for (const source of ["user", "project"]) {
    if (source === "project") writeFileSync(trustFile, JSON.stringify({ [project]: "trusted" }));
    const seen: Record<string, string | undefined> = {};
    await recover(async (s, _signal, options) => {
      expect(options?.readSettings?.(project).defaults?.text).toBe(source);
      seen[s.sessionId] = s.nativeConnection;
      if (s.sessionId === "external") expect(s.provider).toBeUndefined();
      return false;
    });
    expect(seen).toEqual({
      legacy: source,
      different: undefined,
      explicit: "selected",
      external: undefined,
    });
  }
});
test("a project's memory opt-out is honored while its model settings are untrusted", async () => {
  writeFileSync(
    join(project, ".code-shell", "settings.json"),
    JSON.stringify({ memories: { autoExtract: false } }),
  );
  seed("private-project");
  let called = false;
  expect(
    await recover(async () => {
      called = true;
      return true;
    }),
  ).toBe(0);
  expect(called).toBe(false);
});
test.each(["transcript", "run", "cursor", "workspace", "trust", "deleted"])(
  "a change to %s revokes a previously captured segment",
  async (change) => {
    const { path } = seed("revoked");
    let guarded = false;
    await recover(async (s) => {
      s.assertCurrent();
      if (change === "transcript") appendFileSync(path, "\n");
      if (change === "run") sessions.updateSessionState("revoked", { runId: "new-run" });
      if (change === "cursor")
        sessions.updateSessionState("revoked", {
          memoryCursor: { v: 1, eventId: "elsewhere", at: 1, closedAt: 2 },
        });
      if (change === "workspace")
        sessions.updateSessionState("revoked", { workspace: { kind: "main", root: directory } });
      if (change === "trust") writeFileSync(trustFile, JSON.stringify({ [project]: "trusted" }));
      if (change === "deleted") rmSync(join(storage, "revoked"), { recursive: true });
      expect(s.assertCurrent).toThrow();
      guarded = true;
      return false;
    });
    expect(guarded).toBe(true);
    if (change === "deleted") expect(sessions.exists("revoked")).toBe(false);
  },
);
test("worker shutdown cancels current and subsequent candidates", async () => {
  seed("first");
  seed("second");
  const controller = new AbortController();
  let entries = 0;
  await expect(
    recover(async (s, signal) => {
      entries++;
      controller.abort();
      expect(signal.aborted).toBe(true);
      s.assertCurrent();
      return false;
    }, controller.signal),
  ).rejects.toThrow();
  expect(entries).toBe(1);
});
test("the session lease excludes a second extractor while ordinary session writes remain possible", async () => {
  seed("shared");
  let inner = false;
  expect(
    await withMemoryClosureLease(storage, "shared", async (assertOwned) => {
      sessions.updateSessionState("shared", { title: "user edited" });
      expect(
        await withMemoryClosureLease(storage, "shared", async () => {
          inner = true;
        }),
      ).toBe(false);
      assertOwned();
    }),
  ).toBe(true);
  expect(inner).toBe(false);
  expect(await withMemoryClosureLease(storage, "shared", async () => {})).toBe(true);
});
