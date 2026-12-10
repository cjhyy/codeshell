import { describe, it, expect } from "bun:test";
import { PromptComposer } from "./composer.js";
import type { ToolDefinition } from "../types.js";
import { BUILTIN_AGENT_PRESETS } from "../preset/index.js";

/**
 * Full descriptions and schemas belong in the provider's native tools field.
 * The system prompt retains names so discovery does not depend on duplicating
 * long tool manuals. Visibility must stay aligned with tool-gated instructions.
 */
const tools: ToolDefinition[] = [
  {
    name: "Read",
    description: "Read a file from disk\nA long tool manual belongs only in native tools.",
    inputSchema: {
      type: "object",
      properties: { file_path: { type: "string", description: "absolute path" } },
      required: ["file_path"],
    },
  },
];

describe("PromptComposer tool listing", () => {
  it("keeps tool names without duplicating descriptions or schemas", async () => {
    const composer = new PromptComposer({ cwd: process.cwd(), model: "test-model" });
    const originalDefinitions = structuredClone(tools);
    const prompt = await composer.buildSystemPrompt(tools);

    expect(prompt).toContain(
      "# Available Tools\n\nDescriptions and input schemas for active tools are provided in the tools field.\nRead",
    );
    expect(prompt).not.toContain(tools[0]!.description);
    expect(prompt).not.toContain("Read a file from disk");
    expect(prompt).not.toContain("Parameters:");
    expect(prompt).not.toContain("file_path");
    // The provider still receives the original, complete definitions.
    expect(tools).toEqual(originalDefinitions);
  });

  it("retains frozen names and explains appended schema selection without serializing schemas", async () => {
    const composer = new PromptComposer({ cwd: process.cwd(), model: "test-model" });
    const prompt = await composer.buildSystemPrompt([
      ...tools,
      { name: "ToolSearch", description: "Discover", inputSchema: {} },
    ]);
    expect(prompt).toContain("\nRead, ToolSearch");
    expect(prompt).toContain('"select:ToolName"');
    expect(prompt).toContain("returns its full schema");
    expect(prompt).toContain("use CallTool with the exact name and an args object");
    expect(prompt).toContain("Selection does not grant permission.");
    expect(prompt).not.toContain("file_path");
  });

  it("keeps the complete legacy tool section unchanged for explicit CallTool mode", async () => {
    const options = { cwd: process.cwd(), model: "test-model" };
    const definitions = [
      ...tools,
      { name: "ToolSearch", description: "Discover", inputSchema: {} },
    ];
    const legacy = await new PromptComposer(options).buildSystemPrompt(definitions);
    const explicit = await new PromptComposer({
      ...options,
      toolDiscovery: "call-tool",
    }).buildSystemPrompt(definitions);
    expect(explicit).toBe(legacy);
    expect(explicit).toContain(
      '# Available Tools\n\nDescriptions and input schemas for active tools are provided in the tools field. Use ToolSearch for other available tools: keyword searches return compact metadata; "select:ToolName" returns its full schema. Then use CallTool with the exact name and an args object matching that schema. Selection does not grant permission.\nRead, ToolSearch',
    );
  });

  it("guides native references to exact names and schema text to CallTool", async () => {
    const composer = new PromptComposer({
      cwd: process.cwd(),
      model: "test-model",
      toolDiscovery: "tool-reference",
    });
    const definitions = [
      ...tools,
      { name: "ToolSearch", description: "Discover", inputSchema: {} },
      { name: "CallTool", description: "Call", inputSchema: {} },
    ];
    const prompt = await composer.buildSystemPrompt(definitions);
    expect(prompt).toContain("Call tools loaded through native references by their exact names.");
    expect(prompt).toContain(
      "For schemas shown as text, including late or changed tools, use CallTool",
    );
    expect(prompt).toContain("Selection does not grant permission.");
    expect(prompt).toContain("\nRead, ToolSearch, CallTool");
    expect(prompt).not.toContain("Then use CallTool");
    expect(prompt).not.toContain("file_path");
    expect(await composer.buildSystemPrompt(definitions)).toBe(prompt);
    const withoutDiscovery = await composer.buildSystemPrompt(tools);
    expect(withoutDiscovery).not.toContain("native references");
    expect(withoutDiscovery).not.toContain("CallTool");
  });

  it("updates the name index and browser instructions when visible tools change", async () => {
    const composer = new PromptComposer({
      cwd: process.cwd(),
      model: "test-model",
      preset: BUILTIN_AGENT_PRESETS.general,
    });
    const browserTool: ToolDefinition = {
      name: "browser_navigate",
      description: "Open the browser target",
      inputSchema: { type: "object", properties: {} },
    };

    const enabled = await composer.buildSystemPrompt([...tools, browserTool]);
    expect(enabled).toContain("\nRead, browser_navigate");
    expect(enabled).toContain("## Browser automation");

    const disabled = await composer.buildSystemPrompt(tools);
    expect(disabled).not.toContain("browser_navigate");
    expect(disabled).not.toContain("## Browser automation");
    expect(disabled).toContain("Working style");
    // Computer control and the confirmation rules outlive the built-in browser.
    expect(disabled).toContain("### Confirming actions on websites and in apps");
    expect(disabled).toContain("Settings → Computer use");

    const enabledAgain = await composer.buildSystemPrompt([browserTool]);
    expect(enabledAgain).toContain("tools field.\nbrowser_navigate");
    expect(enabledAgain).not.toContain("tools field.\nRead");
    expect(enabledAgain).toContain("## Browser automation");
  });

  it.each(["call-tool", "tool-reference"] as const)(
    "%s discovery retains deferred-tool instructions without adding eager declarations",
    async (toolDiscovery) => {
      const composer = new PromptComposer({
        cwd: process.cwd(),
        model: "test-model",
        preset: BUILTIN_AGENT_PRESETS.general,
        toolDiscovery,
        behaviorToolNames: ["Read", "ToolSearch", "browser_navigate"],
      });
      const eager = [...tools, { name: "ToolSearch", description: "Discover", inputSchema: {} }];
      const prompt = await composer.buildSystemPrompt(eager);
      expect(prompt).toContain("## Browser automation");
      expect(prompt).toContain("\nRead, ToolSearch\n");
      expect(prompt).not.toContain("\nRead, ToolSearch, browser_navigate");
      expect(prompt).not.toContain("file_path");
      expect(eager.map((tool) => tool.name)).toEqual(["Read", "ToolSearch"]);
    },
  );

  it("owns its behavior snapshot and accepts an explicit empty snapshot at a cold boundary", async () => {
    const behaviorToolNames = ["Read", "browser_navigate"];
    const composer = new PromptComposer({
      cwd: process.cwd(),
      model: "test-model",
      preset: BUILTIN_AGENT_PRESETS.general,
      behaviorToolNames,
    });
    const warm = await composer.buildSystemPrompt(tools);
    expect(warm).toContain("## Browser automation");
    behaviorToolNames.pop();
    expect(await composer.buildSystemPrompt(tools)).toBe(warm);
    const cold = await composer.buildSystemPrompt(tools, []);
    expect(cold).not.toContain("## Browser automation");
    expect(cold).toContain("\nRead\n");
    expect(await composer.buildSystemPrompt(tools, ["browser_navigate"])).toBe(warm);
  });

  it("omits the name index when no tools are visible", async () => {
    const composer = new PromptComposer({
      cwd: process.cwd(),
      model: "test-model",
      preset: BUILTIN_AGENT_PRESETS.general,
    });
    await composer.buildSystemPrompt(tools);
    const prompt = await composer.buildSystemPrompt([]);

    expect(prompt).not.toContain("# Available Tools");
    expect(prompt).not.toContain("## Browser automation");
  });
});
