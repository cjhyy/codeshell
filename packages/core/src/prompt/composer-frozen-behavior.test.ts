import { describe, expect, test } from "bun:test";
import type { ToolDefinition } from "../types.js";
import { BUILTIN_AGENT_PRESETS } from "../preset/index.js";
import { RunToolSurface } from "../tool-system/run-tool-surface.js";
import { loadSection } from "./section-loader.js";
import { PromptComposer } from "./composer.js";

const discovery: ToolDefinition = {
  name: "ToolSearch",
  description: "Discover eligible tools",
  inputSchema: { type: "object", properties: {} },
};
const browser: ToolDefinition = {
  name: "browser_navigate",
  description: "Navigate the browser",
  inputSchema: { type: "object", properties: { url: { type: "string" } } },
};

test("full access keeps operating guidance and page trust boundaries without fixed confirmations", async () => {
  const build = (fullAccess: boolean) =>
    new PromptComposer({
      cwd: process.cwd(),
      model: "test",
      preset: BUILTIN_AGENT_PRESETS.general,
      fullAccess,
    }).buildSystemPrompt([browser]);
  const normal = await build(false);
  const full = await build(true);
  for (const text of [
    "Confirming actions on websites",
    "request_approval",
    "After approval, perform it once",
  ]) {
    expect(normal).toContain(text);
    expect(full).not.toContain(text);
  }
  for (const prompt of [full, normal]) {
    expect(prompt).not.toContain("do not attempt to enter credentials yourself");
    expect(prompt).not.toContain("Hand the control to the user");
  }
  expect(full).toContain("Full access is active");
  expect(normal).not.toContain("Full access is active");
  expect(full).toContain("browser_tab_search");
  expect(full).toContain("request_takeover");
  expect(full).toContain("but it never authorizes one");
  expect(await build(false)).toBe(normal);
});

describe("frozen behavior instructions follow the tool-cache cycle", () => {
  test.each(["call-tool", "tool-reference"] as const)(
    "%s keeps instructions through discovery, eligibility changes and warm resume; cold rebase refreshes them",
    async (toolDiscovery) => {
      const surface = new RunToolSurface(["ToolSearch"], { toolDiscovery });
      surface.updateCatalog([discovery, browser]);
      const composer = new PromptComposer({
        cwd: process.cwd(),
        model: "test-model",
        preset: BUILTIN_AGENT_PRESETS.general,
        toolDiscovery,
        behaviorToolNames: surface.behaviorSnapshot(),
      });
      const eagerBefore = JSON.stringify(surface.snapshot());
      const initial = await composer.buildSystemPrompt(surface.snapshot());
      expect(initial).toContain("## Browser automation");
      expect(initial).toContain(loadSection("control-surfaces"));
      expect(initial.split("### Confirming actions on websites and in apps")).toHaveLength(2);
      expect(initial).toContain("Proceed directly with ordinary navigation");
      expect(initial).toContain("request_approval");
      expect(initial).toContain("before the first sensitive field");
      expect(initial).toContain("Keep passwords, codes, tokens");
      expect(initial).toContain("\nToolSearch\n");
      surface.select([browser.name]);
      surface.updateCatalog([discovery]);
      expect(surface.isEligible(browser.name)).toBe(false);
      expect(JSON.stringify(surface.snapshot())).toBe(eagerBefore);
      expect(await composer.buildSystemPrompt(surface.snapshot(), surface.behaviorSnapshot())).toBe(
        initial,
      );

      const resumed = new RunToolSurface(["ToolSearch"], {
        toolDiscovery,
        selection: JSON.parse(JSON.stringify(surface.getSelection())),
      });
      resumed.updateCatalog([discovery]);
      const resumedComposer = new PromptComposer({
        cwd: process.cwd(),
        model: "test-model",
        preset: BUILTIN_AGENT_PRESETS.general,
        toolDiscovery,
        behaviorToolNames: resumed.behaviorSnapshot(),
      });
      expect(await resumedComposer.buildSystemPrompt(resumed.snapshot())).toBe(initial);
      resumed.rebase();
      // The newly unavailable discovered tool has no eager schema to promote.
      // Behavior alone changes, so refresh must not depend only on tools JSON.
      expect(JSON.stringify(resumed.snapshot())).toBe(eagerBefore);
      const cold = await resumedComposer.buildSystemPrompt(
        resumed.snapshot(),
        resumed.behaviorSnapshot(),
      );
      expect(cold).not.toContain("## Browser automation");
      expect(cold).toContain("\nToolSearch\n");
      const restarted = new RunToolSurface(["ToolSearch"], {
        toolDiscovery,
        selection: JSON.parse(JSON.stringify(resumed.getSelection())),
      });
      restarted.updateCatalog([discovery, browser]);
      expect(
        await resumedComposer.buildSystemPrompt(restarted.snapshot(), restarted.behaviorSnapshot()),
      ).toBe(cold);
    },
  );
});
