import {
  advanceWorkOrder,
  arbitrateDispatch,
  awaitsMoreReports,
  roundProgress,
  type RoundOrder,
  type TeamWake,
  type WorkOrderEvent,
  type WorkOrderPort,
  type WorkOrderReport,
  type WorkOrderRequest,
} from "./work-order.js";

/**
 * A Host's team record without a database. It rules with the same pure
 * functions as the real store, and outlives the worker of a test.
 */
export function createWorkOrderHost(team: {
  members: string[];
  steps?: string[][];
  leadOnly?: boolean;
}) {
  let round = 1;
  let version = 0;
  const all: (RoundOrder & { round: number; toolCallId?: string })[] = [];
  const events: WorkOrderEvent[] = [];
  const rows = (received: readonly WorkOrderReport[] = []) =>
    all
      .filter((order) => order.round === round)
      .map((order) => {
        const report = received.find(({ messageId }) => messageId === order.messageId);
        const next =
          report && advanceWorkOrder(order, { kind: "finished", reported: true, ...report });
        return next
          ? { ...order, status: next.status, reason: next.reason, reported: true }
          : order;
      });
  const settle = (received: readonly WorkOrderReport[]) => {
    for (const row of rows(received))
      Object.assign(all.find(({ messageId }) => messageId === row.messageId)!, row);
  };
  const decide = ({ received, ...request }: Omit<WorkOrderRequest, "epoch">) => {
    settle(received);
    const { opensRound, ...ruling } = arbitrateDispatch({ ...team, orders: rows() }, request);
    if (opensRound) round++;
    const { messageId, targetSessionId, sourceRunId, toolCallId } = request;
    const order = { messageId, targetSessionId, sourceRunId, toolCallId };
    all.push({ ...order, ...ruling, round, reported: false });
    return {
      ...ruling,
      version: ++version,
      progress: roundProgress({ ...team, orders: rows() }),
    } as Awaited<ReturnType<WorkOrderPort["decide"]>>;
  };
  const notify = (event: WorkOrderEvent) => {
    events.push(event);
    if (event.kind === "reported") settle(event.reports);
    if (!("messageId" in event)) return;
    const row = all.find(({ messageId }) => messageId === event.messageId);
    const next = row && advanceWorkOrder(row, event);
    if (!next) return;
    Object.assign(row!, { status: next.status, reason: next.reason });
    if (next.times.includes("reportedAt")) row!.reported = true;
  };
  return {
    events,
    orders: all,
    port: { decide: async (_source, request) => decide(request), notify } as WorkOrderPort,
    decide,
    notify,
    workerExited() {
      for (const row of all)
        Object.assign(
          row,
          advanceWorkOrder(row, { kind: "finished", status: "failed", reason: "worker_lost" }),
        );
    },
    wake(received: readonly WorkOrderReport[], targets: TeamWake["targets"]): TeamWake | undefined {
      const progress = roundProgress({ ...team, orders: rows(received) });
      if (!received.length || progress.blocked) return;
      const wait = awaitsMoreReports({ ...team, orders: rows() }, received);
      return { progress, targets, ...(wait && { wait }) };
    },
  };
}
