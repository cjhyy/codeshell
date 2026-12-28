import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createBwrapBackend } from "./bwrap.js";
import { bwrapWriteMounts } from "./bwrap-mounts.js";

let project: string;

beforeEach(() => {
  project = realpathSync(mkdtempSync(join(tmpdir(), "bwrap-mounts-")));
});

afterEach(() => {
  rmSync(project, { recursive: true, force: true });
});

function put(path: string): void {
  mkdirSync(dirname(join(project, path)), { recursive: true });
  writeFileSync(join(project, path), "");
}

/** The last mount decides; each is `[option, path below the project]`. */
function mountsOf(args: string[]): [string, string][] {
  const mounts: [string, string][] = [];
  for (let i = 0; i < args.length; i += 3) {
    expect(args[i + 1]).toBe(args[i + 2]!);
    mounts.push([args[i]!, args[i + 1]!.slice(project.length)]);
  }
  return mounts;
}

test("protected files are mounted read-only after the workspace that holds them", () => {
  for (const path of [
    ".git/config",
    ".git/hooks/pre-commit",
    ".code-shell/settings.json",
    ".code-shell/attachments/one.txt",
    "packages/a/.git/config",
    "node_modules/pkg/.vscode/settings.json",
  ])
    put(path);

  const { args, release } = bwrapWriteMounts([project], [project]);
  release();
  const mounts = mountsOf(args);
  const last = (path: string) => mounts.findLast(([, mounted]) => mounted === path)?.[0];

  expect(mounts[0]).toEqual(["--bind-try", ""]);
  expect(last("/.git")).toBe("--bind-try");
  expect(last("/.git/config")).toBe("--ro-bind-try");
  expect(last("/.git/hooks")).toBe("--ro-bind-try");
  expect(last("/.code-shell")).toBe("--ro-bind-try");
  expect(last("/.code-shell/attachments")).toBe("--bind-try");
  expect(last("/packages/a/.git/config")).toBe("--ro-bind-try");
  expect(last("/.claude")).toBe("--ro-bind-try");
  expect(mounts.some(([, path]) => path.startsWith("/node_modules"))).toBe(false);
});

test("a missing protected directory stands in place until the last command ends", () => {
  put("src/app.ts");
  const first = bwrapWriteMounts([project], [project]);
  const second = bwrapWriteMounts([project], [project]);

  first.release();
  expect(mountsOf(second.args)).toContainEqual(["--ro-bind-try", "/.code-shell"]);
  expect(existsSync(join(project, ".code-shell"))).toBe(true);

  // The user starts using one of them meanwhile.
  put(".vscode/settings.json");
  second.release();
  expect(readdirSync(project).sort()).toEqual([".vscode", "src"]);
});

test("a link is left alone and what it leads to is read-only", () => {
  put("config/claude/settings.json");
  symlinkSync("config/claude", join(project, ".claude"));

  const { args, release } = bwrapWriteMounts([project], [project]);
  release();

  const mounts = mountsOf(args);
  expect(mounts).toContainEqual(["--ro-bind-try", "/config/claude"]);
  expect(mounts.some(([, path]) => path === "/.claude")).toBe(false);
});

test("roots that are no workspace are taken as listed", () => {
  put("cache/.git/config");
  const cache = join(project, "cache");

  const { args } = bwrapWriteMounts([cache], [project]);

  expect(mountsOf(args)).toEqual([["--bind-try", "/cache"]]);
  expect(readdirSync(project)).toEqual(["cache"]);
});

test("denied directories use empty read-only mounts and denied files use a file mount", () => {
  put("private/note");
  put("secret");
  const dir = join(project, "private");
  const file = join(project, "secret");
  const backend = createBwrapBackend({
    mode: "bwrap",
    writableRoots: [project],
    deniedReads: [dir, file, join(dir, "note")],
    network: "deny",
  });
  const wrapped = backend.wrap("true", { cwd: project, shell: "/bin/sh" });
  try {
    const { args } = wrapped;
    const mask = args.indexOf(dir);
    expect(args.slice(mask - 1, mask + 3)).toEqual(["--tmpfs", dir, "--remount-ro", dir]);
    expect(args.slice(args.indexOf(file) - 2, args.indexOf(file) + 1)).toEqual([
      "--ro-bind-try",
      "/dev/null",
      file,
    ]);
    expect(args.lastIndexOf(join(dir, "note"))).toBeLessThan(mask);
  } finally {
    wrapped.cleanup?.();
  }
});
