/** `pty:start` request. `sessionId` is the terminal handle, not a Session ID. */
export interface PtyStartRequest {
  sessionId: string;
  cwd?: string;
  cols?: number;
  rows?: number;
  /** Session whose current workspace (e.g. its managed worktree) authorizes `cwd`. */
  engineSessionId?: string;
  /** Bucket-free key under which this terminal's text is saved and restored. */
  historyKey?: string;
  /** A reviewed package digest is required for an explicit launch. Omit it
   * when reconnecting a saved tab, which must never execute a new console. */
  panelConsole?: { appId: string; packageDigest?: string; startup?: true };
}

export interface PtyKillRequest {
  sessionId: string;
  historyKey?: string;
  probe?: boolean;
}

export interface SharedTerminalEntry {
  id: string;
  startedAt: number;
  live: boolean;
}

export interface TerminalCommands {
  "pty/remoteList": { input: { cwd?: string }; result: SharedTerminalEntry[] };
  "pty/remoteAttach": {
    input: { sessionId: string; remoteId: string; cwd?: string; cols: number; rows: number };
    result: { ok: true; live: boolean } | { ok: false; detail: string };
  };
  "pty/remoteDetach": { input: { sessionId: string }; result: void };
  "pty/start": {
    input: PtyStartRequest;
    result: { ok: true; pid: number } | { ok: false; detail: string };
  };
  "pty/write": { input: { sessionId: string; data: string; reply?: boolean }; result: void };
  "pty/resize": { input: { sessionId: string; cols: number; rows: number }; result: void };
  "pty/kill": { input: PtyKillRequest; result: { busy: string | null } };
}
export interface TerminalEvents {
  "pty/remoteCatalogChanged": Record<string, never>;
  "pty/data": { sessionId: string; data: string; replay?: boolean };
  "pty/remoteViewers": { sessionId: string; count: number };
  "pty/exit": { sessionId: string; exitCode: number; signal?: number };
}

export function isTerminalCommand(value: unknown): value is keyof TerminalCommands {
  return (
    value === "pty/remoteList" ||
    value === "pty/remoteAttach" ||
    value === "pty/remoteDetach" ||
    value === "pty/start" ||
    value === "pty/write" ||
    value === "pty/resize" ||
    value === "pty/kill"
  );
}
export interface NativeTerminalCommand {
  caller: import("./desktop-host-protocol.js").DesktopHostIdentity;
  method: keyof TerminalCommands;
  params: Record<string, unknown>;
}
