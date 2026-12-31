import { afterEach, expect, test } from "bun:test";
import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { sessionV3 } from "@cjhyy/code-shell-core/session-v2";
import {
  cleanupHistoryFixtures,
  context,
  done,
  home,
  HOST,
  openPage,
  reader,
  reference,
  say,
  session,
  started,
  user,
} from "./session-history-pages.fixture.js";
import { SESSION_HISTORY_FILE } from "./session-history-store.js";

afterEach(cleanupHistoryFixtures);
const runId = "run",
  sessionId = "stops";
const terminal = (modelStop: string, text?: string) => ({
  ...done(runId, text),
  outcome: { modelStop, didWork: true, backgroundPending: false },
});
for (const modelStop of ["refused", "filtered"]) {
  test(
    modelStop + " commits one terminal fact across changes, summary, reopening and deletion",
    () => {
      const h = home(),
        s = session(h, sessionId);
      s.write([started(runId), user(runId, "hello"), say(runId, "partial")]);
      let r = reader(h);
      const previous = openPage(r.pages, sessionId);
      const end = terminal(modelStop, modelStop === "refused" ? "partial" : "");
      s.write([end, end, terminal("refused", "duplicate")]);
      const folded = reference(h, sessionId).turns[runId];
      expect(folded).toMatchObject({ status: "completed", reason: "completed", modelStop });
      for (const mode of ["incremental", "reopen", "rebuild"]) {
        if (mode !== "incremental") {
          r.index.close();
          if (mode === "rebuild") unlinkSync(join(h.v2, SESSION_HISTORY_FILE));
          r = reader(h);
        }
        const result = r.pages.changes(
          { hostId: HOST, sessionId, incarnation: previous.incarnation, since: previous.watermark },
          context,
        );
        if (result.status !== "ok") throw Error(result.status);
        const page = sessionV3["session-v2/sessions/changes"].result.parse(result.result);
        if (page.reset) throw Error("reset");
        expect(page.turns).toEqual([folded!]);
        for (const itemsView of ["full", "summary", "notLoaded"]) {
          const { turns } = openPage(r.pages, sessionId, { itemsView });
          expect(turns).toHaveLength(1);
          expect(turns[0]).toMatchObject({
            modelStop,
            status: "completed",
            finalAgentItemId: folded?.finalAgentItemId,
          });
          if (itemsView !== "notLoaded")
            expect(
              turns[0]!.items!.filter((i) => i.type === "agentMessage").map((i) => i.text.text),
            ).toEqual(["partial"]);
        }
      }
    },
  );
}
test("child, error, unknown and ordinary completions cannot manufacture a provider stop", () => {
  for (const end of [
    done(runId, "refused"),
    done(runId, ""),
    terminal("unknown"),
    { ...terminal("filtered"), reason: "model_error" },
  ]) {
    const h = home(),
      s = session(h, sessionId);
    s.write([
      started(runId),
      user(runId, "test"),
      { ...terminal("refused"), agentId: "child" },
      end,
    ]);
    const { turns } = openPage(reader(h).pages, sessionId, { itemsView: "full" });
    expect(turns[0]).not.toHaveProperty("modelStop");
    expect(turns[0]?.status).toBe(end.reason === "completed" ? "completed" : "failed");
  }
});

test("a turn's model and sources survive the index, a reopening and a rebuild, and never fills an older turn", () => {
  const h = home(),
    s = session(h, "models");
  s.write([started("old"), user("old", "before"), say("old", "a"), done("old", "a")]);
  const noted = (id: string, extra = {}) => ({ type: "turn_model", id, runId: "new", ...extra });
  const opened = (name: string) => ({
    type: "tool_result",
    runId: "new",
    result: {
      id: "open-" + name,
      toolName: "WebFetch",
      result: name,
      sources: [{ url: `https://${name}.example.com/`, title: name }],
    },
  });
  let r = reader(h);
  openPage(r.pages, "models");
  s.write([
    started("new"),
    user("new", "after"),
    noted("asked", { effort: "high" }),
    noted("answered", { name: "Answered", effort: "high" }),
    opened("one"),
    opened("two"),
    opened("one"),
    say("new", "b"),
    done("new", "b"),
  ]);
  for (const mode of ["incremental", "reopen", "rebuild"]) {
    if (mode !== "incremental") {
      r.index.close();
      if (mode === "rebuild") unlinkSync(join(h.v2, SESSION_HISTORY_FILE));
      r = reader(h);
    }
    const byId = new Map(openPage(r.pages, "models").turns.map((turn) => [turn.turnId, turn]));
    expect(byId.get("new")!.model).toEqual({ id: "answered", name: "Answered", effort: "high" });
    expect(byId.get("new")!.sources).toEqual([
      { url: "https://one.example.com/", title: "one" },
      { url: "https://two.example.com/", title: "two" },
    ]);
    expect(byId.get("old")).not.toHaveProperty("model");
    expect(byId.get("old")).not.toHaveProperty("sources");
  }
});
