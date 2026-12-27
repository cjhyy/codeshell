import { describe, expect, test } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { delta, done, project, user, type Frame } from "../../../scripts/session-items-fixture";
import { cleanup, exchange, host, turnOf } from "../test-utils/v3Host.fixture";
import { readAutomationRuns } from "./automationHistory";
import { AutomationDetail } from "./AutomationView";

const job = {
  id: "7",
  name: "夜间复查",
  prompt: "same",
  schedule: "1h",
  createdAt: 42,
  resumeSessionId: null,
};
const tagged = (id = "automation:7:abc123") =>
  turnOf([user("same", id), delta("own answer"), done("own answer")], "a");
async function setup(frames: Frame[], page?: number, bound = false) {
  const h = await host({ s: frames, other: [] }, page);
  cleanup.push(() => h.client.dispose());
  await h.client.open("other");
  const row = project(frames).open.session;
  if (!bound) row.source.origin = "automation";
  row.title = job.name;
  const open = h.handlers["session-v2/sessions/open"]!;
  h.handlers["session-v2/sessions/open"] = (p) => ({ ...(open(p) as object), session: row });
  const read = () =>
    readAutomationRuns(
      h.client,
      row,
      { ...job, resumeSessionId: bound ? "s" : null },
      new AbortController().signal,
    );
  return { ...h, read, row };
}

describe("automation execution history", () => {
  test("a live headless run is attributed by the first admitted input, never by the title", async () => {
    const f = await setup([user("same", "automation:7:hash"), delta("draft")]);
    expect(await f.read()).toMatchObject([{ status: "running", sessionId: "s" }]);
    expect(f.client.selectedSessionId).toBe("other");
    expect(f.subscription("s")).toBeUndefined();
  });
  test("same name, prompt, project and timestamp do not claim another job or an untagged row", async () => {
    for (const id of [
      "automation:78:hash",
      "automation:8:hash",
      "automation:7:",
      "manual",
      "automation:7:41:1",
    ]) {
      expect(await (await setup(tagged(id))).read()).toEqual([]);
    }
  });
  test("a later human reply never replaces a paged run's result, and the detail displays it once", async () => {
    const f = await setup([...tagged(), ...exchange("b", "same", "unrelated answer")], 1);
    const sessions = await f.read();
    expect(sessions).toMatchObject([
      { sessionId: "s", turnId: "a", status: "completed", result: "own answer" },
    ]);
    expect(f.count("session-v2/turns/list")).toBeGreaterThan(0);
    const html = renderToStaticMarkup(
      <AutomationDetail {...({ job, projects: [], sessions } as never)} />,
    );
    expect(html.split("own answer")).toHaveLength(2);
    expect(html).not.toContain("unrelated answer");
  });
  test("a run that failed halfway through its reply says why, not half an answer", async () => {
    const half = "The report so far";
    const f = await setup(
      turnOf(
        [
          user("same", "automation:7:abc123"),
          delta(half),
          { type: "error", error: "Connection reset" },
          done(half, { reason: "model_error" }),
        ],
        "a",
      ),
    );
    expect(await f.read()).toMatchObject([{ status: "failed", result: "Connection reset" }]);
  });
  test("a bound ordinary conversation includes only this task's distinct occurrences", async () => {
    const f = await setup(
      [
        ...tagged("automation:7:42:1"),
        ...exchange("other-task", "same", "other"),
        ...turnOf(
          [user("same", "automation:7:42:2"), done("", { reason: "aborted_streaming" })],
          "b",
        ),
      ],
      1,
      true,
    );
    expect((await f.read()).map((r) => r.turnId)).toEqual(["b", "a"]);
  });
  test("an unloaded turn reads its own item pages, ignoring a steer and nested output", async () => {
    const frames = tagged();
    const f = await setup(frames);
    const { open } = project(frames);
    const { items, ...turn } = open.turns[0]!;
    f.handlers["session-v2/sessions/open"] = () => ({
      ...open,
      session: f.row,
      turns: [{ ...turn, itemsView: "notLoaded" }],
    });
    f.handlers["session-v2/items/list"] = ({ cursor }) =>
      cursor ? { data: items!.slice(1) } : { data: items!.slice(0, 1), nextCursor: "next" };
    expect(await f.read()).toMatchObject([{ result: "own answer" }]);
    expect(f.count("session-v2/items/list")).toBe(2);
    expect(
      await (
        await setup([
          user("same", "manual"),
          {
            type: "steer_injected",
            id: "steer",
            clientMessageId: "automation:7:hash",
            text: "same",
          },
          done("no"),
        ])
      ).read(),
    ).toEqual([]);
  });
  test("archive and revocation cannot leak a cached result", async () => {
    const f = await setup(tagged());
    f.row.archivedAt = 1;
    expect(await f.read()).toEqual([]);
    delete f.row.archivedAt;
    f.client.revoke("s");
    await expect(f.read()).rejects.toThrow();
  });
});
