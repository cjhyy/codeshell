import { listWorkspaceProfiles, readWorkspaceProfile } from "../profile/store.js";
import { nativeProfileModel } from "./configured-text-model.js";
import type { AskUserFn } from "../tool-system/context.js";
import type { SessionState } from "../types.js";
import type {
  SessionMessageTarget,
  SessionMessageToolService,
} from "../session/session-message.js";
import type { SessionMessagePlan } from "../session/session-message-plan.js";
import { validSessionMessagePlan } from "../session/validate-message-plan.js";

type Plan = NonNullable<SessionState["sessionMessagePlan"]>;
export type TeamInvitation = ReturnType<typeof teamInvitation>;

export function teamInvitation(
  state: SessionState,
  plan: SessionMessagePlan,
  root: string,
  available: (id: string) => boolean,
  persist: (next: Plan) => boolean,
  service: (target: SessionMessageTarget) => SessionMessageToolService | undefined,
) {
  const candidates = () => {
    const bound = state.sessionMessagePlan;
    if (!bound?.inviteSlots?.length || !plan.isActive(state)) return [];
    const names = new Set(bound.group?.roster.map((peer) => peer.profileName));
    return listWorkspaceProfiles()
      .filter((p) => !names.has(p.name) && (!p.runtime || p.runtime.id === "native"))
      .map((p) => ({ profile: p.name, label: p.label.trim() }));
  };
  let prompting = false;
  const declined = plan.coordination!.declined;
  return {
    candidates,
    async invite(name: string, task: string, ask?: AskUserFn, signal?: AbortSignal) {
      signal?.throwIfAborted();
      const before = state.sessionMessagePlan;
      const slot = before?.inviteSlots?.[0];
      const group = before?.group;
      if (
        prompting ||
        !ask ||
        !slot ||
        !group?.leadOnly ||
        before.steps ||
        declined.has(name) ||
        !available(slot) ||
        !task.trim() ||
        task.length > 4000
      )
        throw Error("Invitation unavailable. Do not retry or substitute a different member.");
      const candidate = candidates().find((p) => p.profile === name);
      if (!candidate) throw Error("Select an available native profile from candidates.");
      const original = readWorkspaceProfile(name);
      nativeProfileModel(root, name, state.projectTrusted);
      const actor = { profileName: name, label: candidate.label };
      const next = {
        ...before,
        members: [...before.members, slot],
        inviteSlots: before.inviteSlots!.slice(1),
        group: { ...group, roster: [...group.roster, actor] },
      };
      if (!validSessionMessagePlan(next, state.sessionId)) throw Error("Invalid team invitation.");
      const target = {
        sessionId: slot,
        title: candidate.label,
        workspaceProfile: name,
        workspaceRoot: root,
      };
      const sender = service(target);
      if (!sender?.targets.some((t) => t.sessionId === slot))
        throw Error("Invitation unavailable.");
      prompting = true;
      declined.add(name);
      try {
        // A roster change is a separate user decision. Give it a standalone
        // question identity even when the parent tool is collapsed.
        let confirmed = false;
        const answer = await ask(
          "邀请「" +
            actor.label +
            "」(" +
            name +
            ") 加入当前团队？加入后可接收团长派发的任务和交接背景。\n\n首次任务\n" +
            task,
          {
            header: "邀请成员",
            optionsOnly: true,
            signal,
            onOutcome: (outcome) => {
              confirmed = outcome.status === "answered";
            },
            options: [
              { label: "邀请并派单", description: "只加入本次团队，不更改团队模板" },
              { label: "不邀请", description: "保留原成员名单" },
            ],
          },
        );
        signal?.throwIfAborted();
        if (!confirmed || answer !== "邀请并派单")
          throw Error("Invitation declined. Do not ask again.");
        if (
          state.sessionMessagePlan !== before ||
          !plan.isActive(state) ||
          !available(slot) ||
          !original ||
          JSON.stringify(original) !== JSON.stringify(readWorkspaceProfile(name)) ||
          !persist(next)
        )
          throw Error("Invitation expired. No task sent.");
        state.sessionMessagePlan = next;
        plan.admitted(state, target);
        return { sender, target };
      } finally {
        prompting = false;
      }
    },
  };
}
