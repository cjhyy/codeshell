/** The fixture holds a completed read or an unsent save on its originating port.
 * Only operation metadata reaches the native test driver. */
export function observeMemoryPort(parent) {
  let sequence = 0;
  const gates = new Map();
  parent.on("message", ({ data, ports }) => {
    if (data?.type === "fixture-memory-release") {
      const gate = gates.get(data.id);
      gates.delete(data.id);
      gate?.(data.fail);
      return;
    }
    if (data?.type !== "bind" || ports.length !== 1) return;
    const [port] = ports;
    const pending = new Map();
    const owned = new Set();
    const post = port.postMessage.bind(port);
    const on = port.on.bind(port);
    on("close", () => {
      for (const id of owned) gates.delete(id);
      pending.clear();
    });
    port.on = (event, listener) => {
      if (event !== "message") return on(event, listener);
      return on("message", (frame) => {
        const msg = frame.data;
        if (!["memory/read", "memory/list", "memory/save"].includes(msg?.method))
          return listener(frame);
        const call = {
          channel: msg.method.replace("/", ":"),
          scope: msg.params?.scope,
          name: msg.params?.name ?? null,
        };
        const id = ++sequence;
        pending.set(msg.id, { id, call });
        if (msg.method !== "memory/save") return listener(frame);
        owned.add(id);
        gates.set(id, (fail) => {
          owned.delete(id);
          if (!fail) return listener(frame);
          pending.delete(msg.id);
          post({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32603, message: "Owned pending memory save failed" },
          });
        });
        parent.postMessage({ type: "fixture-memory-gate", id, call });
      });
    };
    port.postMessage = (message, ...args) => {
      const found = pending.get(message.id);
      if (!found) return post(message, ...args);
      pending.delete(message.id);
      const { id, call } = found;
      if (call.channel === "memory:save") {
        parent.postMessage({ type: "fixture-memory-saved", id, ok: !message.error });
        return post(message, ...args);
      }
      owned.add(id);
      gates.set(id, () => {
        owned.delete(id);
        post(message, ...args);
      });
      parent.postMessage({ type: "fixture-memory-gate", id, call, ok: !message.error });
    };
  });
}

export function observeNativeMemoryOperations(utilityProcess, state) {
  const fork = utilityProcess.fork;
  utilityProcess.fork = function (...args) {
    const child = fork.apply(this, args);
    const saves = new Map();
    child.on("message", async (message) => {
      if (message?.type === "fixture-memory-saved") {
        const call = saves.get(message.id);
        if (call) call.status = message.ok ? "committed" : "handler-error";
        saves.delete(message.id);
        state.lastActivity = Date.now();
        return;
      }
      if (message?.type !== "fixture-memory-gate") return;
      const call = { ...message.call, route: "workbench-port", status: "pending" };
      state.calls.push(call);
      state.lastActivity = Date.now();
      const gate = state.gate;
      const held = gate?.channel === call.channel && gate.name === call.name;
      if (held) {
        state.gate = null;
        await new Promise((resolve) => {
          state.release = resolve;
        });
        state.release = null;
      }
      const fail = Boolean(held && gate.fail);
      if (fail) call.status = "injected-error";
      else if (call.channel === "memory:save") saves.set(message.id, call);
      else call.status = message.ok ? "completed" : "handler-error";
      child.postMessage({ type: "fixture-memory-release", id: message.id, fail });
      state.lastActivity = Date.now();
    });
    return child;
  };
}
