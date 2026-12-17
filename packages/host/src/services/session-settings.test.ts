import { expect, test } from "bun:test";
import { unassignedSessionProject } from "@cjhyy/code-shell-core/session-v2";
import {
  resolveSessionSettings,
  sessionPermission,
  sessionSettingDefaults,
  settingDefaultsLayer,
} from "./session-settings.js";

const user = { permission: "default", model: "user-model", effort: "low" };
const project = { permission: "acceptEdits", model: "project-model", effort: "high" };

test("an explicit choice wins over the project default, which wins over the user default", () => {
  expect(resolveSessionSettings({}, { user }).effective).toEqual(user);
  expect(resolveSessionSettings({}, { user, project }).effective).toEqual(project);
  expect(resolveSessionSettings({}, { user, project: { model: "project-model" } })).toMatchObject({
    settings: {},
    // The project supplied the model, so the user's effort for another model does not apply.
    effective: { permission: "default", model: "project-model" },
    unresolved: [],
  });
  const explicit = { permission: "plan", model: "own-model", effort: "medium" };
  expect(resolveSessionSettings(explicit, { user, project })).toMatchObject({
    settings: explicit,
    effective: explicit,
  });
  // An explicit model never inherits an effort chosen for a default model.
  expect(resolveSessionSettings({ model: "own-model" }, { user, project }).effective).toEqual({
    permission: "acceptEdits",
    model: "own-model",
  });
  expect(resolveSessionSettings({ effort: "medium" }, { user }).effective).toEqual({
    ...user,
    effort: "medium",
  });
  expect(resolveSessionSettings({}, { user: {} })).toMatchObject({ effective: {}, unresolved: [] });
});

test("a choice equal to the default stays explicit when the default changes", () => {
  const following = {};
  const pinned = { permission: "default", model: "user-model" };
  const before = [following, pinned].map((settings) => resolveSessionSettings(settings, { user }));
  expect(before[0]!.effective).toEqual(user);
  expect(before[1]!.effective).toEqual({ permission: "default", model: "user-model" });
  expect(before[1]!.settings).toEqual(pinned);

  const changed = { permission: "bypassPermissions", model: "new-model", effort: "high" };
  const after = [following, pinned].map((settings) =>
    resolveSessionSettings(settings, { user: changed }),
  );
  expect(after[0]!.effective).toEqual(changed);
  expect(after[1]!.effective).toEqual({ permission: "default", model: "user-model" });
  expect(after[0]!.defaultsRevision).not.toBe(before[0]!.defaultsRevision);
  expect(resolveSessionSettings(pinned, { user }).defaultsRevision).toBe(
    before[0]!.defaultsRevision,
  );
  // The project layer being present, even empty, is part of what was consulted.
  expect(resolveSessionSettings({}, { user, project: {} }).defaultsRevision).not.toBe(
    before[0]!.defaultsRevision,
  );
});

test("an unreadable layer leaves its fields unresolved instead of falling to a lower layer", () => {
  const permissive = { permission: "bypassPermissions", model: "user-model", effort: "low" };
  expect(resolveSessionSettings({}, { user: permissive, project: null })).toMatchObject({
    effective: {},
    unresolved: ["permission", "model", "effort"],
  });
  expect(
    resolveSessionSettings({ permission: "plan", model: "own-model" }, { user, project: null }),
  ).toMatchObject({ effective: { permission: "plan", model: "own-model" }, unresolved: [] });
  // A readable project layer that has the field never reaches the broken user layer.
  expect(resolveSessionSettings({}, { user: null, project })).toMatchObject({
    effective: project,
    unresolved: [],
  });
  expect(resolveSessionSettings({}, { user: null, project: { model: "m" } })).toMatchObject({
    effective: { model: "m" },
    unresolved: ["permission"],
  });
});

test("project defaults are read only from the Session's own authorized main root", () => {
  const reads: string[] = [];
  const read = {
    user: () => user,
    project(root: string) {
      reads.push(root);
      return root === "/authorized/main" ? project : { permission: "bypassPermissions" };
    },
  };
  expect(
    sessionSettingDefaults({ projectId: "project-a", mainRoot: "/authorized/main" }, read),
  ).toEqual({ user, project });
  expect(reads).toEqual(["/authorized/main"]);

  // No authorized root: the project layer is unreadable, and no other root is tried.
  const unauthorized = sessionSettingDefaults({ projectId: "project-a" }, read);
  expect(unauthorized).toEqual({ user, project: null });
  expect(resolveSessionSettings({}, unauthorized).unresolved).toEqual([
    "permission",
    "model",
    "effort",
  ]);
  expect(reads).toHaveLength(1);

  // Without a project there is no project layer at all, whatever root is offered.
  const unassigned = sessionSettingDefaults(
    { projectId: unassignedSessionProject, mainRoot: "/authorized/main" },
    read,
  );
  expect(unassigned).toEqual({ user });
  expect(resolveSessionSettings({}, unassigned)).toMatchObject({ effective: user, unresolved: [] });
  expect(reads).toHaveLength(1);

  const failing = sessionSettingDefaults(
    { projectId: "project-a", mainRoot: "/authorized/main" },
    {
      user() {
        throw new Error("unreadable");
      },
      project() {
        throw new Error("unreadable");
      },
    },
  );
  expect(failing).toEqual({ user: null, project: null });
});

test("a defaults layer accepts both permission spellings and refuses unusable values", () => {
  expect(sessionPermission("bypass")).toBe("bypassPermissions");
  expect(sessionPermission("accept_edits")).toBe("acceptEdits");
  for (const mode of ["default", "acceptEdits", "dontAsk", "bypassPermissions", "auto", "plan"])
    expect(sessionPermission(mode)).toBe(mode);
  for (const value of ["", "full", "Bypass", 1, null, undefined, {}])
    expect(sessionPermission(value)).toBeUndefined();

  expect(settingDefaultsLayer({})).toEqual({});
  expect(settingDefaultsLayer({ permission: null, model: undefined })).toEqual({});
  expect(settingDefaultsLayer({ permission: "bypass", model: "m", effort: "high" })).toEqual({
    permission: "bypassPermissions",
    model: "m",
    effort: "high",
  });
  // Present but unusable is a damaged layer, not a missing default.
  for (const raw of [
    { permission: "everything" },
    { permission: 7 },
    { model: "" },
    { model: "m".repeat(513) },
    { model: ["m"] },
    { effort: "" },
    { effort: "e".repeat(65) },
  ])
    expect(settingDefaultsLayer({ model: "fine", ...raw })).toBeNull();
});
