import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SettingsManager } from "../settings/manager.js";
import { bindSource, listBindings, unbindSource } from "./binding.js";

let home: string;
let cwd: string;
let previousCodeShellHome: string | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "cs-source-binding-"));
  cwd = join(home, "workspace");
  mkdirSync(cwd, { recursive: true });
  previousCodeShellHome = process.env.CODE_SHELL_HOME;
  process.env.CODE_SHELL_HOME = home;
});

afterEach(() => {
  if (previousCodeShellHome === undefined) delete process.env.CODE_SHELL_HOME;
  else process.env.CODE_SHELL_HOME = previousCodeShellHome;
  rmSync(home, { recursive: true, force: true });
});

describe("workspace source binding", () => {
  test("persists reference priority without adding it to legacy bindings", () => {
    const settings = new SettingsManager(cwd, "full");
    bindSource(settings, cwd, { sourceId: "legacy", scopes: ["alpha"], readPolicy: "ask" });
    bindSource(settings, cwd, {
      sourceId: "focused",
      scopes: ["beta"],
      readPolicy: "ask",
      priority: "high",
    });
    expect(listBindings(new SettingsManager(cwd, "full"), cwd)).toEqual([
      { sourceId: "legacy", scopes: ["alpha"], readPolicy: "ask" },
      { sourceId: "focused", scopes: ["beta"], readPolicy: "ask", priority: "high" },
    ]);
  });

  test("rebinding the same source replaces scopes and policy without duplicating it", () => {
    const settings = new SettingsManager(cwd, "full");
    bindSource(settings, cwd, { sourceId: "research", scopes: ["alpha"], readPolicy: "ask" });
    bindSource(settings, cwd, {
      sourceId: "research",
      scopes: ["beta", "gamma"],
      readPolicy: "deny",
    });

    expect(listBindings(settings, cwd)).toEqual([
      { sourceId: "research", scopes: ["beta", "gamma"], readPolicy: "deny" },
    ]);
  });

  test("no source is bound or unbound at the cost of an entry that cannot be read", () => {
    const settings = new SettingsManager(cwd, "full");
    const docs = { sourceId: "docs", scopes: ["public"], readPolicy: "deny" as const };
    const later = { sourceId: "later", scopes: ["alpha"], readPolicy: "added-later" };
    bindSource(settings, cwd, docs);
    const file = join(cwd, ".code-shell", "settings.json");
    const saved = JSON.stringify({ sources: [later, docs] });
    writeFileSync(file, saved);

    expect(() => bindSource(settings, cwd, { ...docs, sourceId: "research" })).toThrow(
      "one this version cannot read",
    );
    expect(() => unbindSource(settings, cwd, "docs")).toThrow("one this version cannot read");
    expect(readFileSync(file, "utf8")).toBe(saved);

    unbindSource(settings, cwd, "later");
    expect(listBindings(settings, cwd)).toEqual([docs]);
  });

  test("unbind removes the selected source and preserves other bindings", () => {
    const settings = new SettingsManager(cwd, "full");
    bindSource(settings, cwd, { sourceId: "research", scopes: ["alpha"], readPolicy: "ask" });
    bindSource(settings, cwd, { sourceId: "docs", scopes: ["public"], readPolicy: "deny" });

    unbindSource(settings, cwd, "research");

    expect(listBindings(settings, cwd)).toEqual([
      { sourceId: "docs", scopes: ["public"], readPolicy: "deny" },
    ]);
  });
});
