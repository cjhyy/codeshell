import {
  PERF_THRESHOLDS,
  type PerfEvent,
  type RendererPerfReport,
  type RendererPerfSample,
} from "../../shared/perf-debug";

/**
 * In-page probe for developer mode: frame rate, long animation frames (with
 * script attribution where Chromium provides it) and slow input events.
 * Batches one report per window; returns a stop function.
 */

interface LoafScript {
  invoker?: string;
  sourceURL?: string;
  sourceFunctionName?: string;
  sourceCharPosition?: number;
  duration?: number;
}

type LoafEntry = PerformanceEntry & { blockingDuration?: number; scripts?: LoafScript[] };
type EventEntry = PerformanceEntry & { target?: Node | null; interactionId?: number };

function shortUrl(url: string | undefined): string {
  if (!url) return "";
  try {
    const parsed = new URL(url);
    return parsed.pathname.split("/").slice(-2).join("/");
  } catch {
    return url.slice(-60);
  }
}

/** Human label for the slowest script of a long animation frame. */
export function describeLongFrame(entry: LoafEntry): string {
  const scripts = [...(entry.scripts ?? [])].sort((a, b) => (b.duration ?? 0) - (a.duration ?? 0));
  const top = scripts[0];
  if (!top) return entry.name === "long-animation-frame" ? "render/layout" : entry.name;
  const fn = top.sourceFunctionName || top.invoker || "anonymous";
  const where = shortUrl(top.sourceURL);
  return `${fn}${where ? ` @ ${where}` : ""}${top.sourceCharPosition ? `:${top.sourceCharPosition}` : ""}`;
}

export function describeTarget(target: Node | null | undefined): string {
  if (!target || !(target instanceof Element)) return "";
  const id = target.id ? `#${target.id}` : "";
  const label = target.getAttribute("aria-label") || target.getAttribute("data-testid");
  const cls =
    typeof target.className === "string" && target.className
      ? `.${target.className.trim().split(/\s+/).slice(0, 2).join(".")}`
      : "";
  return `${target.tagName.toLowerCase()}${id}${label ? `[${label.slice(0, 30)}]` : cls}`;
}

function supported(type: string): boolean {
  return (
    typeof PerformanceObserver !== "undefined" &&
    (PerformanceObserver.supportedEntryTypes ?? []).includes(type)
  );
}

export function startRendererPerfProbe(
  send: (report: RendererPerfReport) => void,
  intervalMs = 2_000,
): () => void {
  let frames = 0;
  let longTasks = 0;
  let longTaskMs = 0;
  let events: PerfEvent[] = [];
  let samples: RendererPerfSample[] = [];
  let windowStart = performance.now();
  let raf = 0;
  const page = () => location.hash.slice(0, 120) || undefined;

  const onFrame = () => {
    frames++;
    raf = requestAnimationFrame(onFrame);
  };
  raf = requestAnimationFrame(onFrame);

  const observers: PerformanceObserver[] = [];
  const frameType = supported("long-animation-frame") ? "long-animation-frame" : "longtask";
  if (supported(frameType)) {
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as LoafEntry[]) {
        longTasks++;
        longTaskMs += entry.duration;
        if (entry.duration >= PERF_THRESHOLDS.longFrameMs)
          events.push({
            t: Date.now(),
            kind: "renderer.longFrame",
            ms: Math.round(entry.duration),
            label: describeLongFrame(entry),
            page: page(),
          });
      }
    });
    observer.observe({ type: frameType, buffered: false });
    observers.push(observer);
  }
  if (supported("event")) {
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as EventEntry[]) {
        if (entry.duration < PERF_THRESHOLDS.slowInputMs) continue;
        const target = describeTarget(entry.target);
        events.push({
          t: Date.now(),
          kind: "renderer.slowInput",
          ms: Math.round(entry.duration),
          label: `${entry.name}${target ? ` → ${target}` : ""}`,
          page: page(),
        });
      }
    });
    observer.observe({ type: "event", buffered: false, durationThreshold: 104 } as never);
    observers.push(observer);
  }

  const timer = window.setInterval(() => {
    const now = performance.now();
    const seconds = Math.max(0.001, (now - windowStart) / 1000);
    // rAF pauses in hidden windows; a 0 fps sample there is not a stall.
    if (!document.hidden) {
      const memory = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory;
      samples.push({
        t: Date.now(),
        fps: Math.round(frames / seconds),
        longTasks,
        longTaskMs: Math.round(longTaskMs),
        heapUsedMb: memory ? Math.round(memory.usedJSHeapSize / 1024 / 1024) : undefined,
      });
    }
    frames = 0;
    longTasks = 0;
    longTaskMs = 0;
    windowStart = now;
    if (samples.length === 0 && events.length === 0) return;
    const report = { samples, events };
    samples = [];
    events = [];
    send(report);
  }, intervalMs);

  return () => {
    cancelAnimationFrame(raf);
    window.clearInterval(timer);
    for (const observer of observers) observer.disconnect();
  };
}
