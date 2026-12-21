import { existsSync, writeFileSync } from "node:fs";
import { Session } from "node:inspector";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";
import { syncBuiltinESMExports } from "node:module";
import { DatabaseSync, StatementSync } from "node:sqlite";
import threads from "node:worker_threads";

const now = () => performance.timeOrigin + performance.now();
const target = process.env.CODESHELL_HOT_QUERY_MEASUREMENTS;
if (!target) throw Error("The query probe requires a fixture output file.");
if (threads.isMainThread) {
  const session = new Session();
  session.connect();
  const inspect = promisify(session.post).bind(session);
  await inspect("Profiler.enable");
  await inspect("Profiler.setSamplingInterval", { interval: 500 });
  await inspect("Profiler.start");
  const timer = setInterval(async () => {
    if (!existsSync(target + ".stop")) return;
    clearInterval(timer);
    const stopWall = now();
    const { profile } = await inspect("Profiler.stop");
    writeFileSync(
      target + ".cpuprofile",
      JSON.stringify({ wallOffset: stopWall - profile.endTime / 1000, profile }),
    );
    writeFileSync(target, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    session.disconnect();
  }, 100);
  timer.unref();
  const Worker = threads.Worker;
  const rows = [];
  process.parentPort.on("message", ({ data, ports }) => {
    if (data?.type !== "bind" || ports.length !== 1) return;
    const [port] = ports;
    const tickets = new Map();
    port.on("message", ({ data: request }) => {
      if (request?.method === "session-v2/sessions/list") tickets.set(request.id, now());
    });
    const send = port.postMessage.bind(port);
    port.postMessage = (reply, ...args) => {
      const accepted = tickets.get(reply?.id);
      if (accepted !== undefined) {
        tickets.delete(reply.id);
        rows.push({ window: data.identity.webContentsId, accepted, replied: now() });
      }
      return send(reply, ...args);
    };
  });
  threads.Worker = class extends Worker {
    constructor(entry, options) {
      const reader = entry instanceof URL && entry.pathname.endsWith("/storage-reader.mjs");
      super(
        reader ? new URL(import.meta.url) : entry,
        reader
          ? {
              ...options,
              workerData: { ...options.workerData, measuredReaderEntry: entry.href },
            }
          : options,
      );
      if (!reader) return;
      this.on("message", (reply) => {
        if (reply.queryMeasurement) rows.push({ ...reply.queryMeasurement, received: now() });
      });
    }
    postMessage(message, ...args) {
      if (message?.name === "sessions/list")
        return super.postMessage({ ...message, measuredSent: now() }, ...args);
      return super.postMessage(message, ...args);
    }
  };
  syncBuiltinESMExports();
} else {
  const { parentPort, workerData } = threads;
  const pending = new Map();
  let began = 0,
    sql = 0;
  parentPort.on("message", (message) => {
    if (message.measuredSent)
      pending.set(message.id, { sent: message.measuredSent, queued: now() });
  });
  const exec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function (text) {
    if (text === "BEGIN DEFERRED") {
      began = now();
      sql = 0;
    }
    const start = now();
    try {
      return exec.call(this, text);
    } finally {
      sql += now() - start;
    }
  };
  for (const [object, name] of [
    [DatabaseSync.prototype, "prepare"],
    [StatementSync.prototype, "all"],
    [StatementSync.prototype, "get"],
  ]) {
    const original = object[name];
    object[name] = function (...args) {
      const start = now();
      try {
        return original.apply(this, args);
      } finally {
        sql += now() - start;
      }
    };
  }
  const send = parentPort.postMessage.bind(parentPort);
  parentPort.postMessage = (reply, ...args) => {
    const ticket = pending.get(reply.id);
    if (!ticket) return send(reply, ...args);
    pending.delete(reply.id);
    return send(
      { ...reply, queryMeasurement: { ...ticket, began, sql, finished: now() } },
      ...args,
    );
  };
  await import(workerData.measuredReaderEntry);
}
