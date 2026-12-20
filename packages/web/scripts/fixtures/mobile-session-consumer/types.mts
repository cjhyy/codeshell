// Strict consumer of the published phone entry. Only public packages are installed.
import {
  MOBILE_SESSION_INFLIGHT,
  MobileSessionLink,
  MobileSessionTransportError,
  type MobileSessionDelivery,
  type MobileSessionPhase,
  type MobileSessionSnapshot,
  type SessionView,
} from "@cjhyy/code-shell-web/mobile-session";

const link = new MobileSessionLink({ historyTurns: 31 });
const snapshot: MobileSessionSnapshot = link.getSnapshot();
const phase: MobileSessionPhase = snapshot.phase;
const limit: number = MOBILE_SESSION_INFLIGHT;
const delivery: MobileSessionDelivery = new MobileSessionTransportError("x", "unknown").delivery;
export async function turns(): Promise<number> {
  const view: SessionView = await link.select("s");
  await view.expand(view.state.turns[0]?.turnId ?? "t");
  return view.state.visibleItems.length;
}
// @ts-expect-error The private shared client is not installed for consumers.
export const hidden = import("@cjhyy/code-shell-session-client");
export const values = [phase, limit, delivery, link.client.current?.state.phase];
