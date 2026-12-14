import { afterEach, expect, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readOutputJournal } from "@cjhyy/code-shell-core/internal";
import { sessionsRoot, type StreamEvent } from "@cjhyy/code-shell-core";
import { spawnAcpStdio } from "../../../../coding/src/external-runtimes/acp/stdio.js";
import type { AcpHostExecution } from "@cjhyy/code-shell-capability-coding/external-runtimes";
import { createExternalRuntimeCommands } from "./external-runtime-commands.js";
import { ExternalRuntimeDirectory } from "./external-runtime-directory.js";
import { ExternalRuntimeService } from "../../main/external-runtime-service.js";
import { readExternalRuntimeBinding } from "../../main/external-runtime-binding.js";
import {
  parseExternalRuntimeModelKey,
  persistedWorkbenchModelKey,
} from "../../shared/external-runtime-models.js";

const fixtures: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const dispose of fixtures.splice(0)) await dispose();
});

function fixture(execution = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "codeshell-acp-directory-")));
  const descriptors = join(root, "external-runtimes");
  const log = join(root, "wire.jsonl");
  mkdirSync(descriptors);
  const launches: string[][] = [];
  const versions: string[] = [];
  const events: StreamEvent[] = [];
  const approvals: unknown[] = [];
  const host: AcpHostExecution = {
    open({ command, args, cwd, environment, signal }) {
      expect(cwd).toBe(root);
      expect(environment.OPENAI_API_KEY).toBeUndefined();
      signal.throwIfAborted();
      launches.push([...args]);
      return spawnAcpStdio({ command, args, cwd, env: environment });
    },
    async probeVersion({ args, signal }) {
      signal.throwIfAborted();
      versions.push(args.join(" "));
      return "1.3.0";
    },
  };
  const directory = new ExternalRuntimeDirectory(
    root,
    { PATH: root, OPENAI_API_KEY: "fixture-only" },
    execution ? host : undefined,
  );
  const service = new ExternalRuntimeService({
    featureFlags: () => ({ external_agent_runtime: true, external_host_tools: true }),
    readMainAuthority: () => ({ projectTrusted: true }),
    runtimeDirectory: directory,
    admitRuntime: directory.admit.bind(directory),
    registerSession: () => {},
    releaseSession: () => {},
    emit: (_id, event) => events.push(event),
    requestApproval: async (_id, request) => {
      approvals.push(request);
      return { approved: true };
    },
  });
  fixtures.push(async () => {
    await service.stopAll();
    rmSync(root, { recursive: true, force: true });
  });
  const program = readFileSync(
    new URL("./fixtures/acp-directory-agent.mjs", import.meta.url),
    "utf8",
  );
  const commandPath = join(root, "fixture-agent");
  writeFileSync(commandPath, `#!${process.execPath}\n${program}`, { mode: 0o700 });
  function write(id: string, extra: object = {}) {
    writeFileSync(
      join(descriptors, id + ".json"),
      JSON.stringify({
        id,
        displayName: id,
        protocol: "acp",
        launch: { command: "fixture-agent", args: [id, log] },
        options: ["resume"],
        minimumVersion: "1.2.0",
        ...extra,
      }),
    );
  }
  function review(id: string) {
    const row = directory.inspect().find((item) => "review" in item && item.review.id === id);
    if (!row || !("review" in row)) throw Error("Expected review for " + id);
    return row.review;
  }
  function request(id: string) {
    return {
      kind: "acp" as const,
      runtimeId: id,
      cwd: root,
      sessionId: crypto.randomUUID(),
      modelKey: `external-runtime/acp/${id}/`,
    };
  }
  function wire() {
    return existsSync(log)
      ? readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
      : [];
  }
  return {
    root,
    descriptors,
    directory,
    service,
    launches,
    versions,
    events,
    approvals,
    commandPath,
    write,
    review,
    request,
    wire,
    commands: createExternalRuntimeCommands(service).methods,
  };
}

test("production directory describes ACP but rejects approved start before any probe without an execution boundary", async () => {
  const f = fixture();
  const request = f.request("garden");
  f.write("garden", { isolated: true });
  expect(f.directory.inspect()[0]).toMatchObject({
    state: "pending",
    descriptor: { protocol: "acp" },
  });
  await expect(f.commands.ensure(request)).rejects.toThrow(/awaiting local approval/);
  f.directory.approve(f.review("garden"));
  expect(f.directory.inspect()[0]).toMatchObject({
    state: "approved",
    launchBlocked: { code: "EXTERNAL_RUNTIME_ACP_ISOLATION_UNAVAILABLE" },
  });
  await expect(f.commands.ensure(request)).rejects.toMatchObject({
    code: "EXTERNAL_RUNTIME_ACP_ISOLATION_UNAVAILABLE",
  });
  expect(await f.directory.modelPresentation(request.modelKey, "", true)).toEqual([]);
  expect(f.wire()).toEqual([]);
});

test("two approved descriptions use the same ACP adapter with separate model, binding and receipts", async () => {
  const f = fixture(true);
  const garden = f.request("garden");
  const letter = f.request("letter");
  f.write("garden");
  f.write("letter");
  await expect(f.commands.ensure(garden)).rejects.toThrow(/awaiting local approval/);
  expect(f.versions).toEqual([]);
  for (const id of ["garden", "letter"]) f.directory.approve(f.review(id));
  const models = await f.directory.modelEntries("", true);
  expect(models.map(({ key, kind, provider }) => ({ key, kind, provider }))).toEqual([
    { key: garden.modelKey, kind: "acp", provider: "garden" },
    { key: letter.modelKey, kind: "acp", provider: "letter" },
  ]);
  expect(parseExternalRuntimeModelKey(garden.modelKey)).toEqual({
    kind: "acp",
    runtimeId: "garden",
  });
  expect(persistedWorkbenchModelKey({ provider: "acp", model: garden.modelKey })).toBe(
    garden.modelKey,
  );
  expect(persistedWorkbenchModelKey({ provider: "acp", model: "codex/wrong" })).toBeNull();
  await expect(f.commands.ensure({ ...garden, kind: "codex" })).rejects.toThrow(/protocol/);
  await expect(f.commands.ensure({ ...garden, modelKey: letter.modelKey })).rejects.toThrow(
    /different runtime/,
  );
  await expect(f.commands.ensure({ ...garden, model: "a-model" })).rejects.toThrow(
    /model selection/,
  );
  expect(f.versions).toEqual([]);

  const first = await f.service.ensure(garden);
  expect(first).toMatchObject({
    kind: "acp",
    runtimeId: "garden",
    runtimeSessionId: "session-garden",
  });
  expect(first.acpCapabilities).toMatchObject({
    continuation: "resume",
    structuredQuestions: "unsupported",
  });
  expect(first.capabilities).toEqual({ toolResultImages: false, steer: false, releaseIdle: false });
  expect(first.listTools().some(({ name }) => name === "AskUserQuestion")).toBe(false);
  const turn = { text: "approval", clientMessageId: "stable-op" };
  const receipt = await f.commands.send(garden.sessionId, turn);
  expect(receipt).toMatchObject({ ok: true, reason: "completed", text: "approved once" });
  expect(f.approvals).toHaveLength(1);
  expect(f.approvals[0]).toMatchObject({ onceOnly: true, reportFailure: true });
  expect(f.wire().filter((event) => event.id === "approval-1" && event.result)).toEqual([
    expect.objectContaining({ result: { outcome: { outcome: "selected", optionId: "once" } } }),
  ]);
  await f.commands.stop(garden.sessionId);
  expect(await f.commands.lookupSubmission(garden, turn)).toEqual(receipt);
  expect(f.launches).toHaveLength(1);
  expect(await f.commands.ensureContinuation(garden)).toMatchObject({
    runtimeSessionId: "session-garden",
    continuation: "confirmed",
  });
  expect(await f.commands.send(garden.sessionId, turn)).toEqual(receipt);
  expect(readExternalRuntimeBinding(garden.sessionId)).toMatchObject({
    kind: "acp",
    runtimeId: "garden",
    runtimeSessionId: "session-garden",
  });
  expect(await f.commands.ensure(letter)).toMatchObject({
    kind: "acp",
    runtimeSessionId: "session-letter",
  });
  expect(f.wire().filter(({ method }) => method === "session/prompt")).toHaveLength(1);
  const journal = readOutputJournal(sessionsRoot(), garden.sessionId);
  expect(journal.status).toBe("ok");
  if (journal.status === "ok") {
    expect(
      journal.frames.flatMap(({ event }) =>
        event?.type === "turn_complete" ? [event.reason] : [],
      ),
    ).toEqual(["completed"]);
  }
  expect(f.launches.map(([id]) => id)).toEqual(["garden", "garden", "letter"]);
});

test("ACP directory review detects changes, conflicts, forbidden claims and revocation", async () => {
  const f = fixture(true);
  f.write("garden");
  f.write("unsupported", { capabilities: { steer: true } });
  f.write("unimplemented", { protocol: "acp-preview" });
  f.write("false-authority", { nativeTools: "host-mapped" });
  const request = f.request("garden");
  const prior = f.review("garden");
  appendFileSync(join(f.descriptors, "garden.json"), " ");
  expect(() => f.directory.approve(prior)).toThrow(/changed/);
  f.directory.approve(f.review("garden"));
  const approved = await f.directory.admit("garden", f.root);
  appendFileSync(join(f.descriptors, "garden.json"), " ");
  expect(() => approved.assertCurrent()).toThrow(/approval has changed/);
  expect(approved.signal?.aborted).toBe(true);
  expect(
    f.directory.inspect().find((row) => "review" in row && row.review.id === "garden"),
  ).toMatchObject({ state: "changed" });
  await expect(f.commands.ensure(request)).rejects.toThrow(/awaiting local approval/);
  expect(f.launches).toEqual([]);
  f.directory.approve(f.review("garden"));
  const session = await f.service.ensure(request);
  expect(session.runtimeSessionId).toBe("session-garden");
  writeFileSync(
    join(f.descriptors, "duplicate.json"),
    readFileSync(join(f.descriptors, "garden.json")),
  );
  expect(f.directory.inspect().filter(({ state }) => state === "invalid")).toHaveLength(5);
  await expect(f.commands.send(request.sessionId, "stale")).rejects.toMatchObject({
    code: "EXTERNAL_RUNTIME_APPROVAL_REVOKED",
  });
  f.directory.revoke("garden.json");
  await f.commands.stop(request.sessionId);
  expect(f.wire().filter(({ method }) => method === "session/prompt")).toHaveLength(0);
});

test("capability absence, cancelled prompts and uncertain delivery survive Host receipts", async () => {
  const f = fixture(true);
  f.write("limited");
  f.directory.approve(f.review("limited"));
  const request = f.request("limited");
  const session = await f.service.ensure(request);
  expect(session.acpCapabilities).toMatchObject({
    continuation: "unsupported",
    reviewedTools: "unsupported",
  });
  const active = f.commands.send(request.sessionId, { text: "hold", clientMessageId: "stop-op" });
  for (let i = 0; i < 100 && !f.events.some(({ type }) => type === "text_delta"); i++)
    await Bun.sleep(10);
  await f.commands.interrupt(request.sessionId);
  expect(await active).toMatchObject({ ok: false, reason: "aborted_streaming" });
  const late = { text: "lost", clientMessageId: "lost-op" };
  const receipt = await f.commands.send(request.sessionId, late);
  expect(receipt).toMatchObject({ ok: false, reason: "replay_incomplete" });
  await f.commands.stop(request.sessionId);
  expect(await f.commands.lookupSubmission(request, late)).toEqual(receipt);
  await expect(f.commands.ensureContinuation(request)).rejects.toThrow(
    /does not support resume or load/,
  );
  expect(f.wire().filter(({ method }) => method === "session/new")).toHaveLength(1);
  expect(f.wire().filter(({ method }) => method === "session/prompt")).toHaveLength(2);
});

test("ACP grants reject replaced workspaces and executables before opening a process", async () => {
  const f = fixture(true);
  f.write("garden");
  f.directory.approve(f.review("garden"));
  const cwd = join(f.root, "project");
  mkdirSync(cwd);
  const forWorkspace = await f.directory.admit("garden", cwd);
  renameSync(cwd, join(f.root, "previous-project"));
  mkdirSync(cwd);
  await expect(forWorkspace.acpProcess!.open()).rejects.toThrow(/workspace changed/);

  const forExecutable = await f.directory.admit("garden", f.root);
  appendFileSync(f.commandPath, "\n");
  await expect(forExecutable.acpProcess!.open()).rejects.toThrow(/executable changed/);
  expect(f.launches).toEqual([]);
  expect(f.versions).toEqual(["--version", "--version"]);
});

test("revoking an active ACP grant preserves an uncertain terminal without replay", async () => {
  const f = fixture(true);
  f.write("garden");
  f.directory.approve(f.review("garden"));
  const request = f.request("garden");
  await f.commands.ensure(request);
  const turn = f.commands.send(request.sessionId, { text: "hold", clientMessageId: "revoked-op" });
  for (let i = 0; i < 100 && !f.events.some(({ type }) => type === "text_delta"); i++)
    await Bun.sleep(10);
  expect(f.events).toContainEqual(expect.objectContaining({ type: "text_delta", text: "started" }));
  f.directory.revoke("garden.json");
  expect(await turn).toMatchObject({ ok: false, reason: "replay_incomplete" });
  await f.commands.stop(request.sessionId);
  expect(f.events.filter(({ type }) => type === "turn_complete")).toEqual([
    expect.objectContaining({ reason: "replay_incomplete" }),
  ]);
  expect(f.wire().filter(({ method }) => method === "session/prompt")).toHaveLength(1);
});

test("the ACP factory offers only the scoped reviewed tools over the existing HTTP bridge", async () => {
  const f = fixture(true);
  f.write("garden", { options: [] });
  f.directory.approve(f.review("garden"));
  writeFileSync(join(f.root, "proof.txt"), "workspace proof");
  const request = f.request("garden");
  const session = await f.service.ensure(request);
  expect(session.acpCapabilities).toMatchObject({
    continuation: "unsupported",
    reviewedTools: "offered",
    structuredQuestions: "unsupported",
  });
  expect(
    await f.commands.send(request.sessionId, { text: "reviewed-read", clientMessageId: "tool-op" }),
  ).toMatchObject({ ok: true, text: "reviewed bridge" });
  await f.commands.stop(request.sessionId);
  await expect(f.commands.ensure(request)).rejects.toMatchObject({
    code: "EXTERNAL_RUNTIME_CONTINUATION_UNAVAILABLE",
  });
  expect(f.launches).toHaveLength(1);
});
