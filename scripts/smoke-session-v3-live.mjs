// Manual only, after bun run build. --check prepares each isolated Host without
// sending anything. --live sends ONE paid turn per case. No automatic resends.
// Optional CODESHELL_SMOKE_CONNECTION selects a local CodeShell text connection.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { createBunTestEnvironment } from "./bun-test-completion.mjs";

const repo = resolve(import.meta.dirname, "..");
const [, , mode, only] = process.argv;
const cases = ["native", "codex", "claude-code", "room"];
if (
  !["--live", "--check"].includes(mode) ||
  (only !== undefined && !cases.includes(only)) ||
  process.argv.length > 4 ||
  process.env.CI
) {
  throw Error(
    "手动使用 node scripts/smoke-session-v3-live.mjs --check 或 --live（付费），可指定单项 native、codex、claude-code 或 room",
  );
}

// An overridden TMPDIR may point at the checkout, including an ignored
// directory. Refuse it before reading any configuration or creating a HOME.
const temp = realpathSync(tmpdir());
const fromRepo = relative(realpathSync(repo), temp);
if (!isAbsolute(fromRepo) && fromRepo !== ".." && !fromRepo.startsWith(".." + sep))
  throw Error("临时 HOME 必须位于工作树之外，请将 TMPDIR 指向系统临时目录。");

const load = (file) => JSON.parse(readFileSync(file, "utf8"));
function save(file, data) {
  writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
}
function configure(kind, env) {
  // Never copy the user's hooks, plugins, MCP servers, sessions or project settings.
  if (kind === "native") {
    const source = process.env.CODE_SHELL_HOME || join(homedir(), ".code-shell");
    const settings = load(join(source, "settings.json"));
    const id = process.env.CODESHELL_SMOKE_CONNECTION ?? settings.defaults.text;
    const connection = settings.modelConnections.find((c) => c.id === id && c.tag === "text");
    const credential = settings.credentials.find((c) => c.id === connection.credentialId);
    if (!credential?.apiKey) throw Error();
    save(join(env.CODE_SHELL_HOME, "settings.json"), {
      defaults: { text: id },
      modelConnections: [connection],
      credentials: [credential],
    });
    const catalog = join(source, "model-catalog.user.json");
    if (existsSync(catalog)) {
      const entries = load(catalog).filter((entry) => entry.id === connection.catalogId);
      if (entries.length) save(join(env.CODE_SHELL_HOME, "model-catalog.user.json"), entries);
    }
    return;
  }
  if (kind === "codex") {
    const source = process.env.CODEX_HOME || join(homedir(), ".codex");
    env.CODEX_HOME = join(env.HOME, ".codex");
    mkdirSync(env.CODEX_HOME, { mode: 0o700 });
    save(join(env.CODEX_HOME, "auth.json"), load(join(source, "auth.json")));
    return;
  }
  // File-backed installations only need the CLI's OAuth credentials.
  const source = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  const target = join(env.HOME, ".claude");
  mkdirSync(target, { mode: 0o700 });
  const file = join(source, ".credentials.json");
  if (existsSync(file)) save(join(target, ".credentials.json"), load(file));
  const settings = join(source, "settings.json");
  const vars = existsSync(settings) ? load(settings).env : {};
  for (const name of [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "CLAUDE_CODE_OAUTH_TOKEN",
  ]) {
    if (vars?.[name]) env[name] = vars[name];
  }
  // An isolated HOME has a different Claude Code Keychain namespace. Use
  // only the current user's default CLI access token, never the refresh token.
  if (
    process.platform === "darwin" &&
    !process.env.CLAUDE_CONFIG_DIR &&
    !existsSync(file) &&
    !env.ANTHROPIC_API_KEY &&
    !env.ANTHROPIC_AUTH_TOKEN &&
    !env.ANTHROPIC_BASE_URL &&
    !env.CLAUDE_CODE_OAUTH_TOKEN
  ) {
    const key = spawnSync(
      "/usr/bin/security",
      ["find-generic-password", "-s", "Claude Code-credentials", "-a", process.env.USER, "-w"],
      { encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "ignore"] },
    );
    if (key.status === 0) {
      const token = JSON.parse(key.stdout).claudeAiOauth?.accessToken;
      if (token) env.CLAUDE_CODE_OAUTH_TOKEN = token;
    }
  }
}

const cacheRoot = join(repo, "packages/desktop/node_modules/.cache");
mkdirSync(cacheRoot, { recursive: true });
const build = mkdtempSync(join(cacheRoot, "session-v3-live-"));
try {
  for (const [name, entry] of [
    ["run", "scripts/fixtures/session-v3-live.ts"],
    ["storage-worker", "packages/desktop/src/main/task-inbox/task-storage-worker.ts"],
    ["storage-reader", "packages/desktop/src/main/desktop-host/storage-reader.ts"],
    [
      "maintenance-worker",
      "packages/desktop/src/main/desktop-host/session-index-maintenance-worker.ts",
    ],
  ]) {
    const compiled = spawnSync(
      "bun",
      [
        "build",
        entry,
        "--target=node",
        "--packages=external",
        "--external=@cjhyy/*",
        "--outfile",
        join(build, name + ".mjs"),
      ],
      { cwd: repo, stdio: "ignore", timeout: 60_000 },
    );
    if (compiled.status !== 0) throw Error("编译失败 " + entry);
  }
  for (const kind of only ? [only] : cases) {
    const root = realpathSync(mkdtempSync(join(temp, "codeshell-v3-live-")));
    let result = "配置不可用";
    try {
      chmodSync(root, 0o700);
      const env = createBunTestEnvironment(process.env, root);
      delete env.CODE_SHELL_TEST_HOME;
      delete env.NODE_ENV;
      env.TMPDIR = env.TEMP = env.TMP = root;
      const cwd = join(root, "workspace");
      mkdirSync(cwd, { mode: 0o700 });
      configure(kind, env);
      // Only the dedicated progress pipe is observed. Never forward model text,
      // SDK errors, tool output or provider stdout/stderr to the terminal.
      const child = spawnSync(process.execPath, [join(build, "run.mjs"), kind, mode], {
        cwd,
        env,
        stdio: ["ignore", "ignore", "ignore", "pipe"],
        encoding: "utf8",
        timeout: 180_000,
        killSignal: "SIGTERM",
      });
      // A user interruption must not trigger the next paid case.
      if (child.signal === "SIGINT" || child.signal === "SIGHUP") {
        console.log(kind, "已中断");
        process.exitCode = 1;
        break;
      }
      const stages = child.output?.[3]?.trim().split("\n") ?? [];
      for (const line of stages) if (line.startsWith("诊断 ")) console.log(kind, line);
      const status = stages.at(-1);
      const ok = mode === "--check" ? "准备就绪" : "通过";
      if (child.status === 0 && status === ok) {
        console.log(kind, ok);
        continue;
      }
      result = child.error?.code === "ETIMEDOUT" ? "超时" : status || "进程启动失败";
    } catch {
      // Do not serialize configuration exceptions.
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    console.log(kind, "失败", result);
    process.exitCode = 1;
  }
} finally {
  rmSync(build, { recursive: true, force: true });
}
