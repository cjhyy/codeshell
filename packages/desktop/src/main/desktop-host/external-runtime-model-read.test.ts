import { expect, mock, test } from "bun:test";
import type { HostRequestContext } from "./authority.js";
import { externalRuntimeModelRead } from "./external-runtime-model-read.js";

const context: HostRequestContext = {
  identity: { webContentsId: 12, frameToken: "doc", frameGeneration: 1, windowKind: "workbench" },
  assertCurrent() {},
};

test("only opaque workbench targets are resolved and global reads do not acquire a workspace", async () => {
  const models = mock(async (_input: object) => []);
  const lookup = mock(async () => ({ cwd: "/registered", dev: "1", ino: "2", trusted: true }));
  const [, handler] = externalRuntimeModelRead(async () => [], models, lookup);
  for (const params of [
    { workspaceCwd: "/registered" },
    { discoverInWorkspace: true },
    { presentationOnly: true },
    { target: { projectId: "active" }, presentationOnly: true, refresh: true },
    { target: { cwd: "/registered" } },
    { target: { projectId: "active", cwd: "/registered" } },
    { target: { projectId: "active", sessionId: "session" } },
  ])
    await expect(Promise.resolve().then(() => handler.run(context, params))).rejects.toThrow();
  expect(lookup).not.toHaveBeenCalled();
  expect(models).not.toHaveBeenCalled();
  await handler.run(context, { modelKey: "codex/fixture" });
  expect(models.mock.calls[0][0]).not.toHaveProperty("workspaceCwd");
  const target = { projectId: "active" };
  await handler.run(context, { target, refresh: true });
  expect(lookup.mock.calls).toEqual([[target], [target]]);
  expect(models.mock.calls[1][0]).toMatchObject({
    refresh: true,
    includeLocal: true,
    workspaceCwd: "/registered",
    discoverInWorkspace: true,
  });
});

test("both query forms reject a workspace identity changed during the read", async () => {
  const models = mock(async (_input: object) => []);
  let inode = 0;
  const [, handler] = externalRuntimeModelRead(
    async () => [],
    models,
    async () => ({
      cwd: "/registered",
      dev: "1",
      ino: String(++inode),
      trusted: false,
    }),
  );
  const target = { sessionId: "fixture-session" };
  expect(handler.optionalSessionId?.({ target })).toBe(target.sessionId);
  for (const modelKey of [undefined, "codex/fixture"]) {
    await expect(handler.run(context, { target, modelKey })).rejects.toThrow(/revoked/);
  }
  expect(models.mock.calls.at(-1)?.[0]).toMatchObject({
    modelKey: "codex/fixture",
    workspaceCwd: "/registered",
    discoverInWorkspace: false,
  });
});
