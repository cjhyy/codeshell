import type { SessionItemEvent } from "../../../packages/core/src/session/item-fold/index.js";
import { adapt, type recordings, scenario, sequence, supplement } from "./scenario-source.js";

const registration = "§13.12 fixture binding, not present in the recording";
type Launch = Extract<SessionItemEvent, { type: "background_work_started" }>;
function launch(toolCallId: string, workId: string, fields: Partial<Launch> = {}) {
  return supplement(registration, {
    type: "background_work_started",
    workKind: "cc",
    toolCallId,
    workId,
    runId: "id2",
    description: "Task",
    background: true,
    ...(fields.workKind === "shell" ? {} : { cli: "codex" }),
    ...fields,
  });
}

export function workScenarios({ clip, one }: ReturnType<typeof recordings>) {
  const late = sequence(
    "drive-next-turn",
    clip("cc-origin-later", 1, 9),
    launch("id7", "id10", { originClientMessageId: "id3" }),
    clip("cc-origin-later", 10, 13),
    {
      ...one("cc-origin-later", 20),
      note: "Deliver the recorded receipt during the second run, before its first delta",
    },
    clip("cc-origin-later", 14, 19),
  );
  const tree = sequence(
    "drive-worktree",
    adapt(one("drive-worktree", 1), "§13.2 identify the earlier task that woke this run", {
      backgroundWorkIds: ["prior-work"],
      startedAt: 10,
    }),
    clip("drive-worktree", 2, 6),
    one("drive-worktree", 18),
    launch("id7", "id17", {
      isolation: "worktree",
      worktree: { path: "sample/tree", branch: "example-branch" },
    }),
    one("drive-worktree", 19),
    supplement("§13.12 worker reports its linked session after launch", {
      type: "background_work_updated",
      workId: "id17",
      externalSessionId: "id18",
    }),
    one("drive-worktree", 20),
    adapt(one("drive-worktree", 21), "§13.2 deterministic run timing and empty per-run counters", {
      startedAt: 10,
      completedAt: 35,
      durationMs: 25,
      usage: { totalTokens: 0 },
    }),
    adapt(
      one("cc-after-turn", 29),
      "§13.12 attach disposition to the bound receipt of a wake run without a user",
      {
        originClientMessageId: undefined,
        worktree: { disposition: "discarded" },
      },
    ),
  );
  const foreground = sequence(
    "drive-foreground",
    clip("drive-foreground", 1, 3),
    one("drive-foreground", 50),
    launch("id23", "id10", {
      cli: "claude",
      background: false,
      isolation: "none",
      originClientMessageId: "id3",
    }),
    {
      ...one("cc-origin-later", 20),
      note: "Use the bound completion before the foreground tool returns",
    },
    one("drive-foreground", 55),
    one("drive-foreground", 60),
  );
  const cancel = sequence(
    "drive-cancel",
    clip("drive-background", 1, 9),
    launch("id7", "id14", { originClientMessageId: "id3" }),
    one("drive-background", 10),
    one("drive-cancel-call", 30),
    adapt(
      one("cc-cancelled", 31),
      "This cancellation belongs to the explicitly registered launch",
      {
        originClientMessageId: "id3",
      },
    ),
    one("drive-cancel-call", 32),
    one("drive-cancel-call", 41),
  );
  const restart = sequence(
    "drive-restart",
    clip("drive-background", 1, 9),
    launch("id7", "lost-work", { originClientMessageId: "id3" }),
    clip("drive-background", 10, 11),
    supplement(
      "§13.12 synthetic Host convergence after restart, no surviving worker or history entry",
      {
        type: "background_agent_completed",
        agentId: "lost-work",
        workKind: "cc",
        description: "Task",
        status: "failed",
        enqueuedAt: 1,
        error: "Interrupted by Host restart",
      },
    ),
  );
  const shell = sequence(
    "shell-exit",
    one("shell-launch", 1),
    clip("shell-launch", 6, 8),
    launch("id6", "shell-job", { workKind: "shell" }),
    {
      ...one("retry", 13),
      note: "Use a successful Bash launch result instead of the failed launch in shell-launch:9",
    },
    clip("shell-launch", 10, 15),
    adapt(
      one("shell-receipt", 7),
      "§13.12 link the separate shell receipt and supply its missing nonzero exit code",
      {
        agentId: "shell-job",
        exitCode: 7,
      },
    ),
  );
  return {
    "drive-next-turn": scenario(late, 14, "Deliver completion during the following parent run"),
    "drive-worktree": scenario(
      tree,
      tree.frames.length - 1,
      "Finish after the parent and discard the isolated tree",
    ),
    "drive-foreground": scenario(foreground, 5, "Complete synchronously before the tool returns"),
    "drive-cancel": scenario(
      cancel,
      12,
      "Deliver the recorded cancellation after DriveAgentJobs.cancel",
    ),
    "drive-restart": scenario(
      restart,
      12,
      "Reopen SQLite without a live worker and publish one interruption",
    ),
    "shell-exit": scenario(shell, 12, "Deliver shell exit after the turn is closed"),
  };
}
