import type { StreamEvent } from "../types.js";
import {
  buildNotificationMessage,
  type NotificationResultClaim,
} from "../tool-system/builtin/agent-notifications.js";

export interface BackgroundResultMailbox {
  claimResults(sessionId: string): NotificationResultClaim | undefined;
}

export interface BackgroundContinuationAdmission {
  /** Physical Session/run ownership; never resolve this to a newer owner. */
  isCurrent(): boolean;
  /** User Stop is a Session policy, independent of whether it has a Goal. */
  isStopped(): boolean;
  /** Adapter-specific constraints such as authority, headless mode or Goal pause. */
  isEligible(): boolean;
}

/** Provider activity, as distinct from host journal acceptance or request dispatch. */
function provesProviderAcceptance(event: StreamEvent): boolean {
  if ("agentId" in event && event.agentId !== undefined) return false;
  switch (event.type) {
    case "text_delta":
    case "thinking_delta":
    case "tool_use_start":
    case "tool_use_args_delta":
    case "tool_result":
    case "assistant_message":
      return true;
    case "usage_update":
      return event.promptTokensSource === "provider_usage";
    case "turn_complete":
      return event.reason === "completed";
    default:
      return false;
  }
}

/** One delivery attempt. Its callbacks can settle only its original claim. */
export class BackgroundResultDelivery {
  readonly message: string;
  readonly ids: string[];
  readonly origin?: string;

  /** Match replies by their original envelope, never by parsing model-visible text. */
  get results(): NotificationResultClaim["results"] {
    return "results" in this.claim ? this.claim.results : [];
  }

  get withdrawn() {
    return "withdrawn" in this.claim && this.claim.withdrawn?.() === true;
  }

  assertCurrent() {
    if (this.withdrawn) throw Error("Background result withdrawn");
  }
  private accepted = false;
  private finished = false;
  private readonly listeners: (() => void)[] = [];

  /** Runs once the model has really received these results. */
  whenAccepted(listener: () => void): void {
    if (this.accepted) listener();
    else this.listeners.push(listener);
  }

  constructor(
    private readonly claim:
      | NotificationResultClaim
      | (Pick<NotificationResultClaim, "acknowledge" | "restore"> & { message: string }),
  ) {
    if ("results" in claim) {
      const origins = new Set(claim.results.map((result) => result.payload.originClientMessageId));
      if (origins.size === 1) this.origin = claim.results[0]?.payload.originClientMessageId;
    }
    this.ids = "results" in claim ? claim.results.map((result) => result.id) : [];
    this.message = "message" in claim ? claim.message : buildNotificationMessage(claim.results);
  }

  get wasAccepted(): boolean {
    return this.accepted;
  }

  accept(): void {
    if (this.finished || this.accepted) return;
    this.accepted = true;
    this.claim.acknowledge();
    for (const listener of this.listeners.splice(0)) listener();
  }

  observe(event: StreamEvent): void {
    if (provesProviderAcceptance(event)) this.accept();
  }

  /** Every exit path releases an unaccepted result once, including a refused turn. */
  finish(): number {
    if (this.finished) return 0;
    this.finished = true;
    return this.accepted ? 0 : this.claim.restore();
  }
}

/**
 * Shared admission and delivery policy. Hosts retain their own serialized turn
 * queues and authority resolution; they call claim only inside the chosen slot.
 */
export class BackgroundContinuationController {
  constructor(
    private readonly mailbox: BackgroundResultMailbox,
    private readonly sessionId: string,
    private readonly admission: BackgroundContinuationAdmission,
  ) {}

  canContinue(): boolean {
    return this.admission.isCurrent() && !this.admission.isStopped() && this.admission.isEligible();
  }

  claim(): BackgroundResultDelivery | undefined {
    if (!this.canContinue()) return undefined;
    const claim = this.mailbox.claimResults(this.sessionId);
    if (!claim) return undefined;
    // Mailbox subscribers can synchronously close/Stop the Session on reserve.
    try {
      if (this.canContinue()) return new BackgroundResultDelivery(claim);
    } catch (error) {
      claim.restore();
      throw error;
    }
    claim.restore();
    return undefined;
  }
}
