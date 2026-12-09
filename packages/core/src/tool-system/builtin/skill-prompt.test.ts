import { joinContextListParts } from "../../context/context-ledger.js";
import { describe, expect, test } from "bun:test";
import { estimateStringTokens } from "../../context/token-counter.js";
import type { SkillDefinition } from "../../skills/scanner.js";
import {
  buildSkillListingParts,
  rankSkillsForDiscovery,
  searchSkillMetadata,
  skillListingBudget,
} from "./skill-prompt.js";

function skill(
  name: string,
  description = "",
  source: SkillDefinition["source"] = "plugin",
): SkillDefinition {
  return {
    name,
    description,
    source,
    content: "PRIVATE_BODY",
    filePath: "/private/skill/SKILL.md",
  };
}

describe("bounded skill discovery", () => {
  test("hundreds of long multilingual descriptions stay within the estimated budget", () => {
    const skills = Array.from({ length: 300 }, (_, i) =>
      skill(`plugin:skill-${i}`, `${"文档处理 ".repeat(400)}${"code {function();} ".repeat(400)}`),
    );
    for (const context of [0, 2_000, 12_800, 64_000, 128_000, 1_000_000]) {
      const options = { maxContextTokens: context, task: "处理文档" };
      const listing = listingText(skills, options);
      expect(estimateStringTokens(listing)).toBeLessThanOrEqual(skillListingBudget(options));
      expect(listing).not.toContain("PRIVATE_BODY");
      expect(listing).not.toContain("/private/");
    }
  });

  test("priority is explicit, project, profile or Panel App, recent, task, then defaults", () => {
    const skills = [
      skill("default"),
      skill("query", "处理文档"),
      skill("recent"),
      skill("profile"),
      skill("studio:export", "", "panel-app"),
      skill("project", "", "project"),
      skill("explicit"),
    ];
    const ranked = rankSkillsForDiscovery(skills, {
      preferredSkills: ["explicit"],
      declaredSkills: ["profile"],
      recentSkills: ["recent"],
      task: "需要处理文档",
    });
    expect(ranked.map((s) => s.name)).toEqual([
      "explicit",
      "project",
      "profile",
      "studio:export",
      "recent",
      "query",
      "default",
    ]);
    const listing = listingText(
      [...skills, ...Array.from({ length: 40 }, (_, i) => skill(`other:skill-${i}`))],
      { maxTokens: 85, preferredSkills: ["explicit"] },
    );
    expect(listing).toContain("explicit");
    expect(listing).toContain("omitted");
  });

  test("shares descriptions across large and small catalogs before expanding any skill", () => {
    const detail = " Keep the original file and report the saved artifact.".repeat(8);
    const skills = [
      ...Array.from({ length: 17 }, (_, i) =>
        skill(`documents:format-${i}`, "Format a file." + detail),
      ),
      skill("video:download", "Download a video from its URL." + detail),
      skill("video:setup", "Configure the download directory." + detail),
    ];
    for (const maxTokens of [400, 750]) {
      const options = { task: "帮我下载这个视频", maxTokens };
      const parts = buildSkillListingParts(skills, options)!;
      const rows = parts.items.filter((item) => !item.structural);
      expect(rows.map((row) => row.id)).toEqual(skills.map((s) => s.name).sort());
      expect(rows.find((row) => row.id === "video:download")!.text).toContain("Download a video");
      for (const row of rows) {
        const prefix = `- ${row.id}: `;
        expect(row.text.startsWith(prefix), row.id).toBe(true);
        const preview = row.text.slice(prefix.length);
        expect(preview.length).toBeGreaterThan(0);
        expect(skills.find((s) => s.name === row.id)!.description.startsWith(preview)).toBe(true);
      }
      expect(estimateStringTokens(joinContextListParts(parts))).toBeLessThanOrEqual(maxTokens);
      expect(buildSkillListingParts([...skills].reverse(), options)).toEqual(parts);
      if (maxTokens === 750) {
        const firstPreview = rows[0]!.text.slice(`- ${rows[0]!.id}: `.length);
        expect(firstPreview.length).toBeGreaterThan(80);
      }
    }
  });

  test("interleaves namespaces only among equally ranked skills", () => {
    const skills = [
      skill("alpha:three"),
      skill("alpha:one"),
      skill("alpha:two", "matching term"),
      skill("zeta:two"),
      skill("zeta:one"),
    ];
    const names = rankSkillsForDiscovery(skills, { task: "matching" }).map((s) => s.name);
    expect(names).toEqual(["alpha:two", "alpha:one", "zeta:one", "alpha:three", "zeta:two"]);
  });

  test("returns null when the footer fits but no skill name does", () => {
    expect(buildSkillListingParts([skill("x".repeat(200))], { maxTokens: 55 })).toBeNull();
  });

  test("when only a few previews fit, their namespaces still take turns", () => {
    const skills = ["alpha:one", "alpha:two", "zeta:one"].map((name) =>
      skill(name, "x".repeat(500)),
    );
    const namesOnly = buildSkillListingParts(skills.map((s) => ({ ...s, description: "" })))!;
    const maxTokens = estimateStringTokens(joinContextListParts(namesOnly) + "x".repeat(42));
    const listing = listingText(skills, { maxTokens });
    expect(listing).toContain(`- alpha:one: ${"x".repeat(20)}\n`);
    expect(listing).toContain("- alpha:two:\n");
    expect(listing).toContain(`- zeta:one: ${"x".repeat(20)}\n`);
    expect(estimateStringTokens(listing)).toBeLessThanOrEqual(maxTokens);
  });

  test("names remain discoverable when descriptions must degrade", () => {
    const skills = Array.from({ length: 20 }, (_, i) =>
      skill(`plug:s${i}`, `Very long description ${"x".repeat(4_000)}`),
    );
    const listing = listingText(skills, { maxTokens: 200 });
    for (const s of skills) expect(listing).toContain(`- ${s.name}`);
    expect(listing).not.toContain("20 more skills omitted");
    expect(estimateStringTokens(listing)).toBeLessThanOrEqual(200);
  });

  test("output is deterministic without mutating the scanner's array", () => {
    const skills = [
      skill("z:two", "description"),
      skill("a:one", "description"),
      skill("local", "project", "project"),
    ];
    const original = [...skills];
    expect(listingText(skills)).toBe(listingText([...skills].reverse()));
    expect(skills).toEqual(original);
    expect(listingText([], { maxTokens: 100 })).toBe("");
    expect(listingText(skills, { maxTokens: 1 })).toBe("");
    expect(skillListingBudget({ maxContextTokens: 1_000_000 })).toBe(2_048);
    expect(skillListingBudget({ maxContextTokens: 2_000, maxTokens: 2_048 })).toBe(20);
    expect(skillListingBudget({ maxContextTokens: 64_000, maxTokens: 100 })).toBe(100);
  });

  test("nonempty multilingual and punctuation queries never silently list the entire catalog", () => {
    const skills = [
      skill("cpp", "C++ development"),
      skill("korean", "한국어 문서"),
      skill("oil", "Öl Analyse"),
      skill("emoji", "🪴"),
      skill("unrelated", "Spreadsheet"),
    ];
    for (const [query, expected] of [
      ["C++", "cpp"],
      ["한국어", "korean"],
      ["Öl", "oil"],
      ["🪴", "emoji"],
      ["한", "korean"],
    ]) {
      expect(JSON.parse(searchSkillMetadata(skills, query)).results.map((s) => s.name)).toEqual([
        expected,
      ]);
    }
    expect(JSON.parse(searchSkillMetadata(skills, "🚀")).results).toEqual([]);
    expect(JSON.parse(searchSkillMetadata(skills, "")).total).toBe(5);
  });

  test("metadata search pages exact names, matches Chinese, and never loads bodies", () => {
    const skills = Array.from({ length: 25 }, (_, i) =>
      skill(`docs:skill-${i.toString().padStart(2, "0")}`, `处理文档 ${"x".repeat(10_000)}`),
    );
    const first = JSON.parse(searchSkillMetadata(skills, "中文文档", 0, 10));
    const second = JSON.parse(searchSkillMetadata(skills, "中文文档", first.nextOffset, 10));
    expect(first.total).toBe(25);
    expect(first.results).toHaveLength(10);
    expect(second.results).toHaveLength(10);
    expect(new Set([...first.results, ...second.results].map((s) => s.name)).size).toBe(20);
    const serialized = searchSkillMetadata(skills, "", 20, 10);
    expect(JSON.parse(serialized).nextOffset).toBeNull();
    expect(serialized).not.toContain("PRIVATE_BODY");
    expect(serialized).not.toContain("filePath");
    expect(serialized.length).toBeLessThan(6_300);
    expect(JSON.parse(searchSkillMetadata(skills, "nonexistent")).results).toEqual([]);
  });
});

function listingText(...args: Parameters<typeof buildSkillListingParts>): string {
  const parts = buildSkillListingParts(...args);
  return parts ? joinContextListParts(parts) : "";
}
