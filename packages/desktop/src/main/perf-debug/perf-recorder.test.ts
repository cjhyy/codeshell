import { describe, expect, test } from "bun:test";
import { PerfRecorder } from "./perf-recorder.js";
import { instrumentIpcHandle } from "./ipc-timing.js";
import { isWorkerPerfSample, loopDelayFromHistogram } from "../../shared/perf-debug.js";

function recorder() {
  const writes: { file: string; text: string }[] = [];
  let now = Date.UTC(2026, 10, 29, 4, 0, 0);
  const rec = new PerfRecorder({
    logDir: "/logs",
    now: () => now,
    append: async (file, text) => {
      writes.push({ file, text });
    },
  });
  return { rec, writes, advance: (ms: number) => (now += ms) };
}

const loop = (t: number, max: number) => ({ t, mean: 1, p50: 1, p99: max / 2, max });

describe("PerfRecorder", () => {
  test("records nothing while developer mode is off", () => {
    const { rec } = recorder();
    rec.recordMainLoop(loop(1, 500));
    rec.recordIpc("x", 500);
    rec.noteWorkerLine();
    const snap = rec.snapshot();
    expect(snap.enabled).toBe(false);
    expect(snap.main).toEqual([]);
    expect(snap.ipc).toEqual([]);
    expect(snap.events).toEqual([]);
    expect(snap.logFile).toBeNull();
  });

  test("turns stalls and slow IPC into events and aggregates channels", () => {
    const { rec } = recorder();
    rec.setEnabled(true);
    rec.recordMainLoop(loop(1, 20));
    rec.recordMainLoop(loop(2, 250));
    rec.recordIpc("sessions:list", 10);
    rec.recordIpc("sessions:list", 150);
    rec.recordIpc("app:version", 1);
    rec.recordWorker({ ...loop(3, 400), rssMb: 300, heapUsedMb: 120, cpu: 90 });
    const snap = rec.snapshot();
    expect(snap.main).toHaveLength(2);
    expect(snap.ipc[0]).toEqual({
      channel: "sessions:list",
      count: 2,
      totalMs: 160,
      maxMs: 150,
      slow: 1,
    });
    expect(snap.events.map((e) => e.kind)).toEqual(["main.block", "ipc.slow", "worker.block"]);
  });

  test("counts worker lines per Main window", () => {
    const { rec } = recorder();
    rec.setEnabled(true);
    rec.noteWorkerLine();
    rec.noteWorkerLine();
    rec.recordMainLoop(loop(1, 1));
    rec.noteWorkerLine();
    rec.recordMainLoop(loop(2, 1));
    expect(rec.snapshot().workerLines).toEqual([2, 1]);
  });

  test("tags renderer events with the reporting page", () => {
    const { rec } = recorder();
    rec.setEnabled(true);
    rec.recordRenderer(
      {
        samples: [{ t: 1, fps: 58, longTasks: 1, longTaskMs: 80 }],
        events: [{ t: 1, kind: "renderer.longFrame", ms: 180, label: "render" }],
      },
      "index.html#/chat",
    );
    const snap = rec.snapshot();
    expect(snap.renderer).toHaveLength(1);
    expect(snap.events[0]!.page).toBe("index.html#/chat");
  });

  test("flushes JSONL to the day file and clears history on re-enable", async () => {
    const { rec, writes } = recorder();
    rec.setEnabled(true);
    rec.recordMainLoop(loop(1, 300));
    await rec.flush();
    expect(writes).toHaveLength(1);
    expect(writes[0]!.file).toBe("/logs/perf-2026-11-29.jsonl");
    const types = writes[0]!.text
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).type);
    expect(types).toEqual(["session.start", "main.loop", "event"]);
    rec.setEnabled(false);
    rec.setEnabled(true);
    expect(rec.snapshot().main).toEqual([]);
  });
});

describe("instrumentIpcHandle", () => {
  function fakeIpc() {
    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
    return {
      handlers,
      handle(channel: string, listener: (event: unknown, ...args: unknown[]) => unknown) {
        handlers.set(channel, listener);
      },
    };
  }

  test("times sync, async and throwing handlers only while enabled", async () => {
    const { rec } = recorder();
    const ipc = fakeIpc();
    instrumentIpcHandle(ipc, rec);
    instrumentIpcHandle(ipc, rec); // idempotent
    ipc.handle("sync", (_e, a) => (a as number) + 1);
    ipc.handle("async", async () => "ok");
    ipc.handle("boom", () => {
      throw new Error("boom");
    });
    ipc.handle("debug:perf", () => "self");

    expect(ipc.handlers.get("sync")!({}, 1)).toBe(2);
    expect(rec.snapshot().ipc).toEqual([]);

    rec.setEnabled(true);
    expect(ipc.handlers.get("sync")!({}, 1)).toBe(2);
    expect(await ipc.handlers.get("async")!({})).toBe("ok");
    expect(() => ipc.handlers.get("boom")!({})).toThrow("boom");
    ipc.handlers.get("debug:perf")!({});
    const channels = rec
      .snapshot()
      .ipc.map((s) => s.channel)
      .sort();
    expect(channels).toEqual(["async", "boom", "sync"]);
  });

  test("keeps async rejections", async () => {
    const { rec } = recorder();
    const ipc = fakeIpc();
    instrumentIpcHandle(ipc, rec);
    rec.setEnabled(true);
    ipc.handle("reject", async () => {
      throw new Error("nope");
    });
    await expect(ipc.handlers.get("reject")!({}) as Promise<unknown>).rejects.toThrow("nope");
    expect(rec.snapshot().ipc[0]!.count).toBe(1);
  });
});

describe("perf-debug shared helpers", () => {
  test("converts a nanosecond histogram into milliseconds", () => {
    const sample = loopDelayFromHistogram(
      {
        mean: 21_500_000,
        max: 250_000_000,
        percentile: (p) => (p === 50 ? 20_000_000 : 120_000_000),
      },
      7,
    );
    expect(sample).toEqual({ t: 7, mean: 21.5, p50: 20, p99: 120, max: 250 });
    expect(loopDelayFromHistogram({ mean: NaN, max: 0, percentile: () => 0 }, 1).mean).toBe(0);
  });

  test("validates worker samples", () => {
    expect(
      isWorkerPerfSample({
        t: 1,
        mean: 1,
        p50: 1,
        p99: 1,
        max: 1,
        rssMb: 1,
        heapUsedMb: 1,
        cpu: 1,
      }),
    ).toBe(true);
    expect(isWorkerPerfSample({ t: 1, mean: 1 })).toBe(false);
    expect(isWorkerPerfSample(null)).toBe(false);
  });
});

describe("consumeWorkerPerfLine", () => {
  test("consumes perf notifications, counts every line and ignores malformed samples", async () => {
    const { consumeWorkerPerfLine } = await import("./recorder-instance.js");
    const { rec } = recorder();
    rec.setEnabled(true);
    const sample = { t: 1, mean: 1, p50: 1, p99: 2, max: 3, rssMb: 10, heapUsedMb: 5, cpu: 4 };
    expect(consumeWorkerPerfLine({ method: "host/perfSample", params: sample }, rec)).toBe(true);
    expect(consumeWorkerPerfLine({ method: "host/perfSample", params: { t: 1 } }, rec)).toBe(true);
    expect(consumeWorkerPerfLine({ method: "agent/streamEvent" }, rec)).toBe(false);
    expect(consumeWorkerPerfLine(undefined, rec)).toBe(false);
    rec.recordMainLoop(loop(2, 1));
    const snap = rec.snapshot();
    expect(snap.worker).toEqual([sample]);
    expect(snap.workerLines).toEqual([4]);
  });
});
