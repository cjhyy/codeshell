/**
 * Inputs from third parties (skill and plugin files, model replies, tool
 * output, catalog fields) must neither stall the process on a crafted string
 * nor write to Object.prototype. Each timing bound is far above the fixed cost
 * (well under a millisecond) and far below what the replaced regex took on the
 * same input (seconds), so it catches a regression without depending on runner
 * speed.
 */
import { describe, expect, test } from "bun:test";
import { parseFrontmatter, quoteProblematicValues } from "./frontmatter.js";
import { extractJSON, extractJSONArray } from "./json.js";
import { scrubSecrets } from "./secret-scrubber.js";
import { validateSkillMarkdown } from "../skills/management.js";
import { parseAgentDefinition } from "../agent/agent-definition.js";
import { parseTaskWithImages } from "../engine/parse-task.js";
import { sanitizeTaskString } from "../logging/sanitize-messages.js";
import { sanitizeTraceValue } from "../model-traces/sanitize.js";
import { ArtifactTracker } from "../run/ArtifactTracker.js";
import type { RunStore } from "../run/RunStore.js";
import { parseExtractionResponse } from "../services/extract-memories.js";
import {
  formatAttachmentReferences,
  splitAttachmentReferences,
} from "../session/attachment-references.js";
import { normalizePluginName } from "../plugins/installer/installFromArchive.js";
import { applyParams } from "../model-catalog/params.js";

function elapsed(run: () => unknown): number {
  const started = performance.now();
  run();
  return performance.now() - started;
}

/** What a run records for one successful shell command. */
async function artifactsOf(command: string): Promise<string[]> {
  const tracker = new ArtifactTracker({
    runId: "run",
    store: { appendArtifactRef: async () => {} } as unknown as RunStore,
  });
  const toolCall = { id: "call", toolName: "Bash", args: { command } };
  await tracker.onStreamEvent({ type: "tool_use_start", toolCall });
  await tracker.onStreamEvent({
    type: "tool_result",
    result: { id: "call", toolName: "Bash", result: "" },
  });
  return tracker.getRecordedPaths();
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
    expect(elapsed(() => extractJSONArray(text))).toBeLessThan(1_000);
  });

  test("a model reply of opening brackets", () => {
    const text = "[".repeat(200_000);
    expect(elapsed(() => parseExtractionResponse(text))).toBeLessThan(1_000);
  });

  test("a table of padded options, with a secret after it", () => {
    // Bun gives a regex up after some 245,000 rounds and leaves the text as it was.
    const row = `| --token${" ".repeat(60)}| what it is for |\n`;
    expect(scrubSecrets(`${row}deploy --token fake-token-value`)).toBe(
      `${row}deploy --token [REDACTED]`,
    );
  });

  test("a long dotted name", () => {
    expect(elapsed(() => scrubSecrets("a.b-".repeat(50_000)))).toBeLessThan(1_000);
  });

  test("many secrets on one line", () => {
    const text = `{${"token:x,".repeat(150_000)}}`;
    expect(elapsed(() => scrubSecrets(text))).toBeLessThan(1_000);
  });

  test("the end of a cut JSON text that holds JSON", () => {
    const entry = '{\\"id\\":1,\\"name\\":\\"an item\\"},';
    const text = entry.repeat(25_000);
    expect(elapsed(() => sanitizeTraceValue({ content: text }))).toBeLessThan(1_000);
  });

  test("image tags that never end", () => {
    const tag = "<codeshell-image";
    expect(elapsed(() => sanitizeTaskString(tag.repeat(40_000)))).toBeLessThan(1_000);
    const image = `${tag} ${"a".repeat(200_000)}>data:image/png;base64,AAAA</codeshell-image>`;
    expect(elapsed(() => parseTaskWithImages(image))).toBeLessThan(1_000);
  });

  test("a turn with a long gap in it and an attachment after it", () => {
    const text = `a${"\n".repeat(200_000)}b`;
    const turn = formatAttachmentReferences(`${text}\n\n`, [{ kind: "file", path: "/a.txt" }]);
    let split = "";
    expect(elapsed(() => (split = splitAttachmentReferences(turn).text))).toBeLessThan(1_000);
    expect(split === text).toBe(true);
  });

  test("shell commands that print a page or copy across a wide gap", async () => {
    const page = "<b>x</b>".repeat(25_000);
    const gap = " ".repeat(200_000);
    for (const [command, files] of [
      [`echo '${page}' > page.html`, ["page.html"]],
      [`cat <<'EOF' | wc\n${page} end\nEOF`, []],
      [`cp a${gap}b`, ["b"]],
      [`cp a${gap}b\nls -l`, []],
    ] as const) {
      const started = performance.now();
      expect(await artifactsOf(command)).toEqual([...files]);
      expect(performance.now() - started).toBeLessThan(1_000);
    }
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
