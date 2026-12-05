import assert from "node:assert/strict";
import { execFile, fork } from "node:child_process";
import { once } from "node:events";
import { cp, mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const cli = fileURLToPath(new URL("../packages/tui/dist/cli/main.js", import.meta.url));
const examples = fileURLToPath(
  new URL("../packages/coding/dist/plugin-authoring/examples/", import.meta.url),
);
const workspace = await mkdtemp(join(tmpdir(), "codeshell-plugin-author-smoke-"));
const profile = join(workspace, "user");
await mkdir(profile);
const env = {
  ...process.env,
  HOME: profile,
  USERPROFILE: profile,
  CODE_SHELL_HOME: join(profile, ".code-shell"),
};
const options = { cwd: workspace, env, timeout: 30_000 };
const run = async (...args) =>
  (await promisify(execFile)(process.execPath, [cli, "plugin", ...args], options)).stdout;

try {
  const starter = join(workspace, "starter");
  await run("init", starter);
  const original = await readFile(join(starter, "plugin.mjs"), "utf8");
  await assert.rejects(run("init", starter), /empty directory/);
  assert.equal(await readFile(join(starter, "plugin.mjs"), "utf8"), original);
  await run("validate", starter);

  const policy = join(examples, "publish-policy");
  const result = JSON.parse(await run("test-hook", policy, join(policy, "event.json")));
  assert.equal(result.decision, "ask");
  assert.deepEqual(result.messages, ["Review the note before publishing."]);
  const missing = join(starter, ".codeshell-plugin/plugin.json");
  const manifest = JSON.parse(await readFile(missing, "utf8"));
  manifest.contributes.hooks.push("on_stop");
  await writeFile(missing, JSON.stringify(manifest));
  await assert.rejects(run("validate", starter), /on_stop/);

  const source = join(workspace, "work-clock");
  await cp(join(examples, "work-clock"), source, { recursive: true });
  const dev = fork(cli, ["plugin", "dev", source], {
    cwd: workspace,
    env,
    execArgv: [],
    silent: true,
  });
  let output = "";
  for (const stream of [dev.stdout, dev.stderr])
    stream.on("data", (chunk) => {
      output += chunk.toString();
    });
  const exited = once(dev, "exit");
  async function waitFor(pattern, offset = 0) {
    const deadline = Date.now() + 25_000;
    while (Date.now() < deadline && dev.exitCode === null) {
      const match = pattern.exec(output.slice(offset));
      if (match) return match;
      await delay(15);
    }
    throw new Error(`Missing ${pattern} in plugin preview output:\n${output}`);
  }

  try {
    await waitFor(/Preview ready: work-clock@local/);
    await waitFor(/Work clock started/);
    const inspector = await waitFor(/Debugger listening on ws:\/\/(127\.0\.0\.1:\d+)\//);
    const targets = await (
      await fetch(`http://${inspector[1]}/json/list`, { signal: AbortSignal.timeout(5_000) })
    ).json();
    assert.ok(targets.some((target) => target.type === "node"));

    const entry = join(source, "plugin.mjs");
    const version = await readFile(entry, "utf8");
    const brokenAt = output.length;
    await writeFile(entry, "export default {");
    await waitFor(/setup failed/, brokenAt);
    assert.doesNotMatch(output.slice(brokenAt), /Work clock stopped/);

    const recoveredAt = output.length;
    await writeFile(entry, version.replace("Work clock started", "Work clock reloaded"));
    await waitFor(/Preview ready: work-clock@local/, recoveredAt);
    await waitFor(/Work clock reloaded/, recoveredAt);
    const update = output.slice(recoveredAt);
    assert.ok(update.includes("Work clock stopped"));
    assert.ok(update.indexOf("Work clock stopped") < update.indexOf("Work clock reloaded"));

    const nextManifest = join(source, ".codeshell-plugin/plugin.json");
    const changed = JSON.parse(await readFile(nextManifest, "utf8"));
    changed.contributes.tools = ["age"];
    const changedAt = output.length;
    await writeFile(nextManifest, JSON.stringify(changed));
    await writeFile(
      entry,
      version.replace('"uptime"', '"age"').replace("Work clock started", "New declaration active"),
    );
    await waitFor(/Preview ready: work-clock@local/, changedAt);
    await waitFor(/New declaration active/, changedAt);
    await assert.rejects(stat(join(profile, ".code-shell/plugins/installed_plugins.json")), {
      code: "ENOENT",
    });
  } finally {
    if (dev.connected) dev.disconnect();
    const timer = setTimeout(() => dev.kill("SIGKILL"), 15_000);
    try {
      assert.equal((await exited)[0], 0);
    } finally {
      clearTimeout(timer);
    }
  }
  console.log(
    "Native plugin CLI passed scaffold, policy replay, live inspector, failed edit, code and declaration reload, and shutdown.",
  );
} finally {
  await rm(workspace, { recursive: true, force: true });
}
