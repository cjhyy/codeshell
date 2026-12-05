import { describe, it, expect } from "bun:test";
import { buildMigrationSummary } from "./migration-summary.js";

describe("buildMigrationSummary", () => {
  it("joins journal entries oldest-first with title + summary", () => {
    const text = buildMigrationSummary([
      { title: "配环境", summary: "装好了 Bun 和依赖。" },
      { title: "改样式", summary: "把工作台改成了只读预览。" },
    ]);
    expect(text).toContain("【配环境】装好了 Bun 和依赖。");
    expect(text).toContain("【改样式】把工作台改成了只读预览。");
    expect(text.indexOf("配环境")).toBeLessThan(text.indexOf("改样式"));
  });

  it("retains complete recent entries in order, with a reference to the original journal", () => {
    const entries = Array.from({ length: 60 }, (_, i) => ({
      title: String(i),
      summary: "历史".repeat(60),
    }));
    const text = buildMigrationSummary(entries);
    expect(text.length).toBeLessThanOrEqual(4_000);
    expect(text).toContain("日志");
    expect(text).not.toContain("【0】");
    expect(text.indexOf("【58】")).toBeGreaterThan(0);
    expect(text.indexOf("【59】")).toBeGreaterThan(text.indexOf("【58】"));
    expect(entries).toHaveLength(60);
  });

  it("bounds even one oversized Unicode entry without splitting a surrogate pair", () => {
    for (const title of ["大", "大段"]) {
      const text = buildMigrationSummary([{ title, summary: "📓".repeat(3_000) }]);
      expect(text.length).toBeLessThanOrEqual(4_000);
      expect(text.endsWith("📓…")).toBe(true);
      expect(text).toBe(text.toWellFormed());
    }
  });

  it("returns empty string for no entries", () => {
    expect(buildMigrationSummary([])).toBe("");
  });
});
