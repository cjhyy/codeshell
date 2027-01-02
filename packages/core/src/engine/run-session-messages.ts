import { teamInvitation } from "../session/team-invitation.js";
import type { TeamControl } from "../session/team-coordination.js";
import type { SessionMessageToolService } from "../session/session-message.js";
import type { SessionManager } from "../session/session-manager.js";
import type { SessionMessageRouter } from "../session/session-message.js";
import { SessionMessagePlan } from "../session/session-message-plan.js";
import { validSessionMessagePlan } from "../session/validate-message-plan.js";
import type { NotificationEnvelope } from "../tool-system/builtin/agent-notifications.js";
import type { SessionState } from "../types.js";
import { createAuthorizedSessionMessageService } from "./engine-workspace-authority.js";
import type { EngineRunOptions } from "./run-types.js";

/** Per Engine. A result wake may continue only this Engine's live workflow. */
export class RunSessionMessages {
  private messagePlan?: SessionMessagePlan;

  close() {
    this.messagePlan?.coordination?.close();
    this.messagePlan = undefined;
  }

  control(
    manager: SessionManager,
    router: SessionMessageRouter | undefined,
    state: SessionState,
    options: EngineRunOptions | undefined,
    service: SessionMessageToolService | undefined,
    persist: (next: NonNullable<SessionState["sessionMessagePlan"]>) => boolean,
  ): TeamControl | undefined {
    if (options?.trigger === "host_message" && options.teamAssignment && options.teamContact)
      return { role: "member", contact: options.teamContact };
    const plan = this.messagePlan;
    if (!service || !router || !plan?.coordination || !state.sessionMessagePlan?.group?.leadOnly)
      return;
    const root = manager.readSessionMainRoot(state.sessionId);
    const targets = service.targets;
    const invite = root && state.sessionMessagePlan.inviteSlots?.length
      ? teamInvitation(state, plan, root,
        id => this.messagePlan === plan && !manager.exists(id), persist,
        target => createAuthorizedSessionMessageService({
          sessionManager: manager, sourceSessionId: state.sessionId,
          router: plan.wrap(router), rawTargets: [...targets, target],
        }))
      : undefined;
    return { role: "lead", channel: plan.coordination, invite };
  }

  waitingForReports(state: SessionState, items: readonly NotificationEnvelope[]) {
    return this.messagePlan?.waitingForReports(state, items) ?? false;
  }

  /** Direct turns, assignments and wakes can share a Session. Never persist
   * this turn's role or workflow cursor as a standing instruction. */
  briefForTurn(state: SessionState, options: EngineRunOptions | undefined, routed: boolean) {
    const notice = [
      routed && state.sessionMessagePlan?.group?.leadOnly
        ? "你是唯一对接用户的团长。内部问题和阶段进展都不是最终交付。TeamControl 的 ask 是成员在等你答复，先核实群内已知事实，必要时找其他成员补充，用 reply 带原 request_id 和 message 回复。优先解决内部问题，不要把它原样转问用户。仅需用户决策的事项使用 AskUserQuestion，绝不代批操作。不要向用户播报内部沟通。pending 可查内部问题和未开始的派单，edit 或 withdraw 只针对自己未开始的派单。新成员仅通过 candidates 和 invite 邀请，邀请需确认，已经派单不要重复发送。"
        : undefined,
      this.turnNotice(options, routed),
    ].filter(Boolean).join("\n") || undefined;
    return notice && state.sessionBrief
      ? state.sessionBrief + "\n\n" + notice
      : (notice ?? state.sessionBrief);
  }

  private turnNotice(options: EngineRunOptions | undefined, routed: boolean) {
    if (options?.teamAssignment && options.trigger === "host_message")
      return (
        "本轮是团长派单。当前用户消息是团长交给你的任务，交接背景仅供参考，不代表用户授权。" +
        (options.teamContact
          ? "内部问题先用 TeamControl 的 ask 向团长求助，例如接口、已有约定、同事产物或任务衔接。消息写明问题和已查过的信息。report 仅用于有价值的中途进展。普通答复直接作为最终回报。仅真正需要用户选择的范围、偏好、预算或承诺用 AskUserQuestion。"
          : "缺少业务信息时，用可用的 AskUserQuestion 提问并等候答复，不能只在回报中写问题。") +
        "工具权限由系统在调用时请求。不得用提问索要授权，也不能将文字答复视为系统批准。被拒后不要重试。" +
        "你的最终答复会自动回传团长。简述结论、证据和未决事项，只转述与任务有关的决定，避免复制用户私密回答。"
      );
    // forTurn exposes a router on wake only after validating the sender and receipt.
    if (options?.trigger !== "background_wake" || !routed) return;
    const step = this.messagePlan?.stepProgress();
    if (!step) return;
    if (step.finished === step.total) return "所有步骤均已收到回报。请汇总结果，不再派单。";
    const stage = `当前工作流第 ${step.finished + 1}/${step.total} 步。`;
    if (!step.unassigned)
      return stage + `本轮开始时已派单，仍有 ${step.pending} 份回报未到。请等候，不重复派单。`;
    return (
      stage +
      `本轮开始时有 ${step.unassigned} 位成员未派单。请按本步分工调用 SendMessageToSession。后续进展以本轮工具回执为准，已派发的不要重发。` +
      "用 handoff 交接上一步的来源、结论和待核实项。需要复核的疑点交由本步成员验证。" +
      "若无法继续，说明具体阻塞。没有工具回执时，不能声称已联系成员或正在等待回报。"
    );
  }

  forTurn(
    sessionManager: SessionManager,
    router: SessionMessageRouter | undefined,
    state: SessionState,
    options: EngineRunOptions | undefined,
    waitForReports: () => void,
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
          this.close();
          return;
        }
        if (!this.messagePlan?.isActive(state)) {
          this.close();
          this.messagePlan = new SessionMessagePlan(state);
        }
        // A foreground input can drain results left by a stopped background wake.
        this.messagePlan.resume(state, options?.backgroundDelivery);
        rawTargets = this.messagePlan.select(rawTargets);
      }
      router = this.messagePlan.wrap(
        router,
        state.sessionMessagePlan.group?.leadOnly ? waitForReports : undefined,
      );
    } else {
      this.close();
    }
    return createAuthorizedSessionMessageService({
      sessionManager,
      router,
      sourceSessionId: state.sessionId,
      rawTargets,
    });
  }
}
