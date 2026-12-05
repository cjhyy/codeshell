import { useEffect, useRef, useState } from "react";
import type { IndependentReviewRecord, ReviewAiPromptRequest } from "../../shared/review.js";

type State =
  | { phase: "running" }
  | { phase: "done"; result: IndependentReviewRecord }
  | { phase: "error"; error: string };

export function useIndependentReview(sessionId: string | null, context: object) {
  const current = useRef(context);
  current.current = context;
  const pending = useRef<{ sessionId: string; context: object; requestId: string } | undefined>(
    undefined,
  );
  const [status, setStatus] = useState<{ context: object; state: State }>();

  const stop = (target: object, discard: boolean) => {
    const active = pending.current;
    if (active?.context !== target) return;
    if (discard) pending.current = undefined;
    void window.codeshell
      .cancelIndependentReview(active.sessionId, active.requestId)
      .catch(() => {});
  };
  useEffect(() => () => stop(context, true), [context]);

  return {
    restore: (result: IndependentReviewRecord) =>
      setStatus({ context, state: { phase: "done", result } }),
    state: status?.context === context ? status.state : undefined,
    cancel: () => stop(context, false),
    run: async (request: ReviewAiPromptRequest, resumeId?: string) => {
      if (!sessionId || pending.current) return;
      const owner = { context, sessionId, requestId: crypto.randomUUID() };
      pending.current = owner;
      setStatus({ context, state: { phase: "running" } });
      try {
        const result = await window.codeshell.runIndependentReview(
          sessionId,
          request,
          owner.requestId,
          resumeId,
        );
        if (pending.current === owner && current.current === context)
          setStatus({ context, state: { phase: "done", result } });
      } catch (error) {
        if (pending.current === owner && current.current === context) {
          setStatus({
            context,
            state: {
              phase: "error",
              error: error instanceof Error ? error.message : String(error),
            },
          });
        }
      } finally {
        if (pending.current === owner) pending.current = undefined;
      }
    },
  };
}
