import { expect, test } from "bun:test";
import {
  computerSections,
  parentSettingsSection,
  projectSections,
  readsConfiguration,
} from "../src/settings-sections";

test("the computer page offers only models; plugins, Skill and MCP are per project", () => {
  expect(computerSections.map((item) => item.id)).toEqual(["models"]);
  expect(projectSections.map((item) => item.id)).toEqual(["plugins", "skills", "mcp", "models"]);
});

test("back from a sub-page returns to the page that opened it", () => {
  expect(parentSettingsSection("models", true)).toBe("computer");
  expect(parentSettingsSection("models", false)).toBe("workspace");
  expect(parentSettingsSection("permissions", true)).toBe("computer");
  expect(parentSettingsSection("usage", true)).toBe("computer");
  for (const section of ["plugins", "skills", "mcp"] as const) {
    expect(parentSettingsSection(section, false)).toBe("workspace");
    // Even a stale global scope never leads back to a computer page without them.
    expect(parentSettingsSection(section, true)).toBe("workspace");
  }
});

test("top-level pages go back to the settings root", () => {
  for (const section of ["workspace", "computer", "phone", "account", null] as const) {
    expect(parentSettingsSection(section, true)).toBeNull();
    expect(parentSettingsSection(section, false)).toBeNull();
  }
});

test("account and phone pages do not read the computer's configuration", () => {
  expect(readsConfiguration("account")).toBe(false);
  expect(readsConfiguration("phone")).toBe(false);
  expect(readsConfiguration("usage")).toBe(false);
  expect(readsConfiguration(null)).toBe(false);
  for (const section of [
    "workspace",
    "computer",
    "permissions",
    "plugins",
    "skills",
    "mcp",
    "models",
  ] as const)
    expect(readsConfiguration(section)).toBe(true);
});
