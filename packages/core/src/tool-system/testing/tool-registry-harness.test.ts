import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { BUILTIN_TOOLS } from "../builtin/index.js";
import { createToolRegistryHarness } from "./tool-registry-harness.js";

let tempRoot: string | undefined;

afterEach(() => {
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
  tempRoot = undefined;
});

describe("shared ToolRegistry integration harness", () => {
  test("registers every builtin definition with an executor", () => {
    const harness = createToolRegistryHarness();
    const names = BUILTIN_TOOLS.map((tool) => tool.definition.name);

    expect(harness.registry.listTools()).toEqual(names);
    expect(new Set(names).size).toBe(names.length);
    for (const tool of BUILTIN_TOOLS) {
      expect(harness.registry.hasExecutor(tool.definition.name)).toBe(true);
      expect(harness.registry.getTool(tool.definition.name)).toMatchObject({
        name: tool.definition.name,
        source: "builtin",
      });
    }
  });

  test("executes file/search tools through the real registry result protocol", async () => {
    tempRoot = mkdtempSync(join(tmpdir(), "tool-registry-harness-"));
    const harness = createToolRegistryHarness({
      cwd: tempRoot,
      builtinTools: ["Write", "Read", "Edit", "Glob", "Grep", "ToolSearch"],
    });

    const written = await harness.execute("Write", {
      file_path: "src/example.ts",
      content: "export const before = true;\n",
    });
    expect(written.isError).toBe(false);
    expect(readFileSync(join(tempRoot, "src", "example.ts"), "utf8")).toContain("before");

    const edited = await harness.execute("Edit", {
      file_path: "src/example.ts",
      old_string: "before",
      new_string: "after",
    });
    expect(edited.isError).toBe(false);

    const read = await harness.execute("Read", { file_path: "src/example.ts" });
    expect(read.result).toContain("after");
    const glob = await harness.execute("Glob", { pattern: "**/*.ts" });
    expect(glob.result).toContain("src/example.ts");
    const grep = await harness.execute("Grep", { pattern: "after", output_mode: "content" });
    expect(grep.result).toContain("after");
    const search = await harness.execute("ToolSearch", { query: "read file" });
    expect(search.result).toContain("Read");
  });

  test("injects host bridges without bypassing ToolRegistry", async () => {
    tempRoot = mkdtempSync(join(tmpdir(), "tool-registry-host-"));
    const opened: string[] = [];
    const harness = createToolRegistryHarness({
      cwd: tempRoot,
      builtinTools: ["AskUserQuestion", "AskUserQuestionAsync", "Panel", "browser_observe"],
      overrides: {
        askUser: async () => "approved",
        askUserAsync: async () => "Question displayed; the answer will arrive later.",
        panels: {
          list: async () => ({ items: [{ id: "files", title: "Files", source: "builtin" }] }),
          open: async (panelId) => {
            opened.push(panelId);
            return { ok: true, panelId };
          },
          tools: async () => ({ items: [] }),
          invoke: async (panelId, toolName) => ({ ok: true, panelId, toolName, result: null }),
        },
        browser: {
          snapshot: async () => ({
            url: "https://example.test",
            title: "Example",
            elements: [{ ref: "e1", role: "button", name: "Continue" }],
          }),
        } as any,
      },
    });

    expect((await harness.execute("AskUserQuestion", { question: "Continue?" })).result).toBe(
      "approved",
    );
    expect(
      (await harness.execute("AskUserQuestionAsync", { question: "Preferred theme?" })).result,
    ).toBe("Question displayed; the answer will arrive later.");
    expect((await harness.execute("Panel", { action: "list" })).result).toContain("files");
    expect((await harness.execute("Panel", { action: "open", panel_id: "files" })).isError).toBe(
      false,
    );
    expect(opened).toEqual(["files"]);
    expect((await harness.execute("browser_observe", {})).result).toContain("example.test");
  });

  test("threads an abort signal through the registry into the fake context", async () => {
    const controller = new AbortController();
    const harness = createToolRegistryHarness({ builtinTools: [] });
    harness.registry.registerTool(
      {
        name: "AbortProbe",
        description: "wait for abort",
        inputSchema: { type: "object", properties: {} },
        source: "builtin",
        permissionDefault: "allow",
      },
      async (_args, ctx) =>
        await new Promise((_resolve, reject) => {
          ctx?.signal?.addEventListener(
            "abort",
            () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
            { once: true },
          );
        }),
    );

    const pending = harness.registry.executeTool(
      "AbortProbe",
      {},
      {
        ctx: harness.context,
        signal: controller.signal,
      },
    );
    controller.abort();

    await expect(pending).resolves.toMatchObject({
      isError: true,
      error: expect.stringMatching(/Tool aborted: AbortProbe[\s\S]*partially/i),
    });
  });

  test("interruption waits for cooperative cleanup and warns about partial effects", async () => {
    const harness = createToolRegistryHarness({ builtinTools: [] });
    let cleaned = false;
    harness.registry.registerTool(
      {
        name: "CleanupProbe",
        description: "interrupted operation",
        inputSchema: { type: "object", properties: {} },
        source: "builtin",
      },
      async (_args, ctx) => {
        await new Promise<void>((resolve) =>
          ctx!.signal!.addEventListener("abort", () => resolve()),
        );
        await new Promise((resolve) => setTimeout(resolve, 30));
        cleaned = true;
        return "cleanup finished";
      },
    );
    const result = await harness.registry.executeTool(
      "CleanupProbe",
      {},
      { ctx: harness.context, timeoutMs: 10 },
    );
    expect(cleaned).toBe(true);
    expect(result.error).toMatch(/timed out[\s\S]*partially/i);
  });

  test("a tool knows when it times out, except while it waits for its user", async () => {
    const harness = createToolRegistryHarness({ builtinTools: [] });
    const deadlines: Array<number | undefined> = [];
    harness.registry.registerTool(
      {
        name: "DeadlineProbe",
        description: "read the deadline",
        inputSchema: { type: "object", properties: {} },
        source: "builtin",
        permissionDefault: "allow",
      },
      async (_args, ctx) => {
        const read = () => deadlines.push(ctx?.executionDeadline?.());
        read();
        const wait = ctx!.beginUserDecisionWait!();
        read();
        await Bun.sleep(30);
        wait.finish();
        read();
        return "done";
      },
    );
    const execute = (timeoutMs: number) =>
      harness.registry.executeTool("DeadlineProbe", {}, { ctx: harness.context, timeoutMs });

    const started = Date.now();
    await execute(60_000);
    const [before, during, after] = deadlines.splice(0);
    expect(before).toBeWithin(started + 60_000, Date.now() + 60_001);
    expect(during).toBeUndefined();
    expect(after! - before!).toBeGreaterThanOrEqual(25);

    await execute(0);
    expect(deadlines).toEqual([undefined, undefined, undefined]);
  });
});
