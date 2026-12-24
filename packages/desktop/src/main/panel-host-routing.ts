import type {
  AgentPanelHostRequest,
  AgentPanelHostResponse,
  AgentPanelHostResult,
} from "../shared/agent-panels.js";

export interface PanelHostWindowRoute {
  isDestroyed(): boolean;
  webContents: { id: number };
}

export interface ResolvedPanelHostWindow<T extends PanelHostWindowRoute> {
  ownerWebContentsId: number | null;
  window: T | null;
}

export interface PanelHostOwnerClaimer {
  claimSessionPanelOwner(sessionId: string, webContentsId: number): void;
}

/**
 * Claim the unique renderer owner before a Panel App starts an agent run.
 *
 * Panel-originated runs do not cross the renderer's agent:msg IPC path, so they
 * must establish the same ownership explicitly. Failing closed for a missing
 * owner preserves the invariant that mutating Panel tools are never broadcast.
 */
export function claimPanelHostOwnerForRun(
  claimer: PanelHostOwnerClaimer,
  sessionId: string,
  owner: PanelHostWindowRoute | null,
): void {
  if (!owner || owner.isDestroyed()) throw new Error("owner window is unavailable");
  claimer.claimSessionPanelOwner(sessionId, owner.webContents.id);
}

/**
 * Tracks the renderer window that owns each agent session. Keeping this state
 * separate makes the multi-window routing contract deterministic and testable
 * without an Electron runtime.
 */
export class PanelHostWindowRoutes {
  private readonly ownerBySession = new Map<string, number>();
  private readonly revisionBySession = new Map<string, number>();
  private nextRevision = 0;

  constructor(
    private readonly onOwnerChanged?: (
      sessionId: string,
      ownerId: number | null,
      externalRelease?: boolean,
    ) => void,
  ) {}

  revision(sessionId: string): number {
    return this.revisionBySession.get(sessionId) ?? 0;
  }

  claim(sessionId: string, webContentsId: number): void {
    if (this.ownerBySession.get(sessionId) === webContentsId) return;
    this.ownerBySession.set(sessionId, webContentsId);
    this.revisionBySession.set(sessionId, ++this.nextRevision);
    this.onOwnerChanged?.(sessionId, webContentsId);
  }

  forgetSession(sessionId: string, externalRelease = false): void {
    if (!this.ownerBySession.delete(sessionId)) return;
    this.revisionBySession.delete(sessionId);
    if (externalRelease) this.onOwnerChanged?.(sessionId, null, true);
    else this.onOwnerChanged?.(sessionId, null);
  }

  releaseWindow(webContentsId: number): void {
    for (const [sessionId, ownerId] of this.ownerBySession) {
      if (ownerId === webContentsId) this.forgetSession(sessionId);
    }
  }

  /**
   * Non-mutating check for a live owning window.
   *
   * Deliberately NOT implemented via {@link resolve}: that method *deletes* a dead
   * owner as a side effect, so using it for a predicate would make a read-only
   * question mutate routing state.
   */
  hasLiveOwner<T extends PanelHostWindowRoute>(sessionId: string, windows: Iterable<T>): boolean {
    const ownerWebContentsId = this.ownerBySession.get(sessionId);
    if (ownerWebContentsId === undefined) return false;
    for (const window of windows) {
      if (!window.isDestroyed() && window.webContents.id === ownerWebContentsId) return true;
    }
    return false;
  }

  /**
   * The window a worker's request for a person is sent to: its Session's owner.
   * No other window can answer it. For an unowned Session the Desktop Host
   * tells the windows showing it to read their own pending list.
   */
  recipients<T extends PanelHostWindowRoute>(sessionId: unknown, windows: Iterable<T>): T[] {
    if (typeof sessionId !== "string") return [];
    const { window } = this.resolve(sessionId, windows);
    return window ? [window] : [];
  }

  resolve<T extends PanelHostWindowRoute>(
    sessionId: string,
    windows: Iterable<T>,
  ): ResolvedPanelHostWindow<T> {
    const ownerWebContentsId = this.ownerBySession.get(sessionId);
    if (ownerWebContentsId === undefined) {
      return { ownerWebContentsId: null, window: null };
    }
    for (const window of windows) {
      if (!window.isDestroyed() && window.webContents.id === ownerWebContentsId) {
        return { ownerWebContentsId, window };
      }
    }
    // A renderer can disappear between agent/run and a later Panel tool. Do
    // not retain a dead owner: the caller may use its compatibility fallback.
    this.forgetSession(sessionId);
    return { ownerWebContentsId: null, window: null };
  }
}

export function acceptsPanelHostResponse(
  ownerWebContentsId: number | null,
  responderWebContentsId: number,
): boolean {
  return ownerWebContentsId === null || ownerWebContentsId === responderWebContentsId;
}

export function allowsPanelHostBroadcastFallback(
  action: "list" | "open" | "tools" | "invoke",
): boolean {
  return action !== "invoke";
}

/** How a dispatched Panel host request ended; Main-internal, never sent to a renderer. */
export type PanelHostDispatchOutcome =
  | "answered"
  | "no_owner"
  | "timed_out"
  | "cancelled"
  | "window_closed"
  | "dispatch_failed";

export interface PendingPanelHostRequest {
  finish(result: AgentPanelHostResult, outcome?: PanelHostDispatchOutcome): void;
  ownerWebContentsId: number | null;
  panelId: string;
}

export interface PanelHostSendWindow extends PanelHostWindowRoute {
  webContents: { id: number; send(channel: string, payload: unknown): void };
}

export interface PanelHostDispatchDeps<W extends PanelHostSendWindow> {
  routes: PanelHostWindowRoutes;
  windows: Iterable<W>;
  pending: Map<string, PendingPanelHostRequest>;
  requestId: string;
  broadcast(channel: string, payload: unknown): void;
  timeoutMs?: number;
}

/**
 * Send one Panel host request to the session's owning renderer.
 *
 * Discovery may fall back to a broadcast when the session has no owner, but
 * `invoke` never does. `ownerOnly` applies the same rule to a discovery whose
 * answer must describe the window that would actually run an invocation.
 * Aborting `signal` withdraws the request; a late renderer answer is ignored.
 */
export function dispatchPanelHostRequest<W extends PanelHostSendWindow>(
  deps: PanelHostDispatchDeps<W>,
  request: Omit<AgentPanelHostRequest, "requestId" | "routing">,
  options: { ownerOnly?: boolean; signal?: AbortSignal } = {},
): Promise<{ result: AgentPanelHostResult; outcome: PanelHostDispatchOutcome }> {
  const { requestId, pending } = deps;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (
      result: AgentPanelHostResult,
      outcome: PanelHostDispatchOutcome = "answered",
    ): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", cancel);
      pending.delete(requestId);
      resolve({ result, outcome });
    };
    const cancel = (): void =>
      finish(
        { ok: false, panelId: request.panelId, detail: "panel host request was cancelled" },
        "cancelled",
      );
    const ownerRoute = deps.routes.resolve(request.sessionId, deps.windows);
    const { ownerWebContentsId } = ownerRoute;
    pending.set(requestId, { finish, ownerWebContentsId, panelId: request.panelId ?? "" });
    const timer = setTimeout(
      () =>
        finish(
          { ok: false, panelId: request.panelId, detail: "panel host timed out" },
          "timed_out",
        ),
      deps.timeoutMs ?? 20_000,
    );
    if (options.signal?.aborted) return cancel();
    options.signal?.addEventListener("abort", cancel, { once: true });
    const payload: AgentPanelHostRequest = {
      ...request,
      requestId,
      routing: ownerRoute.window ? "owner" : "broadcast",
    };
    try {
      if (ownerRoute.window) {
        ownerRoute.window.webContents.send("panel:agent-request", payload);
      } else if (!options.ownerOnly && allowsPanelHostBroadcastFallback(request.action)) {
        // Headless/mobile injected sessions have no renderer owner. Preserve
        // discovery/open compatibility and let the first eligible window
        // answer. Invocations fail closed below because broadcasting could
        // execute a mutating Panel App tool once in every mounted window.
        deps.broadcast("panel:agent-request", payload);
      } else {
        // Deliberately unreachable-by-broadcast. Say WHY and how to fix it:
        // "no owner" and "the tool itself failed" need opposite remediation,
        // and an external Agent Runtime driving this session is the case that
        // reaches here most often (its turns never pass through agent/run, so
        // nothing claimed an owner — see claimSessionPanelOwner).
        finish(
          {
            ok: false,
            panelId: request.panelId,
            detail:
              request.action === "invoke"
                ? "Panel App tool invocation requires an owning Desktop window, and this " +
                  "session has none. Discovery (list/open/tools) still works. A session " +
                  "driven outside the renderer must claim an owner window first."
                : "Panel App tool invocation requires an owning Desktop window, and this " +
                  "session has none. A session driven outside the renderer must claim an " +
                  "owner window first.",
          },
          "no_owner",
        );
      }
    } catch (error) {
      finish(
        {
          ok: false,
          panelId: request.panelId,
          detail: `panel host dispatch failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        },
        "dispatch_failed",
      );
    }
  });
}

/** Settle a pending request from the renderer that is allowed to answer it. */
export function deliverPanelHostResponse(
  pending: Map<string, PendingPanelHostRequest>,
  responderWebContentsId: number,
  response: AgentPanelHostResponse,
): void {
  const request = pending.get(response.requestId);
  if (!request) return;
  if (!acceptsPanelHostResponse(request.ownerWebContentsId, responderWebContentsId)) return;
  request.finish(response.result);
}

/** Fail every request owned by a renderer that has closed. */
export function failPanelHostRequestsForWindow(
  pending: Map<string, PendingPanelHostRequest>,
  webContentsId: number,
): void {
  for (const request of pending.values()) {
    if (request.ownerWebContentsId !== webContentsId) continue;
    request.finish(
      {
        ok: false,
        panelId: request.panelId,
        detail: "panel host window closed before the request completed",
      },
      "window_closed",
    );
  }
}
