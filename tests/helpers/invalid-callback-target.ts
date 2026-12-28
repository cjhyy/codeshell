import { Server, type IncomingMessage } from "node:http";

// Bun normalizes repeated slashes before dispatch. Supply Node's request
// target at the request boundary for this fixture alone.
export async function invalidCallbackStatus(origin: string) {
  const emit = Server.prototype.emit;
  const path = "/invalid-target-" + crypto.randomUUID();
  Server.prototype.emit = function (this: Server, event: string | symbol, ...args: unknown[]) {
    if (event === "request") {
      const request = args[0] as IncomingMessage;
      if (request.url === path) request.url = "//";
    }
    return Reflect.apply(emit, this, [event, ...args]);
  };
  try {
    const response = await fetch(origin + path, { signal: AbortSignal.timeout(1500) });
    await response.text();
    return response.status;
  } finally {
    Server.prototype.emit = emit;
  }
}
