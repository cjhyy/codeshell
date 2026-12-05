/** Exercise the built Host worker, real disk leases and the API accounting path on loopback. */
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { SessionManager, UsageLedger } from "@cjhyy/code-shell-core";
import { startMockProviderServer } from "./mock-provider-server.mjs";

const home = await mkdtemp(join(tmpdir(), "codeshell-memory-recovery-"));
const data = join(home, ".code-shell");
const storage = join(data, "sessions");
const project = join(home, "project");
const started = Promise.withResolvers(),
  release = Promise.withResolvers();
const workers = new Set();
const calls = [];
const api = await startMockProviderServer({
  scriptResponse: async (request) => {
    calls.push(request);
    started.resolve();
    await release.promise;
    return { text: "[]" };
  },
});
function runWorker() {
  const worker = new Worker(new URL("../out/main/startup-memory-worker.mjs", import.meta.url), {
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      CODE_SHELL_HOME: data,
      CODE_SHELL_TEST_HOME: data,
    },
  });
  workers.add(worker);
  return new Promise((resolve, reject) => {
    let receipt;
    worker.once("message", (message) => {
      receipt = message;
    });
    worker.once("error", reject);
    worker.once("exit", (code) => {
      workers.delete(worker);
      if (code !== 0 || !receipt)
        reject(new Error("Memory worker exited without a receipt: " + code));
      else resolve(receipt.attempted);
    });
  });
}
let timeout;
try {
  await mkdir(data);
  await mkdir(project);
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({
      modelConnections: [
        {
          id: "local",
          tag: "text",
          catalogId: "deepseek",
          credentialId: "fixture",
          model: "deepseek-v4-flash",
        },
      ],
      credentials: [
        { id: "fixture", catalogId: "deepseek", apiKey: "fixture", baseUrl: api.baseUrl },
      ],
      defaults: { text: "local" },
    }),
  );
  const sessions = new SessionManager(storage);
  const ledger = new UsageLedger({ sessionsRoot: storage });
  let last;
  const age = new Date(Date.now() - 45 * 60_000);
  for (const [id, provider] of [
    ["native", "openai"],
    ["external", "codex"],
  ]) {
    const bundle = sessions.create(project, "deepseek-v4-flash", provider, id, null, "desktop");
    for (let i = 0; i < 8; i++) {
      const message = bundle.transcript.append("message", {
        role: i % 2 ? "assistant" : "user",
        content: id + " fixture turn " + i,
      });
      if (id === "native") last = message.id;
    }
    sessions.updateSessionState(id, {
      modelConnectionId: "local",
      ...(id === "external" ? { costState: ledger.sessionState(id, storage) } : {}),
    });
    // Materialize an idle session, including the event times and the run's metadata.
    const stateFile = join(storage, id, "state.json");
    const state = JSON.parse(await readFile(stateFile, "utf8"));
    await writeFile(
      stateFile,
      JSON.stringify({
        ...state,
        status: "completed",
        startedAt: age.getTime() - 60_000,
        runActivityAt: age.getTime(),
      }),
    );
    const path = join(storage, id, "transcript.jsonl");
    const events = bundle.transcript
      .getEvents()
      .map((event) =>
        JSON.stringify({ ...event, timestamp: age.getTime() - 100 + event.turnNumber }),
      );
    await writeFile(path, events.join("\n") + "\n");
    await utimes(path, age, age);
  }
  const first = runWorker();
  const deadline = new Promise((_, reject) => {
    timeout = setTimeout(() => reject(new Error("Worker model request timed out")), 25_000);
  });
  // Surface worker startup errors without waiting for a request which will never arrive.
  await Promise.race([
    started.promise,
    first.then(() => {
      throw new Error("No native model call");
    }),
    deadline,
  ]);
  assert.equal(await runWorker(), 0);
  assert.equal(calls.length, 1);
  sessions.updateSessionState("native", { title: "edited during extraction" });
  release.resolve();
  assert.equal(await first, 1);
  const cursor = sessions.readSessionState("native")?.memoryCursor;
  assert.equal(cursor?.eventId, last);
  assert.equal(sessions.readSessionState("native")?.title, "edited during extraction");
  assert.equal(sessions.readSessionState("external")?.memoryCursor, undefined);
  assert.equal(await runWorker(), 0);
  assert.deepEqual(sessions.readSessionState("native")?.memoryCursor, cursor);
  assert.equal(calls.length, 1);
  assert.ok(JSON.stringify(calls[0].messages).includes("native fixture turn 7"));
  assert.ok(!JSON.stringify(calls[0].messages).includes("external fixture turn"));
  assert.ok(ledger.adoptSession("native", sessions.readSessionState("native").costState, storage));
  const cost = ledger.summary({ scope: "session", sessionId: "native" }, storage);
  assert.equal(cost.requests, 1);
  assert.equal(cost.byPurpose.find((entry) => entry.purpose === "aux_summary")?.requests, 1);
  assert.ok(cost.totalTokens > 0);
  assert.ok((await readFile(join(storage, "native", "transcript.jsonl"), "utf8")).includes(last));
  console.log(
    "Startup memory: three real workers, one loopback request and one billed receipt; cursor preserved on restart.",
  );
} finally {
  clearTimeout(timeout);
  release.resolve();
  await Promise.allSettled([...workers].map((worker) => worker.terminate()));
  await api.close();
  await rm(home, { recursive: true, force: true });
}
