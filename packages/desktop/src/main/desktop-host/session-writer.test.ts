import { expect, test } from "bun:test";
import { sessionV3 } from "@cjhyy/code-shell-core/session-v2";
import { SessionWriters } from "@cjhyy/code-shell-host/session-v2";
import { SessionCreation } from "./session-creation.js";
import { historyPorts, hello, result } from "./session-history-ports.fixture.js";

const { fixture, storage, connect } = historyPorts();
const open = "session-v2/sessions/open";
const resolve = "session-v2/sessions/resolveWriter";

test("one occupied Session on both ports, a distinct registered branch and an explicit retry", async () => {
  const f = await fixture(true, undefined, "codex");
  const { sessionId, projectId } = f.scope;
  const createdAt = f.state.startedAt;
  const changes: string[] = [];
  const creation = new SessionCreation((input) =>
    storage().db.request("session-v2/commitCreation", input),
  );
  const writers = new SessionWriters((id) => changes.push(id), creation.writerFork.bind(creation));
  const { desktop, mobile, phone } = f.endpoints(
    f.adapter,
    true,
    true,
    undefined,
    undefined,
    undefined,
    writers,
  );
  const auth = { ...phone(), version: 3 as const, writable: (id: string) => id === sessionId };
  result(await desktop("initialize", hello));
  f.turn("first", "history");
  f.manager.saveStateOrUpdateFields(f.state, { status: "completed" });
  let available = false;
  let attempts = 0;
  const branches: string[] = [];
  const request = { ...f.address, createdAt, action: "retry", operationId: "attempt" };
  writers.report(sessionId, {
    projectId,
    createdAt,
    cwd: f.main,
    retry: async () => {
      attempts++;
      return available;
    },
    fork: async () => (child) => {
      branches.push(child);
    },
  });
  const row = (reply: Parameters<typeof result>[0]) =>
    sessionV3[open].result.parse(result(reply)).session;
  expect(row(await desktop(open, f.address)).link).toBe("occupied");
  expect(row(await mobile(open, f.address, auth)).link).toBe("occupied");
  expect(await mobile(resolve, request, { ...auth, writable: () => false })).toHaveProperty(
    "error",
  );
  expect(result(await desktop(resolve, { ...request, createdAt: createdAt + 1 }))).toMatchObject({
    outcome: { kind: "failed" },
  });
  expect(attempts).toBe(0);
  expect(result(await desktop(resolve, request))).toMatchObject({ outcome: { kind: "occupied" } });
  const fork = { ...request, action: "fork", operationId: "branch" };
  const reply = result(await mobile(resolve, fork, auth));
  expect(reply).toMatchObject({ outcome: { kind: "forked", sessionId: expect.any(String) } });
  expect(result(await mobile(resolve, fork, auth))).toEqual(reply);
  expect(branches).toHaveLength(1);
  const child = branches[0]!;
  expect(child).not.toBe(sessionId);
  expect(f.manager.readSessionState(child)?.forkedFrom?.sessionId).toBe(sessionId);
  expect(await f.adapter.registeredProject(child)).toBe(projectId);
  const branch = row(await desktop(open, { ...f.address, sessionId: child }));
  expect(branch.link).toBeUndefined();
  expect(branch.title).toStartWith("↳ ");
  expect(branch.source.runtime).toBe("codex");
  expect(row(await desktop(open, f.address)).link).toBe("occupied");
  available = true;
  expect(result(await mobile(resolve, request, auth))).toMatchObject({
    outcome: { kind: "available" },
  });
  expect(row(await desktop(open, f.address)).link).toBeUndefined();
  expect(changes).toEqual([sessionId, sessionId]);
  expect(attempts).toBe(2);
});

test("replacing the writer while the provider forks cancels registration", async () => {
  const f = await fixture();
  const { sessionId, projectId } = f.scope;
  const createdAt = f.state.startedAt;
  let registered = false;
  let attempted = false;
  const writers = new SessionWriters(
    () => {},
    async () => {
      registered = true;
      return "unreachable";
    },
  );
  const { desktop } = f.endpoints(f.adapter, true, true, undefined, undefined, undefined, writers);
  result(await desktop("initialize", hello));
  writers.report(sessionId, {
    projectId,
    createdAt,
    cwd: f.main,
    retry: async () => false,
    fork: async () => {
      attempted = true;
      writers.report(sessionId);
      return () => {};
    },
  });
  const request = { ...f.address, createdAt, action: "fork", operationId: "stale" };
  expect(result(await desktop(resolve, request))).toMatchObject({ outcome: { kind: "failed" } });
  expect(attempted).toBe(true);
  expect(registered).toBe(false);
  expect(writers.occupied({ sessionId, projectId, createdAt, cwd: f.main })).toBe(false);
});

test("a phone retry clears live desktop status without a new turn or reopening the parent", async () => {
  const f = await fixture();
  const { sessionId, projectId } = f.scope;
  const createdAt = f.state.startedAt;
  let changed: (id: string) => void = () => {};
  const writers = new SessionWriters(
    (id) => changed(id),
    async () => {
      throw Error("Unexpected fork");
    },
  );
  const { server, mobile, phone, methods } = f.endpoints(
    f.adapter,
    true,
    true,
    undefined,
    undefined,
    undefined,
    writers,
  );
  changed = (id) => methods.liveSource!.invalidate(id);
  const frames: { method: string; params: { status?: { link?: string } } }[] = [];
  const client = connect(server, 11, frames);
  result(await client("initialize", hello));
  f.turn("first", "history");
  f.manager.saveStateOrUpdateFields(f.state, { status: "completed" });
  const { watermark, incarnation } = sessionV3[open].result.parse(
    result(await client(open, f.address)),
  );
  result(
    await client("session-v2/sessions/subscribe", { ...f.address, since: watermark, incarnation }),
  );
  const status = () =>
    frames.filter((frame) => frame.method === "session-v2/session/status").at(-1)?.params.status;
  writers.report(sessionId, {
    projectId,
    cwd: f.main,
    createdAt,
    retry: async () => true,
    fork: async () => {
      throw Error("Unexpected fork");
    },
  });
  for (let i = 0; i < 150 && status()?.link !== "occupied"; i++) await Bun.sleep(20);
  expect(status()?.link).toBe("occupied");
  const auth = { ...phone(), version: 3 as const, writable: (id: string) => id === sessionId };
  expect(
    result(
      await mobile(
        resolve,
        { ...f.address, action: "retry", createdAt, operationId: "phone" },
        auth,
      ),
    ),
  ).toMatchObject({ outcome: { kind: "available" } });
  for (let i = 0; i < 150 && status()?.link; i++) await Bun.sleep(20);
  expect(status()).toBeDefined();
  expect(status()?.link).toBeUndefined();
});
