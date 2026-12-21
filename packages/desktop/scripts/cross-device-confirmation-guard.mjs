// Synthetic pending-authority fixture. Main/preload/renderer and journal reads
// remain production code; no tool, credential, provider, or IM work is admitted.
import { appendFileSync } from "node:fs";
import { join } from "node:path";
await import("./output-history-recovery-guard.mjs");

if (process.versions.electron && process.type === "browser") {
  const { app, BrowserWindow, MessageChannelMain } = await import("electron");
  const pending = new Map();
  // The fixture owns the live waiter, including its v3 pending snapshot.
  // Take its identity only from the Host's projected question.
  const answers = new Map();
  let publishAnswer, liveQuestion;
  let revision = 0;
  const snapshot = (item) => ({
    approvals: [],
    questions: pending.has(item.requestId)
      ? [{ itemId: item.itemId, turnId: item.turnId, requestId: item.requestId }]
      : [],
  });
  const answered = (item, answer) => ({
    ...item,
    status: "completed",
    outcome: "answered",
    answer: { text: answer },
    updatedOrdinal: item.updatedOrdinal + 1,
  });
  app.once("browser-window-created", (_, win) => {
    const proto = Object.getPrototypeOf(win.webContents.mainFrame);
    const post = proto.postMessage;
    proto.postMessage = function (channel, generation, ports) {
      if (channel !== "desktop-host:port" || this !== win.webContents.mainFrame)
        return post.apply(this, arguments);
      const [host] = ports;
      const { port1: client, port2: renderer } = new MessageChannelMain();
      const reads = new Map(),
        sequence = new Map();
      let question, subscriptionId;
      client.on("message", ({ data, ports }) => {
        if (data.method === "agent/pendingApprovals") {
          record(data.method);
          client.postMessage({
            jsonrpc: "2.0",
            id: data.id,
            result: { epoch: "owned", stateVersion: revision, pending: [...pending.values()] },
          });
          return;
        }
        if (data.params?.sessionId === "synthetic-confirmation-target" && data.id != null)
          reads.set(data.id, data.method);
        host.postMessage(data, ports);
      });
      host.on("message", ({ data, ports }) => {
        const { result, params } = data;
        const method = reads.get(data.id);
        reads.delete(data.id);
        if (method === "session-v2/sessions/open" && result) {
          for (const turn of result.turns) {
            for (const [index, item] of (turn.items ?? []).entries()) {
              if (item.type !== "question" || item.requestId !== "synthetic-confirmation-request")
                continue;
              question = item;
              result.pending = snapshot(item);
              result.session.pendingQuestions = result.pending.questions.length;
              if (answers.has(item.requestId))
                turn.items[index] = answered(item, answers.get(item.requestId));
            }
          }
        }
        if (method === "session-v2/sessions/subscribe" && result)
          subscriptionId = result.subscriptionId;
        if (params?.subscriptionId && params.n) sequence.set(params.subscriptionId, params.n);
        if (
          data.method === "session-v2/session/status" &&
          question &&
          params.status.sessionId === "synthetic-confirmation-target"
        )
          params.status.pending = snapshot(question);
        client.postMessage(data, ports);
      });
      liveQuestion = () => subscriptionId && question?.requestId;
      publishAnswer = ({ requestId, answer, sessionId }) => {
        if (!subscriptionId || question?.requestId !== requestId) throw Error("No live question");
        let n = sequence.get(subscriptionId) ?? 0;
        const send = (method, payload) =>
          client.postMessage({
            jsonrpc: "2.0",
            method: "session-v2/" + method,
            params: { subscriptionId, n: ++n, ...payload },
          });
        send("item/updated", { item: answered(question, answer) });
        send("session/status", {
          status: { sessionId, runState: "idle", pending: snapshot(question) },
        });
      };
      host.once("close", () => client.close());
      client.once("close", () => host.close());
      host.start();
      client.start();
      return post.call(this, channel, generation, [renderer]);
    };
  });
  const record = (operation, sessionId) =>
    appendFileSync(
      join(process.env.HOME, "confirmation-operations.jsonl"),
      JSON.stringify({ operation, sessionId }) + "\n",
      { mode: 0o600 },
    );
  const send = (method, params) => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed())
        window.webContents.send("agent:msg", JSON.stringify({ jsonrpc: "2.0", method, params }));
    }
  };
  globalThis.__crossDeviceConfirmationFixture = {
    request(envelope) {
      if (!envelope.requestId.startsWith("synthetic-confirmation-"))
        throw new Error("Only synthetic confirmation identities are allowed");
      pending.set(envelope.requestId, envelope);
      revision++;
      record("request", envelope.sessionId);
      send("agent/approvalRequest", envelope);
    },
    resolve(envelope) {
      if (!pending.delete(envelope.requestId)) throw new Error("Synthetic request is not pending");
      revision++;
      record("resolve", envelope.sessionId);
      answers.set(envelope.requestId, envelope.answer);
      publishAnswer(envelope);
      send("agent/approvalResolved", envelope);
    },
    liveQuestion: () => liveQuestion?.(),
    size: () => pending.size,
  };
}
