import { afterEach, expect, test } from "bun:test";
import { scriptedHost } from "./__fixtures__/scripted-host.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const running = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** A Host whose CLI is started by a script that stays its parent. */
async function wrapped(kind: "codex" | "claude-code", stubborn = false) {
  const host = scriptedHost(kind);
  const { cli } = host;
  /** The CLIs themselves, not the scripts that started them. */
  const left = () => [...new Set(cli.received().map(({ pid }) => pid))].filter(running);
  cleanups.push(host.dispose, () => left().forEach((pid) => process.kill(pid, "SIGKILL")));
  cli.install(kind === "codex" ? "codex" : "claude", false);
  cli.steer("stubborn", stubborn);
  await host.service.ensure(host.request);
  return Object.assign(host, {
    left,
    /** Resolves with a message the CLI is still working on. */
    async working() {
      const turn = host.send("rename the notes [hold]");
      await cli.until(() => cli.received("holding").length === 1, "the CLI to work");
      expect(left()).toHaveLength(1);
      return { turn };
    },
  });
}

const posixTest = test.skipIf(process.platform === "win32");

posixTest("Stop ends the Claude Code behind a wrapper script, not only the script", async () => {
  const host = await wrapped("claude-code");
  const { turn } = await host.working();
  await host.service.interrupt(host.sessionId);
  expect(host.left()).toEqual([]);
  expect(await turn).toMatchObject({ ok: false, reason: "aborted_streaming" });
});

for (const kind of ["codex", "claude-code"] as const) {
  posixTest(`quitting ends a ${kind} CLI behind a wrapper script that will not leave`, async () => {
    const host = await wrapped(kind, true);
    const { turn } = await host.working();
    await host.service.stopAll();
    expect(host.left()).toEqual([]);
    expect(await turn).toMatchObject({ ok: false });
  });

  posixTest(`a ${kind} CLI behind a wrapper script leaves by itself when it is done`, async () => {
    const host = await wrapped(kind);
    expect(await host.send("rename the notes")).toMatchObject({ ok: true });
    if (kind === "codex") expect(host.left()).toHaveLength(1);
    await host.service.stop(host.sessionId);
    expect(host.left()).toEqual([]);
  });
}
