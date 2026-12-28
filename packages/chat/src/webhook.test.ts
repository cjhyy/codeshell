import { invalidCallbackStatus } from "../../../tests/helpers/invalid-callback-target.js";
import { expect, test } from "bun:test";
import { once } from "node:events";
import { WebhookIngressServer } from "./webhook.js";

test("webhook ingress rejects an invalid request target and stays ready", async () => {
  const ingress = new WebhookIngressServer(
    { host: "127.0.0.1", port: 0, maxBodyBytes: 1024 },
    [],
  );
  const controller = new AbortController();
  const serving = ingress.run(controller.signal);
  try {
    const server = ingress["server"]!;
    if (!server.listening) await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a loopback port");
    const origin = "http://127.0.0.1:" + address.port;
    expect(await invalidCallbackStatus(origin)).toBe(400);
    expect(await (await fetch(origin + "/readyz")).json()).toEqual({ status: "ready" });
  } finally {
    controller.abort();
    await serving;
  }
});
