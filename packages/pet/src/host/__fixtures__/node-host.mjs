/* A Host in plain Node: no Electron, no Desktop. It loads the built entry and
 * supplies every service itself, then prints what one start of it observed. */
import {
  PetDispatchService,
  StoredMimiRecords,
  StoredMimiRules,
} from "../../../dist/host/index.js";

const [directory, clientMessageId] = process.argv.slice(2);
const permit = () => new Int32Array(new SharedArrayBuffer(4));
const stored = new StoredMimiRecords(directory);
const storedRules = new StoredMimiRules(directory);
const records = async (action, ...args) =>
  (await stored.run({ call: { action, args }, permit: permit() })).result;
const rules = async (method, ...args) => {
  const reply = await storedRules.run({ call: { method, args }, permit: permit() });
  if (!reply.ok) throw new Error(reply.code);
  return reply.value;
};
const restored = {
  memories: (await records("memoryList")).map(({ text }) => text),
  rules: (await rules("activeForSession", "work-session")).length,
};

const snapshot = {
  version: 1,
  generation: 1,
  workerState: "active",
  observedAt: 1,
  sessions: [],
  pending: [],
  workMemorySegments: [],
};
const runs = [];
const service = new PetDispatchService({
  metadata: { ensure: () => records("metadata") },
  aggregator: {
    getSnapshot: () => snapshot,
    resolveNavigation: async () => ({ status: "not-found" }),
  },
  hostCwd: directory,
  startWorkSession: async () => {
    throw new Error("unexpected delegation");
  },
  worker: {
    requestWorker: async (method, params) => {
      runs.push({ method, sessionId: params.sessionId, task: params.task });
      return { ok: true, result: { text: "scripted reply", reason: "completed" } };
    },
  },
});
const reply = await service.dispatch({ type: "chat", clientMessageId, message: "hello" });
if (!restored.memories.length) {
  await records("remember", "likes short reports", "user");
  await rules("upsertSessionRule", {
    sessionId: "work-session",
    createdBy: "notify-me",
    events: ["done", "failed"],
    scope: "turn",
    channel: "auto",
    attention: "always",
    target: { kind: "owner" },
    origin: "user",
    armedAt: Date.now(),
  });
}
process.stdout.write(
  JSON.stringify({
    electron: process.versions.electron ?? null,
    petSessionId: await service.getSessionId(),
    restored,
    reply,
    runs,
  }),
);
