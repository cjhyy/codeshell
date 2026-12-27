import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import {
  createRuntimeLaunchResolver,
  ExternalRuntimeDirectory,
  ExternalRuntimeLifecycle,
} from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import { scriptedClis } from "../../../../coding/src/external-runtimes/host/__fixtures__/scripted-clis.js";
import { desktopClaudeWriters } from "./claude-session-writer.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** The lifecycle and conversation writer a Desktop Host composes, over a scripted `claude`. */
function desktopHost() {
  const cli = scriptedClis();
  const claude = desktopClaudeWriters(join(cli.root, "claims"));
  const service = new ExternalRuntimeLifecycle(
    {
      ...cli.deps,
      prepareRuntimeLaunch: createRuntimeLaunchResolver({ env: cli.env }),
      runtimeDirectory: new ExternalRuntimeDirectory(cli.root, cli.env),
      startSession: claude.startSession,
      assertRunAdmissible: (id) => claude.assertAvailable(id),
    },
    { offer: () => undefined, presentCodex: () => undefined, presentClaude: () => undefined },
  );
  cleanups.push(cli.dispose, () => service.stopAll());
  return { cli, service };
}

test.each(["ensure", "ensureContinuation"] as const)(
  "a first message stopped before Claude confirms its conversation does not end the Session (%s)",
  async (next) => {
    const { cli, service } = desktopHost();
    const sessionId = crypto.randomUUID();
    const request = cli.request("claude-code", sessionId);
    const send = (text: string) => service.send(sessionId, { text, clientMessageId: text });

    await service.ensure(request);
    cli.steer("hold-init");
    const first = send("rename the notes");
    await cli.until(() => cli.received("turn").length === 1, "the first request");
    await service.interrupt(sessionId);
    expect(await first).toMatchObject({ ok: false, reason: "aborted_streaming" });
    cli.steer("hold-init", false);

    await service[next](request);
    expect(await send("now the index")).toMatchObject({ ok: true });
    const second = cli.received("turn")[1]!;
    expect(second.resume).toBeUndefined();
    expect(second.text).toContain("USER: rename the notes");
    // Claude may have acted on that request before it was stopped.
    expect(second.text).toContain("check the current state before repeating");
    expect(second.text).toEndWith("<current_user_request>\nnow the index\n</current_user_request>");

    await service[next](request);
    expect(await send("thanks")).toMatchObject({ ok: true });
    expect(cli.received("turn")[2]).toMatchObject({
      resume: `claude-${second.pid}`,
      text: "thanks",
    });
  },
);

test.skipIf(process.platform === "win32")(
  "Stop reaches the Claude Code that a wrapper script started",
  async () => {
    const { cli, service } = desktopHost();
    cli.install("claude", false);
    const sessionId = crypto.randomUUID();
    const request = cli.request("claude-code", sessionId);
    const send = (text: string) => service.send(sessionId, { text, clientMessageId: text });
    await service.ensure(request);
    const turn = send("rename the notes [hold]");
    await cli.until(() => cli.received("holding").length === 1, "Claude to work");
    const { pid } = cli.received("holding")[0]!;
    cleanups.push(() => {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* stopped as expected */
      }
    });

    await service.interrupt(sessionId);
    expect(() => process.kill(pid, 0)).toThrow("ESRCH");
    expect(await turn).toMatchObject({ ok: false, reason: "aborted_streaming" });
    // The conversation's claim ended with it.
    expect(await send("now the index")).toMatchObject({ ok: true });
  },
);
