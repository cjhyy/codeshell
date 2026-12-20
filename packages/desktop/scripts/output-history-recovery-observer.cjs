/* global module */
// Main-process observer for the output-history recovery acceptance only.
// Records the order of recovery status/plan reads, reset notices and the
// workbench port's v3 reads. It forwards every message unchanged.
(function observeRecoveryOrder({ app, MessageChannelMain, ipcMain }) {
  const events = (globalThis.outputRecoveryOrder = []);
  const handle = ipcMain.handle;
  ipcMain.handle = function (channel, fn) {
    if (channel !== "sessions:outputRecoveryPlan") return handle.apply(this, arguments);
    return handle.call(this, channel, async function (...args) {
      const kind = args[1]?.read === "status" ? "status" : "plan";
      events.push("begin " + kind);
      try {
        return await fn.apply(this, args);
      } finally {
        events.push("end " + kind);
      }
    });
  };
  app.on("web-contents-created", (_, contents) => {
    const send = contents.send;
    contents.send = function (name) {
      if (name === "sessions:outputHistoryReset") events.push("history reset");
      return send.apply(this, arguments);
    };
  });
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
        const method = data?.method;
        if (
          data?.id != null &&
          (method === "agent/run" ||
            (typeof method === "string" && method.startsWith("session-v2/")))
        ) {
          events.push("request " + method);
          pending.set(data.id, method);
        }
        host.postMessage(data, ports);
      });
      host.on("message", ({ data, ports }) => {
        const method = pending.get(data?.id);
        if (method) {
          pending.delete(data.id);
          events.push("reply " + method + " " + (data.error?.code ?? "ok"));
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
})(module.require("electron"));
