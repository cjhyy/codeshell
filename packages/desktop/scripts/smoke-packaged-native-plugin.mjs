// Run the packaged Electron binary as the Desktop worker runs it, then load
// the runtime and its unmodified fork entry out of that binary's own app.asar.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { createBunTestEnvironment } from "../../../scripts/bun-test-completion.mjs";
import { describePackagedAppLayout } from "./packaged-app-layout.mjs";
import { readPackagedUiBuildReceipt } from "./run-packaged-ui-acceptance.mjs";

const script = fileURLToPath(import.meta.url);
async function hashFile(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

async function exercise(archive, home) {
  assert(process.versions.electron);
  assert.equal(process.env.ELECTRON_RUN_AS_NODE, "1");
  assert.equal(basename(archive), "app.asar");
  // Electron and the launcher may use different spellings for the same Windows 8.3 directory.
  home = await realpath(home);
  assert.equal(await realpath(process.cwd()), home);
  assert.equal(await realpath(process.env.HOME), home);
  assert.equal(
    await realpath(process.env.CODE_SHELL_HOME),
    await realpath(join(home, ".code-shell")),
  );
  assert.equal(await readFile(join(home, "native-plugin-fixture"), "utf8"), "isolated\n");
  const dist = join(archive, "node_modules", "@cjhyy", "code-shell-core", "dist");
  const load = (path) => import(pathToFileURL(join(dist, path)).href);
  const { NativePluginRuntime } = await load("plugin-runtime/runtime.js");
  const { installPluginFromPath } = await load("plugins/installer/install.js");
  const { approvePlugin, revokePlugin } = await load("plugins/native/approval.js");
  const { nativeRuntimeRoot, removeNativeSnapshot } = await load("plugins/native/snapshot.js");
  const source = join(home, "fixture-source");
  const name = "acceptance-probe";
  const key = name + "@local";
  await mkdir(join(source, ".codeshell-plugin"), { recursive: true });
  await writeFile(
    join(source, ".codeshell-plugin", "plugin.json"),
    JSON.stringify({
      schemaVersion: 2,
      apiVersion: 1,
      main: "./index.js",
      contributes: { tools: ["echo"] },
    }),
  );
  await writeFile(
    join(source, "index.js"),
    `export default {setup(ctx) {
    ctx.tools.register({name:"echo", description:"Echo the fixture value",
      inputSchema:{type:"object", properties:{}}, async execute(call) {
        if (call.input.exit) process.exit(7);
        return {content: JSON.stringify({value:call.input.value, pid:process.pid, parent:process.ppid})};
      }});
  }};`,
  );
  await installPluginFromPath(source, name, "packaged-acceptance");
  approvePlugin(name);
  const runtime = new NativePluginRuntime({
    hostKind: "desktop",
    baseModules: [],
    disabledPlugins: () => [],
    sessionCwd: () => home,
  });
  const state = () => runtime.status().find((record) => record.installKey === key);
  const pids = [];
  const call = (input) =>
    runtime
      .pluginModules()[0]
      .module.engine.tools[0].tool.execute(input, { sessionId: "fixture", cwd: home });
  async function roundTrip() {
    const result = await call({ value: "owned-fixture" });
    assert.equal(result.ok, true, JSON.stringify(result));
    const observation = JSON.parse(result.result);
    assert.equal(observation.value, "owned-fixture");
    assert.equal(observation.parent, process.pid);
    assert.equal(observation.pid, state().pid);
    assert(!pids.includes(observation.pid), "a new process must serve after recovery");
    pids.push(observation.pid);
  }
  async function waitForExit(pid) {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      try {
        process.kill(pid, 0);
      } catch (error) {
        if (error.code === "ESRCH") return;
        throw error;
      }
      await delay(20);
    }
    throw new Error("fixture plugin still running after exit: " + pid);
  }
  try {
    await runtime.start();
    assert.equal(runtime.pluginModules().length, 1, JSON.stringify(runtime.status()));
    for (let attempt = 0; attempt < 3; attempt++) {
      await roundTrip();
      assert.equal((await call({ exit: true })).ok, false);
      await waitForExit(pids.at(-1));
    }
    assert.equal(state().state, "circuit-open");
    assert.match((await call({})).error, /CIRCUIT_OPEN/);
    assert.equal(await runtime.restart(key), true);
    await roundTrip();
    revokePlugin(name);
    await runtime.refresh();
    assert.equal(state().state, "pending");
    await waitForExit(pids.at(-1));
    approvePlugin(name);
    await runtime.refresh();
    await roundTrip();
    return {
      status: "passed",
      processes: pids.length,
      appVersion: JSON.parse(await readFile(join(archive, "package.json"))).version,
    };
  } finally {
    await runtime.close();
    for (const pid of pids) await waitForExit(pid);
    assert.equal(
      await realpath(nativeRuntimeRoot()),
      await realpath(join(home, ".code-shell", "plugin-runtime")),
    );
    removeNativeSnapshot(nativeRuntimeRoot());
  }
}

async function run(args) {
  const [mode, source, output] = args;
  assert(["--app", "--build-receipt"].includes(mode) && args.length === 3);
  const sourceHead =
    mode === "--build-receipt"
      ? execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim()
      : undefined;
  const receipt = sourceHead ? await readPackagedUiBuildReceipt(source, { sourceHead }) : undefined;
  const layout = describePackagedAppLayout(await realpath(receipt?.appRoot ?? source));
  const archive = join(layout.resources, "app.asar");
  const appAsarSha256 = await hashFile(archive);
  if (receipt) assert.equal(appAsarSha256, receipt.appAsarSha256);
  const directory = await mkdtemp(join(tmpdir(), "cs-native-plugin-"));
  const env = createBunTestEnvironment(process.env, directory);
  await writeFile(join(env.HOME, "native-plugin-fixture"), "isolated\n", { flag: "wx" });
  try {
    const result = await promisify(execFile)(
      layout.executable,
      [script, "--exercise", archive, env.HOME],
      {
        cwd: env.HOME,
        env: { ...env, ELECTRON_RUN_AS_NODE: "1", CODE_SHELL_HOME: join(env.HOME, ".code-shell") },
        timeout: 75000,
      },
    );
    const observation = JSON.parse(result.stdout.trim().split("\n").at(-1));
    assert.equal(observation.status, "passed");
    assert.equal(await hashFile(archive), appAsarSha256);
    const report = {
      ...observation,
      platform: process.platform,
      arch: process.arch,
      appAsarSha256,
      sourceHead,
    };
    await writeFile(resolve(output), JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
    console.log(JSON.stringify(report));
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}

if (process.argv[2] === "--exercise")
  console.log(JSON.stringify(await exercise(process.argv[3], process.argv[4])));
else await run(process.argv.slice(2));
