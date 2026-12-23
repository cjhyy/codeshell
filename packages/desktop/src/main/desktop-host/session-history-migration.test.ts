import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { sessionV3 } from "@cjhyy/code-shell-core/session-v2";
import { failure, hello, historyPorts, result } from "./session-history-ports.fixture.js";

const { fixture } = historyPorts();
const list = "session-v2/sessions/list";
const open = "session-v2/sessions/open";
const items = "session-v2/items/list";
const turns = "session-v2/turns/list";

test("workbench discovery rejects disk scan options and unsafe identifiers before reading storage", async () => {
  const f = await fixture();
  const { desktop } = f.endpoints(f.adapter, true, true);
  const query = { hostId: f.scope.hostId, projectId: f.scope.projectId };
  result(await desktop("initialize", hello));
  for (const extra of [
    { includeSubagents: true },
    { parentSessionId: "parent" },
    { sessionId: "s" },
    { limit: 65 },
    { limit: 1.5 },
    { cursor: 123 },
    { cursor: "a".repeat(1025) },
  ])
    failure(await desktop(list, { ...query, ...extra }), -32602);
  for (const sessionId of ["../parent", "", ".", "parent/child", "a".repeat(129)])
    failure(await desktop(open, { ...f.address, sessionId }), -32602);
  expect(f.commands).toHaveLength(0);
  const page = sessionV3[list].result.parse(result(await desktop(list, { ...query, limit: 1 })));
  expect(page.sessions.map((row) => row.sessionId)).toEqual([f.address.sessionId]);
});

test("cold history pages retain user identity, do not advance the live watermark, and reach the first turn", async () => {
  const f = await fixture();
  for (const id of ["one", "two", "three"]) f.turn(id, "answer " + id);
  const { desktop } = f.endpoints(f.adapter, true, true);
  result(await desktop("initialize", hello));
  const current = sessionV3[open].result.parse(
    result(
      await desktop(open, {
        ...f.address,
        initialTurnsPage: { itemsView: "full", limit: 1 },
      }),
    ),
  );
  expect(current.turns.map((t) => t.turnId)).toEqual(["three"]);
  let cursor = current.backwardsCursor;
  const seen = [];
  while (cursor && seen.length < 3) {
    const page = sessionV3[turns].result.parse(
      result(
        await desktop(turns, {
          ...f.address,
          cursor,
          limit: 1,
          itemsView: "full",
        }),
      ),
    );
    seen.push(...page.data.map((t) => t.turnId));
    cursor = page.nextCursor;
  }
  expect(seen).toEqual(["two", "one"]);
  const first = sessionV3[items].result.parse(
    result(
      await desktop(items, {
        ...f.address,
        turnId: "one",
      }),
    ),
  );
  expect(first.data).toMatchObject([
    { type: "userMessage", clientMessageId: "ask-one", text: { text: "问题" } },
    { type: "agentMessage", text: { text: "answer one" } },
  ]);
  f.turn("four", "new answer");
  const changes = "session-v2/sessions/changes";
  const delta = sessionV3[changes].result.parse(
    result(
      await desktop(changes, {
        ...f.address,
        incarnation: current.incarnation,
        since: current.watermark,
      }),
    ),
  );
  expect(delta).toMatchObject({ reset: false, turns: [{ turnId: "four" }] });
});

test("file previews require the linked message, active project and current workspace", async () => {
  const f = await fixture();
  f.turn("links", "[notes](notes.md)");
  writeFileSync(join(f.main, "notes.md"), "visible");
  writeFileSync(join(f.main, "private.md"), "private");
  const phone = { ...f.phone(), version: 3 as const };
  const preview = (patch: object = {}) =>
    f.mobile(
      "session-v2/sessions/readWorkspaceFile",
      {
        ...f.scope,
        sessionId: f.address.sessionId,
        workspace: f.main,
        turnId: "links",
        itemId: "links:agentMessage:0",
        target: "notes.md",
        ...patch,
      },
      phone,
    );
  expect(await preview()).toEqual({ result: { status: "ok", text: "visible" } });
  for (const patch of [
    { itemId: "other" },
    { turnId: "other" },
    { target: "private.md" },
    { target: "../notes.md" },
  ])
    expect(await preview(patch)).toEqual({ result: { status: "denied" } });
  for (const patch of [{ workspace: f.base }, { projectId: "other" }])
    expect(await preview(patch)).toHaveProperty("error");
  f.switchWorkspace();
  // The code by which the phone tells ended access from a passing failure.
  expect(await preview()).toMatchObject({ error: { code: -32010 } });
});
