// Stands in for skill-worker.ts: one write per thread, no real plugin directory.
import { parentPort, workerData } from "node:worker_threads";

const { method, input, permit } = workerData as {
  method: string;
  input: { name: string };
  permit: Int32Array;
};
if (Atomics.compareExchange(permit, 0, 0, 1) !== 0)
  parentPort!.postMessage({ error: "Document write was revoked" });
else parentPort!.postMessage({ value: { ok: true, method, name: input.name } });
