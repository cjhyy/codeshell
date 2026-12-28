import { afterEach, expect, test } from "bun:test";
import { renameSync, rmSync } from "node:fs";
import { join } from "node:path";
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
