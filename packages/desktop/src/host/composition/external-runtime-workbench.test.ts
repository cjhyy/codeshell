import { expect, test } from "bun:test";
import { HostPortAuthority, HostSessionAuthority } from "../../main/desktop-host/authority.js";
import { externalRuntimeWorkbench } from "./external-runtime-workbench.js";

test("any window sends to and stops an external Session it can see", async () => {
  const sessions = new HostSessionAuthority();
  const seen: string[] = [];
  const methods = externalRuntimeWorkbench(
    async () => undefined,
    async (method, params) => void seen.push(`${method}:${params.sessionId}`),
    undefined,
    async (id) => id !== "hidden",
  );
  const port = new HostPortAuthority(
    { webContentsId: 1, frameToken: "doc", frameGeneration: 1, windowKind: "workbench" },
    sessions,
  );
  const call = async (method: string, sessionId: string) => {
    const handler = methods.get(method)!;
    const ctx = port.captureHistoryRead(sessionId, "admission");
    try {
      return await handler.run(ctx, { sessionId });
    } finally {
      ctx.release?.();
    }
  };
  const commands = ["external/send", "external/interrupt", "external/stop"];
  // Started by Mimi without a window, then owned by another one.
  for (const owner of [null, 2]) {
    for (const id of ["work", "hidden"]) sessions.setOwner(id, owner);
    for (const method of commands) {
      await call(method, "work");
      await expect(call(method, "hidden")).rejects.toThrow("revoked");
    }
  }
  expect(seen).toEqual([1, 2].flatMap(() => commands.map((method) => method + ":work")));
});
