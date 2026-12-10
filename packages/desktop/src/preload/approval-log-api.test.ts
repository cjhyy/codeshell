import { afterEach, expect, test } from "bun:test";
import { DesktopHostErrors, type RpcRequest } from "../shared/desktop-host-protocol";
import { createApprovalLogApi } from "./approval-log-api";
import { DesktopHostClient } from "./desktop-host-client";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function nextRequest(port: MessagePort): Promise<RpcRequest> {
  return new Promise((resolve) => {
    port.addEventListener("message", ({ data }: MessageEvent<RpcRequest>) => resolve(data), {
      once: true,
    });
    port.start();
  });
}

async function attach(client: DesktopHostClient, methods: string[]) {
  const { port1, port2 } = new MessageChannel();
  cleanups.push(() => port2.close());
  const hello = nextRequest(port2);
  const attached = client.attach(port1);
  const { id } = await hello;
  port2.postMessage({
    jsonrpc: "2.0",
    id,
    result: {
      protocolVersion: "2.0",
      host: { kind: "electron", version: "0.12.0" },
      methods: ["links/listLocalProviders", ...methods],
    },
  });
  await attached;
  return port2;
}

function client() {
  const host = new DesktopHostClient(1_000);
  cleanups.push(() => host.disconnect("unavailable"));
  return host;
}

test("a page is read from the Host's approval log, with the page's own query", async () => {
  const host = client();
  const port = await attach(host, ["approvals/log"]);
  const api = createApprovalLogApi(host);
  const query = { limit: 50, via: "phone" as const, result: "denied" as const };
  const page = api.list(query);
  const request = await nextRequest(port);
  expect([request.method, request.params]).toEqual(["approvals/log", query]);
  const result = { records: [], unreadable: 2 };
  port.postMessage({ jsonrpc: "2.0", id: request.id, result });
  expect(await page).toEqual(result);
});

test("there is no fallback: without the Host a read rejects as reconnecting", async () => {
  const host = client();
  await attach(host, []);
  await expect(createApprovalLogApi(host).list({})).rejects.toMatchObject({
    code: DesktopHostErrors.reconnecting,
  });
  host.disconnect("reconnecting");
  await expect(createApprovalLogApi(host).list()).rejects.toMatchObject({
    code: DesktopHostErrors.reconnecting,
  });
  await expect(createApprovalLogApi(undefined).list()).rejects.toMatchObject({
    code: DesktopHostErrors.reconnecting,
  });
});

test("the former history goes to the Host as one document-bound write, never replayed", async () => {
  const host = client();
  const port = await attach(host, ["approvals/importLegacy"]);
  const api = createApprovalLogApi(host);
  const entries = [{ decision: "approve", at: 1 }];
  const imported = api.importLegacy(entries);
  const request = await nextRequest(port);
  expect([request.method, request.params]).toEqual(["approvals/importLegacy", { entries }]);
  const result = { imported: 1, duplicates: 0, expired: 0, invalid: 0 };
  port.postMessage({ jsonrpc: "2.0", id: request.id, result });
  expect(await imported).toEqual(result);
  const pending = api.importLegacy(entries);
  await nextRequest(port);
  host.disconnect("reconnecting");
  await expect(pending).rejects.toThrow("Approval history import delivery is unknown");
  await expect(api.importLegacy(entries)).rejects.toThrow(
    "Approval history import was not sent: Host is unavailable.",
  );
});

test("without a Host that offers the import, nothing is sent and the caller hears why", async () => {
  const host = client();
  await attach(host, []);
  await expect(createApprovalLogApi(host).importLegacy([])).rejects.toMatchObject({
    code: DesktopHostErrors.reconnecting,
  });
  await expect(createApprovalLogApi(undefined).importLegacy([])).rejects.toMatchObject({
    code: DesktopHostErrors.reconnecting,
  });
});
