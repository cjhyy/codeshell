import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import * as syncFs from "node:fs";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  promises as fs,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelTraceStore } from "./store.js";
import type { ModelTraceRecord } from "./types.js";

function record(id: string, fields: Partial<ModelTraceRecord> = {}): ModelTraceRecord {
  return {
    version: 1,
    id,
    traceId: "run",
    source: "fixture",
    purpose: "main",
    provider: "openai",
    model: "model",
    startedAt: Date.now(),
    status: "completed",
    stream: false,
    inputState: "recorded",
    input: { systemPrompt: "private prompt", messages: [], tools: [], parameters: {} },
    outputState: "recorded",
    output: { text: "private output" },
    attempts: [],
    ...fields,
  };
}
describe("ModelTraceStore", () => {
  let directory: string;
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "codeshell-trace-store-"));
  });
  afterEach(() => rmSync(directory, { recursive: true, force: true }));
  test("historical lifecycle-only executions paginate without requests or captured payloads", async () => {
    const store = new ModelTraceStore({ storageDir: directory });
    const now = Date.now();
    const event = {
      kind: "lifecycle" as const,
      name: "execution",
      startedAt: now,
      status: "running",
      inputState: "recorded" as const,
      input: "private contents",
      outputState: "not-recorded" as const,
    };
    for (const traceId of ["r-1", "r-2", "r-3", "r-4"]) {
      store.writeEvent({ ...event, id: "span", traceId });
    }
    store.writeEvent({
      ...event,
      traceId: "r-1",
      id: "tool",
      kind: "tool",
      status: "completed",
      sessionId: "other",
    });
    store.writeEvent({ ...event, traceId: "old", id: "expired", startedAt: now - 8 * 86_400_000 });
    await store.flushMaintenance();
    const reader = new ModelTraceStore({ storageDir: directory });
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await reader.executionEvents({ cursor, limit: 1 });
      expect(page.items).toHaveLength(1);
      expect(page.items[0]).not.toHaveProperty("input");
      expect(seen.has(page.items[0]!.traceId)).toBe(false);
      seen.add(page.items[0]!.traceId);
      cursor = page.nextCursor;
    } while (cursor);
    expect([...seen].sort()).toEqual(["r-1", "r-2", "r-3", "r-4"]);
    expect(
      (await reader.executionEvents({ traceId: "r-1" })).items.map((e) => e.id).sort(),
    ).toEqual(["span", "tool"]);
    expect(
      (await reader.executionEvents({ traceId: "r-1", withoutSession: true })).items.map(
        (e) => e.id,
      ),
    ).toEqual(["span"]);
    store.writeEvent({
      ...event,
      traceId: "r-1",
      id: "span",
      endedAt: now + 5,
      status: "cancelled",
    });
    expect(
      (await reader.executionEvents({ traceId: "r-1", withoutSession: true })).items[0],
    ).toMatchObject({ status: "cancelled", endedAt: now + 5 });
    expect(reader.list().total).toBe(0);
    expect(reader.sessions().total).toBe(0);
    await expect(reader.executionEvents({ cursor: "invalid" })).rejects.toThrow("Invalid");
    await reader.flushMaintenance();
    await store.flushMaintenance();
  });
  test("execution pages read only the event directories that can still reach the page", async () => {
    const store = new ModelTraceStore({ storageDir: directory });
    const now = Date.now();
    const traces = Array.from({ length: 12 }, (_, index) => `run-${index}`);
    for (const [index, traceId] of traces.entries()) {
      const startedAt = now - (traces.length - index) * 60_000;
      store.writeEvent({
        kind: "lifecycle",
        name: "execution",
        startedAt,
        status: "completed",
        inputState: "not-recorded",
        outputState: "not-recorded",
        id: "span",
        traceId,
      });
      // A directory is modified when its newest event file is written.
      const hashed = createHash("sha256").update(traceId).digest("hex");
      syncFs.utimesSync(
        join(directory, "events", hashed),
        new Date(startedAt),
        new Date(startedAt),
      );
    }
    await store.flushMaintenance();
    const reader = new ModelTraceStore({ storageDir: directory });
    const read = spyOn(fs, "open");
    try {
      const seen: string[] = [];
      const opened: number[] = [];
      let cursor: string | undefined;
      do {
        read.mockClear();
        const page = await reader.executionEvents({ cursor, limit: 3 });
        opened.push(read.mock.calls.length);
        seen.push(...page.items.map((item) => item.traceId));
        cursor = page.nextCursor;
      } while (cursor);
      expect(seen).toEqual([...traces].reverse());
      // A page reads the directories down to its own and the one that proves
      // it complete, not every retained event.
      expect(opened).toEqual([4, 7, 10, 12]);
    } finally {
      read.mockRestore();
    }
  });
  test("configuration is private, validated and hot across store instances", () => {
    const store = new ModelTraceStore({ storageDir: directory });
    expect(store.getConfig()).toEqual({
      policyRevision: "defaults-v2",
      enabled: true,
      captureContent: true,
      includeEphemeral: true,
      retentionDays: 7,
    });
    const peer = new ModelTraceStore({ storageDir: directory });
    expect(() =>
      store.setConfig({ retentionDays: 1 }, () => {
        throw new Error("revoked");
      }),
    ).toThrow("revoked");
    expect(peer.getConfig().retentionDays).toBe(7);
    store.setConfig({ captureContent: true, includeEphemeral: true, retentionDays: 3 });
    expect(peer.getConfig().captureContent).toBe(true);
    peer.setConfig({ enabled: false });
    expect(store.getConfig().enabled).toBe(false);
    expect(() => store.setConfig({ retentionDays: 0 })).toThrow();
    expect(() => store.setConfig({ surprise: true } as any)).toThrow();
    if (process.platform !== "win32")
      expect(statSync(join(directory, "config.json")).mode & 0o777).toBe(0o600);
  });
  test("the v2 rollout enables old defaults once and preserves later explicit opt-outs", () => {
    const configFile = join(directory, "config.json");
    writeFileSync(
      configFile,
      JSON.stringify({
        policyRevision: "old-host-policy",
        enabled: false,
        captureContent: false,
        includeEphemeral: false,
        retentionDays: 14,
      }),
    );
    const store = new ModelTraceStore({ storageDir: directory });
    const peer = new ModelTraceStore({ storageDir: directory });
    const migrated = store.getConfig();
    expect(migrated).toMatchObject({
      enabled: false,
      captureContent: true,
      includeEphemeral: true,
      retentionDays: 14,
    });
    expect(migrated.policyRevision).not.toBe("old-host-policy");
    expect(peer.getConfig()).toEqual(migrated);
    // Reading does not create a race with another process writing preferences.
    expect(JSON.parse(readFileSync(configFile, "utf8")).defaultsVersion).toBeUndefined();
    const disabled = store.setConfig({ captureContent: false, includeEphemeral: false });
    expect(disabled.policyRevision).not.toBe(migrated.policyRevision);
    expect(JSON.parse(readFileSync(configFile, "utf8")).defaultsVersion).toBe(2);
    expect(peer.getConfig()).toEqual(disabled);
    peer.setConfig({ retentionDays: 21, enabled: true });
    expect(store.getConfig()).toMatchObject({
      enabled: true,
      captureContent: false,
      includeEphemeral: false,
      retentionDays: 21,
    });
    expect(() => store.setConfig({ defaultsVersion: 1 } as any)).toThrow();
  });
  test("saving an unrelated setting persists upgraded defaults without changing its generation", () => {
    writeFileSync(
      join(directory, "config.json"),
      JSON.stringify({
        enabled: true,
        captureContent: false,
        includeEphemeral: false,
        retentionDays: 7,
      }),
    );
    const store = new ModelTraceStore({ storageDir: directory });
    const initial = store.getConfig();
    expect(store.setConfig({ retentionDays: 30 })).toEqual({ ...initial, retentionDays: 30 });
    expect(new ModelTraceStore({ storageDir: directory }).getConfig()).toEqual({
      ...initial,
      retentionDays: 30,
    });
  });
  test("pages stable IDs and searches metadata without returning bodies", () => {
    const store = new ModelTraceStore({ storageDir: directory });
    for (let index = 0; index < 5; index++)
      store.write(
        record(`id-${index}`, {
          startedAt: Date.now() - index,
          workspacePath: index === 4 ? "/other" : "/workspace",
          sessionId: "s",
          model: index === 2 ? "second-model" : "model",
        }),
      );
    const first = store.list({ limit: 2, workspacePath: "/workspace" });
    expect(first.total).toBe(4);
    expect(first.items).toHaveLength(2);
    expect(first.items[0]).not.toHaveProperty("input");
    expect(first.items[0]).not.toHaveProperty("attempts");
    const second = store.list({ limit: 2, workspacePath: "/workspace", cursor: first.nextCursor });
    expect(new Set([...first.items, ...second.items].map((item) => item.id)).size).toBe(4);
    expect(store.list({ search: "SECOND-model fixture" }).items.map((item) => item.id)).toEqual([
      "id-2",
    ]);
    expect(store.list({ traceId: "missing" }).total).toBe(0);
    expect(store.get("id-2")?.input?.systemPrompt).toBe("private prompt");
    expect(() => store.list({ cursor: "bad cursor" })).toThrow();
  });
  test("derives categories for legacy records on read and ignores caller or saved labels", () => {
    const store = new ModelTraceStore({ storageDir: directory });
    store.write(record("legacy", { purpose: "manual_compact", callType: "execution" }));
    const file = `${createHash("sha256").update("legacy").digest("hex")}.json`;
    for (const folder of ["records", "summaries"]) {
      const path = join(directory, folder, file);
      const saved = JSON.parse(readFileSync(path, "utf8"));
      expect(saved.callType).toBeUndefined();
      // Old hosts have no category, and stale/imported labels have no authority.
      writeFileSync(path, JSON.stringify({ ...saved, callType: "transcription" }));
    }
    const before = readFileSync(join(directory, "records", file), "utf8");
    expect(store.get("legacy")).toMatchObject({ purpose: "manual_compact", callType: "summary" });
    expect(store.list().items[0]).toMatchObject({ purpose: "manual_compact", callType: "summary" });
    expect(store.list({ callType: "summary" }).total).toBe(1);
    expect(store.list({ callType: "transcription" }).total).toBe(0);
    expect(store.list({ purpose: "manual_compact", callType: "summary" }).total).toBe(1);
    expect(store.list({ purpose: "main", callType: "summary" }).total).toBe(0);
    expect(readFileSync(join(directory, "records", file), "utf8")).toBe(before);
    for (const callType of ["main", "SUMMARY", "", null, 1, []])
      expect(() => store.list({ callType } as any)).toThrow("query");
  });
  test("external filters include historical delegated CLI requests and their session counts", () => {
    const store = new ModelTraceStore({ storageDir: directory });
    for (const cli of ["codex", "claude"])
      store.write(
        record(`delegate-${cli}`, {
          source: `drive-agent-${cli}-cli`,
          purpose: "external_delegation",
          sessionId: "delegating-session",
        }),
      );
    store.write(record("ordinary-request", { sessionId: "delegating-session" }));

    const requests = store.list({ callType: "external" });
    expect(requests.total).toBe(2);
    expect(requests.items.every((item) => item.purpose === "external_delegation")).toBe(true);
    expect(store.sessions({ callType: "external" }).items).toMatchObject([
      { sessionId: "delegating-session", callCount: 2 },
    ]);
    expect(store.list({ purpose: "external_delegation", callType: "other" }).total).toBe(0);
  });
  test("Host workspace scopes union exact and prefix-limited sources before stable pagination", () => {
    const store = new ModelTraceStore({ storageDir: directory });
    const startedAt = Date.now();
    for (const [id, workspacePath, source, offset] of [
      ["worktree-1", "/project/worktree", "desktop", 1],
      ["root-panel-1", "/project", "panel:video:tts", 2],
      ["worktree-2", "/project/worktree", "desktop", 3],
      ["root-panel-2", "/project", "panel:research:query", 4],
      ["root-chat", "/project", "desktop", 5],
      ["other-panel", "/other", "panel:video:tts", 6],
      ["unknown-panel", undefined, "panel:video:tts", 7],
    ] as const)
      store.write(record(id, { workspacePath, source, startedAt: startedAt - offset }));
    const workspaceScopes = [
      { workspacePath: "/project/worktree" },
      { workspacePath: "/project", sourcePrefix: "panel:" },
    ];
    const first = store.list({ workspaceScopes, limit: 2 });
    expect(first.total).toBe(4);
    expect(first.items.map((item) => item.id)).toEqual(["worktree-1", "root-panel-1"]);
    const second = store.list({ workspaceScopes, limit: 2, cursor: first.nextCursor });
    expect(second.total).toBe(4);
    expect(second.items.map((item) => item.id)).toEqual(["worktree-2", "root-panel-2"]);
    expect(second.nextCursor).toBeUndefined();
    expect(store.list({ workspacePath: "/project/worktree" }).total).toBe(2);
    expect(store.list({ workspaceScopes, source: "desktop" }).items.map((item) => item.id)).toEqual(
      ["worktree-1", "worktree-2"],
    );
  });
  test("Host-only workspace scopes are bounded, explicit and reject unknown authority fields", () => {
    const store = new ModelTraceStore({ storageDir: directory });
    for (const workspaceScopes of [
      null,
      {},
      [],
      Array.from({ length: 9 }, () => ({ workspacePath: "/project" })),
      [null],
      [{ workspacePath: "" }],
      [{ workspacePath: "x\0y" }],
      [{ workspacePath: "/project", sourcePrefix: "" }],
      [{ workspacePath: "/project", sourcePrefix: 1 }],
      [{ workspacePath: "/project", sourcePrefix: "x\0y" }],
      [{ workspacePath: "/project", includeChildren: true }],
    ])
      expect(() => store.list({ workspaceScopes } as any)).toThrow("workspace scopes");
    expect(() =>
      store.list({ workspacePath: "/project", workspaceScopes: [{ workspacePath: "/other" }] }),
    ).toThrow("workspace scopes");
  });
  test("expired traces and events are unavailable and pruned", () => {
    const store = new ModelTraceStore({ storageDir: directory });
    store.write(record("old", { startedAt: Date.now() - 3 * 86_400_000 }));
    store.writeEvent({
      id: "event",
      traceId: "run",
      kind: "tool",
      name: "Read",
      status: "completed",
      startedAt: Date.now() - 3 * 86_400_000,
      inputState: "not-recorded",
      outputState: "not-recorded",
    });
    store.setConfig({ retentionDays: 1 });
    expect(store.get("old")).toBeNull();
    expect(store.list().total).toBe(0);
    expect(store.events("run")).toEqual([]);
    expect(store.getEvent("run", "event")).toBeNull();
  });
  test("ordinary maintenance resumes bounded windows and skips already indexed history", async () => {
    const events = join(directory, "events", "b".repeat(64));
    mkdirSync(events, { recursive: true });
    const store = new ModelTraceStore({ storageDir: directory });
    writeFileSync(join(directory, "config.json"), JSON.stringify({ retentionDays: 7 }));
    const start = Date.now();
    for (let i = 0; i < 300; i++) {
      writeFileSync(
        join(events, i.toString(16).padStart(64, "0") + ".json"),
        JSON.stringify({ startedAt: start }),
      );
    }
    const clock = spyOn(Date, "now").mockReturnValue(start);
    const opens = spyOn(fs, "open");
    const history = () =>
      opens.mock.calls.map(([path]) => String(path)).filter((path) => path.startsWith(events));
    try {
      store.write(record("first"));
      await store.flushMaintenance();
      const first = history();
      expect(first.length).toBeGreaterThan(0);
      expect(first.length).toBeLessThan(300);
      expect(opens.mock.calls.filter(([path]) => String(path).endsWith("config.json")).length).toBe(
        1,
      );
      clock.mockReturnValue(start + 61_000);
      store.write(record("second"));
      await store.flushMaintenance();
      expect(history()).toHaveLength(300);
      expect(new Set(history()).size).toBe(300);
      clock.mockReturnValue(start + 122_000);
      store.write(record("third"));
      await store.flushMaintenance();
      expect(history()).toHaveLength(300);
    } finally {
      opens.mockRestore();
      clock.mockRestore();
    }
  });

  test("the expiry index checks replacements and removes due files without a full sweep", async () => {
    const store = new ModelTraceStore({ storageDir: directory });
    const start = Date.now();
    const clock = spyOn(Date, "now").mockReturnValue(start);
    try {
      store.write(record("seed"));
      await store.flushMaintenance();
      const soon = start - 7 * 86_400_000 + 30_000;
      store.write(record("old", { startedAt: soon }));
      store.write(record("updated", { startedAt: soon }));
      store.write(record("updated"));
      const event = {
        id: "span",
        traceId: "run",
        startedAt: soon,
        kind: "tool",
        name: "Read",
        status: "completed",
        inputState: "not-recorded",
        outputState: "not-recorded",
      } as const;
      store.writeEvent(event);
      const list = spyOn(fs, "readdir");
      try {
        clock.mockReturnValue(start + 120_000);
        store.write(record("next"));
        await store.flushMaintenance();
        expect(list).not.toHaveBeenCalled();
      } finally {
        list.mockRestore();
      }
      expect(store.get("updated")).not.toBeNull();
      expect(readdirSync(join(directory, "records"))).toHaveLength(3);
      expect(readdirSync(join(directory, "summaries"))).toHaveLength(3);
      expect(readdirSync(join(directory, "events"))).toHaveLength(0);
    } finally {
      clock.mockRestore();
    }
  });

  test("retention yields between batches and never scans history inside a trace write", async () => {
    const store = new ModelTraceStore({ storageDir: directory });
    for (let index = 0; index < 40; index++) {
      store.writeEvent({
        id: `expired-${index}`,
        traceId: "old-run",
        kind: "tool",
        name: "Read",
        status: "completed",
        startedAt: Date.now() - 8 * 86_400_000,
        inputState: "not-recorded",
        outputState: "not-recorded",
      });
    }
    const events = join(directory, "events", createHash("sha256").update("old-run").digest("hex"));
    store.write(record("new-request"));
    // The send's synchronous trace write must leave retention to a later turn.
    expect(readdirSync(events)).toHaveLength(40);
    await new Promise<void>((resolve) => setImmediate(resolve));
    // Other event-loop work runs before a whole historical directory is scanned.
    expect(readdirSync(events).length).toBeGreaterThan(0);
    await store.flushMaintenance();
    expect(existsSync(events)).toBe(false);
    expect(store.get("new-request")?.status).toBe("completed");
  });
  test("pending retention I/O does not block writes, input turns, or finish flush early", async () => {
    const store = new ModelTraceStore({ storageDir: directory });
    store.write(record("old", { startedAt: Date.now() - 8 * 86_400_000 }));
    const summaryFile = join(
      directory,
      "summaries",
      `${createHash("sha256").update("old").digest("hex")}.json`,
    );
    const open = fs.open.bind(fs);
    let release!: () => void;
    const pendingRead = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const readStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const read = spyOn(fs, "open").mockImplementation(async (...args) => {
      if (args[0] === summaryFile) {
        started();
        await pendingRead;
      }
      return open(...args);
    });
    let flushed = false;
    const maintenance = store.flushMaintenance().then(() => {
      flushed = true;
    });
    try {
      await readStarted;
      store.write(record("during-maintenance"));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(flushed).toBe(false);
      expect(store.get("during-maintenance")?.status).toBe("completed");
    } finally {
      release();
      await maintenance;
      read.mockRestore();
    }
    expect(flushed).toBe(true);
    expect(existsSync(summaryFile)).toBe(false);
    expect(store.get("during-maintenance")?.status).toBe("completed");
  });
  test("extending retention while a file read is pending protects its summary and body", async () => {
    const store = new ModelTraceStore({ storageDir: directory });
    store.write(record("old", { startedAt: Date.now() - 8 * 86_400_000 }));
    const summaryFile = join(
      directory,
      "summaries",
      `${createHash("sha256").update("old").digest("hex")}.json`,
    );
    const open = fs.open.bind(fs);
    let release!: () => void;
    const pendingRead = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const readStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    let delayed = false;
    const read = spyOn(fs, "open").mockImplementation(async (...args) => {
      if (args[0] === summaryFile && !delayed) {
        delayed = true;
        started();
        await pendingRead;
      }
      return open(...args);
    });
    const maintenance = store.flushMaintenance();
    try {
      await readStarted;
      // A different store/process may change the policy while Main is awaiting I/O.
      const peer = new ModelTraceStore({ storageDir: directory });
      peer.setConfig({ retentionDays: 14 });
      release();
      await Promise.all([maintenance, peer.flushMaintenance()]);
    } finally {
      release();
      await maintenance;
      read.mockRestore();
    }
    expect(existsSync(summaryFile)).toBe(true);
    expect(store.get("old")?.id).toBe("old");
  });
  test("flush includes a forced retention pass requested while a scan is pending", async () => {
    const store = new ModelTraceStore({ storageDir: directory });
    store.write(record("recent", { startedAt: Date.now() - 3 * 86_400_000 }));
    const summaryFile = join(
      directory,
      "summaries",
      `${createHash("sha256").update("recent").digest("hex")}.json`,
    );
    const open = fs.open.bind(fs);
    let changed = false;
    const read = spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (args[0] === summaryFile && !changed) {
        changed = true;
        store.setConfig({ retentionDays: 1 });
      }
      return handle;
    });
    try {
      await store.flushMaintenance();
    } finally {
      read.mockRestore();
    }
    expect(changed).toBe(true);
    expect(existsSync(summaryFile)).toBe(false);
    expect(readdirSync(join(directory, "records"))).toEqual([]);
  });
  test("maintenance preserves an expired candidate atomically replaced during a read", async () => {
    const store = new ModelTraceStore({ storageDir: directory });
    store.write(record("same-id", { startedAt: Date.now() - 8 * 86_400_000 }));
    const summaryFile = join(
      directory,
      "summaries",
      `${createHash("sha256").update("same-id").digest("hex")}.json`,
    );
    const open = fs.open.bind(fs);
    let replaced = false;
    const read = spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (args[0] === summaryFile && !replaced) {
        replaced = true;
        store.write(record("same-id", { startedAt: Date.now(), output: { text: "replacement" } }));
      }
      return handle;
    });
    try {
      await store.flushMaintenance();
    } finally {
      read.mockRestore();
    }
    expect(replaced).toBe(true);
    expect(store.get("same-id")?.output).toEqual({ text: "replacement" });
    expect(existsSync(summaryFile)).toBe(true);
  });
  test("a write queued at deletion cannot lose its fresh replacement body", async () => {
    const store = new ModelTraceStore({ storageDir: directory });
    store.write(record("same-id", { startedAt: Date.now() - 8 * 86_400_000 }));
    const body = join(
      directory,
      "records",
      `${createHash("sha256").update("same-id").digest("hex")}.json`,
    );
    let written!: () => void;
    const replacement = new Promise<void>((resolve) => {
      written = resolve;
    });
    let queued = false;
    const queueReplacement = (file: unknown) => {
      if (file !== body || queued) return;
      queued = true;
      setImmediate(() => {
        store.write(record("same-id", { output: { text: "replacement" } }));
        written();
      });
    };
    const unlinkSync = syncFs.unlinkSync.bind(syncFs);
    const synchronous = spyOn(syncFs, "unlinkSync").mockImplementation((file) => {
      queueReplacement(file);
      return unlinkSync(file);
    });
    const unlink = fs.unlink.bind(fs);
    const asynchronous = spyOn(fs, "unlink").mockImplementation(async (file) => {
      queueReplacement(file);
      // A queued filesystem operation may complete on a later event-loop turn.
      await new Promise<void>((resolve) => setImmediate(resolve));
      return unlink(file);
    });
    try {
      await store.flushMaintenance();
      expect(queued).toBe(true);
      await replacement;
      expect(store.get("same-id")?.output).toEqual({ text: "replacement" });
    } finally {
      synchronous.mockRestore();
      asynchronous.mockRestore();
    }
  });
  test("maintenance rejects symlinks introduced while opening a candidate", async () => {
    const store = new ModelTraceStore({ storageDir: join(directory, "store") });
    store.write(record("old", { startedAt: Date.now() - 8 * 86_400_000 }));
    const summaryFile = join(
      store.storageDir,
      "summaries",
      `${createHash("sha256").update("old").digest("hex")}.json`,
    );
    const outside = join(directory, "outside.json");
    writeFileSync(
      outside,
      JSON.stringify(record("outside", { startedAt: Date.now() - 8 * 86_400_000 })),
    );
    const open = fs.open.bind(fs);
    let replaced = false;
    const read = spyOn(fs, "open").mockImplementation(async (...args) => {
      if (args[0] === summaryFile && !replaced) {
        replaced = true;
        renameSync(summaryFile, join(directory, "original.json"));
        symlinkSync(outside, summaryFile);
      }
      return open(...args);
    });
    try {
      await store.flushMaintenance();
    } finally {
      read.mockRestore();
    }
    expect(replaced).toBe(true);
    expect(JSON.parse(readFileSync(outside, "utf8")).id).toBe("outside");
    expect(existsSync(summaryFile)).toBe(true);
  });
  test("corrupt events still yield and retain their bytes during maintenance", async () => {
    const events = join(directory, "events", "a".repeat(64));
    mkdirSync(events, { recursive: true });
    for (let index = 0; index < 80; index++)
      writeFileSync(join(events, `${index.toString(16).padStart(64, "0")}.json`), "{broken");
    const store = new ModelTraceStore({ storageDir: directory });
    store.write(record("new-request"));
    let completed = false;
    const maintenance = store.flushMaintenance().then(() => {
      completed = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(completed).toBe(false);
    await maintenance;
    expect(readdirSync(events)).toHaveLength(80);
    expect(readFileSync(join(events, `${"0".repeat(64)}.json`), "utf8")).toBe("{broken");
  });
  test("exact event lookup validates identity and rejects symlink directories", () => {
    const store = new ModelTraceStore({ storageDir: directory });
    const value = {
      id: "exact-event",
      traceId: "exact-trace",
      kind: "tool" as const,
      name: "Read",
      startedAt: Date.now(),
      status: "running",
      inputState: "recorded" as const,
      input: "safe input",
      outputState: "not-recorded" as const,
    };
    store.writeEvent(value);
    expect(store.getEvent("exact-trace", "exact-event")).toEqual(value);
    expect(store.getEvent("other-trace", "exact-event")).toBeNull();
    expect(store.getEvent("exact-trace", "other-event")).toBeNull();
    expect(() => store.getEvent("exact-trace", "")).toThrow();
    const eventPath = join(directory, "events");
    const backup = join(directory, "event-backup");
    mkdirSync(backup);
    rmSync(eventPath, { recursive: true });
    symlinkSync(backup, eventPath);
    expect(store.getEvent("exact-trace", "exact-event")).toBeNull();
  });
  test("retention removes orphan bodies after a failed summary write", async () => {
    const store = new ModelTraceStore({ storageDir: directory });
    const summaryPath = join(directory, "summaries");
    writeFileSync(summaryPath, "summary directory is unavailable");
    expect(() =>
      store.write(record("orphan", { startedAt: Date.now() - 3 * 86_400_000 })),
    ).toThrow();
    expect(readdirSync(join(directory, "records"))).toHaveLength(1);
    rmSync(summaryPath);
    store.setConfig({ retentionDays: 1 });
    await store.flushMaintenance();
    expect(readdirSync(join(directory, "records"))).toEqual([]);
    expect(store.get("orphan")).toBeNull();
  });
  test("rejects symlink directories and malformed record files", async () => {
    const outside = join(directory, "outside"),
      storePath = join(directory, "store");
    mkdirSync(outside);
    mkdirSync(storePath);
    const file = createHash("sha256").update("secret").digest("hex") + ".json";
    writeFileSync(
      join(outside, file),
      JSON.stringify(record("secret", { startedAt: Date.now() - 8 * 86_400_000 })),
    );
    symlinkSync(outside, join(storePath, "records"));
    symlinkSync(outside, join(storePath, "summaries"));
    symlinkSync(outside, join(storePath, "events"));
    const store = new ModelTraceStore({ storageDir: storePath });
    expect(store.get("secret")).toBeNull();
    expect(store.list().items).toEqual([]);
    expect(store.events("run")).toEqual([]);
    expect(() => store.write(record("new"))).toThrow();
    await store.flushMaintenance();
    expect(readdirSync(outside)).toEqual([file]);
  });
  test("caps oversized bodies and retains attempt identity and coverage", () => {
    const store = new ModelTraceStore({ storageDir: directory });
    const value = record("large", {
      attempts: Array.from({ length: 20 }, (_, number) => ({
        id: `attempt-${number}`,
        number,
        startedAt: Date.now(),
        status: "completed",
        coverage: "provider-wire",
        inputState: "recorded",
        input: "x".repeat(250_000),
        outputState: "not-recorded",
      })),
    });
    store.write(value);
    const saved = store.get("large")!;
    expect(saved.attempts).toHaveLength(20);
    expect(saved.attempts.some((attempt) => attempt.inputState === "truncated")).toBe(true);
    expect(store.list().items[0].attemptCount).toBe(20);
    const raw = readFileSync(
      join(directory, "records", readdirSync(join(directory, "records"))[0]),
    );
    expect(raw.byteLength).toBeLessThanOrEqual(4 * 1024 * 1024);
  });
});

test("capture policy generations are Host-owned and change on every privacy transition", () => {
  const root = mkdtempSync(join(tmpdir(), "model-trace-policy-"));
  try {
    const store = new ModelTraceStore({ storageDir: root });
    const initial = store.getConfig().policyRevision;
    expect(store.setConfig({ retentionDays: 14 }).policyRevision).toBe(initial);
    store.setConfig({ captureContent: false });
    const enabled = store.setConfig({ captureContent: true }).policyRevision;
    expect(enabled).not.toBe(initial);
    expect(store.setConfig({ captureContent: true }).policyRevision).toBe(enabled);
    store.setConfig({ captureContent: false });
    const reopened = store.setConfig({ captureContent: true }).policyRevision;
    expect(reopened).not.toBe(enabled);
    expect(() => store.setConfig({ policyRevision: enabled } as any)).toThrow();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
