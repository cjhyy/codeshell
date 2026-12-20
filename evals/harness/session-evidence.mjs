// Executed by Playwright in the isolated packaged app. The workbench owns the
// handshake and subscriptions. Send only evidence reads on that same port.
export function installEvidenceReader({ BrowserWindow, MessageChannelMain }) {
  const win = BrowserWindow.getAllWindows()[0];
  const proto = Object.getPrototypeOf(win.webContents.mainFrame);
  const post = proto.postMessage;
  proto.postMessage = function (channel, message, transfer) {
    if (
      channel !== "desktop-host:port" ||
      this !== win.webContents.mainFrame ||
      transfer?.length !== 1
    )
      return post.apply(this, arguments);
    const [host] = transfer;
    const { port1: client, port2: page } = new MessageChannelMain();
    const pending = new Map();
    let hello,
      hostId,
      serial = 0;
    client.on("message", ({ data, ports }) => {
      if (data.method === "initialize" && data.params?.sessionVersions?.includes(3))
        hello = data.id;
      host.postMessage(data, ports);
    });
    host.on("message", ({ data, ports }) => {
      if (hello != null && data.id === hello && data.result?.sessionVersion === 3)
        hostId = data.result.hostId;
      const finish = pending.get(data.id);
      if (finish) finish(data);
      else client.postMessage(data, ports);
    });
    host.once("close", () => {
      client.close();
      for (const finish of pending.values()) finish({ error: { code: "closed" } });
    });
    client.once("close", () => host.close());
    host.start();
    client.start();
    const read = (method, params) =>
      new Promise((resolve, reject) => {
        if (!hostId) throw new Error("Workbench handshake incomplete");
        const id = "eval-read-" + ++serial;
        const timeout = setTimeout(() => finish({ error: { code: "timeout" } }), 10000);
        function finish({ error, result }) {
          clearTimeout(timeout);
          pending.delete(id);
          if (error) reject(new Error(method + " " + error.code));
          else resolve(result);
        }
        pending.set(id, finish);
        host.postMessage({ jsonrpc: "2.0", id, method, params: { hostId, ...params } });
      });
    globalThis.readSessionEvidence = async (sessionId) => {
      const open = () =>
        read("session-v2/sessions/open", {
          sessionId,
          initialTurnsPage: { itemsView: "notLoaded" },
        });
      const { incarnation, watermark, session } = await open();
      const items = [];
      let cursor;
      do {
        const result = await read("session-v2/items/list", {
          sessionId,
          ...(cursor && { cursor }),
        });
        items.push(...result.data);
        cursor = result.nextCursor;
      } while (cursor);
      const end = await open();
      if (incarnation !== end.incarnation || watermark !== end.watermark) return null;
      return { sessionId, incarnation, watermark, runState: session.runState, items };
    };
    return post.call(this, channel, message, [page]);
  };
}

export async function readPetInputs(win, id) {
  return win.evaluate(async (sessionId) => {
    const users = [];
    let beforeSeq;
    for (;;) {
      const page = await window.codeshell.pet.readChat(
        beforeSeq === undefined ? {} : { beforeSeq },
      );
      if (page.petSessionId !== sessionId) throw new Error("Mimi session changed");
      users.unshift(...page.entries.filter((row) => row.who === "you").map((row) => row.id));
      if (!page.hasMore) return users;
      if (page.oldestSeq === undefined || (beforeSeq !== undefined && page.oldestSeq >= beforeSeq))
        throw new Error("Invalid Mimi cursor");
      beforeSeq = page.oldestSeq;
    }
  }, id);
}
