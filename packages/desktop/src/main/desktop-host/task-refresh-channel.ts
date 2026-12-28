import { MessageChannel } from "node:worker_threads";
import { taskRefreshEvents } from "../../host/composition/task-refresh-events.js";

/** The port the storage worker reports on, and the task changes the Host sends back to it. */
export function taskRefreshChannel(onDue: () => void, onTrouble: (event: unknown) => void) {
  const { port1, port2 } = new MessageChannel();
  port1.on("message", (event) => (event === "due" ? onDue() : onTrouble(event)));
  port1.unref();
  return { port: port2, changes: taskRefreshEvents(port1), close: () => port1.close() };
}
