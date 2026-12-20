export type ApprovalDecision =
  // `answer` carries the user's AskUserQuestion choice (string; multiSelect joins
  // labels with ", "); RoomManager bakes it into the CLI's `answers` record.
  // `answers` (keyed by question text) answers every question of a request.
  | {
      behavior: "allow";
      updatedInput?: unknown;
      answer?: string;
      answers?: Record<string, string>;
    }
  | { behavior: "deny"; message: string };

interface AskUserPrompt {
  question: string;
  header?: string;
  options: string[];
  multiSelect: boolean;
}

export interface ApprovalRequestPayload {
  toolName: string;
  displayName?: string;
  input: unknown;
  description?: string;
  /** Present for AskUserQuestion: the parsed prompt + selectable option labels,
   *  so the UI renders a choice card instead of a yes/no permission card.
   *  `questions` lists every question when one request asks several. */
  askUser?: AskUserPrompt & { questions?: AskUserPrompt[] };
  /** Only Host-generated cards set this. RoomManager's CLI tool approvals are
   * built field by field and never carry it, so a CLI cannot mint one. */
  purpose?: "room-permission-mode";
  modeChange?: {
    sessionId: string;
    kind: "claude-code" | "codex";
    cwd: string;
    fromMode?: "default" | "acceptEdits" | "bypassPermissions";
    toMode: "default" | "acceptEdits" | "bypassPermissions";
    openRequestId?: string;
  };
}

export type ResolutionSource = "desktop" | "mobile" | "timeout" | "host";

interface Pending {
  roomId: string;
  resolve: (d: ApprovalDecision) => void;
  timer: ReturnType<typeof setTimeout>;
  /** The pushed prompt, kept so a viewer that missed it can rebuild the card. */
  request: ApprovalRequestPayload & { requestId: string };
}

const MAX_CONFLICT_DECISIONS = 1024;

export interface ApprovalBridgeOptions {
  timeoutMs?: number;
  onPush: (roomId: string, req: ApprovalRequestPayload & { requestId: string }) => void;
  /** Fired whenever a parked request is decided (user response OR timeout
   *  auto-deny), so every transport can clear its stale approval card. */
  onResolve?: (
    roomId: string,
    requestId: string,
    decision: ApprovalDecision,
    source: ResolutionSource,
  ) => void;
}

/** Bridges claude's control_request:can_use_tool to a remote/UI decision.
 *  Parks a Promise keyed by requestId, pushes the request out, auto-denies on
 *  timeout (guards against the host hanging — claude-code#52084). */
export class ApprovalBridge {
  private pending = new Map<string, Pending>(); // key = `${roomId}:${requestId}`
  // Only malformed duplicate IDs need a terminal cache: a third delivery must
  // not create a new prompt while the original denial is reaching the process.
  private conflictDecisions = new Map<string, ApprovalDecision>();
  private readonly timeoutMs: number;
  constructor(private readonly opts: ApprovalBridgeOptions) {
    this.timeoutMs = opts.timeoutMs ?? 5 * 60_000;
  }
  private key(roomId: string, requestId: string): string {
    return `${roomId}:${requestId}`;
  }

  request(
    roomId: string,
    requestId: string,
    payload: ApprovalRequestPayload,
  ): Promise<ApprovalDecision> {
    const k = this.key(roomId, requestId);
    const conflict = this.conflictDecisions.get(k);
    if (conflict) return Promise.resolve(conflict);
    if (this.pending.has(k)) {
      // A control ID names exactly one pending decision. Never replace its
      // resolver/timer (which would strand the original request), or let a
      // duplicate with different input inherit an approval for the old input.
      // Resolve both callers as denied and remove the original UI prompt.
      // RoomManager consumes the matching control ID only once, so only the
      // first continuation delivers this terminal decision to the CLI.
      const decision: ApprovalDecision = {
        behavior: "deny",
        message: "duplicate approval request",
      };
      this.conflictDecisions.set(k, decision);
      if (this.conflictDecisions.size > MAX_CONFLICT_DECISIONS) {
        this.conflictDecisions.delete(this.conflictDecisions.keys().next().value!);
      }
      this.respond(roomId, requestId, decision);
      return Promise.resolve(decision);
    }
    return new Promise<ApprovalDecision>((resolve) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(k)) {
          const decision: ApprovalDecision = { behavior: "deny", message: "approval timed out" };
          this.publishResolution(roomId, requestId, decision, "timeout");
          resolve(decision);
        }
      }, this.timeoutMs);
      const request = { ...payload, requestId };
      this.pending.set(k, { roomId, resolve, timer, request });
      try {
        this.opts.onPush(roomId, request);
      } catch {
        if (!this.pending.delete(k)) return;
        clearTimeout(timer);
        const decision: ApprovalDecision = {
          behavior: "deny",
          message: "approval prompt could not be delivered",
        };
        this.publishResolution(roomId, requestId, decision);
        resolve(decision);
      }
    });
  }

  respond(
    roomId: string,
    requestId: string,
    decision: ApprovalDecision,
    source: ResolutionSource = "host",
  ): boolean {
    const k = this.key(roomId, requestId);
    const p = this.pending.get(k);
    if (!p) return false;
    clearTimeout(p.timer);
    this.pending.delete(k);
    this.publishResolution(roomId, requestId, decision, source);
    p.resolve(decision);
    return true;
  }

  /** Requests the room is still waiting on, oldest first. A viewer that was
   *  away from the room or offline when they were pushed replays these. */
  pendingRequests(roomId: string): Array<ApprovalRequestPayload & { requestId: string }> {
    return [...this.pending.values()]
      .filter((pending) => pending.roomId === roomId)
      .map((pending) => pending.request);
  }

  /** Catalog snapshots reveal IDs only. Mode confirmations belong to their requesting tab. */
  pendingToolIdsByRoom(): Map<string, string[]> {
    const ids = new Map<string, string[]>();
    for (const { roomId, request } of this.pending.values()) {
      if (request.purpose === "room-permission-mode") continue;
      const existing = ids.get(roomId);
      if (existing) existing.push(request.requestId);
      else ids.set(roomId, [request.requestId]);
    }
    return ids;
  }

  /** Deny every request owned by a room that can no longer answer controls. */
  cancelRoom(roomId: string): number {
    const prefix = `${roomId}:`;
    for (const key of this.conflictDecisions.keys()) {
      if (key.startsWith(prefix)) this.conflictDecisions.delete(key);
    }
    let cancelled = 0;
    for (const [key, pending] of [...this.pending]) {
      if (!key.startsWith(prefix)) continue;
      const requestId = key.slice(prefix.length);
      this.pending.delete(key);
      clearTimeout(pending.timer);
      const decision: ApprovalDecision = {
        behavior: "deny",
        message: "room closed before approval was answered",
      };
      this.publishResolution(roomId, requestId, decision);
      pending.resolve(decision);
      cancelled += 1;
    }
    return cancelled;
  }

  private publishResolution(
    roomId: string,
    requestId: string,
    decision: ApprovalDecision,
    source: ResolutionSource = "host",
  ): void {
    try {
      this.opts.onResolve?.(roomId, requestId, decision, source);
    } catch {
      // UI transport failures must never strand the control-response promise.
    }
  }
}
