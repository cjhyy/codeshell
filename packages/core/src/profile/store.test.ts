import { growAtOpen } from "../../../../tests/helpers/grow-open-file.js";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as crypto from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  deleteWorkspaceProfile,
  listWorkspaceProfiles,
  readWorkspaceProfile,
  saveWorkspaceProfile,
  workspaceProfileDir,
  workspaceProfilesRoot,
} from "./store.js";

let home: string;
let prevHome: string | undefined;
const externalRoots: string[] = [];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "cs-profile-store-"));
  prevHome = process.env.CODE_SHELL_HOME;
  process.env.CODE_SHELL_HOME = home;
});

afterEach(() => {
  if (prevHome === undefined) delete process.env.CODE_SHELL_HOME;
  else process.env.CODE_SHELL_HOME = prevHome;
  rmSync(home, { recursive: true, force: true });
  for (const root of externalRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("workspace profile store", () => {
  test("save then read round-trips and paths derive from CODE_SHELL_HOME", () => {
    saveWorkspaceProfile({
      name: "seedance",
      label: "Seedance",
      basePreset: "general",
      plugins: ["seedance-pack"],
      skills: [],
      mcp: [],
      agents: [],
      portableMemory: true,
    });
    expect(workspaceProfilesRoot()).toBe(join(home, "profiles"));
    expect(workspaceProfileDir("seedance")).toBe(join(home, "profiles", "seedance"));
    const read = readWorkspaceProfile("seedance");
    expect(read?.label).toBe("Seedance");
    expect(read?.portableMemory).toBe(true);
  });

  test("read returns undefined for a missing profile", () => {
    expect(readWorkspaceProfile("nope")).toBeUndefined();
  });

  test("read throws a wrapped error for invalid JSON content", () => {
    mkdirSync(join(home, "profiles", "bad"), { recursive: true });
    writeFileSync(join(home, "profiles", "bad", "profile.json"), "not json");
    expect(() => readWorkspaceProfile("bad")).toThrow(/bad/);
  });

  test("rejects an oversized profile before parsing it", () => {
    mkdirSync(join(home, "profiles", "oversized"), { recursive: true });
    writeFileSync(join(home, "profiles", "oversized", "profile.json"), "x".repeat(256 * 1024 + 1));
    expect(() => readWorkspaceProfile("oversized")).toThrow(/profile file/);
  });

  test("read rejects names failing the name regex without touching disk", () => {
    expect(readWorkspaceProfile("../evil")).toBeUndefined();
  });

  test("list returns valid profiles sorted by name and skips broken ones", () => {
    saveWorkspaceProfile({
      name: "b-two",
      label: "B",
      basePreset: "general",
      plugins: [],
      skills: [],
      mcp: [],
      agents: [],
      portableMemory: false,
    });
    saveWorkspaceProfile({
      name: "a-one",
      label: "A",
      basePreset: "general",
      plugins: [],
      skills: [],
      mcp: [],
      agents: [],
      portableMemory: false,
    });
    mkdirSync(join(home, "profiles", "broken"), { recursive: true });
    writeFileSync(join(home, "profiles", "broken", "profile.json"), "{}");
    expect(listWorkspaceProfiles().map((p) => p.name)).toEqual(["a-one", "b-two"]);
  });

  test("list returns [] when the library directory does not exist", () => {
    expect(listWorkspaceProfiles()).toEqual([]);
  });

  test("overwrites atomically without leaving temporary files", () => {
    saveWorkspaceProfile({
      name: "seedance",
      label: "First",
      basePreset: "general",
      plugins: [],
      skills: [],
      mcp: [],
      agents: [],
      portableMemory: false,
    });
    saveWorkspaceProfile({
      name: "seedance",
      label: "Second",
      basePreset: "general",
      plugins: [],
      skills: [],
      mcp: [],
      agents: [],
      portableMemory: false,
    });

    const files = readdirSync(workspaceProfileDir("seedance"));
    expect(files).toEqual(["profile.json"]);
    expect(
      JSON.parse(readFileSync(join(workspaceProfileDir("seedance"), "profile.json"), "utf-8")),
    ).toMatchObject({ label: "Second" });
  });

  test("rejects a symlinked profiles root before listing its target", () => {
    if (process.platform === "win32") return;
    const outside = mkdtempSync(join(tmpdir(), "cs-profile-outside-"));
    externalRoots.push(outside);
    mkdirSync(join(outside, "visible"), { recursive: true });
    writeFileSync(
      join(outside, "visible", "profile.json"),
      JSON.stringify({ name: "visible", label: "Visible", basePreset: "general" }),
    );
    symlinkSync(outside, workspaceProfilesRoot(), "dir");

    expect(() => listWorkspaceProfiles()).toThrow(/profiles root/);
    expect(() =>
      saveWorkspaceProfile({
        name: "new-profile",
        label: "New",
        basePreset: "general",
        plugins: [],
        skills: [],
        mcp: [],
        agents: [],
        portableMemory: false,
      }),
    ).toThrow(/profiles root/);
  });

  test("does not follow a symlinked profile directory", () => {
    if (process.platform === "win32") return;
    const outside = mkdtempSync(join(tmpdir(), "cs-profile-outside-"));
    externalRoots.push(outside);
    writeFileSync(
      join(outside, "profile.json"),
      JSON.stringify({ name: "linked", label: "Outside", basePreset: "general" }),
    );
    mkdirSync(workspaceProfilesRoot(), { recursive: true });
    symlinkSync(outside, workspaceProfileDir("linked"), "dir");

    expect(() => readWorkspaceProfile("linked")).toThrow(/profile directory/);
    expect(() =>
      saveWorkspaceProfile({
        name: "linked",
        label: "Changed",
        basePreset: "general",
        plugins: [],
        skills: [],
        mcp: [],
        agents: [],
        portableMemory: false,
      }),
    ).toThrow(/profile directory/);
    expect(() => deleteWorkspaceProfile("linked")).toThrow(/profile directory/);
    expect(JSON.parse(readFileSync(join(outside, "profile.json"), "utf-8"))).toMatchObject({
      label: "Outside",
    });
  });

  test("does not follow a symlinked profile file", () => {
    if (process.platform === "win32") return;
    const outside = mkdtempSync(join(tmpdir(), "cs-profile-outside-"));
    externalRoots.push(outside);
    const externalFile = join(outside, "outside.json");
    writeFileSync(
      externalFile,
      JSON.stringify({ name: "linked", label: "Outside", basePreset: "general" }),
    );
    mkdirSync(workspaceProfileDir("linked"), { recursive: true });
    symlinkSync(externalFile, join(workspaceProfileDir("linked"), "profile.json"));

    expect(() => readWorkspaceProfile("linked")).toThrow(/profile file/);
    expect(() =>
      saveWorkspaceProfile({
        name: "linked",
        label: "Changed",
        basePreset: "general",
        plugins: [],
        skills: [],
        mcp: [],
        agents: [],
        portableMemory: false,
      }),
    ).toThrow(/profile file/);
    expect(JSON.parse(readFileSync(externalFile, "utf-8"))).toMatchObject({ label: "Outside" });
  });

  test("isolates symlink entries while listing valid profiles", () => {
    if (process.platform === "win32") return;
    saveWorkspaceProfile({
      name: "valid",
      label: "Valid",
      basePreset: "general",
      plugins: [],
      skills: [],
      mcp: [],
      agents: [],
      portableMemory: false,
    });
    const outside = mkdtempSync(join(tmpdir(), "cs-profile-outside-"));
    externalRoots.push(outside);
    symlinkSync(outside, workspaceProfileDir("linked"), "dir");

    expect(listWorkspaceProfiles().map((profile) => profile.name)).toEqual(["valid"]);
  });
});

test("commit guard sees the closed private staging file and can veto publication", () => {
  const old = { name: "guard", label: "old", basePreset: "general" };
  saveWorkspaceProfile(old);
  const directory = workspaceProfileDir(old.name);
  const target = join(directory, "profile.json");
  const bytes = readFileSync(target);
  let calls = 0;
  expect(() =>
    saveWorkspaceProfile({ ...old, label: "new" }, () => {
      calls++;
      expect(readFileSync(target)).toEqual(bytes);
      const staged = readdirSync(directory).filter((name) => name.endsWith(".tmp"));
      expect(staged).toHaveLength(1);
      const path = join(directory, staged[0]!);
      expect(JSON.parse(readFileSync(path, "utf8")).label).toBe("new");
      if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
      throw new Error("withdrawn");
    }),
  ).toThrow("withdrawn");
  expect(calls).toBe(1);
  expect(readFileSync(target)).toEqual(bytes);
  expect(readdirSync(directory)).toEqual(["profile.json"]);
});

test("a staging collision leaves another profile writer's bytes intact", () => {
  const profile = { name: "collision", basePreset: "general", label: "first" };
  saveWorkspaceProfile(profile);
  const target = join(workspaceProfileDir(profile.name), "profile.json");
  const id = crypto.randomUUID();
  const path = target + "." + process.pid + "." + id + ".tmp";
  writeFileSync(path, "other");
  const hook = spyOn(crypto, "randomUUID").mockReturnValue(id);
  try {
    expect(() => saveWorkspaceProfile({ ...profile, label: "second" })).toThrow(
      expect.objectContaining({ code: "EEXIST" }),
    );
  } finally {
    hook.mockRestore();
  }
  expect(readFileSync(path, "utf8")).toBe("other");
  expect(readWorkspaceProfile(profile.name)?.label).toBe("first");
});

test("rejects valid profile JSON that grows beyond its limit at open", () => {
  saveWorkspaceProfile({ name: "growing", label: "old", basePreset: "general" });
  const path = join(workspaceProfileDir("growing"), "profile.json");
  writeFileSync(path, readFileSync(path, "utf8").padEnd(256 * 1024));
  expect(readWorkspaceProfile("growing")?.label).toBe("old");
  expect(() => growAtOpen(path, () => readWorkspaceProfile("growing"))).toThrow(/too large/);
});

test.each([false, true])(
  "a displaced profile staging file is neither published nor removed (veto %s)",
  (veto) => {
    const old = { name: "rebound", label: "old", basePreset: "general" };
    saveWorkspaceProfile(old);
    const directory = workspaceProfileDir(old.name);
    let path = "";
    expect(() =>
      saveWorkspaceProfile({ ...old, label: "new" }, () => {
        path = join(directory, readdirSync(directory).find((name) => name.endsWith(".tmp"))!);
        renameSync(path, path + ".moved");
        writeFileSync(path, "different writer");
        if (veto) throw Error("withdrawn");
      }),
    ).toThrow(veto ? "withdrawn" : "staging file");
    expect(readWorkspaceProfile(old.name)?.label).toBe("old");
    expect(readFileSync(path, "utf8")).toBe("different writer");
  },
);
