import type { StateStorage } from "@cjhyy/code-shell-core/internal/storage";
import { setTimeout as delay } from "node:timers/promises";

// Electron's parent pipe may still answer when Node timers or the worker
// queue have stopped. Never use the business admission slots for this probe.
export async function checkHostHealth(
  storage: Promise<StateStorage>,
  report: (stage: "timer" | "storage" | "done" | "unavailable") => void,
) {
  report("timer");
  try {
    await delay(1);
    report("storage");
    const ok = await (await storage).request<boolean>("host/health");
    report(ok ? "done" : "unavailable");
  } catch {
    report("unavailable");
  }
}
