// Companion motion benchmark (design §11–12). Loads the built companion
// renderer OFFSCREEN with a scripted state stream (no real host, no driver),
// samples every frame and prints the §11 metrics as JSON. Nothing is shown on
// screen: no window, no Dock icon, no focus change, no input to other apps.
//
// Build first (`bun run build` in packages/desktop), then:
//   npx electron scripts/bench-companion-motion.mjs [--runs 3] [--json out.json]
import { app, BrowserWindow, ipcMain } from "electron";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const desktop = resolve(here, "..");
const html = join(desktop, "out", "renderer", "mimi-companion.html");
const argument = (name, fallback) => {
  const index = process.argv.indexOf(name);
  return index > 0 ? process.argv[index + 1] : fallback;
};
const RUNS = Number(argument("--runs", "3"));
const JSON_OUT = argument("--json");
const SHOTS = argument("--shots");
const WIDTH = 1440;
const HEIGHT = 900;

app.setPath("userData", mkdtempSync(join(tmpdir(), "companion-bench-")));
if (process.platform === "darwin") {
  app.setActivationPolicy("accessory");
  app.dock?.hide();
}

// The renderer's API, backed by this script instead of the host.
const PRELOAD = `
const { contextBridge, ipcRenderer } = require("electron");
let latest;
const listeners = new Set();
ipcRenderer.on("bench:state", (_e, state) => { latest = state; for (const l of listeners) l(state); });
contextBridge.exposeInMainWorld("mimiCompanion", {
  getState: () => (latest ? Promise.resolve(latest) : new Promise((ok) => {
    const once = (s) => { listeners.delete(once); ok(s); }; listeners.add(once);
  })),
  onState: (l) => { listeners.add(l); return () => listeners.delete(l); },
  ready: (r) => ipcRenderer.send("bench:ready", r ?? {}),
  targetPainted: (id) => ipcRenderer.send("bench:painted", id),
  interaction() {}, move() {}, openChat: async () => {}, openActivity: async () => {},
  handoff: async () => {}, resumeFollowing() {}, presence() {}, resize() {},
  stopComputer() {}, resumeComputer() {},
});`;

const win = { x: 300, y: 160, width: 820, height: 560 };
const field = { x: 420, y: 330, width: 300, height: 28 };
const button = { x: 820, y: 620, width: 96, height: 32 };
const center = (r) => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 });

function baseState(patch) {
  return {
    enabled: true,
    visible: true,
    size: 200,
    chosenSize: 200,
    appearance: "maki-sprite",
    position: { x: 1100, y: 620 },
    windowOrigin: { x: 0, y: 0 },
    preview: false,
    activity: { id: "idle", action: "idle", phase: "end", startedAt: Date.now() },
    ...patch,
  };
}

/** One run: move to a field, type for 2.4 s, click a button, complete. */
function script(run) {
  const steps = [];
  const at = (ms, state, mark) => steps.push({ ms, state, mark });
  const stage = (element) => ({ window: win, element });
  at(0, baseState({}), "idle");
  const t1 = { x: field.x - 140, y: field.y - 150 };
  at(
    300,
    baseState({
      position: t1,
      target: center(field),
      perch: "on-field",
      element: "text",
      stage: stage(field),
      work: { steps: 1 },
      activity: {
        id: `op-1-${run}`,
        action: "type",
        valueWrite: true,
        phase: "start",
        startedAt: Date.now() + 300,
      },
    }),
    "start:type",
  );
  at(
    2700,
    baseState({
      position: t1,
      target: center(field),
      perch: "on-field",
      element: "text",
      stage: stage(field),
      work: { steps: 1 },
      activity: { id: `op-1-${run}`, action: "type", phase: "end", startedAt: Date.now() + 300 },
    }),
    "end:type",
  );
  const t2 = { x: button.x - 160, y: button.y - 150 };
  at(
    3100,
    baseState({
      position: t2,
      target: center(button),
      perch: "beside-target",
      element: "button",
      stage: stage(button),
      work: { steps: 2 },
      activity: {
        id: `op-2-${run}`,
        action: "click",
        phase: "start",
        startedAt: Date.now() + 3100,
      },
    }),
    "start:click",
  );
  at(
    3600,
    baseState({
      position: t2,
      target: center(button),
      stage: stage(button),
      work: { steps: 2 },
      activity: { id: `op-2-${run}`, action: "click", phase: "end", startedAt: Date.now() + 3100 },
    }),
    "end:click",
  );
  at(
    4200,
    baseState({
      position: t2,
      activity: {
        id: `run-${run}`,
        action: "complete",
        phase: "end",
        startedAt: Date.now() + 4200,
      },
    }),
    "complete",
  );
  at(7000, baseState({ position: t2 }), "idle");
  return { steps, durationMs: 7600 };
}

const SAMPLER = `(() => {
  window.__bench = [];
  const tick = (now) => {
    const body = document.querySelector(".mimi-companion");
    const rect = body?.getBoundingClientRect();
    window.__bench.push({
      t: performance.timeOrigin + now,
      x: rect?.left ?? NaN, y: rect?.top ?? NaN,
      action: body?.getAttribute("data-action") ?? "none",
      segment: body?.getAttribute("data-segment") ?? "none",
      overlays: document.querySelectorAll(".mimi-work > div").length,
    });
    window.__benchFrame = requestAnimationFrame(tick);
  };
  window.__benchFrame = requestAnimationFrame(tick);
  return 0;
})()`;

const quantile = (values, q) => {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return NaN;
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
};

async function runOnce(browser, run, painted) {
  const { steps, durationMs } = script(run);
  const marks = [];
  const t0 = Date.now();
  await browser.webContents.executeJavaScript(SAMPLER);
  const cpu = [];
  const cpuTimer = setInterval(() => {
    const metric = app.getAppMetrics().find((m) => m.pid === browser.webContents.getOSProcessId());
    if (metric) cpu.push(metric.cpu.percentCPUUsage);
  }, 250);
  for (const step of steps) {
    const wait = t0 + step.ms - Date.now();
    if (wait > 0) await new Promise((ok) => setTimeout(ok, wait));
    browser.webContents.send("bench:state", { ...step.state });
    marks.push({ mark: step.mark, at: Date.now(), id: step.state.activity.id });
    if (SHOTS && run === 0 && step.mark !== "idle")
      setTimeout(async () => {
        const image = await browser.webContents.capturePage();
        writeFileSync(
          join(resolve(SHOTS), `${step.ms}-${step.mark.replace(":", "-")}.png`),
          image.toPNG(),
        );
      }, 650);
  }
  await new Promise((ok) => setTimeout(ok, Math.max(0, t0 + durationMs - Date.now())));
  clearInterval(cpuTimer);
  const samples = await browser.webContents.executeJavaScript(
    "cancelAnimationFrame(window.__benchFrame); window.__bench.splice(0)",
  );
  // Several callbacks can share one frame; count distinct frames only.
  const intervals = samples
    .slice(1)
    .map((s, i) => s.t - samples[i].t)
    .filter((interval) => interval > 0.5);
  const moved = (mark) => {
    const start = marks.find((m) => m.mark === mark);
    const before = samples.filter((s) => s.t <= start.at).at(-1);
    const next = marks[marks.indexOf(start) + 1];
    const first = samples.find(
      (s) =>
        s.t > start.at && s.t < next.at && before && Math.hypot(s.x - before.x, s.y - before.y) > 1,
    );
    return first ? first.t - start.at : NaN;
  };
  const timeToPaint = (mark) => {
    const start = marks.find((m) => m.mark === mark);
    const ack = painted.get(start.id);
    return ack === undefined ? NaN : ack - start.at;
  };
  const between = (from, to) => {
    const a = marks.find((m) => m.mark === from).at;
    const b = marks.find((m) => m.mark === to).at;
    return samples.filter((s) => s.t >= a && s.t < b);
  };
  const runSamples = between("start:type", "complete");
  const complete = marks.find((m) => m.mark === "complete").at;
  const finale = samples.filter((s) => s.t >= complete && s.action === "complete");
  return {
    frames: samples.length,
    frameIntervalP50: quantile(intervals, 0.5),
    frameIntervalP95: quantile(intervals, 0.95),
    startLatencyTypeMs: moved("start:type"),
    startLatencyClickMs: moved("start:click"),
    // Host receipt of the cue that releases input, distinct from first movement.
    valueWriteCueMs: timeToPaint("start:type"),
    clickCueMs: timeToPaint("start:click"),
    // Rest = the director's rest segment (no segment attribute: the old renderer's idle).
    restFramesWithinRun: runSamples.filter((s) =>
      s.segment === "none" ? s.action === "idle" : s.segment === "rest",
    ).length,
    overlayFramesWithinRun: runSamples.filter((s) => s.overlays > 0).length,
    finaleHoldMs: finale.length ? finale.at(-1).t - finale[0].t : 0,
    rendererCpuAvg: cpu.length ? cpu.reduce((a, b) => a + b, 0) / cpu.length : NaN,
    rendererCpuMax: cpu.length ? Math.max(...cpu) : NaN,
  };
}

async function main() {
  await app.whenReady();
  const preload = join(app.getPath("userData"), "bench-preload.cjs");
  writeFileSync(preload, PRELOAD);
  const browser = new BrowserWindow({
    show: false,
    width: WIDTH,
    height: HEIGHT,
    useContentSize: true,
    focusable: false,
    transparent: true,
    webPreferences: {
      offscreen: true,
      preload,
      sandbox: false,
      contextIsolation: true,
      backgroundThrottling: false,
    },
  });
  browser.webContents.setFrameRate(120);
  const ready = new Promise((ok) => ipcMain.once("bench:ready", (_e, r) => ok(r)));
  browser.webContents.once("did-finish-load", () =>
    browser.webContents.send("bench:state", baseState({})),
  );
  await browser.loadFile(html);
  const readiness = await Promise.race([
    ready,
    new Promise((ok) => setTimeout(() => ok({ error: "no ready signal in 10 s" }), 10_000)),
  ]);
  if (readiness?.error) throw new Error(`companion renderer: ${readiness.error}`);
  const results = [];
  const painted = new Map();
  ipcMain.on("bench:painted", (event, id) => {
    if (event.sender === browser.webContents && !painted.has(id)) painted.set(id, Date.now());
  });
  for (let i = 0; i < RUNS; i++) {
    painted.clear();
    results.push(await runOnce(browser, i, painted));
  }
  const summary = Object.fromEntries(
    Object.keys(results[0]).map((key) => [
      key,
      quantile(
        results.map((r) => r[key]),
        0.5,
      ),
    ]),
  );
  const report = { runs: results.length, median: summary, results };
  console.log(JSON.stringify(report, null, 2));
  if (JSON_OUT) writeFileSync(resolve(JSON_OUT), JSON.stringify(report, null, 2));
}

main().then(
  () => app.exit(0),
  (error) => {
    console.error(error);
    app.exit(1);
  },
);
