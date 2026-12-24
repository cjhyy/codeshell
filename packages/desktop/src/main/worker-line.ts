import type { ParsedWorkerLine } from "@cjhyy/code-shell-pet/host";

export type { ParsedWorkerLine } from "@cjhyy/code-shell-pet/host";

export function parseWorkerLine(line: string): ParsedWorkerLine {
  try {
    return { line, message: JSON.parse(line) };
  } catch {
    return { line, message: undefined };
  }
}
