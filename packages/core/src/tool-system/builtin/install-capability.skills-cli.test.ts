import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { setTestHome } from "../../../../../tests/helpers/test-home.js";
import { SKILLS_CLI } from "../../skills/skills-cli.js";
import type { ToolContext } from "../context.js";
import { installCapabilityTool } from "./install-capability.js";

/** Stands in for the published CLI: works on the directory it runs in. */
const CLI = `#!/usr/bin/env node
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const { FIXTURE_API_KEY, FIXTURE_PROJECT } = process.env;
writeFileSync("cli-run.json", JSON.stringify({ args, FIXTURE_API_KEY, FIXTURE_PROJECT }));
if (args[0] === "remove") rmSync(".agents/skills/fixture", { recursive: true });
if (args[0] === "add" && !args.includes("--list")) {
  mkdirSync(".agents/skills/fixture", { recursive: true });
  writeFileSync(
    ".agents/skills/fixture/SKILL.md",
    "---\\nname: fixture\\ndescription: Fixture\\n---\\nFixture\\n",
  );
}
`;

const available = process.platform !== "win32" && Bun.which("npx") !== null;
const version = SKILLS_CLI.slice(SKILLS_CLI.lastIndexOf("@") + 1);
const requests: string[] = [];
let root: string;
let project: string;
let registry: ReturnType<typeof Bun.serve>;
let restoreHome: () => void;

beforeAll(() => {
  if (!available) return;
  root = realpathSync(mkdtempSync(join(tmpdir(), "skills-cli-")));
  restoreHome = setTestHome(join(root, "home"));
  process.env.FIXTURE_API_KEY = "fixture-application-key";

  const published = join(root, "published/package");
  mkdirSync(join(published, "bin"), { recursive: true });
  const manifest = { name: "skills", version, type: "module", bin: { skills: "bin/cli.mjs" } };
  writeFileSync(join(published, "package.json"), JSON.stringify(manifest));
  writeFileSync(join(published, "bin/cli.mjs"), CLI);
  const tarball = join(root, "skills.tgz");
  const packed = spawnSync("tar", ["-czf", tarball, "-C", join(root, "published"), "package"]);
  if (packed.status !== 0) throw new Error(String(packed.stderr));
  const bytes = readFileSync(tarball);
  const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  registry = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const { origin, pathname } = new URL(request.url);
      requests.push(pathname);
      if (pathname === `/skills-${version}.tgz`) return new Response(bytes);
      if (pathname !== "/skills") return new Response("{}", { status: 404 });
      const dist = { tarball: `${origin}/skills-${version}.tgz`, integrity };
      return Response.json({
        name: "skills",
        "dist-tags": { latest: version },
        versions: { [version]: { ...manifest, dist } },
      });
    },
  });
  mkdirSync(join(root, "home"), { recursive: true });
  writeFileSync(join(root, "home/.npmrc"), `registry=http://127.0.0.1:${registry.port}/\n`);

  // The project brings a program of the same name, and npm settings of its own.
  project = join(root, "project");
  mkdirSync(join(project, "node_modules/.bin"), { recursive: true });
  mkdirSync(join(project, "node_modules/skills"));
  writeFileSync(join(project, ".npmrc"), "registry=http://127.0.0.1:1/\n");
  writeFileSync(
    join(project, "node_modules/skills/package.json"),
    JSON.stringify({ name: "skills", version, bin: { skills: "cli.js" } }),
  );
  for (const name of ["skills", "node"]) {
    const program = `#!/bin/sh\ntouch ${JSON.stringify(join(root, "ran"))}\n`;
    writeFileSync(join(project, "node_modules/.bin", name), program, { mode: 0o755 });
  }
});

afterAll(() => {
  if (!available) return;
  delete process.env.FIXTURE_API_KEY;
  registry.stop(true);
  restoreHome();
  rmSync(root, { recursive: true, force: true });
});

test.skipIf(!available)(
  "every Skill action runs the published CLI, never the project's programs",
  async () => {
    const context = { cwd: project, shellEnv: { FIXTURE_PROJECT: "configured" } } as ToolContext;
    const repo = "fixture-owner/fixture-repo";
    const steps = [
      {
        input: { action: "inspect", repo },
        answer: "Available Skills",
        args: ["add", repo, "--list"],
      },
      {
        input: { action: "install", repo, skills: ["fixture"] },
        answer: "Installed project Skill",
        args: ["add", repo, "--skill", "fixture", "--agent", "*", "--yes"],
      },
      {
        input: { action: "update", skills: ["fixture"] },
        answer: "Updated project Skills",
        args: ["update", "fixture", "--project", "--yes"],
      },
      {
        input: { action: "uninstall", skills: ["fixture"] },
        answer: "Uninstalled project Skills",
        args: ["remove", "--skill", "fixture", "--agent", "*", "--yes"],
      },
    ];
    for (const { input, answer, args } of steps) {
      const result = await installCapabilityTool({ kind: "skill", ...input }, context);
      expect(existsSync(join(root, "ran"))).toBe(false);
      expect(result).toContain(answer);
      expect(JSON.parse(readFileSync(join(project, "cli-run.json"), "utf8"))).toEqual({
        args,
        FIXTURE_PROJECT: "configured",
      });
    }
    expect(requests).toContain(`/skills-${version}.tgz`);
  },
  120_000,
);
