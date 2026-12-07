import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PetImmediateTurn } from "../../src/main/pet/pet-immediate-turn.js";
import { PetLongTaskCoordinator } from "../../src/main/pet/pet-long-task-coordinator.js";
import { PetLongTaskStore } from "../../src/main/pet/pet-long-task-store.js";
import {
  petDelegationClientMessageId,
  petDelegationSessionId,
} from "../../src/main/pet/pet-work-delegation-host.js";
import { mimiTurnStores } from "../../src/shared/mimi-turn-storage.js";
import { storedMimiTurns } from "../../src/host/composition/mimi-turn-storage.js";

const [directory, boundary, mode] = process.argv.slice(2);
assert.ok(directory && boundary && mode);
function stopAfter(step: string) {
  // The parent restarts an entirely new Host after this durable write. No shutdown handlers run.
  if (mode === "terminate" && step === boundary) process.exit(86);
}
const physical = join(directory, "target.jsonl");
const store = new PetLongTaskStore(join(directory, "tasks.json"));
const hostStorage = storedMimiTurns(directory);
const { receipts } = mimiTurnStores(async (cmd) => {
  const result = await hostStorage({ cmd, permit: new Int32Array(new SharedArrayBuffer(4)) });
  if (cmd.action === "prepareDelegation") stopAfter("registered");
  if (cmd.action === "claim") stopAfter("claimed");
  if (cmd.action === "complete") stopAfter("recorded");
  return result;
});
const coordinator = new PetLongTaskCoordinator({
  store,
  worker: {
    hasLiveWorker: () => false,
    requestWorker: async () => {
      throw Error("Unexpected worker control");
    },
  },
  projection: {
    subscribe: () => () => {},
    getSnapshot: () => ({
      version: 1,
      generation: 1,
      workerState: "active",
      sessions: [],
      pending: [],
      observedAt: 1,
      workMemorySegments: [],
    }),
  },
  launcher: {
    start: async (request) => {
      const sessionId = petDelegationSessionId(request.clientMessageId);
      const clientMessageId = petDelegationClientMessageId(request.clientMessageId);
      appendFileSync(
        physical,
        JSON.stringify({
          type: "session_started",
          sessionId,
          clientMessageId,
          runId: "target-run",
          promptTokens: 0,
        }) + "\n",
      );
      stopAfter("admitted");
      return { sessionId, cwd: directory };
    },
  },
});
await coordinator.start();
const turn = await PetImmediateTurn.open({
  sessionId: "manager",
  messageId: "original-input",
  route: "desktop",
  cwd: directory,
  workspaces: new Map([["one", directory]]),
  reusable: new Map(),
  disclosed: [],
  current: () => true,
  attachments: async () => [],
  refreshWorkspace: async () => true,
  refreshSession: async () => false,
  readTask: async (id) => store.get(id),
  native: async () => true,
  control: async () => {
    throw Error("Unexpected control");
  },
  start: (input) => coordinator.startDelegation(input),
  receipts,
});
const dispatch = () =>
  turn.request("manager", {
    token: turn.token,
    callId: "tool-call",
    delegation: { workspaceId: "one", objective: "Read a local note" },
  });
try {
  if (mode === "replay" && (boundary === "admitted" || boundary === "claimed")) {
    await assert.rejects(dispatch(), /awaiting confirmation/);
    if (boundary === "claimed") {
      assert.equal(existsSync(physical), false);
      assert.equal(store.getSnapshot().tasks.length, 0);
      process.exit(0);
    }
    const [event] = readFileSync(physical, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    await coordinator.observeSessionEvent(event.sessionId, event, []);
  }
  const first = await dispatch();
  assert.equal((await dispatch()).taskId, first.taskId);
  assert.equal(store.getSnapshot().tasks.length, 1);
  assert.equal(readFileSync(physical, "utf8").trim().split("\n").length, 1);
  const task = store.get(first.taskId);
  assert.equal(task?.sessionId, first.sessionId);
  assert.equal(task?.clientMessageId, first.clientMessageId);
  assert.equal((await turn.outcomes())[0]?.taskId, first.taskId);
} finally {
  coordinator.stop();
}
