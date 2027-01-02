/**
 * Bind reusable role names to this launch's drafts. The model writes each
 * message. The native message tool restricts its recipients and order.
 */
import type { DigitalHumanTeam } from "./digital-human-team.js";

export interface TeamMemberSlot {
  profileName: string;
  /** Engine/UI Session id. Empty when the Session could not be created. */
  sessionId: string;
  /** Human-facing digital-human label. */
  label: string;
}

/** Display data follows the same ordering as the private list of recipients. */
export function describeBotGroup(
  team: Pick<DigitalHumanTeam, "name" | "lead" | "workflow">,
  roster: readonly TeamMemberSlot[],
): import("./bot-conversation.js").BotGroup {
  const lead = roster.find((member) => member.profileName === team.lead);
  if (!lead) throw new Error("Missing group coordinator");
  return {
    name: team.name,
    roster: [lead, ...roster.filter((member) => member !== lead)].map(({ profileName, label }) => ({
      profileName,
      label,
    })),
    ...(team.workflow && { steps: team.workflow.map((step) => [...step.members]) }),
  };
}

export interface TeamBriefing {
  sessionId: string;
  text: string;
  sessionMessagePlan?: import("../types.js").SessionState["sessionMessagePlan"];
}

/** A mention must identify the same person in the group, toolbar and
 * coordinator's instructions, even if a namesake later leaves the view. */
export function teamMentionToken(
  team: { roster: readonly TeamMemberSlot[] },
  member: TeamMemberSlot,
) {
  const duplicate = team.roster.some(
    (m) =>
      m.sessionId !== member.sessionId &&
      (m.label === member.label || m.profileName === member.label),
  );
  return duplicate ? member.label + "·" + member.profileName : member.label;
}

/**
 * 为每个成员生成开场简报。只有拿到 Session id 的成员会出现在结果与名册里——
 * 给团长一个联系不上的队友，只会让它对着不存在的 id 发消息。
 */
export function buildTeamBriefings(
  team: DigitalHumanTeam,
  roster: readonly TeamMemberSlot[],
  goal: string | undefined,
  leadOnly = false,
): TeamBriefing[] {
  const reachable = roster
    .filter((slot) => slot.sessionId)
    .map((slot) => ({
      ...slot,
      label: teamMentionToken({ roster }, slot),
    }));
  if (reachable.length === 0) return [];

  const trimmedGoal = goal?.trim();
  const goalLine = trimmedGoal ? `本次目标：${trimmedGoal}` : undefined;
  const leadSlot = team.lead ? reachable.find((slot) => slot.profileName === team.lead) : undefined;
  const byName = new Map(reachable.map((slot) => [slot.profileName, slot]));
  const plan = team.workflow?.map((step) =>
    step.members.map((name) => {
      const member = byName.get(name);
      if (!leadSlot || !member) throw new Error("Team workflow requires all assigned Sessions");
      return member;
    }),
  );

  return reachable.map((slot) => {
    const isLead = leadSlot?.sessionId === slot.sessionId;
    const lines: string[] = [];

    if (isLead) {
      lines.push(`你是「${team.name}」的团长，负责分派任务并汇总结果。`);
    } else if (leadSlot) {
      lines.push(
        `你是「${team.name}」的成员（${slot.label}）。团长是 ${leadSlot.label}，` +
          `Session id \`${leadSlot.sessionId}\`。`,
      );
    } else {
      lines.push(`你是「${team.name}」的成员（${slot.label}）。本团队没有团长，各成员并行推进。`);
    }

    if (goalLine && (!leadOnly || isLead || !leadSlot)) lines.push(goalLine);

    // The lead needs the roster to drive it; a member needs it to know the shape
    // of the team without being told to coordinate.
    const others = reachable.filter((other) => other.sessionId !== slot.sessionId);
    if (others.length > 0 && (isLead || !leadSlot)) {
      lines.push(
        ["团队成员：", ...others.map((o) => `- ${o.label} — Session id \`${o.sessionId}\``)].join(
          "\n",
        ),
      );
    }

    if (team.playbook && (isLead || !leadSlot)) {
      lines.push(
        `${isLead ? "协作规则" : "共同工作规则"}（由用户设定，请遵循）：\n${team.playbook}`,
      );
    }

    if (isLead) {
      lines.push(
        "每位成员有独立会话，看不到你或其他成员的对话。派单的 message 写明任务和验收条件。" +
          "接续别人的工作时，必须把上游结论单独写到与 message 同级的 handoff 参数，便于成员查看交接背景。注明来源、交付编号（如有）、产物路径与待确认项，区分实测和推断。" +
          "只转交本任务所需的信息，不复制聊天历史、私密配置或凭据。遇到成员回报缺少信息，先用已有上下文澄清，缺少用户决定时再向用户提问。",
      );
      lines.push(
        "只在工具调用和内部核对时使用 Session id、消息编号和状态码。面向用户用成员称呼，直接说结论和下一步，不展示内部编号或工具回执。",
      );
      if (leadOnly)
        lines.push(
          "用户只与你对话。由你安排成员、核验交付并统一回复。派发成功后结束本轮，静候回报，不播报分工或复述派单。" +
            "系统在你的对话中转交成员的审批和提问，用户的决定直接送达成员，你不会收到另一条用户消息。" +
            "回报中有已答复记录时，按成员汇报的范围继续工作，避免就同一事项再次确认。未答复不能视为同意。" +
            "不得代替用户授权、伪造答案或重复询问。每次授权只适用于原请求。",
        );
    }

    if (isLead && team.workflow && plan) {
      lines.push(
        [
          "按以下工作流完成用户的任务。每步只给列出的成员各发一次消息，多人并行。",
          ...team.workflow.map(
            (step, index) =>
              `第 ${index + 1} 步 · ${plan[index]
                .map((member) => {
                  return `${member.label} (\`${member.sessionId}\`)`;
                })
                .join("、")}\n${step.task}`,
          ),
        ].join("\n\n"),
      );
      lines.push(
          "使用 `SendMessageToSession`。message 只写当前步骤的任务和交付要求。第二步起还要填写 handoff，禁止把交接内容混入 message 或省略。" +
          '参数示例 {"target_session_id":"接手成员的 Session id","message":"独立复核并给出验收结果","handoff":"上一步的交付者、发现和证据、待复核的疑点"}。并行任务避免写同一文件。' +
          "在内部核对每条消息的编号。queued 或 started 表示尚未完成，结束当前轮等待自动回传，不要轮询或重发。" +
          "同一步的所有成员都成功答复后才能继续。工具不可用、成员缺失、失败或取消时，向用户说明阻塞，不跳步或代做。" +
          "最后汇总各步结果、证据和遗留问题。只在用户提出新任务时从第一步开始。",
      );
      return {
        sessionId: slot.sessionId,
        text: lines.join("\n\n"),
        sessionMessagePlan: {
          members: others.map((member) => member.sessionId),
          steps: plan.map((step) => step.map((member) => member.sessionId)),
        },
      };
    } else if (isLead) {
      lines.push(
        "根据用户目标和成员职责自行分工。用 `SendMessageToSession` 给对应成员派活，独立任务可以并行，写清目标、上下文和验收标准。" +
          (leadOnly
            ? ""
            : "用户用 @姓名 点名时，先确认所有被点名的成员都能唯一匹配，再只向这些成员派发。缺人或重名先问用户。") +
          "queued 或 started 只表示已派发。结束本轮等待自动回报，不轮询或重复派发。" +
          "对照消息编号验收结果，必要时在原成员会话追问、要求修改，或把结论交给下一位成员。收齐后汇总证据、产物和遗留问题。" +
          "工具不可用、缺少指定成员、失败或取消时向用户说明，不要代做或假称完成。",
      );
      if (others.length) {
        return {
          sessionId: slot.sessionId,
          text: lines.join("\n\n"),
          sessionMessagePlan: { members: others.map((member) => member.sessionId) },
        };
      }
    } else if (leadSlot) {
      lines.push(
        "直接答复收到的任务。系统会自动回传结果，不要再用 `SendMessageToSession` 重复回报。",
      );
    }

    return { sessionId: slot.sessionId, text: lines.join("\n\n") };
  });
}
