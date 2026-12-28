import { expect, test } from "bun:test";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTestHome } from "../../../../tests/helpers/test-home.js";
import { claimBusinessCommit } from "../host/composition/business-calls.js";
import { writeHostedSettings } from "./hosted-settings-write.js";
import { __resetProjectStoreForTest, getProjectStore } from "./project-store.js";
import { settingsChange, validateRendererSettingsPatch } from "./renderer-settings-edits.js";
import { writeSettings } from "./settings-service.js";

test("withdrawn settings writes leave the original file in place under the storage lock", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "codeshell-settings-permit-"));
  const dir = join(cwd, ".code-shell"),
    file = join(dir, "settings.json");
  try {
    await mkdir(dir);
    await writeFile(file, "invalid existing document");
    const permit = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    Atomics.store(permit, 0, -1);
    await expect(
      writeSettings("project", { feature: true }, cwd, () => claimBusinessCommit(permit)),
    ).rejects.toThrow("revoked");
    expect(await readFile(file, "utf8")).toBe("invalid existing document");
    await writeFile(file, "{}");
    Atomics.store(permit, 0, 0);
    await writeSettings("project", { feature: true }, cwd, () => claimBusinessCommit(permit));
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ feature: true });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("settings refresh receipts carry only required native projections", () => {
  expect(
    settingsChange("user", {
      git: { foo: "sensitive" },
      pet: { externalSessions: { visible: { codex: true } } },
      apiKey: "private",
    }),
  ).toEqual({
    git: true,
    pet: true,
    externalVisibility: true,
    pluginCommands: false,
    panelApps: false,
  });
  expect(() => validateRendererSettingsPatch({ panelAppOverrides: {} })).toThrow(
    "reviewed project binding",
  );
});

const userSettings = JSON.stringify({ env: { TOKEN: "fixture-value" } });

/** Edit a project's settings the way the settings page does, beside a private user profile. */
async function withProject(
  run: (paths: {
    directory: string;
    userDir: string;
    save: () => Promise<unknown>;
  }) => Promise<void>,
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "codeshell-settings-project-")));
  const restoreHome = setTestHome(join(root, "home"));
  __resetProjectStoreForTest();
  try {
    const userDir = join(root, "home", ".code-shell");
    const directory = join(root, "project");
    await mkdir(userDir, { recursive: true });
    await mkdir(directory);
    await writeFile(join(userDir, "settings.json"), userSettings);
    const { id } = await getProjectStore().createFromPath(directory);
    const save = () =>
      writeHostedSettings({
        input: { scope: "project", target: { projectId: id }, patch: { feature: true } },
        permit: new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)),
      });
    await run({ directory, userDir, save });
  } finally {
    __resetProjectStoreForTest();
    restoreHome();
    await rm(root, { recursive: true, force: true });
  }
}

test("saving a project's settings creates its own file", async () => {
  await withProject(async ({ directory, save }) => {
    await save();
    const file = join(directory, ".code-shell", "settings.json");
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ feature: true });
  });
});

test("a project whose settings folder is a link cannot change the settings it points to", async () => {
  await withProject(async ({ directory, userDir, save }) => {
    await symlink(userDir, join(directory, ".code-shell"));
    await expect(save()).rejects.toThrow("link");
    expect(await readFile(join(userDir, "settings.json"), "utf8")).toBe(userSettings);
  });
});

test("a project whose settings file is a link never receives a copy of its target", async () => {
  await withProject(async ({ directory, userDir, save }) => {
    const file = join(directory, ".code-shell", "settings.json");
    await mkdir(join(directory, ".code-shell"));
    await symlink(join(userDir, "settings.json"), file);
    await expect(save()).rejects.toThrow("link");
    expect((await lstat(file)).isSymbolicLink()).toBe(true);
    expect(await readdir(join(directory, ".code-shell"))).toEqual(["settings.json"]);
    expect(await readFile(join(userDir, "settings.json"), "utf8")).toBe(userSettings);
  });
});

test("a user settings folder kept elsewhere through a link stays writable", async () => {
  await withProject(async ({ directory, userDir }) => {
    await rm(userDir, { recursive: true });
    await symlink(directory, userDir);
    await writeSettings("user", { feature: true });
    expect(JSON.parse(await readFile(join(directory, "settings.json"), "utf8"))).toEqual({
      feature: true,
    });
  });
});
