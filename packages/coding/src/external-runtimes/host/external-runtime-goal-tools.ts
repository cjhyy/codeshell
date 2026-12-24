import type { GoalConfig } from "@cjhyy/code-shell-core/extension/host";
import type { RegisteredTool, BuiltinToolExposure } from "@cjhyy/code-shell-core/extension";
import { EXTERNAL_GOAL_TOOLS, type ExternalRuntimeGoals } from "./external-runtime-goals.js";
import { GOAL_WAIT_FOR_USER_PROPERTIES } from "@cjhyy/code-shell-core/browser/session";

type GoalToolName = (typeof EXTERNAL_GOAL_TOOLS)[number];

const IDENTITY = {
  goalId: { type: "string" },
  revision: { type: "integer", minimum: 1 },
} as const;

const CONTRACTS: Record<
  GoalToolName,
  { description: string; properties: Record<string, unknown>; required: string[] }
> = {
  get_goal: {
    description: "Read this CodeShell session's persisted goal and its goalId/revision.",
    properties: {},
    required: [],
  },
  complete_goal: {
    description:
      "Declare the CodeShell goal fully achieved. For a judgment-based objective, the user accepting the current result counts as achieved. Supply its current goalId and revision.",
    properties: { ...IDENTITY, summary: { type: "string" } },
    required: ["goalId", "revision"],
  },
  cancel_goal: {
    description:
      "Cancel a CodeShell goal ONLY when the user explicitly requests cancellation. Include the user's reason.",
    properties: { ...IDENTITY, confirm: { type: "boolean" }, reason: { type: "string" } },
    required: ["goalId", "revision", "confirm", "reason"],
  },
  wait_for_user: {
    description:
      "Ask the user for a decision, consent or missing information without stopping the CodeShell goal. " +
      "For a choice between known options, pass `questions` so the user picks from a banner; never write a multiple-choice question as text. " +
      "CodeShell shows the question to the user: do not repeat it in your reply text. The goal keeps running: continue with work that does not depend on the answer, and never perform an action you asked consent for before the user agrees. " +
      "Only when nothing else is left, call it again with the same open question: the goal then waits for the reply. At most one call per turn and one open question at a time; never re-ask a question the user already answered or passed over.",
    properties: { ...IDENTITY, ...GOAL_WAIT_FOR_USER_PROPERTIES },
    required: ["goalId", "revision"],
  },
  wait_for_background: {
    description:
      "Wait only when no independent work remains. CodeShell work wakes the parked goal automatically. A live runtime task can deliver its result in this turn. Terminal listings alone cannot wake the goal. In all cases, never poll or sleep.",
    properties: {
      ...IDENTITY,
      reason: { type: "string", description: "Optional: what you are waiting for." },
    },
    required: ["goalId", "revision"],
  },
};

/** The Host controller's schemas differ from native Engine acknowledgement tools. */
export const EXTERNAL_GOAL_TOOL_CATALOG: readonly {
  definition: RegisteredTool;
  exposure: BuiltinToolExposure;
}[] = EXTERNAL_GOAL_TOOLS.map((name) => ({
  definition: {
    name,
    description: CONTRACTS[name].description,
    inputSchema: {
      type: "object",
      properties: CONTRACTS[name].properties,
      required: CONTRACTS[name].required,
    },
    source: "builtin",
    permissionDefault: "allow",
    isReadOnly: name === "get_goal",
    isConcurrencySafe: false,
  },
  exposure: {
    presetTags: [],
    external: {
      kind: "self-contained",
      status: "exposed",
      requires: "goal-controller",
      reason:
        "Host-owned persisted Goal controller with goalId/revision checks. Available only " +
        "with Host tools in execution mode; native Engine acknowledgement handlers remain excluded.",
    },
  },
}));

/** Run one Goal controller tool against the live, version-checked controller. */
export function runExternalGoalTool(
  goals: ExternalRuntimeGoals,
  sessionId: string,
  name: string,
  args: Record<string, unknown>,
  backgroundRunning: () => boolean,
  pausedGoal?: GoalConfig,
  provider?: { readonly hasLiveBackgroundTask?: boolean },
): string {
  const result = (): unknown => {
    const run = goals.running(sessionId);
    if (run?.unreadUserReply && goals.isCurrent(run)) {
      const userReply = run.unreadUserReply;
      run.unreadUserReply = undefined;
      run.confirmUserReplyDelivery?.();
      if (name === "get_goal") return { ...goals.get(sessionId), userReply };
      return {
        ok: false,
        userReply,
        message:
          "The user answered your Goal question. Consider the answer before proceeding with this request.",
      };
    }
    switch (name as GoalToolName) {
      case "get_goal":
        return { ...goals.get(sessionId), userReply: goals.lastUserReply(sessionId) };
      case "wait_for_user":
        return goals.waitForUser(sessionId, args);
      case "wait_for_background":
        return goals.waitForBackground(
          sessionId,
          args,
          backgroundRunning(),
          provider?.hasLiveBackgroundTask === true,
        );
      case "complete_goal":
        return goals.settle(sessionId, "completed", args, pausedGoal);
      default:
        return goals.settle(sessionId, "cancelled", args, pausedGoal);
    }
  };
  return JSON.stringify(result());
}
