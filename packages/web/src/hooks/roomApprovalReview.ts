import { useCallback, useEffect, useRef, useState } from "react";
import type { MobileClientEvent, MobileServerEvent } from "@cjhyy/code-shell-core";
import { approvalToolName, summarizeApproval } from "../lib/riskClassify.js";
import type { PendingApproval } from "./useRemoteApp.js";

type Request = Extract<MobileServerEvent, { type: "session-v2/rooms/cli/approvalRequest" }>["req"];
type Decision = Extract<
  MobileClientEvent,
  { type: "session-v2/rooms/cli/respondApproval" }
>["decision"];
export const PATH_SCOPED = new Set([
  "Read",
  "Edit",
  "Write",
  "NotebookEdit",
  "Glob",
  "Grep",
  "ApplyPatch",
]);

export function roomApprovalCard(roomId: string, req: Request): PendingApproval {
  const details = summarizeApproval(
    req.input as Record<string, unknown> | undefined,
    undefined,
    req.toolName,
    req.description,
  );
  const ask = req.askUser;
  const mode = req.purpose === "room-permission-mode";
  return {
    roomId,
    requestId: req.requestId,
    toolName: approvalToolName({ toolName: req.displayName ?? req.toolName }),
    description: ask?.question ?? details.description,
    ...(!ask && !mode && { parameters: details.parameters, tooLong: details.tooLong }),
    summary:
      ask?.question ??
      (mode && req.modeChange
        ? `${req.modeChange.cwd} · ${req.modeChange.fromMode ?? "新打开"} → ${req.modeChange.toMode}`
        : details.summary),
    risk: mode ? "high" : details.risk,
    options: ask?.options,
    optionsOnly: false,
    ...(ask?.questions && (ask.questions.length > 1 || ask.questions.some((q) => q.multiSelect))
      ? { questions: ask.questions }
      : {}),
    pathScoped: PATH_SCOPED.has(req.toolName),
    ...(mode ? { purpose: "room-permission-mode" as const } : {}),
  };
}

interface Review {
  roomId: string;
  requestId: string;
  readId: string;
  status: "loading" | "ready" | "sending" | "unavailable";
  card?: PendingApproval;
  error?: string;
}

export function useRoomApprovalReview(sendRef: {
  current: ((event: MobileClientEvent) => boolean) | null;
}) {
  const [review, setReview] = useState<Review>();
  const active = useRef<Review | undefined>(undefined);
  const sequence = useRef(0);
  const update = useCallback((next?: Review) => {
    active.current = next;
    setReview(next);
  }, []);
  const close = useCallback(() => update(), [update]);
  const inspect = useCallback(
    (roomId: string, requestId: string) => {
      const readId = "review-" + ++sequence.current;
      update({ roomId, requestId, readId, status: "loading" });
      if (
        !sendRef.current?.({
          type: "session-v2/rooms/cli/inspectApproval",
          roomId,
          requestId,
          readId,
        })
      )
        close();
    },
    [sendRef, update, close],
  );
  const respond = useCallback(
    (roomId: string, requestId: string, decision: Decision) => {
      const r = active.current;
      if (!r || r.roomId !== roomId || r.requestId !== requestId || r.status !== "ready" || !r.card)
        return;
      update({ ...r, status: "sending", error: undefined });
      if (
        !sendRef.current?.({
          type: "session-v2/rooms/cli/respondApproval",
          roomId,
          requestId,
          decision,
        })
      ) {
        update({ ...r, error: "未能发送，请重新连接后查看审批。" });
      }
    },
    [sendRef, update],
  );
  const observe = useCallback(
    (event: MobileServerEvent) => {
      const r = active.current;
      if (!r) return;
      if (event.type === "session-v2/rooms/list/ok") {
        const room = event.rooms.find((room) => room.id === r.roomId);
        if (
          !room?.open ||
          (room.pendingApprovalIds && !room.pendingApprovalIds.includes(r.requestId))
        )
          close();
        return;
      }
      if (!("roomId" in event) || event.roomId !== r.roomId) return;
      if (
        event.type === "session-v2/rooms/closed" ||
        (event.type === "session-v2/rooms/cli/approvalResolved" && event.requestId === r.requestId)
      )
        close();
      else if (
        event.type === "session-v2/rooms/cli/inspectedApproval" &&
        r.status === "loading" &&
        event.readId === r.readId &&
        event.requestId === r.requestId
      ) {
        if (event.req?.requestId !== r.requestId || event.req.purpose === "room-permission-mode")
          update({ ...r, status: "unavailable" });
        else update({ ...r, status: "ready", card: roomApprovalCard(r.roomId, event.req) });
      } else if (
        event.type === "session-v2/rooms/error" &&
        r.status === "sending" &&
        event.approvalRequestId === r.requestId
      ) {
        update({ ...r, status: "unavailable", card: undefined, error: event.message });
      }
    },
    [update, close],
  );
  useEffect(() => {
    if (!review || (review.status !== "loading" && review.status !== "sending")) return;
    const timer = setTimeout(() => {
      if (active.current === review)
        update({
          ...review,
          status: "unavailable",
          card: undefined,
          error: "未收到电脑确认，请重新查看。",
        });
    }, 15_000);
    return () => clearTimeout(timer);
  }, [review, update]);
  return { review, inspect, respond, close, observe };
}
