import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { scanInstructions, combineInstructions } from "./instruction-scanner.js";

// TODO §8.2 — AGENTS.md hierarchy: deep-dir instructions layer over shallow
// (root→cwd ordering so nearest wins), AGENTS.local.md is an un-versioned
// local override, and entries carry scope/depth for ordered injection.

const dirs: string[] = [];
function tmpProject(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "cs-instr-")));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("scanInstructions hierarchy (AGENTS.md)", () => {
  let home: string;
  let prevHome: string | undefined;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "cs-instr-home-"));
    dirs.push(home);
    prevHome = process.env.HOME;
    process.env.HOME = home; // isolate user-level instructions
  });
  afterEach(() => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
  });

  test("user rules follow dotfile links while project instructions stay inside approved roots", () => {
    const root = tmpProject();
    const outside = tmpProject();
    const config = tmpProject();
    symlinkSync(config, join(home, ".claude"), "dir");
    writeFileSync(join(config, "CLAUDE.md"), "USER");
    writeFileSync(join(outside, "private.md"), "PRIVATE");
    symlinkSync(join(outside, "private.md"), join(root, "CODESHELL.md"));
    symlinkSync(join(outside, "private.md"), join(config, "AGENTS.md"));
    mkdirSync(join(root, ".claude"));
    symlinkSync(outside, join(root, ".claude", "rules"), "dir");
    writeFileSync(join(root, "AGENTS.md"), "PROJECT");
    symlinkSync("AGENTS.md", join(root, "CLAUDE.md"));
    const rules = tmpProject();
    writeFileSync(join(rules, "guide.md"), "USER RULE");
    symlinkSync(rules, join(config, "rules"), "dir");
    const skipped: string[] = [];
    const entries = scanInstructions(root, { onOutsideRoot: (path) => skipped.push(path) });
    expect(
      entries
        .filter((entry) => entry.source === "user")
        .map((entry) => entry.content)
        .sort(),
    ).toEqual(["PRIVATE", "USER", "USER RULE"]);
    expect(
      entries.filter((entry) => entry.source !== "user").map((entry) => entry.content),
    ).toEqual(["PROJECT", "PROJECT"]);
    expect(skipped).toContain(join(root, "CODESHELL.md"));
    expect(skipped).toContain(join(root, ".claude", "rules"));
    expect(skipped).not.toContain(join(home, ".claude", "AGENTS.md"));
    expect(skipped.join(" ")).not.toContain(outside);
  });

  test("a linked checkout may use a host-provided main root, never an unrelated sibling", () => {
    const root = tmpProject();
    const checkout = tmpProject();
    writeFileSync(join(root, "rules.md"), "MAIN");
    symlinkSync(join(root, "rules.md"), join(checkout, "AGENTS.md"));
    expect(scanInstructions(checkout)).toHaveLength(0);
    expect(scanInstructions(checkout, { mainRoot: root }).map((e) => e.content)).toEqual(["MAIN"]);
    expect(scanInstructions(checkout, { mainRoot: tmpProject() })).toHaveLength(0);
  });

  test("deeper directory instructions come AFTER shallow ones (nearest wins on conflict)", () => {
    const root = tmpProject();
    const sub = join(root, "packages", "app");
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(root, "AGENTS.md"), "ROOT RULE");
    writeFileSync(join(sub, "AGENTS.md"), "SUB RULE");

    const entries = scanInstructions(sub, {
      compatFileNames: ["AGENTS.md"],
      boundaryFinder: () => root,
    });
    const projectEntries = entries.filter((e) => e.source === "project");
    expect(projectEntries.map((e) => e.content)).toEqual(["ROOT RULE", "SUB RULE"]);
    // depth increases toward cwd.
    expect(projectEntries[0].depth).toBeLessThan(projectEntries[1].depth);

    // Combined output places the deeper (nearest) instruction last.
    const combined = combineInstructions(entries);
    expect(combined.indexOf("ROOT RULE")).toBeLessThan(combined.indexOf("SUB RULE"));
  });

  test("AGENTS.local.md is picked up as an un-versioned local override", () => {
    const root = tmpProject();
    writeFileSync(join(root, "AGENTS.md"), "VERSIONED");
    writeFileSync(join(root, "AGENTS.local.md"), "LOCAL ONLY");

    const entries = scanInstructions(root, {
      compatFileNames: ["AGENTS.md"],
      boundaryFinder: () => root,
    });
    const local = entries.find((e) => e.source === "local");
    expect(local?.content).toBe("LOCAL ONLY");
    // local sorts after project in the combined output (highest priority/last).
    const combined = combineInstructions(entries);
    expect(combined.indexOf("VERSIONED")).toBeLessThan(combined.indexOf("LOCAL ONLY"));
    expect(combined).toContain("local override");
  });

  test("every local override comes after every project instruction, at any depth", () => {
    const root = tmpProject();
    const sub = join(root, "packages", "app");
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(root, "AGENTS.md"), "ROOT_PROJECT");
    writeFileSync(join(root, "AGENTS.local.md"), "ROOT_LOCAL");
    writeFileSync(join(sub, "AGENTS.md"), "CHILD_PROJECT");
    writeFileSync(join(sub, "AGENTS.local.md"), "CHILD_LOCAL");

    const entries = scanInstructions(sub, {
      compatFileNames: ["AGENTS.md"],
      boundaryFinder: () => root,
    });
    expect(entries.map((e) => e.content)).toEqual([
      "ROOT_PROJECT",
      "CHILD_PROJECT",
      "ROOT_LOCAL",
      "CHILD_LOCAL",
    ]);
  });

  test("scope labels distinguish project depth vs local", () => {
    const root = tmpProject();
    writeFileSync(join(root, "AGENTS.md"), "P");
    writeFileSync(join(root, "AGENTS.local.md"), "L");
    const combined = combineInstructions(
      scanInstructions(root, {
        compatFileNames: ["AGENTS.md"],
        boundaryFinder: () => root,
      }),
    );
    expect(combined).toContain("project (depth 0)");
    expect(combined).toContain("local override (depth 0)");
  });

  test("the scan stops at the provided project boundary", () => {
    const root = tmpProject();
    // A file ABOVE the repo root must not be included.
    // (tmpdir parent is outside the repo; we can't write AGENTS.md to every
    // ancestor safely, so assert no project entry has a path outside root.)
    writeFileSync(join(root, "AGENTS.md"), "ROOT");
    const sub = join(root, "a", "b");
    mkdirSync(sub, { recursive: true });
    const entries = scanInstructions(sub, {
      compatFileNames: ["AGENTS.md"],
      boundaryFinder: () => root,
    });
    for (const e of entries.filter((x) => x.source === "project")) {
      expect(e.path.startsWith(root)).toBe(true);
    }
  });
});
