import { parentPort, workerData } from "node:worker_threads";
import { StoredDesktopOutput, type OutputMutation } from "./stored-output.js";

/**
 * The Host's output lane. Session output appends and snapshot reads run here,
 * strictly in order, so they never queue behind index reconciliation or
 * business commits on the shared storage thread.
 */
const port = parentPort;
if (!port) throw new Error("Output lane requires a parent");
const output = new StoredDesktopOutput((workerData as { sessionsRoot: string }).sessionsRoot);
let tail = Promise.resolve();
port.on("message", (message: { id: number; command: string; payload: unknown }) => {
  tail = tail.then(async () => {
    try {
      let value: unknown;
      if (message.command === "output/mutate")
        value = await output.mutate(message.payload as OutputMutation);
      else if (message.command === "output/snapshot") {
        const { sessionId, sinceSeq } = message.payload as { sessionId: string; sinceSeq?: number };
        value = output.snapshots.get(sessionId, sinceSeq);
      } else throw new Error("Unknown output lane command");
      port.postMessage({ id: message.id, value });
    } catch (error) {
      port.postMessage({
        id: message.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });
});
