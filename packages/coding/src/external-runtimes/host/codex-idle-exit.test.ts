import { afterEach, expect, test } from "bun:test";
import { scriptedHost } from "./__fixtures__/scripted-host.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

test("the next message works at once after an idle Codex process exited", async () => {
  const dropped: string[] = [];
  const host = scriptedHost("codex", {
    backgroundWork: {
      subscribe: () => () => {},
      claimResults: () => undefined,
      hasPending: () => false,
      hasRunning: () => true,
      dropSession: (id) => void dropped.push(id),
    },
  });
  cleanups.push(host.dispose);
  const { cli, service, sessionId, request } = host;
  await service.ensure(request);
  expect(await host.send("rename the notes")).toMatchObject({ ok: true });
  expect(service.view(sessionId)?.live).toBe(true);

  const first = cli.received("turn")[0]!;
  process.kill(first.pid, "SIGKILL");
  await cli.until(() => !service.view(sessionId)?.live, "the Host to notice the exit");

  await service.ensure(request);
  expect(await host.send("now the index")).toMatchObject({ ok: true });
  const turns = cli.received("turn");
  expect(turns.map(({ text }) => text)).toEqual(["rename the notes", "now the index"]);
  expect(turns[1]!.threadId).toBe(first.threadId!);
  expect(turns[1]!.pid).not.toBe(first.pid);
  // What the Session had running in the background was not Codex's to end.
  expect(dropped).toEqual([]);
});
