import { expect, test } from "bun:test";
import { HostPortAuthority, HostSessionAuthority } from "../../main/desktop-host/authority.js";
import { externalRuntimeWorkbench } from "./external-runtime-workbench.js";

test("any window interrupts an external Session it can see; closing its runtime needs the owner", async () => {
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
    const mode = handler.admission === true ? "admission" : handler.admission || undefined;
    const ctx = port.captureHistoryRead(sessionId, mode);
    try {
      return await handler.run(ctx, { sessionId });
    } finally {
      ctx.release?.();
    }
  };
  await call("external/interrupt", "work"); // Started by Mimi, without a window.
  for (const id of ["work", "hidden"]) sessions.setOwner(id, 2);
  await call("external/interrupt", "work");
  await expect(call("external/interrupt", "hidden")).rejects.toThrow("revoked");
  await expect(call("external/stop", "work")).rejects.toThrow("revoked");
  expect(seen).toEqual(["external/interrupt:work", "external/interrupt:work"]);
});
