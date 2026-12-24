import type { ExternalRuntimeGoals } from "@cjhyy/code-shell-capability-coding/external-runtimes/host";

export interface GoalRecoveryOperations {
  "goals/recent": { input: { sinceMs: number }; result: string[] };
  "goals/attention": {
    input: { sessionId: string };
    result: {
      topLevel: boolean;
      external: boolean;
      attention?: import("@cjhyy/code-shell-capability-coding/external-runtimes/host").ExternalGoalAttention;
    };
  };
  "goals/read": {
    input: { sessionId: string };
    result: {
      external: boolean;
      goal: ReturnType<ExternalRuntimeGoals["get"]>;
      /** A native Goal whose process died while driving it; a user's Stop never leaves this. */
      cutOff?: true;
    };
  };
  "goals/resume": {
    input: { sessionId: string; includeContext: boolean };
    result: {
      identity: string;
      projectBound: boolean;
      modelKey: string;
      cwd: string;
      mainRoot: string;
      initialContext?: string;
    };
  };
}
