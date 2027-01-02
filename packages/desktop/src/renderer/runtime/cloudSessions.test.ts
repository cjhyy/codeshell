import { expect, test } from "bun:test";
import type { CloudEnvironmentBridge } from "../../shared/cloud-environment";
import { cloudEnvironment } from "./cloudSessions";

test("a failed cloud call keeps its certainty across the context bridge", async () => {
  // The bridge clones results but reduces a thrown Error to its message.
  const failure = {
    message: "Hub 无法登记这条消息",
    kind: "response",
    code: -32000,
    delivery: "not_sent",
  } as const;
  const api = cloudEnvironment({
    connect: async () =>
      structuredClone({
        ok: false,
        error: { message: "stopped", kind: "response", reason: "project-stopped" },
      }),
    request: async () => structuredClone({ ok: false, error: failure }),
  } as unknown as CloudEnvironmentBridge);
  await expect(
    api.request({ connectionId: "c", method: "initialize", params: {} }),
  ).rejects.toMatchObject(failure);
  await expect(api.connect({ bindingId: "b" })).rejects.toMatchObject({
    reason: "project-stopped",
  });
});
