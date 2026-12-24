/** Structured log sink of the loading Host. Nothing is written until one is installed. */
export type MimiLog = (source: "main", message: string, data?: Record<string, unknown>) => void;

let sink: MimiLog | undefined;

/** One sink per process; the Host installs it before it starts Mimi. */
export function installMimiLog(next: MimiLog | undefined): void {
  sink = next;
}

export const dlog: MimiLog = (source, message, data) => sink?.(source, message, data);
