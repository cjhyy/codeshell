import React from "react";
import { Activity, ChevronDown, Circle, FolderOpen, Square, Wrench, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { useT } from "../i18n/I18nProvider";
import { useToast } from "../ui/ToastProvider";
import { PERF_THRESHOLDS, type PerfEvent, type PerfSnapshot } from "../../shared/perf-debug";
import { startRendererPerfProbe } from "./rendererPerfProbe";
import { useDeveloperMode } from "./useDeveloperMode";

/**
 * Developer-mode performance HUD: a corner pill with live Main / Worker / UI
 * health that expands into history, slowest IPC channels and recent stalls.
 * Mounted once per app window; renders nothing while developer mode is off.
 */

const POLL_MS = 1_000;
const JANK_WINDOW_MS = 10_000;

function loopTone(ms: number | undefined): string {
  if (ms === undefined) return "text-muted-foreground";
  if (ms >= PERF_THRESHOLDS.loopBlockMs) return "text-status-err";
  if (ms >= PERF_THRESHOLDS.loopWarnMs) return "text-status-warn";
  return "text-status-ok";
}

function fpsTone(fps: number | undefined): string {
  if (fps === undefined) return "text-muted-foreground";
  if (fps < 30) return "text-status-err";
  if (fps < 50) return "text-status-warn";
  return "text-status-ok";
}

function Sparkline({
  values,
  max,
  className,
}: {
  values: number[];
  max: number;
  className: string;
}) {
  const width = 200;
  const height = 28;
  if (values.length < 2) return <div className="h-7" />;
  const top = Math.max(max, ...values);
  const step = width / (values.length - 1);
  const points = values
    .map((v, i) => `${(i * step).toFixed(1)},${(height - (v / top) * height).toFixed(1)}`)
    .join(" ");
  return (
    <svg viewBox={`0 0 ${width} ${height}`} className={cn("h-7 w-full", className)} aria-hidden>
      <polyline points={points} fill="none" stroke="currentColor" strokeWidth={1.5} />
    </svg>
  );
}

function clock(t: number): string {
  return new Date(t).toLocaleTimeString([], { hour12: false });
}

function Metric(props: { label: string; value: string; tone: string }) {
  return (
    <span className="flex items-baseline gap-1">
      <span className="text-muted-foreground">{props.label}</span>
      <span className={cn("font-mono tabular-nums", props.tone)}>{props.value}</span>
    </span>
  );
}

function usePerfSnapshot(active: boolean): PerfSnapshot | null {
  const [snapshot, setSnapshot] = React.useState<PerfSnapshot | null>(null);
  React.useEffect(() => {
    if (!active) {
      setSnapshot(null);
      return;
    }
    let alive = true;
    const read = () => {
      if (document.hidden) return;
      void window.codeshell.perfDebug
        .request({ op: "snapshot" })
        .then((next) => alive && setSnapshot(next))
        .catch(() => {});
    };
    read();
    const timer = window.setInterval(read, POLL_MS);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [active]);
  return snapshot;
}

export function PerfHud() {
  const { t } = useT();
  const toast = useToast();
  const { enabled, setEnabled } = useDeveloperMode();
  const [open, setOpen] = React.useState(false);
  const snapshot = usePerfSnapshot(enabled === true);

  React.useEffect(() => {
    if (!enabled) return;
    return startRendererPerfProbe((report) => {
      void window.codeshell.perfDebug.request({ op: "report", report }).catch(() => {});
    });
  }, [enabled]);

  if (!enabled) return null;

  const main = snapshot?.main.at(-1);
  const worker = snapshot?.worker.at(-1);
  const ui = snapshot?.renderer.at(-1);
  const now = Date.now();
  const recentJank = snapshot?.events.filter((e) => now - e.t <= JANK_WINDOW_MS).length ?? 0;

  const trace = async () => {
    const op = snapshot?.tracing ? "stopTrace" : "startTrace";
    const result = await window.codeshell.perfDebug.request({ op });
    if (!result.ok)
      toast({ message: t("perfDebug.traceFailed", { error: result.error }), variant: "error" });
    else if (result.path)
      toast({ message: t("perfDebug.traceSaved", { path: result.path }), variant: "success" });
  };

  if (!open) {
    return (
      <Button
        variant="outline"
        aria-label={t("perfDebug.expand")}
        onClick={() => setOpen(true)}
        className="fixed bottom-3 right-3 z-[9999] h-auto gap-3 rounded-full bg-background/95 px-3 py-1.5 text-xs font-normal shadow-lg backdrop-blur"
      >
        <Activity className="size-3.5 text-muted-foreground" />
        <Metric
          label={t("perfDebug.main")}
          value={main ? `${main.max}ms` : "–"}
          tone={loopTone(main?.max)}
        />
        <Metric
          label={t("perfDebug.worker")}
          value={worker ? `${worker.max}ms` : "–"}
          tone={loopTone(worker?.max)}
        />
        <Metric
          label={t("perfDebug.renderer")}
          value={ui ? `${ui.fps}fps` : "–"}
          tone={fpsTone(ui?.fps)}
        />
        <Metric
          label={t("perfDebug.jank")}
          value={String(recentJank)}
          tone={recentJank ? "text-status-err" : "text-status-ok"}
        />
        {snapshot?.tracing && (
          <Circle className="size-2.5 animate-pulse fill-status-err text-status-err" />
        )}
      </Button>
    );
  }

  const lines = snapshot?.workerLines.at(-1) ?? 0;
  return (
    <section
      aria-label={t("perfDebug.title")}
      className="fixed bottom-3 right-3 z-[9999] flex max-h-[70vh] w-[440px] flex-col gap-3 overflow-hidden rounded-lg border border-border bg-background/95 p-3 text-xs shadow-xl backdrop-blur"
    >
      <header className="flex items-center gap-2">
        <Activity className="size-4 text-muted-foreground" />
        <h2 className="flex-1 text-sm font-semibold">{t("perfDebug.title")}</h2>
        <Button
          variant="ghost"
          size="icon"
          className="size-7"
          aria-label={t("perfDebug.collapse")}
          onClick={() => setOpen(false)}
        >
          <ChevronDown />
        </Button>
      </header>

      <div className="grid grid-cols-[72px_1fr_64px] items-center gap-x-2 gap-y-1">
        <span className="text-muted-foreground">{t("perfDebug.main")}</span>
        <Sparkline
          values={snapshot?.main.map((s) => s.max) ?? []}
          max={PERF_THRESHOLDS.loopBlockMs}
          className={loopTone(main?.max)}
        />
        <span className={cn("text-right font-mono tabular-nums", loopTone(main?.max))}>
          {main ? `${main.max}ms` : "–"}
        </span>
        <span className="text-muted-foreground">{t("perfDebug.worker")}</span>
        <Sparkline
          values={snapshot?.worker.map((s) => s.max) ?? []}
          max={PERF_THRESHOLDS.loopBlockMs}
          className={loopTone(worker?.max)}
        />
        <span className={cn("text-right font-mono tabular-nums", loopTone(worker?.max))}>
          {worker ? `${worker.max}ms` : "–"}
        </span>
        <span className="text-muted-foreground">{t("perfDebug.renderer")}</span>
        <Sparkline
          values={snapshot?.renderer.map((s) => s.fps) ?? []}
          max={60}
          className={fpsTone(ui?.fps)}
        />
        <span className={cn("text-right font-mono tabular-nums", fpsTone(ui?.fps))}>
          {ui ? `${ui.fps}fps` : "–"}
        </span>
      </div>
      <p className="text-muted-foreground">
        {t("perfDebug.loopDelay")} · {t("perfDebug.workerLines", { count: lines })}
        <br />
        {worker
          ? `${t("perfDebug.worker")}: ${t("perfDebug.workerMem", { rss: worker.rssMb, heap: worker.heapUsedMb, cpu: worker.cpu })}`
          : t("perfDebug.noWorker")}
      </p>

      <div className="min-h-0 flex-1 overflow-auto">
        <h3 className="mb-1 font-medium">{t("perfDebug.ipcTitle")}</h3>
        <table className="mb-3 w-full table-fixed">
          <thead className="text-muted-foreground">
            <tr>
              <th className="text-left font-normal">{t("perfDebug.ipcChannel")}</th>
              <th className="w-12 text-right font-normal">{t("perfDebug.ipcCount")}</th>
              <th className="w-14 text-right font-normal">{t("perfDebug.ipcAvg")}</th>
              <th className="w-14 text-right font-normal">{t("perfDebug.ipcMax")}</th>
            </tr>
          </thead>
          <tbody className="font-mono tabular-nums">
            {(snapshot?.ipc ?? []).slice(0, 8).map((row) => (
              <tr key={row.channel}>
                <td className="truncate" title={row.channel}>
                  {row.channel}
                </td>
                <td className="text-right">{row.count}</td>
                <td className="text-right">{Math.round(row.totalMs / Math.max(1, row.count))}</td>
                <td
                  className={cn(
                    "text-right",
                    row.maxMs >= PERF_THRESHOLDS.ipcSlowMs && "text-status-err",
                  )}
                >
                  {row.maxMs}
                </td>
              </tr>
            ))}
          </tbody>
        </table>

        <h3 className="mb-1 font-medium">{t("perfDebug.eventsTitle")}</h3>
        {snapshot?.events.length ? (
          <ul className="flex flex-col gap-0.5">
            {[...snapshot.events]
              .reverse()
              .slice(0, 40)
              .map((event: PerfEvent, i) => (
                <li key={`${event.t}-${i}`} className="flex gap-2" title={event.page}>
                  <span className="shrink-0 font-mono text-muted-foreground">{clock(event.t)}</span>
                  <span className="w-16 shrink-0">{t(`perfDebug.kind.${event.kind}`)}</span>
                  <span className="w-12 shrink-0 text-right font-mono text-status-err">
                    {event.ms}ms
                  </span>
                  <span className="min-w-0 truncate text-muted-foreground" title={event.label}>
                    {event.label}
                  </span>
                </li>
              ))}
          </ul>
        ) : (
          <p className="text-muted-foreground">{t("perfDebug.noEvents")}</p>
        )}
      </div>

      <footer className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="outline"
          onClick={() => void window.codeshell.perfDebug.request({ op: "openDevTools" })}
        >
          <Wrench />
          {t("perfDebug.openDevTools")}
        </Button>
        <Button
          size="sm"
          variant={snapshot?.tracing ? "destructive" : "outline"}
          onClick={() => void trace()}
        >
          {snapshot?.tracing ? <Square /> : <Circle />}
          {snapshot?.tracing ? t("perfDebug.stopTrace") : t("perfDebug.startTrace")}
        </Button>
        <Button
          size="sm"
          variant="outline"
          onClick={() => void window.codeshell.perfDebug.request({ op: "revealLogs" })}
        >
          <FolderOpen />
          {t("perfDebug.revealLogs")}
        </Button>
        <Button size="sm" variant="ghost" onClick={() => void setEnabled(false)}>
          <X />
          {t("perfDebug.turnOff")}
        </Button>
      </footer>
    </section>
  );
}
