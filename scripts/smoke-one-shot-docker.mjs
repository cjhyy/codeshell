import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const launch = promisify(execFile);
const baseImage = process.argv[2];
assert.match(baseImage, /^[a-z0-9][a-z0-9./:_-]*$/);
const fixture = "codeshell-one-shot-fixture:" + randomUUID();
const installation = "smoke-" + randomUUID();
const namespace = "label=io.codeshell.one-shot.installation=" + installation;
const tmp = await mkdtemp(join(tmpdir(), "codeshell-one-shot-"));
const docker = async (...args) =>
  (await launch("docker", args, { timeout: 15_000, encoding: "utf8" })).stdout.trim();
let imageSource;
let tasks;

async function until(operation, accept) {
  const timeout = AbortSignal.timeout(30_000);
  for (;;) {
    const result = await operation();
    if (accept(result)) return result;
    await pause(200, undefined, { signal: timeout });
  }
}

try {
  // The source image contains the real controller. The fixture overrides only
  // the container entrypoint so the same lifecycle runs without model access.
  const worker = `
    (async () => {
      const chunks = [];
      for await (const chunk of process.stdin) chunks.push(chunk);
      const task = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (task.prompt === "wait") setInterval(() => {}, 500);
      else console.log(JSON.stringify({ type: "result", text: task.prompt }));
    })();
  `;
  const build = spawnSync("docker", ["build", "--network=none", "-q", "-t", fixture, "-"], {
    input: `FROM ${baseImage}\nENTRYPOINT ${JSON.stringify(["node", "-e", worker])}\n`,
    stdio: ["pipe", "inherit", "inherit"],
    timeout: 90_000,
  });
  assert.equal(build.status, 0, "Build the one-shot Docker fixture");
  imageSource = await docker("create", baseImage);
  const server = imageSource + ":/opt/codeshell/packages/server";
  // Preserve the image's package and relative imports when the controller
  // runs on the host that owns the Docker socket.
  await docker("cp", server + "/package.json", join(tmp, "package.json"));
  await docker("cp", server + "/dist", join(tmp, "dist"));

  const controllerPath = join(tmp, "dist", "project-runtime", "one-shot.js");
  const { OneShotTasks } = await import(pathToFileURL(controllerPath).href);
  const image = await docker("image", "inspect", fixture, "--format", "{{.Id}}");
  tasks = new OneShotTasks(join(tmp, "receipts"), installation, { image, owners: ["a", "b"] });
  await tasks.recover();
  const doneId = randomUUID();
  await tasks.start("a", doneId, { prompt: "done" }, async () => {});
  const done = await until(
    () => tasks.get("a", doneId),
    (item) => item.state !== "running",
  );
  assert.equal(done.state, "succeeded");
  assert.deepEqual(JSON.parse(done.journal), { type: "result", text: "done" });
  assert.equal(await docker("ps", "-aq", "--filter", namespace), "");

  const cancelId = randomUUID();
  await tasks.start("b", cancelId, { prompt: "wait" }, async () => {});
  await until(() => docker("ps", "-q", "--filter", namespace), Boolean);
  await assert.rejects(tasks.cancel("a", cancelId), /Task not found/);
  const cancelled = await tasks.cancel("b", cancelId);
  assert.equal(cancelled.state, "cancelled");
  assert.equal(cancelled.cleanupPending, undefined);
  assert.equal(await docker("ps", "-aq", "--filter", namespace), "");
  await tasks.recover();
  assert.equal((await tasks.get("a", doneId)).journal, done.journal);
} finally {
  try {
    await tasks?.close();
    await tasks?.recover();
  } finally {
    if (imageSource) await docker("rm", "-v", imageSource).catch(() => {});
    await docker("image", "rm", fixture).catch(() => {});
    await rm(tmp, { recursive: true, force: true });
  }
}
