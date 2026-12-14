/** macOS seatbelt for the CR-7 settings checks. All executables are named before launch. */
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const app = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const root = resolve(app, "../..");
assert.equal(process.platform, "darwin", "This acceptance wrapper requires macOS seatbelt");
const [, , bunPath, suite, ...args] = process.argv;
assert(isAbsolute(bunPath), "Pass the absolute Bun executable");
assert(suite === "shard" || suite === "electron");
const bun = realpathSync(bunPath);
const node = realpathSync(process.execPath);
const privateRoot = realpathSync(mkdtempSync(join(tmpdir(), "cr7-settings-")));
const bin = join(privateRoot, "bin");
const electron = realpathSync(join(app, "node_modules/electron/dist/Electron.app"));
const literal = (path) => `(literal ${JSON.stringify(path)})`;
const subpath = (path) => `(subpath ${JSON.stringify(path)})`;
const commandLineToolsGit = "/Library/Developer/CommandLineTools/usr/bin/git";
const git = existsSync(commandLineToolsGit) ? realpathSync(commandLineToolsGit) : "/usr/bin/git";
const buildTools = [
  git,
  "/usr/bin/xcrun",
  "/usr/bin/xcode-select",
  "/usr/bin/env",
  // The existing native-room shard passes its synthetic CLI through a one-shot shell exec gate.
  "/bin/sh",
  "/usr/sbin/diskutil",
  "/bin/mkdir",
  "/bin/rm",
  "/bin/mv",
  realpathSync(join(root, "node_modules/.bin/eslint")),
];
const log = join(privateRoot, "fixture-process.jsonl");
try {
  mkdirSync(bin);
  symlinkSync(bun, join(bin, "bun"));
  symlinkSync(node, join(bin, "node"));
  symlinkSync(git, join(bin, "git"));
  // Owned interpreter for Electron startup/retry. No login resources are sourced.
  const shell = join(bin, "fixture-login");
  writeFileSync(
    shell,
    `#!${node}
require("node:fs").appendFileSync(${JSON.stringify(log)},
  JSON.stringify({ kind: "fixture-login", command: require("node:fs").realpathSync(process.argv[1]) }) + "\\n");
console.log("PATH=" + ${JSON.stringify(bin)});
`,
    { mode: 0o700 },
  );
  const profile = `(version 1) (allow default)
(deny process-exec)
(allow process-exec ${literal(node)} ${literal(bun)} ${literal("/usr/bin/true")} ${buildTools.map(literal).join(" ")} ${subpath(privateRoot)} ${subpath(electron)})
(deny network-outbound)
(allow network-outbound (remote ip "localhost:*"))
`;
  const sandbox = "/usr/bin/sandbox-exec";
  assert.equal(spawnSync(sandbox, ["-p", profile, "/usr/bin/true"]).status, 0);
  const denied = spawnSync(sandbox, ["-p", profile, "/usr/bin/false"], { encoding: "utf8" });
  assert.notEqual(denied.status, 0);
  assert.match(denied.stderr, /Operation not permitted/);
  console.log("Preflight proved denial of an unlisted executable");
  const env = {
    HOME: privateRoot,
    USERPROFILE: privateRoot,
    TMPDIR: privateRoot,
    PATH: bin,
    SHELL: shell,
    CODE_SHELL_HOME: join(privateRoot, ".code-shell"),
    CODE_SHELL_TEST_HOME: join(privateRoot, ".code-shell"),
    XDG_CONFIG_HOME: join(privateRoot, ".config"),
    XDG_CACHE_HOME: join(privateRoot, ".cache"),
    CODESHELL_E2E_MOCK_KEYCHAIN: "1",
    CR7_SETTINGS_FIXTURE: privateRoot,
    LANG: "en_US.UTF-8",
  };
  const entry =
    suite === "shard"
      ? join(root, "scripts/run-bun-test-shard.mjs")
      : join(app, "scripts/e2e-runtime-settings.mjs");
  // Chromium must initialize its own sandbox. The GUI test preloads its
  // deny-first process and transport guards in Main and the actual utility.
  const result =
    suite === "electron"
      ? spawnSync(node, [entry, ...args], { cwd: root, env, stdio: "inherit" })
      : spawnSync(sandbox, ["-p", profile, node, entry, ...args], {
          cwd: root,
          env,
          stdio: "inherit",
        });
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(privateRoot, { recursive: true, force: true });
}
