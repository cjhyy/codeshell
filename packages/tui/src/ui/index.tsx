import type { LocalSession } from "@cjhyy/code-shell-session-client";
/**
 * REPL entry point — uses the in-tree render engine (src/render/) for rendering.
 *
 * Renders in normal terminal mode (not alternate screen) so the terminal's
 * native scrollback buffer provides scrolling. Content flows naturally
 * downward; the input prompt is always at the bottom.
 */
import React from "react";
import render, { type Instance } from "../render/root.js";
import { App } from "./App.js";
import { ThemeProvider } from "./theme.js";

import { initHistory, flushHistorySync } from "./input-history.js";
import { applyDevSeed } from "./dev-seed.js";
import { newTerminalSessionId } from "../cli/commands/terminal-sessions.js";
import { getOpenRouterSnapshot } from "@cjhyy/code-shell-core";
import { syncOpenRouterCatalog } from "@cjhyy/code-shell-core";
import { logger } from "@cjhyy/code-shell-core";
import { recordInkFrame } from "./perf-probes.js";
import { renderDevtools } from "../render/devtools.js";

export interface InkReplOptions {
  client: LocalSession;
  model: string;
  effort: string;
  maxTurns: number;
  cwd: string;
  maxContextTokens: number;
  sessionId?: string;
  /** `sessionId` names an earlier conversation. */
  resumed?: boolean;
  /** Called before the terminal shows another session, so its Host has it ready. */
  onSessionChange?: (sessionId: string) => void;
  prefill?: string;
  /** @internal Test seam for render-root option assertions. */
  renderForTesting?: typeof render;
  /**
   * Teardown run right before the process exits. The REPL terminates via
   * process.exit(0) below, so any cleanup the caller queued AFTER
   * `await startInkRepl(...)` would be unreachable — pass it here instead.
   * Awaited so async reaping (background-shell SIGTERM→SIGKILL grace) actually
   * finishes before exit, preventing orphaned detached dev servers.
   */
  onExit?: () => void | Promise<void>;
}

export async function startInkRepl(options: InkReplOptions): Promise<void> {
  // Initialize input history with session and project context
  const sessionId = options.sessionId ?? newTerminalSessionId();
  initHistory(sessionId, options.cwd);
  applyDevSeed();
  // Stamp the logger so any pre-run log lines carry this sid. Engine.run
  // will overwrite with the authoritative server-resolved id once known.
  logger.setSid(sessionId);

  // Background-refresh the OpenRouter catalog if the bundled snapshot is
  // older than 24h. Fire-and-forget — failures fall back to the bundled
  // snapshot silently. Disable with CODESHELL_NO_MODEL_SYNC=1.
  if (process.env.CODESHELL_NO_MODEL_SYNC !== "1") {
    const snap = getOpenRouterSnapshot();
    const ageMs = snap.fetchedAt ? Date.now() - new Date(snap.fetchedAt).getTime() : Infinity;
    if (ageMs > 24 * 60 * 60 * 1000) {
      void syncOpenRouterCatalog().catch(() => {});
    }
  }

  // Keep the event loop alive until Ink's useInput effect calls stdin.ref().
  // Without this, the process can exit before React effects fire —
  // especially after onboarding, which leaves no active handles.
  const keepAlive = setInterval(() => {}, 2_147_483_647);

  const renderRepl = options.renderForTesting ?? render;
  const instance: Instance = await renderRepl(
    <ThemeProvider>
      <App
        client={options.client}
        model={options.model}
        effort={options.effort}
        maxTurns={options.maxTurns}
        cwd={options.cwd}
        maxContextTokens={options.maxContextTokens}
        sessionId={sessionId}
        resumed={options.resumed}
        onSessionChange={options.onSessionChange}
        prefill={options.prefill}
      />
    </ThemeProvider>,
    {
      stdout: process.stdout,
      stdin: process.stdin,
      stderr: process.stderr,
      exitOnCtrlC: false,
      patchConsole: false,
      onFrame: (event) => {
        const p = event.phases;
        recordInkFrame({
          durationMs: event.durationMs,
          phases: {
            diff: p?.diff ?? 0,
            write: p?.write ?? 0,
            yoga: p?.yoga ?? 0,
            patches: p?.patches ?? 0,
          },
        });
        renderDevtools.recordFrame(event);
      },
    },
  );

  try {
    await instance.waitUntilExit();
  } finally {
    // Always tear down — if waitUntilExit rejects (error unmount), the cleanup
    // below must still run or the keepAlive interval leaks and history isn't
    // flushed.
    clearInterval(keepAlive);
    flushHistorySync();
    instance.cleanup();
    // Caller teardown (chatManager.closeAllAsync → reap background shells).
    // Awaited so the kill grace completes before process.exit(0) below;
    // best-effort — a hang here must still let the process exit.
    try {
      await options.onExit?.();
    } catch (err) {
      logger.warn("repl.onExit.failed", { error: (err as Error).message });
    }
  }
  process.exit(0);
}
