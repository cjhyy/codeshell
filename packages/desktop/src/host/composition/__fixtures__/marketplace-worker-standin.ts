// Stands in for marketplace-worker.ts: no network, no real configuration.
// An input naming "gate:<path>" waits until that file exists before it writes.
import { existsSync } from "node:fs";
import { parentPort } from "node:worker_threads";

parentPort!.on(
  "message",
  async ({
    id,
    method,
    input,
    permit,
  }: {
    id: number;
    method: string;
    input: Record<string, string>;
    permit?: Int32Array;
  }) => {
    if (method === "drain") return parentPort!.postMessage({ id });
    const value = Object.values(input)[0] ?? "";
    if (value === "fail")
      return parentPort!.postMessage({ id, error: "Fixture source is invalid" });
    if (value.startsWith("gate:"))
      while (!existsSync(value.slice(5))) await new Promise((resolve) => setTimeout(resolve, 5));
    // The real writers claim the document's one-shot permit inside their write.
    if (!permit || Atomics.compareExchange(permit, 0, 0, 1) !== 0)
      return parentPort!.postMessage({ id, error: "Document write was revoked" });
    parentPort!.postMessage({
      id,
      value: { ok: true, method, input },
      commands: method !== "marketplace/refresh",
    });
  },
);
