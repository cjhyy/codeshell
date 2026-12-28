import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { renderSessionMarkdown } from "./export-md.js";

const privateFile = { flag: "wx", mode: 0o600 } as const;

export function exportTranscript(
  cwd: string,
  sessionId: string,
  format: "json" | "markdown",
  events: unknown[],
): string {
  if (!/^[A-Za-z0-9_-]+$/.test(sessionId)) throw new Error("Invalid session id");
  const ext = format === "json" ? "json" : "md";
  const preferred = `session-${sessionId}`;
  // Pick a fresh name for repeat exports, including dangling links. The
  // exclusive creates below enforce the same rule if the directory changes.
  const taken =
    lstatSync(join(cwd, `${preferred}.${ext}`), { throwIfNoEntry: false }) ||
    (format === "markdown" &&
      lstatSync(join(cwd, `${preferred}-attachments`), { throwIfNoEntry: false }));
  const suffix = taken ? `-${randomUUID()}` : "";
  const path = join(cwd, `${preferred}${suffix}.${ext}`);
  if (format === "json") {
    writeFileSync(path, JSON.stringify(events, null, 2), privateFile);
    return `Exported ${events.length} events to ${path}`;
  }

  const { md, sidecars } = renderSessionMarkdown(sessionId, events, cwd, suffix);
  if (sidecars.length) {
    mkdirSync(join(cwd, `${preferred}${suffix}-attachments`), { mode: 0o700 });
    for (const sc of sidecars) writeFileSync(sc.path, sc.content, privateFile);
  }
  writeFileSync(path, md, privateFile);
  return `Exported to ${path}${sidecars.length ? ` (+${sidecars.length} sidecar files)` : ""}`;
}
