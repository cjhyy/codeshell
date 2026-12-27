import { parentPort } from "node:worker_threads";
import { registerProjectSettingsTrust } from "../../main/project-settings-trust.js";
import { recoverStartupMemory } from "./startup-memory.js";
import { skipCurrentDirectoryForPrograms } from "@cjhyy/code-shell-core/internal/programs";

skipCurrentDirectoryForPrograms();
registerProjectSettingsTrust();
const port = parentPort;
if (!port) throw new Error("Startup memory extraction requires its Host worker");
const controller = new AbortController();
port.on("message", (value) => {
  if (value === "cancel") controller.abort();
});
try {
  const attempted = await recoverStartupMemory(controller.signal);
  port.postMessage({ attempted });
} finally {
  port.close();
}
