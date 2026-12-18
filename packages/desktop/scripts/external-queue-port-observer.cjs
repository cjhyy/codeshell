/**
 * Loaded into Main by the background queue acceptance. It forwards every frame
 * between the renderer and Desktop Host unchanged and records only structured
 * metadata, so the acceptance can assert receipts and status counts without
 * reading prose or altering what the workbench receives.
 */
/* global require */
// eslint-disable-next-line @typescript-eslint/no-require-imports -- Main --require bootstrap needs Electron's CJS entry.
const { app, MessageChannelMain } = require("electron");

const calls = (globalThis.externalQueueFrames = []);
const watched = (method) =>
  method === "agent/run" || method === "external/start" || method?.startsWith("session-v2/");

app.once("browser-window-created", (_, win) => {
  const proto = Object.getPrototypeOf(win.webContents.mainFrame);
  const post = proto.postMessage;
  proto.postMessage = function (channel, generation, transfer) {
    if (channel !== "desktop-host:port" || this !== win.webContents.mainFrame)
      return post.apply(this, arguments);
    const [host] = transfer;
    const { port1: client, port2: page } = new MessageChannelMain();
    const pending = new Map();
    client.on("message", ({ data, ports }) => {
      const { method, id, params: p } = data ?? {};
      if (id != null && watched(method)) {
        const call = {
          generation,
          method,
          sessionId: p?.sessionId,
          subscriptionId: p?.subscriptionId,
          inputId: p?.inputId ?? p?.clientMessageId,
        };
        calls.push(call);
        pending.set(id, call);
      }
      host.postMessage(data, ports);
    });
    host.on("message", ({ data, ports }) => {
      const call = data?.id != null ? pending.get(data.id) : undefined;
      if (call) {
        pending.delete(data.id);
        const r = data.result;
        call.error = data.error?.code;
        call.status = r?.receipt?.status ?? r?.status;
        call.receipt = r?.receipt?.inputId;
        call.turnId = r?.receipt?.turnId;
        call.subscriptionId ??= r?.subscriptionId;
        call.session = r?.session?.sessionId ?? r?.sessionId;
      } else if (data?.id == null && data?.method?.startsWith("session-v2/")) {
        const status = data.params?.status;
        calls.push({
          generation,
          method: data.method,
          subscriptionId: data.params?.subscriptionId,
          sessionId: data.params?.sessionId ?? status?.sessionId,
          runState: status?.runState,
          reason: data.params?.reason,
          tasks: status?.backgroundTasks?.map((task) => task.kind),
        });
      }
      client.postMessage(data, ports);
    });
    host.once("close", () => client.close());
    client.once("close", () => host.close());
    host.start();
    client.start();
    return post.call(this, channel, generation, [page]);
  };
});
