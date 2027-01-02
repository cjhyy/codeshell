import { useCallback, useEffect, useRef, useState } from "react";
import type { MobileTurnQueueState } from "@cjhyy/code-shell-core";
import { QueuedInputCard } from "../chat/QueuedInputCard";
import { useT } from "../i18n/I18nProvider";
import { useToast } from "../ui/ToastProvider";
import type { RoomQueueAction } from "../../shared/workbench-rooms";

/** What waits in this room, whoever sent it. The Host keeps the only queue. */
export function useRoomQueue(roomId: string, active: boolean) {
  const [state, setState] = useState<MobileTurnQueueState>();
  const reading = useRef<object | undefined>(undefined);
  const refresh = useCallback(async () => {
    const request = (reading.current = {});
    try {
      const next = await window.codeshell.ccRoom.queue(roomId);
      if (reading.current === request) setState(next);
    } catch {
      // Keep what was last known. The next change or send reads again.
    }
  }, [roomId]);
  useEffect(() => {
    setState(undefined);
    if (!active) return;
    void refresh();
    const off = window.codeshell.ccRoom.onRoomState?.((room) => {
      if (room.id === roomId) void refresh();
    });
    return () => {
      reading.current = undefined;
      off?.();
    };
  }, [active, refresh, roomId]);
  return { state, refresh };
}

export function RoomQueue({
  roomId,
  queue: { state, refresh },
}: {
  roomId: string;
  queue: ReturnType<typeof useRoomQueue>;
}) {
  const { t } = useT();
  const toast = useToast();
  if (!state?.entries.length) return null;
  const act = async (action: RoomQueueAction) => {
    try {
      const result = await window.codeshell.ccRoom.queueAction(roomId, action);
      if (!result.ok) toast({ message: result.message, variant: "error" });
    } catch (error) {
      toast({
        message: t("panels.room.queueActionUnknown", {
          error: error instanceof Error ? error.message : String(error),
        }),
        variant: "error",
      });
    }
    await refresh();
  };
  const { entries, paused } = state;
  const reason = entries.find((entry) => entry.message)?.message;
  return (
    <div data-cc-room-queue>
      <QueuedInputCard
        items={entries.map((entry) => ({
          text: entry.text || entry.attachments.map((file) => file.name).join(", "),
          hostQueued: true,
          otherSender: !entry.ownDevice,
          paused: paused !== undefined,
          unconfirmed: entry.status === "uncertain",
          rejected: entry.status === "failed" || entry.status === "draft",
          removable: entry.status !== "dispatching",
          retryable: entry.status === "failed" || entry.status === "draft",
        }))}
        busy={false}
        onGuide={paused ? () => void act({ kind: "resume" }) : undefined}
        onRemove={(index) => void act({ kind: "cancel", entryId: entries[index]!.id })}
        onResend={(index) => void act({ kind: "retry", entryId: entries[index]!.id })}
        onZoom={() => {}}
      />
      {reason && <p className="mb-2 px-3 text-xs text-muted-foreground">{reason}</p>}
    </div>
  );
}
