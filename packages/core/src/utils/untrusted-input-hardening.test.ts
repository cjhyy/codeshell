/**
 * Inputs from third parties (skill and plugin files, model replies, catalog
 * fields) must neither stall the process on a crafted string nor write to
 * Object.prototype. Each timing bound is far above the fixed cost (well under
 * a millisecond) and far below what the replaced regex took on the same input
 * (seconds), so it catches a regression without depending on runner speed.
 */
import { describe, expect, test } from "bun:test";
import { parseFrontmatter, quoteProblematicValues } from "./frontmatter.js";
import { extractJSON } from "./json.js";
import { validateSkillMarkdown } from "../skills/management.js";
import { parseAgentDefinition } from "../agent/agent-definition.js";
import { normalizePluginName } from "../plugins/installer/installFromArchive.js";
import { applyParams } from "../model-catalog/params.js";

function elapsed(run: () => unknown): number {
  const started = performance.now();
  run();
  return performance.now() - started;
}

describe("crafted third-party text stays linear", () => {
  test("frontmatter of bare newlines", () => {
    const raw = "---" + "\n".repeat(400_000);
    expect(elapsed(() => parseFrontmatter(raw))).toBeLessThan(1_000);
  });

  test("a frontmatter line of spaces ending in a carriage return", () => {
    const text = "a:" + " ".repeat(200_000) + "\r";
    expect(elapsed(() => quoteProblematicValues(text))).toBeLessThan(1_000);
  });

  test("SKILL.md opening marker followed by bare newlines", () => {
    const content = "---" + "\n".repeat(400_000) + "x";
    expect(
      elapsed(() => {
        try {
          validateSkillMarkdown(content);
        } catch {
          // Rejected as malformed is fine; it must not take long to decide.
        }
      }),
    ).toBeLessThan(1_000);
  });

  test("a header of many keys in a skill or an agent definition", () => {
    const keys = Array.from({ length: 40_000 }, (_, index) => `k${index}: 1`).join("\n");
    const content = `---\nname: demo\ndescription: demo\n${keys}\n---\nBody`;
    expect(elapsed(() => parseFrontmatter(content))).toBeLessThan(1_000);
    expect(
      elapsed(() => expect(() => validateSkillMarkdown(content)).toThrow("64 KiB")),
    ).toBeLessThan(1_000);
    expect(
      elapsed(() => expect(() => parseAgentDefinition(content, "demo.md")).toThrow("demo.md")),
    ).toBeLessThan(1_000);
  });

  test("a plugin name made of separators", () => {
    const raw = "x" + ".".repeat(200_000) + "x";
    expect(elapsed(() => normalizePluginName(raw))).toBeLessThan(1_000);
  });

  test("a model reply of many opening fences and no closing one", () => {
    const text = "```\na".repeat(40_000);
    expect(elapsed(() => extractJSON(text))).toBeLessThan(1_000);
  });

  test("a model reply that opens a fence and then only newlines", () => {
    const text = "```\n" + "\n".repeat(200_000);
    expect(elapsed(() => extractJSON(text))).toBeLessThan(1_000);
  });
});

describe("behaviour the hardening keeps", () => {
  test("frontmatter with CRLF, trailing marker spaces and blank lines after it", () => {
    expect(parseFrontmatter("---  \r\nname: demo\r\n---\n\nBody")).toEqual({
      frontmatter: { name: "demo" },
      body: "Body",
    });
  });

  test("a long header that a skill could really have", () => {
    const description = "word ".repeat(10_000).trim();
    const content = `---\nname: demo\ndescription: ${description}\n---\nBody`;
    expect(parseFrontmatter(content)).toEqual({
      frontmatter: { name: "demo", description },
      body: "Body",
    });
    expect(validateSkillMarkdown(content)).toBe(content);
    expect(parseAgentDefinition(content, "demo.md")).toMatchObject({ description });
  });

  test("a value with a colon is still quoted for YAML", () => {
    expect(quoteProblematicValues("description: a: b")).toBe('description: "a: b"');
  });

  test("SKILL.md frontmatter is still validated", () => {
    expect(() => validateSkillMarkdown("---\nname: demo\n---\nBody")).not.toThrow();
    expect(() => validateSkillMarkdown("---\nname: demo\nBody")).toThrow(/---/);
  });

  test("plugin names still lose edge separators", () => {
    expect(normalizePluginName("..My Plugin--")).toBe("my-plugin");
    expect(() => normalizePluginName("...")).toThrow();
  });

  test("fenced JSON with blank lines around it", () => {
    expect(extractJSON('```json\n\n{"a":1}\n\n```')).toBe('{"a":1}');
  });
});

describe("catalog fields cannot reach Object.prototype", () => {
  test("a dotted wire field through __proto__ is dropped", () => {
    const body = applyParams({ effort: "high" }, [
      { name: "effort", type: "string", wire: { field: "__proto__.polluted" } },
    ] as Parameters<typeof applyParams>[1]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.keys(body)).toEqual([]);
  });

  test("ordinary dotted fields still nest", () => {
    expect(
      applyParams({ budget: 1024 }, [
        { name: "budget", type: "number", wire: { field: "thinking.budget_tokens" } },
      ] as Parameters<typeof applyParams>[1]),
    ).toEqual({ thinking: { budget_tokens: 1024 } });
  });
});
