import type { DecisionState } from "../session/client.js";
import { translate } from "../i18n/translate.js";
import { notifyLocal } from "./useRemoteNotice.js";

/**
 * A card kept through a disconnect is gone because its request has ended. Say
 * how, and where, when the Host recorded it. Nothing is answered again here.
 */
export function noticeMissedDecision(
  notify: Parameters<typeof notifyLocal>[0],
  read: Promise<DecisionState>,
  current: () => boolean,
): void {
  void read.then(
    (result) => {
      if (result.state !== "resolved" || !result.decision || !current()) return;
      const { decision, decidedBy } = result;
      notifyLocal(notify, "mobile.notice.decisionMissed", (language) => ({
        result: [
          translate(language, `mobile.decision.${decision}`),
          ...(decidedBy?.kind === "user"
            ? [translate(language, `mobile.decision.${decidedBy.surface}`)]
            : []),
        ].join(" · "),
      }));
    },
    // The history still shows the ending; a failed read needs no warning.
    () => {},
  );
}

/** The address a Host may send with a request, or nothing from an older one. */
export function requestItem(value: unknown): { turnId: string; itemId: string } | undefined {
  const { turnId, itemId } = (value ?? {}) as Record<string, unknown>;
  return typeof turnId === "string" && typeof itemId === "string" ? { turnId, itemId } : undefined;
}
