import {
  type KnownTeamRun,
  teamProgress,
  type TeamDetail,
  type TeamEntry,
} from "../session/client.js";

type Copy = (zh: string, en: string) => string;
type Words = readonly [zh: string, en: string];

// The browser and the phone say the same. Both tables are complete by type.
const statusWords: Record<NonNullable<TeamEntry["status"]>, Words> = {
  sending: ["派发中", "Sending"],
  sent: ["已派发", "Sent"],
  queued: ["已排队", "Queued"],
  running: ["执行中", "Running"],
  awaitingLead: ["等团长答复", "Waiting for the lead"],
  finished: ["已完成，待团长接收", "Done, lead not updated yet"],
  responded: ["已回报", "Reported"],
  failed: ["失败", "Failed"],
  cancelled: ["已取消", "Cancelled"],
  denied: ["未派发", "Not sent"],
  memberQuestion: ["向团长提问", "Question for lead"],
  progressNote: ["同步进展", "Progress update"],
  leadAnswer: ["团长答复", "Lead’s answer"],
  taskEdit: ["修改任务", "Task edit"],
  taskAppend: ["补充要求", "Additional instructions"],
  reply: ["回报", "Report"],
};
const detailWords: Record<TeamDetail, Words> = {
  recordDetail: [
    "没有可核实的团队记录，没有派单。请重新发起群聊。",
    "There is no verifiable record of this team, so nothing was sent. Start a new group chat.",
  ],
  deniedDetail: [
    "该成员不在本轮可派单范围内。请检查点名和成员权限。",
    "This member is outside the allowed recipients for this turn. Check mentions and member access.",
  ],
  orderDetail: [
    "当前步骤只允许给指定成员各派一次。后续步骤需要等本步回报收齐。",
    "Each member assigned to this step can receive one task. Later steps wait for all reports.",
  ],
  pendingDetail: [
    "还在等待这位成员的上一次回报，没有重复派单。",
    "A previous assignment to this member is still awaiting a reply. No duplicate was sent.",
  ],
  memberDetail: [
    "本步有成员不在本轮可派单范围内，没有派单。",
    "Another member of this step is outside the allowed recipients for this turn. Nothing was sent.",
  ],
  closedDetail: [
    "本轮工作流已结束或中断，没有继续派单。",
    "This workflow finished or stopped. No further assignment was sent.",
  ],
  unreachableDetail: [
    "任务没能送达这位成员，本轮派单已中断。",
    "The task did not reach this member. This round has stopped.",
  ],
  startDetail: [
    "这位成员没能开始执行，本轮派单已中断。",
    "This member could not start. This round has stopped.",
  ],
  runDetail: [
    "这位成员执行失败，本轮派单已中断。",
    "This member’s run failed. This round has stopped.",
  ],
  noReplyDetail: [
    "这位成员结束时没有给出回报，本轮派单已中断。",
    "This member finished without a reply. This round has stopped.",
  ],
  lostDetail: [
    "成员的执行意外中断，无法确认结果。任务没有自动重发。",
    "This member’s run was interrupted and its result is unknown. The task was not sent again.",
  ],
  stoppedDetail: ["这位成员的任务已被停止。", "This member’s task was stopped."],
  withdrawnDetail: ["团长已在成员开始前撤回派单。", "The lead withdrew this assignment before it started."],
  sourceDetail: [
    "团长的任务已停止，这次派单随之取消。",
    "The lead’s task was stopped, which cancelled this assignment.",
  ],
};

/** What a card says beside its name, and the sentence that explains it. */
export function teamEntryWords(entry: TeamEntry, t: Copy) {
  const detail = entry.kind === "dispatch" ? entry.detail : undefined;
  return {
    status: entry.status && t(...statusWords[entry.status]),
    detail: detail && t(...detailWords[detail]),
    unfinished: entry.kind === "report" && (entry.status === "failed" || entry.status === "cancelled"),
  };
}

/** One line about the current round, from the Host's record alone. */
export function teamRunLine(
  run: KnownTeamRun,
  plan: readonly (readonly string[])[] | undefined,
  t: Copy,
): string | undefined {
  if (run === null)
    return t(
      "没有可核实的团队记录，因此不显示派单进度。",
      "There is no verifiable record of this team, so its progress is not shown.",
    );
  const progress = teamProgress(run, plan);
  if (!progress) return;
  const { phase, steps, reports, total, running, queued, failed, cancelled } = progress;
  const count = (n: number, zh: string, en: string) => n > 0 && t(`${n} ${zh}`, `${n} ${en}`);
  return [
    phase === "blocked" && t("本轮派单已中断", "This round has stopped"),
    phase === "replied" && t("回报收齐，团长已回复", "All reports in, lead replied"),
    phase === "reports_complete" && t("成员回报已收齐", "All reports in"),
    steps && t(`步骤 ${steps.finished}/${steps.total}`, `Step ${steps.finished}/${steps.total}`),
    total > 0 && t(`回报 ${reports}/${total}`, `Reports ${reports}/${total}`),
    count(running, "项执行中", "running"),
    count(queued, "项已排队", "queued"),
    count(failed, "项失败", "failed"),
    count(cancelled, "项已取消", "cancelled"),
  ]
    .filter(Boolean)
    .join(" · ");
}
