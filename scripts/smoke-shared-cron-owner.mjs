// Real Node and Bun processes contend for one isolated definition file.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

assert(process.env.CODE_SHELL_TEST_HOME, "Use run-isolated-node-smoke.mjs");
const root = await mkdtemp(join(process.env.CODE_SHELL_TEST_HOME, "cron-election-"));
const file = join(root, "cron.json");
const worker = fileURLToPath(new URL("./fixtures/shared-cron-owner.mjs", import.meta.url));
const children = [];
async function wait(check, label, ms = 18000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 35));
  }
  throw Error("Timed out waiting for " + label);
}
async function launch(runtime, role = "private") {
  const proc = spawn(runtime, [worker, file, role], { stdio: ["pipe", "pipe", "pipe"] });
  children.push(proc);
  const frames = [];
  let seq = 0,
    diagnostics = "";
  proc.stderr.on("data", (chunk) => (diagnostics = (diagnostics + chunk).slice(-1200)));
  proc.on("error", (error) => {
    diagnostics = error.message;
  });
  createInterface({ input: proc.stdout }).on("line", (line) => {
    if (line.startsWith("{")) frames.push(JSON.parse(line));
  });
  const frame = (fn) =>
    wait(() => {
      const found = frames.find(fn);
      if (!found && (!proc.pid || proc.exitCode !== null || proc.signalCode))
        throw Error("Fixture exited: " + diagnostics);
      return found;
    }, "fixture response");
  const ready = await frame((e) => e.event === "ready");
  assert.equal(ready.pid, proc.pid);
  return {
    proc,
    frames,
    ready,
    event: (name, id) => frame((e) => e.event === name && e.jobId === id),
    async call(action, id, options) {
      const n = ++seq;
      proc.stdin.write(JSON.stringify({ n, action, id, options }) + "\n");
      return (await frame((e) => e.n === n)).value;
    },
  };
}
try {
  await mkdir(root, { recursive: true });
  const first = await launch(process.execPath);
  const other = await launch("bun");
  assert.equal(first.ready.leader, true);
  assert.equal(other.ready.leader, false);
  const manual = await first.call("create", null, { prompt: "hold" });
  assert.equal(await other.call("run", manual), true);
  const manualStart = await other.event("start", manual);
  assert.match(manualStart.triggerId, /^[a-f0-9-]{36}$/);
  assert.equal(await first.call("run", manual), false);
  await other.call("release", manual);
  assert.equal((await other.event("job_end", manual)).triggerId, manualStart.triggerId);
  const at = Date.now() + 1800;
  const interrupted = await other.call("create", null, {
    schedule: "once",
    prompt: "hold",
    job: {
      once: true,
      runAt: at,
      missedPolicy: "fire-once",
      catchUpUntil: at + 60000,
    },
  });
  const original = await first.event("start", interrupted);
  assert.equal(
    other.frames.some((e) => e.event === "start" && e.jobId === interrupted),
    false,
  );
  if (process.platform !== "win32") {
    // A blocked event loop (including OS suspension) remains the elected owner.
    assert(first.proc.kill("SIGSTOP"));
    await new Promise((resolve) => setTimeout(resolve, 7000));
    assert.equal(await other.call("leader"), false);
    assert.equal(await other.call("run", interrupted), false);
  }
  const exited = new Promise((resolve) => first.proc.once("exit", resolve));
  assert(first.proc.kill("SIGKILL"));
  await exited;
  await wait(() => other.call("leader"), "surviving scheduler election");
  const recovered = await wait(async () => {
    const row = await other.call("get", interrupted);
    return row?.lastExecution?.status === "interrupted" && row;
  }, "original one-shot receipt");
  assert.equal(recovered.enabled, false);
  assert.equal(recovered.lastExecution.id, original.triggerId);
  assert.equal(
    other.frames.some((e) => e.event === "start" && e.jobId === interrupted),
    false,
  );
  const next = await other.call("create", null, { schedule: "300", job: { once: true } });
  await other.event("job_end", next);
  await wait(
    () =>
      readFile(file, "utf8").then((raw) => !JSON.parse(raw).jobs.some((job) => job.id === next)),
    "one-shot retirement",
  );
  const records = [];
  const history = file + ".triggers";
  for (const name of (await readdir(history)).filter((n) => n.endsWith(".jsonl")))
    records.push(
      ...(await readFile(join(history, name), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
    );
  const read = (id) => records.filter((r) => r.jobId === id);
  assert.deepEqual(
    read(interrupted).map((e) => e.status),
    ["started", "unknown"],
  );
  assert.deepEqual(
    read(manual).map((e) => e.status),
    ["started", "completed"],
  );
  assert.deepEqual(
    read(next).map((e) => e.status),
    ["started", "completed"],
  );
  assert.equal(new Set(records.map((r) => r.id)).size, 3);
  await other.call("exit");
  const generic = await launch(process.execPath, "tui");
  const bound = await generic.call("create", null, {
    schedule: "500",
    job: { once: true, resumeSessionId: "original-conversation" },
  });
  assert.equal(await generic.call("run", bound), false);
  const desktop = await launch("bun", "desktop");
  await wait(() => desktop.call("leader"), "desktop capability handover");
  const admitted = await desktop.event("job_end", bound);
  assert(admitted.triggerId);
  assert(!generic.frames.some((event) => event.event === "start" && event.jobId === bound));
  await desktop.call("exit");
  await wait(() => generic.call("leader"), "generic scheduler regains an idle store");
  console.log(
    "PASS: Node and Bun elected one clock, fenced a concurrent manual run, recovered a killed owner without replay, persisted all three occurrence IDs, and handed a bound session to its capable host.",
  );
} finally {
  await Promise.all(
    children
      .filter((p) => p.exitCode === null && !p.signalCode)
      .map(
        (proc) =>
          new Promise((resolve) => {
            proc.once("exit", resolve);
            proc.kill("SIGKILL");
          }),
      ),
  );
  await rm(root, { recursive: true, force: true });
}
