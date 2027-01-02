import React from "react";
import { decisionUnconfirmed } from "../src/session/client.js";

/**
 * Cards whose answer is on its way. One without a reply stays locked until the
 * Hub lists what still waits: answering it again could decide it twice.
 */
export function useHubDecisions() {
  const [pending, setPending] = React.useState<Record<string, boolean>>({});
  const held = React.useRef(new Map<string, "sent" | "unconfirmed">()).current;
  const [locks] = React.useState(() => {
    const end = (requestId: string) => {
      if (held.delete(requestId)) setPending(({ [requestId]: _ended, ...rest }) => rest);
    };
    return {
      begin(requestId: string): boolean {
        if (held.has(requestId)) return false;
        held.set(requestId, "sent");
        setPending((prev) => ({ ...prev, [requestId]: true }));
        return true;
      },
      end,
      /** True when the Hub has to be asked before this card may be used again. */
      failed(requestId: string, cause: unknown): boolean {
        if (!decisionUnconfirmed(cause)) end(requestId);
        else if (held.has(requestId)) held.set(requestId, "unconfirmed");
        return held.has(requestId);
      },
      get unconfirmed() {
        return [...held.values()].includes("unconfirmed");
      },
      /** The Hub listed every request that can still be answered. */
      listed() {
        for (const [requestId, state] of held) if (state === "unconfirmed") end(requestId);
      },
    };
  });
  return { pending, locks };
}
