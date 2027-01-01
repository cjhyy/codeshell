import type { SessionManager } from "../session/session-manager.js";
import type { SessionMessageRouter } from "../session/session-message.js";
import { SessionMessagePlan } from "../session/session-message-plan.js";
import { validSessionMessagePlan } from "../session/validate-message-plan.js";
import type { SessionState } from "../types.js";
import { createAuthorizedSessionMessageService } from "./engine-workspace-authority.js";
import type { EngineRunOptions } from "./run-types.js";

/** Per Engine. A result wake may continue only this Engine's live workflow. */
export class RunSessionMessages {
  private messagePlan?: SessionMessagePlan;

  forTurn(
    sessionManager: SessionManager,
    router: SessionMessageRouter | undefined,
    state: SessionState,
    options: EngineRunOptions | undefined,
  ) {
    let rawTargets = options?.sessionMessageTargets;
    if (state.sessionMessagePlan !== undefined) {
      if (!router || !validSessionMessagePlan(state.sessionMessagePlan, state.sessionId)) return;
      if (options?.trigger === "background_wake") {
        rawTargets = this.messagePlan?.resume(state, options.backgroundDelivery);
        if (!this.messagePlan || !rawTargets) return;
      } else {
        if (options?.injected || options?.trigger === "host_message") return;
        if (!Array.isArray(rawTargets)) {
          this.messagePlan = undefined;
          return;
        }
        if (!this.messagePlan?.isActive(state)) this.messagePlan = new SessionMessagePlan(state);
        // A foreground input can drain results left by a stopped background wake.
        this.messagePlan.resume(state, options?.backgroundDelivery);
        rawTargets = this.messagePlan.select(rawTargets);
      }
      router = this.messagePlan.wrap(router);
    } else {
      this.messagePlan = undefined;
    }
    return createAuthorizedSessionMessageService({
      sessionManager,
      router,
      sourceSessionId: state.sessionId,
      rawTargets,
    });
  }
}
