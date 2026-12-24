import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as desktopLogger from "../desktop-logger.js";
import { HostRevokedError } from "./authority.js";
import { failedCommand, logRevocation, resetRevocationLog } from "./revocation-log.js";
import { DesktopHostServer, type DesktopHostMethod } from "./server.js";

// Synthetic placeholder data only.
class TestPort extends EventEmitter {
  messages: { id?: unknown; error?: { code: number; data?: unknown } }[] = [];
  start() {}
  close() {
    this.emit("close");
  }
  postMessage(message: (typeof this.messages)[number]) {
    this.messages.push(message);
  }
  request(id: number, method: string, params?: Record<string, unknown>) {
    this.emit("message", {
      data: { jsonrpc: "2.0", id, method, ...(params && { params }) },
      ports: [],
    });
  }
  error(id: number) {
    return this.messages.find((message) => message.id === id)?.error;
  }
}

let log: ReturnType<typeof spyOn<typeof desktopLogger, "dlog">>;
beforeEach(() => {
  resetRevocationLog();
  log = spyOn(desktopLogger, "dlog").mockImplementation(() => {});
});
afterEach(() => log.mockRestore());
const logged = () =>
  log.mock.calls
    .filter(([, event]) => event === "desktop_host.revoked")
    .map(([, , data]) => data as Record<string, unknown>);

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const identity = (webContentsId: number, frameGeneration = 1) => ({
  webContentsId,
  frameGeneration,
  frameToken: `f${webContentsId}-${frameGeneration}`,
  windowKind: "workbench" as const,
});

function host() {
  const waiting: DesktopHostMethod = {
    sessionId: (params) => String(params?.sessionId),
    run: () => new Promise(() => {}),
  };
  const server = new DesktopHostServer(
    "test",
    new Map([
      ["session/use", waiting],
      ["tasks/list", { run: () => new Promise(() => {}) }],
    ]),
  );
  const bind = (id: number, generation = 1) => {
    const port = new TestPort();
    server.bind(identity(id, generation), port);
    port.request(0, "initialize", { protocolVersions: ["2.0"] });
    return port;
  };
  return { server, bind };
}

test("each cause of a refused or withdrawn port request is answered and logged by name", async () => {
  const { server, bind } = host();
  const port = bind(1);
  const secret = { sessionId: "s", text: "private words" };

  port.request(1, "session/use", secret);
  server.setOwner("s", 2);
  port.request(2, "session/use", secret);
  server.setOwner("s", 1);
  port.request(3, "session/use", secret);
  server.setOwner("s", null, true);
  server.setOwner("s", 1);
  port.request(4, "session/use", secret);
  server.setDeleting("s", true);
  port.request(5, "session/use", secret);
  server.setDeleting("s", false);
  port.request(6, "session/use", secret);
  server.setOwner("s", 2);
  await tick();
  const reasons = [
    "session_unowned",
    "other_owner",
    "external_released",
    "session_deleting",
    "session_deleting",
    "session_changed",
  ];
  expect(reasons.map((_, i) => port.error(i + 1))).toEqual(
    reasons.map((reason) => expect.objectContaining({ code: -32010, data: { reason } })),
  );
  expect(logged().map(({ reason }) => reason)).toEqual(expect.arrayContaining(reasons));
  expect(logged()[0]).toEqual({
    code: -32010,
    source: "port_refused",
    method: "session/use",
    reason: "session_unowned",
    requestId: 1,
    sessionId: "s",
    webContentsId: 1,
    frameGeneration: 1,
  });
  expect(JSON.stringify(logged())).not.toContain("private words");
});

test("a retired document reports how it ended, once per pending method", async () => {
  const { server, bind } = host();
  const replaced = bind(1);
  replaced.request(1, "tasks/list");
  bind(1, 2);
  const withdrawn = bind(2);
  withdrawn.request(1, "tasks/list");
  server.revoke(identity(2));
  const closed = bind(3);
  closed.request(1, "tasks/list");
  closed.emit("close");
  const reused = bind(4);
  reused.request(1, "tasks/list");
  reused.request(1, "tasks/list");
  await tick();
  expect(
    logged().map(({ source, reason, webContentsId }) => [source, reason, webContentsId]),
  ).toEqual([
    ["port_detached", "document_replaced", 1],
    ["port_detached", "document_revoked", 2],
    ["port_detached", "port_closed", 3],
    ["port_detached", "protocol_violation", 4],
  ]);
  expect(replaced.error(1)?.data).toEqual({ reason: "document_replaced" });
});

test("an identical refusal is written once per interval with the number left out", () => {
  const record = {
    source: "phone_queue",
    method: "session-v2/sessions/queue",
    reason: "access_denied",
    sessionId: "s",
  } as const;
  for (let i = 0; i < 50; i++) logRevocation({ ...record, requestId: i }, 1_000 + i);
  logRevocation({ ...record, sessionId: "../other" }, 1_100);
  logRevocation({ ...record, requestId: 50 }, 7_000);
  expect(logged()).toHaveLength(3);
  expect(logged()[1]).not.toHaveProperty("sessionId");
  expect(logged()[2]).toMatchObject({ requestId: 50, suppressed: 49 });
});

test("the legacy command reply separates a withdrawal from any other failure", () => {
  const record = { source: "legacy_host", method: "agent/run", requestId: 1 } as const;
  expect(failedCommand(new HostRevokedError("other_owner"), record)).toMatchObject({
    code: -32010,
    data: { reason: "other_owner" },
  });
  expect(failedCommand(new Error("Agent admission timed out"), record)).toEqual({
    code: -32010,
    message: "Agent admission timed out",
    data: { reason: "command_failed" },
  });
  expect(logged().map(({ reason }) => reason)).toEqual(["other_owner", "command_failed"]);
});
