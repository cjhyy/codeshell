import { expect, test } from "bun:test";
import { readBrowserTakeover, validBrowserTakeover } from "./browser-takeover.js";
import { reduceStream, initialChatState } from "./streamReducer.js";
import { projectProcessActivity } from "../../app/processActivityProjection.js";

test.each(["browser_act", "browser_observe"])(
  "a mobile %s handoff stays visible and replays only its own terminal job",
  (toolName) => {
    const id = "2f97e380-2cfb-48ca-bb6c-5726737b7e74";
    const receipt = {
      id,
      title: "Sign in",
      url: "https://example.test/",
      reason: "login",
      state: "waiting",
    };
    const text = "Browser handoff: " + JSON.stringify(receipt);
    expect(readBrowserTakeover(text)).toEqual(receipt);
    expect(validBrowserTakeover({ ...receipt, preview: "sensitive" })).toBe(false);
    let s = initialChatState();
    s = reduceStream(s, {
      type: "tool_use_start",
      toolCall: { id: "handoff-tool", toolName, args: { action: "request_takeover" } },
    });
    s = reduceStream(s, { type: "tool_result", result: { id: "handoff-tool", result: text } });
    expect(s.items[0]).toMatchObject({ kind: "tool", browserTakeover: receipt });
    expect(projectProcessActivity(s.items)[0].kind).toBe("browser-activity");
    s = reduceStream(s, {
      type: "background_agent_completed",
      agentId: "browser-handoff-other",
      status: "completed",
    });
    expect(s.items[0]).toMatchObject({ browserTakeover: { state: "waiting" } });
    s = reduceStream(s, {
      type: "background_agent_completed",
      agentId: "browser-handoff-" + id,
      status: "completed",
    });
    expect(s.items[0]).toMatchObject({ browserTakeover: { state: "returned" } });
  },
);
