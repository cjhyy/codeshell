import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  members,
  settingsEdit,
  SETTINGS_CONFLICT,
  type SettingsEdits,
} from "../shared/settings-edits.js";
import { readSettings, writeSettings } from "./settings-service.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), "settings-edit-"));
  dirs.push(cwd);
  const write = (patch: Record<string, unknown>) => writeSettings("project", patch, cwd);
  return {
    cwd,
    write,
    edit: (delta: SettingsEdits) => write(settingsEdit(delta)),
    read: () => readSettings("project", cwd),
  };
}

test("independent connections and credentials compose, and stale edits cannot revive a deleted row", async () => {
  const f = fixture();
  const row = (id: string) => ({ id, tag: "text", credentialId: id, model: id, catalogId: id });
  const add = (id: string) => {
    const key = { id, catalogId: id, apiKey: "fake-" + id };
    return f.edit({
      modelConnections: [{ before: null, after: row(id) }],
      credentials: [{ before: null, after: key }],
      defaults: { text: { before: null, after: id, initial: true, local: true } },
    });
  };
  await Promise.all([add("a"), add("b")]);
  expect(await f.read()).toMatchObject({
    defaults: { text: "a" },
    modelConnections: [row("a"), row("b")],
    credentials: [{ apiKey: "fake-a" }, { apiKey: "fake-b" }],
  });
  await f.edit({ modelConnections: [{ before: row("b"), after: null }] });
  await expect(
    f.edit({ defaults: { text: { before: "a", after: "b", local: true } } }),
  ).rejects.toThrow(SETTINGS_CONFLICT);
  const saved = await f.read();
  await expect(
    f.edit({
      modelConnections: [{ before: row("b"), after: row("b") }],
      credentials: [{ before: null, after: { id: "another" } }],
    }),
  ).rejects.toThrow(SETTINGS_CONFLICT);
  expect(await f.read()).toEqual(saved);
  expect(saved?.modelConnections).toEqual([row("a")]);
});

test("a concurrent shared-key reference or change makes a confirmed removal stale", async () => {
  const f = fixture();
  const key = { id: "k", catalogId: "fixture", apiKey: "fake" };
  const row = { id: "a", credentialId: "k" };
  await f.write({ credentials: [key], modelConnections: [row] });
  const removal = {
    credentials: [{ before: key, after: null }],
    modelConnections: [{ before: row, after: { id: "a" } }],
  };
  const second = { id: "b", credentialId: "k" };
  await f.edit({ modelConnections: [{ before: null, after: second }] });
  await expect(f.edit(removal)).rejects.toThrow(SETTINGS_CONFLICT);
  await f.edit({ credentials: [{ before: key, after: { ...key, apiKey: "new" } }] });
  await expect(f.edit(removal)).rejects.toThrow(SETTINGS_CONFLICT);
  expect(await f.read()).toMatchObject({
    modelConnections: [row, second],
    credentials: [{ apiKey: "new" }],
  });
});

test("concurrent hooks and disable lists retain other additions and reject a stale hook", async () => {
  const f = fixture();
  const hook = { event: "PreToolUse", command: "first" };
  await f.write({ hooks: [hook], disabledPlugins: ["old"] });
  const add = (name: string) =>
    f.edit({
      hook: { before: null, after: { ...hook, command: name }, index: 1 },
      lists: {
        disabledSkills: members([], [name]),
        disabledPlugins: members(["old"], ["old", name]),
        disabledAgents: members([], [name]),
      },
      sandbox: { deniedReads: members([], ["/" + name]) },
    });
  await Promise.all([add("a"), add("b")]);
  await f.edit({
    lists: { disabledPlugins: members(["old"], []) },
    hook: { index: 0, before: hook, after: { ...hook, disabled: true } },
  });
  await expect(f.edit({ hook: { index: 0, before: hook, after: null } })).rejects.toThrow(
    SETTINGS_CONFLICT,
  );
  expect(await f.read()).toEqual({
    disabledSkills: ["a", "b"],
    disabledPlugins: ["a", "b"],
    disabledAgents: ["a", "b"],
    hooks: [
      { ...hook, disabled: true },
      { ...hook, command: "a" },
      { ...hook, command: "b" },
    ],
    sandbox: { deniedReads: ["/a", "/b"] },
  });
});

test("panel uninstall cleans only its own project entries and renderer edits cannot select panel grants", async () => {
  const f = fixture();
  await f.write({ panelAppBindings: ["old", "new"], panelAppOverrides: { old: "on", new: "off" } });
  await writeSettings("project", {}, f.cwd, undefined, "old");
  await expect(
    f.write({ $edit: { lists: { panelAppBindings: { add: ["old"], remove: [] } } } }),
  ).rejects.toThrow();
  expect(await f.read()).toEqual({ panelAppBindings: ["new"], panelAppOverrides: { new: "off" } });
});
