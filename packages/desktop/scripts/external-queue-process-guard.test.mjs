import assert from "node:assert/strict";
import child from "node:child_process";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { installExternalCliFixture } from "./external-cli-fixture.mjs";

test("the queue guard refuses missing receipts and same-path replacements before spawn", async () => {
  const home = realpathSync(process.env.HOME);
  assert.ok(process.env.CODE_SHELL_TEST_HOME?.startsWith(home + "/"));
  const cli = await installExternalCliFixture(join(home, "external-cli"));
  Object.assign(process.env, cli.environment, {
    CODE_SHELL_EXTERNAL_CLI_DIR: cli.bin,
    CODESHELL_QUEUE_CLI_IDENTITY: cli.identity,
  });
  let launches = 0;
  // Even the unguarded implementation can only reach this inert spy.
  child.ChildProcess.prototype.spawn = () => ++launches;
  await import("./external-queue-process-guard.mjs");
  const command = join(cli.bin, "claude");
  const spawn = (file) =>
    child.ChildProcess.prototype.spawn.call({}, { file, args: [file, "--mcp-config", "fixture"] });
  assert.throws(() => spawn("claude"));
  assert.throws(() => spawn("/usr/local/bin/claude"));
  assert.throws(() => spawn(command), /receipt|permit/i);
  const receipt = join(home, "queue-launches.jsonl");
  const ready = readFileSync(receipt, "utf8");
  const main = process.ppid;
  writeFileSync(join(home, "queue-permit.json"), JSON.stringify({ main, host: process.pid }));
  assert.throws(() => spawn(command), /receipt/i);
  writeFileSync(receipt, ready + JSON.stringify({ ready: main }) + "\n");
  spawn(command);
  writeFileSync(command, "#!/bin/sh\nexit 0\n");
  assert.throws(() => spawn(command), /identity/i);
  assert.equal(launches, 1);
});
