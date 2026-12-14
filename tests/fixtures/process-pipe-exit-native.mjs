import assert from "node:assert/strict";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { registerNativeCli } from "../helpers/registered-native-cli.ts";
import { installFixtureNetworkGuard } from "../helpers/network-fixture.ts";
const guard = installFixtureNetworkGuard();
const { roomProcessTransport } =
  await import("../../packages/host/src/services/external-rooms/room-process-owner.ts");
const { ResidentAgentProcess } =
  await import("../../packages/coding/src/external-runtimes/legacy-rooms/resident-agent.ts");
const { CodexRoomAgent } =
  await import("../../packages/coding/src/external-runtimes/legacy-rooms/codex-room-agent.ts");
const { execFileNoThrow } = await import("../../packages/core/src/utils/execFileNoThrow.ts");
const { runCliLinkCommand } = await import("../../packages/core/src/links/cli.ts");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const waitFor = async (predicate, timeout = 5000) => {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Native fixture timed out");
    await sleep(10);
  }
};
const root = process.cwd();
const holdersPath = join(root, "holders");
const holderStdioPath = join(root, "holder-stdio");
const command = join(root, "fake-cli");
const node = realpathSync.native(process.execPath);
// The CLI backgrounds a grandchild that inherits stdin/stdout/stderr, then exits. The holder is
// this verified Node binary running a fixed timer, not a system `sleep`: some distributions ship
// `sleep` as a multicall binary whose real path is neither /bin/sleep nor /usr/bin/sleep, and the
// old executable check made the CLI throw before it wrote any output. The CLI records its stdout
// identity next to the holder pid; the holder records the stdout it inherited.
const HOLDER_MS = 20_000;
const holderScript = [
  "setTimeout(() => {}, " + HOLDER_MS + ");",
  'const { appendFileSync, fstatSync } = require("node:fs");',
  "const out = fstatSync(1, { bigint: true });",
  'appendFileSync("holder-stdio", JSON.stringify({ pid: process.pid, dev: String(out.dev),' +
    ' ino: String(out.ino), pipe: out.isFIFO() || out.isSocket() }) + "\\n");',
].join(" ");
const script = `
import { spawn } from "node:child_process";
import { appendFileSync, fstatSync, realpathSync } from "node:fs";
if (realpathSync(process.execPath) !== ${JSON.stringify(node)})
  throw Error("Unexpected stdio-holder executable");
const holder = spawn(process.execPath, ["-e", ${JSON.stringify(holderScript)}], { stdio: "inherit" });
holder.unref();
const out = fstatSync(1, { bigint: true });
appendFileSync("holders", JSON.stringify({ pid: holder.pid, dev: String(out.dev), ino: String(out.ino) }) + "\\n");
if (process.argv.includes("exec")) {
  process.stdout.write(JSON.stringify({type:"turn.completed"}) + "\\n");
} else {
  process.stdout.write(JSON.stringify({type:"assistant",message:{content:[{type:"text",text:"bye"}]}}) + "\\n");
}
`;
const source = "#!" + node + "\n" + script;
writeFileSync(command, source, { flag: "wx", mode: 0o755 });
const readLines = (path) =>
  existsSync(path)
    ? readFileSync(path, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
/** Every launched CLI left a live grandchild that still holds that CLI's stdout pipe. */
const assertHoldersStillHoldPipes = async (expected, label) => {
  await waitFor(() => readLines(holdersPath).length >= expected);
  const launched = readLines(holdersPath);
  await waitFor(() => readLines(holderStdioPath).length >= launched.length);
  const held = new Map(readLines(holderStdioPath).map((record) => [record.pid, record]));
  assert.equal(launched.length, expected, label + ": CLI launches");
  for (const cli of launched) {
    const holder = held.get(cli.pid);
    assert.ok(holder, label + ": no stdio record from holder " + cli.pid);
    assert.equal(holder.pipe, true, label + ": holder stdout is not a pipe");
    assert.deepEqual([holder.dev, holder.ino], [cli.dev, cli.ino], label + ": holder pipe");
    assert.ok(isAlive(cli.pid), label + ": holder " + cli.pid + " exited before the room settled");
  }
};
const big = "x".repeat(8 * 1024 * 1024);
const exitsWithoutReading = ["-e", "process.stdout.write('ok')"];
const restoreCli = registerNativeCli(command, source, exitsWithoutReading[1]);
try {
  // Native Node reports EPIPE here; Bun does not, so only this run guards it.
  assert.deepEqual(
    await execFileNoThrow(process.execPath, exitsWithoutReading, { input: big, timeout: 5000 }),
    { code: 0, stdout: "ok", stderr: "" },
  );
  const linked = await runCliLinkCommand("github", process.execPath, exitsWithoutReading, {
    timeoutMs: 5000,
    input: big,
  });
  assert.equal(linked.stdout, "ok");

  const residentEvents = [];
  const resident = new ResidentAgentProcess({
    process: roomProcessTransport(),
    command,
    cwd: root,
    permissionMode: "default",
    onEvent: (event) => residentEvents.push(event),
  });
  resident.start();
  await waitFor(() => residentEvents.some((event) => event.type === "exit"));
  assert.ok(
    residentEvents.some((event) => event.type === "text" && event.text === "bye"),
    "resident events: " + JSON.stringify(residentEvents),
  );
  assert.equal(resident.isRunning(), false);
  await assertHoldersStillHoldPipes(1, "resident");

  const codexEvents = [];
  const codex = new CodexRoomAgent({
    process: roomProcessTransport(),
    command,
    cwd: root,
    permissionMode: "default",
    onEvent: (event) => codexEvents.push(event),
  });
  codex.start();
  assert.equal(codex.send("first"), true);
  await waitFor(() => codexEvents.some((event) => event.type === "turn_end"));
  // A held pipe would leave the turn's child installed and refuse every send.
  await waitFor(() => codex.send("second"));
  await waitFor(() => codexEvents.filter((event) => event.type === "turn_end").length === 2);
  await assertHoldersStillHoldPipes(3, "codex");
  codex.stop();
  assert.equal(
    codexEvents.filter((event) => event.type === "error").length,
    0,
    "codex events: " + JSON.stringify(codexEvents),
  );
  console.log(JSON.stringify({ ok: true, residentExited: true, codexTurns: 2 }));
} finally {
  try {
    for (const { pid } of readLines(holdersPath)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
  } catch (error) {
    console.error("holder cleanup failed", error);
  }
  restoreCli();
  guard.restore();
}
