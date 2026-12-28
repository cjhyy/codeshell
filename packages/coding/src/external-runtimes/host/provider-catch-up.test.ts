import { afterEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@cjhyy/code-shell-core/extension";
import { sessionsRoot } from "@cjhyy/code-shell-core/extension/host";
import { scriptedHost } from "./__fixtures__/scripted-host.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A Session that already finished one message on an external runtime. */
async function conversation(kind: "codex" | "claude-code") {
  const host = scriptedHost(kind);
  cleanups.push(host.dispose);
  const { cli, sessionId } = host;
  await host.service.ensure(host.request);
  expect(await host.send("rename the notes")).toMatchObject({ ok: true });
  return Object.assign(host, {
    /** What the provider received for the latest message. */
    delivered: () => cli.received("turn").at(-1)!,
    /** Stop the runtime, as choosing a native model does, and answer one message there. */
    async nativeTurn(question: string, answer: string) {
      await host.service.stop(sessionId);
      const sessions = new SessionManager();
      const { state, transcript } = sessions.resume(sessionId);
      const { id } = transcript.appendMessage("user", question, { clientMessageId: question });
      transcript.appendMessage("assistant", answer);
      transcript.appendTurnBoundary();
      transcript.sync();
      Object.assign(state, { provider: "openai", model: "gpt-native", runId: id });
      sessions.saveState({ ...state, status: "completed" });
    },
  });
}

const alone = (request: string) => `<current_user_request>\n${request}\n</current_user_request>`;

for (const kind of ["codex", "claude-code"] as const) {
  test(`a resumed ${kind} conversation is told once what another engine did meanwhile`, async () => {
    const host = await conversation(kind);
    await host.nativeTurn("use port 4242", "port 4242 it is");

    // The caller always offers the whole history; a resumed conversation has most of it.
    const whole = { ...host.request, initialContext: "USER: rename the notes" };
    await host.service.ensure(whole);
    expect(await host.send("which port?")).toMatchObject({ ok: true });
    const { text } = host.delivered();
    expect(text).toContain("USER: use port 4242");
    expect(text).toContain("ASSISTANT: port 4242 it is");
    expect(text).not.toContain("rename the notes");
    expect(text).toEndWith(alone("which port?"));

    expect(await host.send("thanks")).toMatchObject({ ok: true });
    expect(host.delivered().text).toBe("thanks");
    await host.restart();
    await host.service.ensure(whole);
    expect(await host.send("bye")).toMatchObject({ ok: true });
    expect(host.delivered().text).toBe("bye");
    const conversations = host.cli
      .received()
      .filter(({ event, resume }) => event === "thread/start" || (event === "turn" && !resume));
    if (kind === "claude-code") expect(conversations).toHaveLength(1);
    else expect(host.cli.received("thread/start")).toHaveLength(1);
  });

  test(`what a ${kind} conversation missed is repeated until a message is accepted`, async () => {
    const host = await conversation(kind);
    await host.nativeTurn("use port 4242", "port 4242 it is");
    await host.service.ensure(host.request);
    if (kind === "codex") {
      host.cli.steer("refuse-turn");
      expect(await host.send("which port?")).toMatchObject({ ok: false });
      host.cli.steer("refuse-turn", false);
    } else {
      host.cli.steer("hold-init");
      const stopped = host.send("which port?");
      await host.cli.until(() => host.delivered().text !== "rename the notes", "the message");
      await host.service.interrupt(host.sessionId);
      expect(await stopped).toMatchObject({ reason: "aborted_streaming" });
      host.cli.steer("hold-init", false);
    }

    await host.service.ensure(host.request);
    expect(await host.send("and the host?")).toMatchObject({ ok: true });
    const { text } = host.delivered();
    expect(text).toContain("ASSISTANT: port 4242 it is");
    expect(text).toContain("USER: which port?");
    expect(text).toContain("check the current state before repeating");
    expect(text).toEndWith(alone("and the host?"));
  });

  test(`a stopped ${kind} message and a restart repeat no history`, async () => {
    const host = await conversation(kind);
    const stopped = host.send("[hold] list them");
    await host.cli.until(() => host.cli.received("holding").length === 1, "the running message");
    await host.service.interrupt(host.sessionId);
    expect(await stopped).toMatchObject({ reason: "aborted_streaming" });
    await host.service.ensure(host.request);
    expect(await host.send("shorter")).toMatchObject({ ok: true });
    expect(host.delivered().text).toBe("shorter");

    const again = host.send("[hold] list them again");
    await host.cli.until(() => host.cli.received("holding").length === 2, "the running message");
    await host.service.interrupt(host.sessionId);
    expect(await again).toMatchObject({ reason: "aborted_streaming" });
    await host.restart();
    await host.service.ensure(host.request);
    expect(await host.send("shorter still")).toMatchObject({ ok: true });
    expect(host.delivered().text).toBe("shorter still");
  });

  test(`a ${kind} binding from an earlier version is caught up from its last finished run`, async () => {
    const host = await conversation(kind);
    const path = join(sessionsRoot(), host.sessionId, "external-runtime.json");
    const forget = () => {
      const { seenRunId: _seen, ...binding } = JSON.parse(readFileSync(path, "utf8"));
      writeFileSync(path, JSON.stringify(binding));
    };
    forget();
    await host.restart();
    await host.service.ensure(host.request);
    expect(await host.send("thanks")).toMatchObject({ ok: true });
    expect(host.delivered().text).toBe("thanks");

    await host.nativeTurn("use port 4242", "port 4242 it is");
    forget();
    await host.service.ensure(host.request);
    expect(await host.send("which port?")).toMatchObject({ ok: true });
    expect(host.delivered().text).toContain("ASSISTANT: port 4242 it is");
    expect(host.delivered().text).not.toContain("rename the notes");
  });
}
