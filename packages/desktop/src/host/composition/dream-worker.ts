import { parentPort, workerData } from "node:worker_threads";
import { runDream } from "../../main/dream-service.js";
import { registerProjectSettingsTrust } from "../../main/project-settings-trust.js";
import { skipCurrentDirectoryForPrograms } from "@cjhyy/code-shell-core/internal/programs";

skipCurrentDirectoryForPrograms();
registerProjectSettingsTrust();
const port = parentPort;
if (!port) throw new Error("Manual Dream requires its Host worker port");
const { level, cwd, permit } = workerData;
const controller = new AbortController();
port.on("message", (message) => {
  if (message === "cancel") controller.abort();
});

try {
  if (Atomics.load(permit, 0) < 0) controller.abort();
  controller.signal.throwIfAborted();
  const result = await runDream(level, cwd, controller.signal);
  controller.signal.throwIfAborted();
  port.postMessage({ result });
} catch (error) {
  port.postMessage({ error: error instanceof Error ? error.message : String(error) });
} finally {
  port.close();
}
