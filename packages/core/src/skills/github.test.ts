import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  downloadSkillTree,
  inspectRepo,
  installFromGithub,
  parseSkillSourceMeta,
  updateSkillFromSource,
  SKILL_META_FILE,
} from "./github.js";

const nativeFetch = globalThis.fetch;
const directories: string[] = [];
const commit = "a".repeat(40);
afterEach(() => {
  globalThis.fetch = nativeFetch;
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function directory() {
  const dir = mkdtempSync(join(tmpdir(), "github-skill-download-"));
  directories.push(dir);
  return dir;
}

test("GitHub preview pins tree and markdown to the reviewed immutable commit", async () => {
  const requests: string[] = [];
  globalThis.fetch = (async (input, options) => {
    const url = String(input);
    requests.push(url);
    expect(options?.redirect).toBe("error");
    if (url.endsWith("/repos/fixture/skills")) return Response.json({ default_branch: "main" });
    if (url.endsWith("/commits/main")) return Response.json({ sha: commit });
    if (url.includes("/git/trees/")) {
      expect(url).toContain(`/git/trees/${commit}?`);
      return Response.json({
        tree: [
          { path: "SKILL.md", type: "blob", sha: "blob" },
          { path: "assets/example.txt", type: "blob", sha: "asset" },
        ],
      });
    }
    expect(url).toBe(`https://raw.githubusercontent.com/fixture/skills/${commit}/SKILL.md`);
    return new Response("---\nname: example\ndescription: A fixture\n---\nInstructions.\n");
  }) as typeof fetch;
  const preview = await inspectRepo("https://github.com/fixture/skills");
  expect(preview.commit).toBe(commit);
  expect(preview.skills).toHaveLength(1);
  expect(preview.skills[0]).toMatchObject({
    name: "example",
    dirInRepo: "",
    pathInRepo: "SKILL.md",
  });
  expect(requests).toHaveLength(4);
});

test("publishes all files and pinned provenance before removing the GitHub download", async () => {
  const cwd = directory();
  const markdown = "---\nname: fixture\ndescription: Downloaded Skill\n---\nInstructions.\n";
  globalThis.fetch = (async (input) => {
    const url = String(input);
    if (url.includes("/git/trees/"))
      return Response.json({
        tree: [
          { path: "SKILL.md", type: "blob", sha: "skill", mode: "100644" },
          { path: "asset.txt", type: "blob", sha: "asset", mode: "100644" },
        ],
      });
    if (url.endsWith("/SKILL.md")) return new Response(markdown);
    if (url.endsWith("/asset.txt")) return new Response("asset");
    throw new Error("Unexpected fixture URL");
  }) as typeof fetch;
  const selected = {
    name: "fixture",
    description: "Fixture",
    dirInRepo: "",
    pathInRepo: "SKILL.md",
  };
  const inspection = {
    url: { owner: "fixture", repo: "skills" },
    defaultBranch: "main",
    commit,
    skills: [selected],
    isPlugin: false,
    totalDetected: 1,
  };
  let commits = 0;
  const installed = await installFromGithub({ inspection, selected, cwd, scope: "project" }, () => {
    ++commits;
  });
  expect(commits).toBe(1);
  const metadata = JSON.parse(readFileSync(join(installed.targetDir, SKILL_META_FILE), "utf8"));
  expect(metadata.installedRevision).toMatch(/^[a-f0-9]{64}$/);
  expect(parseSkillSourceMeta({ ...metadata, installedRevision: "bad" })).toBeNull();
  expect(readFileSync(installed.filePath, "utf8")).toBe(markdown);
  expect(readFileSync(join(installed.targetDir, "asset.txt"), "utf8")).toBe("asset");
  expect(JSON.parse(readFileSync(join(installed.targetDir, SKILL_META_FILE), "utf8")).commit).toBe(
    commit,
  );
});

test("root Skill bundles include their assets and preserve executable modes", async () => {
  const target = directory();
  globalThis.fetch = (async (input) => {
    const url = String(input);
    if (url.includes("/git/trees/"))
      return Response.json({
        tree: [
          { path: "SKILL.md", type: "blob", sha: "skill", mode: "100644" },
          { path: "scripts/run.sh", type: "blob", sha: "script", mode: "100755" },
          { path: "assets/example.txt", type: "blob", sha: "asset", mode: "100644" },
        ],
      });
    if (url.endsWith("SKILL.md")) return new Response("Root instructions.");
    if (url.endsWith("run.sh")) return new Response("#!/bin/sh\nprintf fixture\n");
    return new Response("Asset fixture.");
  }) as typeof fetch;
  await downloadSkillTree({ owner: "fixture", repo: "skills" }, commit, "", target);
  expect(readFileSync(join(target, "assets", "example.txt"), "utf8")).toBe("Asset fixture.");
  expect(statSync(join(target, "scripts", "run.sh")).mode & 0o111).not.toBe(0);
  expect(
    parseSkillSourceMeta({
      kind: "github",
      owner: "fixture",
      repo: "skills",
      ref: "main",
      dirInRepo: "",
      commit,
      installedAt: "2026-09-08",
    }),
  ).not.toBeNull();
});

test("rejects truncated or linked repository trees before publishing an incomplete bundle", async () => {
  const target = directory();
  globalThis.fetch = (async () =>
    Response.json({
      truncated: true,
      tree: [{ path: "demo/SKILL.md", type: "blob", sha: "blob" }],
    })) as typeof fetch;
  await expect(
    downloadSkillTree({ owner: "fixture", repo: "skills" }, commit, "demo", target),
  ).rejects.toThrow("完整目录树");
  expect(readdirSync(target)).toEqual([]);
  globalThis.fetch = (async () =>
    Response.json({
      tree: [{ path: "demo/SKILL.md", type: "blob", sha: "blob", mode: "120000" }],
    })) as typeof fetch;
  await expect(
    downloadSkillTree({ owner: "fixture", repo: "skills" }, commit, "demo", target),
  ).rejects.toThrow("符号链接");
  expect(readdirSync(target)).toEqual([]);
});

test("source updates preserve edits made while the remote version is downloading", async () => {
  const root = directory();
  const skill = join(root, "demo");
  mkdirSync(skill);
  const file = join(skill, "SKILL.md");
  writeFileSync(file, "Original local instructions.");
  const metadata = {
    kind: "github",
    owner: "fixture",
    repo: "skills",
    ref: "main",
    dirInRepo: "demo",
    commit,
    installedAt: "2026-09-08",
  };
  writeFileSync(join(skill, SKILL_META_FILE), JSON.stringify(metadata));
  await expect(
    updateSkillFromSource(file, {
      getRefCommit: async () => "b".repeat(40),
      downloadSkillTree: async (_info, _ref, _dir, destination) => {
        if (_ref === commit) {
          writeFileSync(join(destination, "SKILL.md"), "Original local instructions.");
          return;
        }
        writeFileSync(file, "New unsent local work.");
        writeFileSync(join(destination, "SKILL.md"), "Remote replacement.");
      },
    }),
  ).rejects.toThrow("变化");
  expect(readFileSync(file, "utf8")).toBe("New unsent local work.");
  expect(JSON.parse(readFileSync(join(skill, SKILL_META_FILE), "utf8"))).toEqual(metadata);
});

test("source updates keep staging and backups inside a root with a read-only parent", async () => {
  const parent = directory();
  const root = join(parent, "skills");
  const skill = join(root, "demo");
  mkdirSync(skill, { recursive: true, mode: 0o700 });
  const file = join(skill, "SKILL.md");
  writeFileSync(file, "Original instructions.", { mode: 0o600 });
  const metadata = {
    kind: "github",
    owner: "fixture",
    repo: "skills",
    ref: "main",
    dirInRepo: "demo",
    commit,
    installedAt: "2026-09-08",
  };
  writeFileSync(join(skill, SKILL_META_FILE), JSON.stringify(metadata));
  chmodSync(parent, 0o555);
  try {
    await expect(
      updateSkillFromSource(file, {
        getRefCommit: async () => "b".repeat(40),
        downloadSkillTree: async (_info, _ref, _dir, destination) => {
          writeFileSync(
            join(destination, "SKILL.md"),
            _ref === commit ? "Original instructions." : "Replacement.",
            { mode: 0o600 },
          );
        },
      }),
    ).resolves.toEqual({ updated: true, reason: "updated" });
    expect(readFileSync(file, "utf8")).toBe("Replacement.");
    expect(JSON.parse(readFileSync(join(skill, SKILL_META_FILE), "utf8")).commit).toBe(
      "b".repeat(40),
    );
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(parent).mode & 0o777).toBe(0o555);
    expect(readdirSync(parent)).toEqual(["skills"]);
    expect(readdirSync(root).sort()).toEqual([".skill-mutation", "demo"]);
    expect(readdirSync(join(root, ".skill-mutation"))).toEqual([]);
  } finally {
    chmodSync(parent, 0o700);
  }
});

function installedFixture() {
  const skill = join(directory(), "demo");
  mkdirSync(skill);
  const file = join(skill, "SKILL.md");
  writeFileSync(file, "Original.");
  const sidecar = join(skill, SKILL_META_FILE);
  writeFileSync(
    sidecar,
    JSON.stringify({
      kind: "github",
      owner: "fixture",
      repo: "skills",
      ref: "main",
      dirInRepo: "demo",
      commit,
      installedAt: "2026-09-08",
    }),
  );
  const downloads: string[] = [];
  let latest = "b".repeat(40);
  const deps = {
    getRefCommit: async () => latest,
    downloadSkillTree: async (_info: unknown, ref: string, _sub: string, dest: string) => {
      downloads.push(ref);
      writeFileSync(join(dest, "SKILL.md"), ref === commit ? "Original." : "Updated " + ref);
    },
  };
  return {
    file,
    skill,
    sidecar,
    deps,
    downloads,
    advance() {
      latest = "c".repeat(40);
    },
  };
}

test.each(["SKILL.md", "my-notes.md", ".git"])(
  "updating an older install preserves pre-existing local changes to %s",
  async (name) => {
    const { file, skill, sidecar, deps } = installedFixture();
    const local = join(skill, name);
    writeFileSync(local, "My own changes.");
    const prior = readFileSync(sidecar, "utf8");
    await expect(updateSkillFromSource(file, deps)).rejects.toThrow(/本地/);
    expect(readFileSync(local, "utf8")).toBe("My own changes.");
    expect(readFileSync(sidecar, "utf8")).toBe(prior);
  },
);

test("an unchanged legacy install verifies the old source once, then uses the saved revision", async () => {
  const { file, sidecar, deps, downloads, advance } = installedFixture();
  expect((await updateSkillFromSource(file, deps)).updated).toBe(true);
  expect(downloads).toEqual([commit, "b".repeat(40)]);
  expect(JSON.parse(readFileSync(sidecar, "utf8")).installedRevision).toMatch(/^[0-9a-f]{64}$/);
  advance();
  const installed = readFileSync(file, "utf8");
  writeFileSync(file, "Local edit.");
  await expect(updateSkillFromSource(file, deps)).rejects.toThrow(/本地/);
  expect(readFileSync(file, "utf8")).toBe("Local edit.");
  expect(downloads).toHaveLength(2);
  writeFileSync(file, installed);
  expect((await updateSkillFromSource(file, deps)).updated).toBe(true);
  expect(downloads).toEqual([commit, "b".repeat(40), "c".repeat(40)]);
});

test("a local edit at publication survives the directory swap", async () => {
  const { file, deps } = installedFixture();
  await expect(
    updateSkillFromSource(file, deps, () => {
      writeFileSync(file, "Last moment work.");
    }),
  ).rejects.toThrow(/变化/);
  expect(readFileSync(file, "utf8")).toBe("Last moment work.");
});
