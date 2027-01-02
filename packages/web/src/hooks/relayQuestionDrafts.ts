import type { PendingApproval } from "./pendingApproval.js";
import { approvalMatchesRoute, approvalRouteKey, type ApprovalRoute } from "./remoteAppSync.js";

type Draft = { route: ApprovalRoute; prompt: string; answer: string };

/** One in-memory store per access binding. A draft cannot make a request
 * visible or actionable. Only the original, live card can recover its text. */
export class RelayQuestionDrafts {
  private readonly drafts = new Map<string, Draft>();

  forQuestion(approval: PendingApproval) {
    const lead = approval.relayedBy;
    if (
      !lead ||
      !approval.sessionId ||
      approval.roomId ||
      approval.optionsOnly ||
      approval.parameters ||
      approval.tooLong ||
      !["__ask_user__", "AskUserQuestion"].includes(approval.toolName)
    )
      return;
    const { requestId, sessionId, connectionId, generation } = approval;
    const route = { requestId, sessionId, connectionId, generation };
    const key = approvalRouteKey(route);
    const prompt = JSON.stringify([
      lead.hostId,
      lead.projectId,
      lead.teamId,
      lead.sessionId,
      approval.description,
      approval.summary,
      approval.options,
    ]);
    return {
      read: () => {
        const saved = this.drafts.get(key);
        return saved?.prompt === prompt ? saved.answer : "";
      },
      edit: (answer: string) => {
        this.drafts.delete(key);
        if (answer) this.drafts.set(key, { route, prompt, answer });
        // Resolution can be missed while offline. Never keep an unbounded history.
        if (this.drafts.size > 24) this.drafts.delete(this.drafts.keys().next().value!);
      },
    };
  }

  resolve(route: ApprovalRoute) {
    for (const [key, draft] of this.drafts) {
      if (approvalMatchesRoute(draft.route, route)) this.drafts.delete(key);
    }
  }
}
