import { afterEach, expect, test } from "bun:test";
import { readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { sessionV3 } from "@cjhyy/code-shell-core/session-v2";
import {
  cleanupHistoryFixtures,
  context,
  everyItem,
  home,
  HOST,
  openPage,
  reader,
  session,
  started,
  user,
} from "./session-history-pages.fixture.js";
import { readSessionHistoryItems } from "./session-history-read.js";
import { SESSION_HISTORY_FILE } from "./session-history-store.js";

afterEach(cleanupHistoryFixtures);
const sessionId = "browser",
  runId = "first",
  toolName = "browser_observe";
const address = { sessionId, hostId: HOST };
const data =
  "iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAYAAAC09K7GAAAAHUlEQVR4AWTIsQkAAADCsOL/P+sqWugSGdyL6SAAAAD//7Xpw9QAAAAGSURBVAMAU7oH/8VQya4AAAAASUVORK5CYII=";
const privateText = "restricted-content";
function events(id: string, flags: object = {}, uiVisibility = "milestones") {
  const browser = {
    operation: "snapshot",
    milestone: true,
    takeover: { id, reason: "login", state: "waiting" },
  };
  return [
    {
      type: "tool_use_start",
      runId,
      toolCall: {
        id,
        toolName,
        args: {},
        browser: { operation: "snapshot", milestone: false },
        uiVisibility,
      },
    },
    {
      type: "tool_result",
      runId,
      result: {
        id,
        toolName,
        browser,
        uiVisibility,
        result: privateText,
        contentBlocks: [
          { type: "image", source: { type: "base64", data, media_type: "image/png" } },
        ],
        ...flags,
      },
    },
  ];
}
test("one version of a browser receipt across open, detail, list, changes, later wake, and index rebuild", () => {
  const h = home(),
    s = session(h, sessionId);
  let r = reader(h);
  s.write([
    started(runId),
    user(runId, "sample"),
    ...events("held", { withheld: true }),
    ...events("secret", { sensitive: true }),
    ...events("hidden", {}, "hidden"),
  ]);
  const before = openPage(r.pages, sessionId, { itemsView: "full" });
  for (const raw of [readFileSync(s.journal, "utf8"), JSON.stringify(before)]) {
    expect(raw).not.toContain(data);
    expect(raw).not.toContain(privateText);
    expect(raw).not.toContain("takeover");
  }
  const detail = (id: string) =>
    readSessionHistoryItems(r.index, h.root, { ...address, turnId: runId, itemIds: [id] }, context);
  for (const id of ["held", "secret", "hidden"]) {
    const answer = detail(id);
    if (answer.status !== "ok") throw Error(answer.status);
    if (id === "hidden") expect(answer.result.missing).toEqual([id]);
    else expect(answer.result.data[0]).toMatchObject({ withheld: true });
    expect(JSON.stringify(answer)).not.toContain("takeover");
  }
  s.write(events("live", { result: "ok", contentBlocks: undefined }));
  function verify(since: number, state: string) {
    const page = openPage(r.pages, sessionId, { itemsView: "full" });
    const item = everyItem(r.pages, { sessionId, turnId: runId }).find((i) => i.itemId === "live");
    expect(item).toMatchObject({
      uiVisibility: "milestones",
      browser: { takeover: { id: "live", state } },
    });
    expect(page.turns.flatMap((t) => t.items ?? []).find((i) => i.itemId === "live")).toEqual(item);
    expect(detail("live")).toMatchObject({ status: "ok", result: { data: [item] } });
    const changes = r.pages.changes({ ...address, since, incarnation: page.incarnation }, context);
    if (changes.status !== "ok") throw Error(changes.status);
    expect(sessionV3["session-v2/sessions/changes"].result.parse(changes.result)).toMatchObject({
      items: [item],
    });
    return page;
  }
  const live = verify(before.watermark, "waiting");
  s.write([
    {
      type: "background_agent_completed",
      runId,
      agentId: "browser-handoff-live",
      browserWork: { kind: "handoff", id: "live" },
      description: privateText,
      finalText: privateText,
      status: "cancelled",
      enqueuedAt: 5,
    },
  ]);
  const settled = verify(live.watermark, "cancelled");
  expect(readFileSync(s.journal, "utf8")).not.toContain(privateText);
  r.index.close();
  unlinkSync(join(h.v2, SESSION_HISTORY_FILE));
  r = reader(h);
  expect(verify(live.watermark, "cancelled")).toEqual(settled);
});
