import { afterEach, expect, test } from "bun:test";
import { renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { SessionManager } from "@cjhyy/code-shell-core/extension";
import type { WriterConflict } from "./writer-recovery.js";
import { scriptedHost } from "./__fixtures__/scripted-host.js";
import {
  readExternalRuntimeBinding,
  removeExternalRuntimeBinding,
} from "./external-runtime-binding.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function codexHost() {
  const host = scriptedHost("codex");
  cleanups.push(host.dispose);
  return { ...host, bound: () => readExternalRuntimeBinding(host.sessionId)?.runtimeSessionId };
}

const starts = ["ensure", "ensureContinuation"] as const;
const notice = (event: { type: string; text?: string }) =>
  event.type === "text_delta" && event.text?.includes("Codex 线程已不存在") === true;

// Codex may save a new thread at once or only with its first message.
test.each(["at once", "with its first message"].flatMap((at) => starts.map((next) => [at, next])))(
  "a thread that never accepted a message is not continued (saved %s, %s)",
  async (at, next) => {
    const { cli, service, request, send, bound } = codexHost();
    cli.steer("store-at-start", at === "at once");
    await service.ensure(request);
    cli.steer("refuse-turn");
    expect(await send("rename the notes")).toMatchObject({ ok: false, reason: "model_error" });
    expect(bound()).toBeUndefined();
    cli.steer("refuse-turn", false);

    await service[next as (typeof starts)[number]](request);
    expect(await send("now the index")).toMatchObject({ ok: true });
    const [first, second] = cli.received("thread/start");
    expect(second?.threadId).not.toBe(first?.threadId);
    expect(bound()).toBe(second!.threadId);
    expect(cli.received("turn")[1]!.text).toContain("USER: rename the notes");
    expect(cli.events.some(notice)).toBe(false);
  },
);

test.each(starts)(
  "a saved thread Codex no longer has is replaced and the user told (%s)",
  async (next) => {
    const { cli, service, request, send, bound, sessionId } = codexHost();
    await service.ensure(request);
    expect(await send("rename the notes")).toMatchObject({ ok: true });
    const old = bound();
    await service.stop(sessionId);
    for (const path of cli.savedThreads()) rmSync(path);

    await service[next](request);
    // The new thread has not accepted anything yet.
    expect(bound()).toBe(old);
    expect(await send("now the index")).toMatchObject({ ok: true });
    expect(bound()).toBe(cli.received("thread/start")[1]!.threadId);
    const { text } = cli.received("turn")[1]!;
    expect(text).toContain("USER: rename the notes");
    expect(text).toEndWith("<current_user_request>\nnow the index\n</current_user_request>");
    expect(cli.events.filter(notice)).toHaveLength(1);

    await service[next](request);
    expect(await send("thanks")).toMatchObject({ ok: true });
    expect(cli.received("turn")[2]!.text).toBe("thanks");
    expect(cli.events.filter(notice)).toHaveLength(1);
  },
);

test("a refusal that does not prove the thread is gone keeps its binding", async () => {
  const { cli, service, request, send, bound, sessionId } = codexHost();
  await service.ensure(request);
  expect(await send("rename the notes")).toMatchObject({ ok: true });
  const old = bound();
  await service.stop(sessionId);
  const refused = async () => {
    for (const next of starts)
      await expect(service[next](request)).rejects.toMatchObject({
        code: "EXTERNAL_RUNTIME_CONTINUATION_REFUSED",
      });
    expect(bound()).toBe(old);
    expect(cli.received("thread/start")).toHaveLength(1);
  };

  cli.steer("refuse-resume");
  await refused();
  // A renamed file could still hold this thread.
  const [saved] = cli.savedThreads();
  renameSync(saved!, join(cli.codexHome, "sessions", "renamed.jsonl"));
  await refused();
  // The CLI may keep its threads somewhere this Host does not know.
  renameSync(cli.codexHome, `${cli.codexHome}-elsewhere`);
  await refused();
});

test("a finished conversation whose binding was lost is still not replaced silently", async () => {
  const { service, request, send, sessionId } = codexHost();
  await service.ensure(request);
  expect(await send("rename the notes")).toMatchObject({ ok: true });
  await service.stop(sessionId);
  removeExternalRuntimeBinding(sessionId);
  await expect(service.ensureContinuation(request)).rejects.toMatchObject({
    code: "EXTERNAL_RUNTIME_CONTINUATION_UNAVAILABLE",
  });
});

test("writer conflict supports a no-turn retry and a separately resumable branch", async () => {
  let conflict: WriterConflict | undefined;
  const { cli, service, send, request, sessionId, dispose } = scriptedHost("codex", {
    codexThreadWriter: () => ({
      launch: (command, args, options) => spawn(command, args, options),
      bind() {},
      assertCurrent() {},
    }),
    writerChanged: (_id, value) => { conflict = value; },
  });
  cleanups.push(dispose);
  await service.ensure(request);
  expect(await send("first message")).toMatchObject({ ok: true });
  const parent = readExternalRuntimeBinding(sessionId)?.runtimeSessionId;
  expect(parent).toBeTruthy();
  await service.stop(sessionId);
  cli.steer("other-occupied");
  await expect(service.ensure(request)).rejects.toMatchObject({
    code: "EXTERNAL_RUNTIME_CONTINUATION_REFUSED",
  });
  expect(conflict).toBeUndefined();
  cli.steer("other-occupied", false);
  cli.steer("occupied");
  await expect(service.ensure(request)).rejects.toMatchObject({
    code: "EXTERNAL_RUNTIME_WRITER_OCCUPIED",
  });
  expect(conflict).toBeDefined();
  expect(SessionManager.readSessionState(sessionId)?.status).not.toBe("active");
  const check = () => {};
  expect(await conflict!.retry(check)).toBe(false);
  cli.steer("wrong-parent");
  await expect(conflict!.fork(check)).rejects.toThrow();
  cli.steer("wrong-parent", false);
  const bind = await conflict!.fork(check);
  const child = "s-" + crypto.randomUUID();
  const sessions = new SessionManager();
  const proof = crypto.randomUUID();
  sessions.fork(sessionId, { targetSessionId: child, externalForkProof: { id: proof, runtime: "codex" } });
  bind(child);
  sessions.confirmSessionCreation(child, proof);
  const childThread = readExternalRuntimeBinding(child)?.runtimeSessionId;
  expect(childThread).toBeTruthy();
  expect(childThread).not.toBe(parent);
  expect(readExternalRuntimeBinding(sessionId)?.runtimeSessionId).toBe(parent);
  expect(cli.received("thread/fork").map(event => event.threadId)).toEqual([parent, parent]);
  cli.steer("occupied", false);
  expect(await conflict!.retry(check)).toBe(true);
  expect(cli.received("turn")).toHaveLength(1);
  await service.ensureContinuation({ ...request, sessionId: child });
  expect(cli.received("thread/resume").at(-1)?.threadId).toBe(childThread);
  expect(cli.received("thread/start")).toHaveLength(1);
});
