/** Structured log sink of the loading Host. Nothing is written until one is installed. */
export type ExternalRuntimeLog = (
  source: "external-runtime" | "desktop-host",
  message: string,
  data?: Record<string, unknown>,
) => void;

let sink: ExternalRuntimeLog | undefined;

/** One sink per process; the Host installs it before it starts a runtime. */
export function installExternalRuntimeLog(next: ExternalRuntimeLog | undefined): void {
  sink = next;
}

export const dlog: ExternalRuntimeLog = (source, message, data) => sink?.(source, message, data);
