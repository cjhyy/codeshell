import type { MimiRecentSource } from "./mimi-recent-sessions.js";

/** Bound one send to four directory describes and an equal excerpt budget per row. */
export const MAX_MIMI_SESSION_REFERENCES = 4;

export interface MimiSessionReference {
  source: "codeshell" | MimiRecentSource;
  sessionId: string;
}

export interface MimiSessionSelection {
  petSessionId: string;
  references: MimiSessionReference[];
}

export interface MimiReferenceStatus {
  unavailable: number;
  partial: number;
  truncated: number;
}

export function mimiSessionReferenceKey({ source, sessionId }: MimiSessionReference): string {
  return `${source}:${sessionId}`;
}
