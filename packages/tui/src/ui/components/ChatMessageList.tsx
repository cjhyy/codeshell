import React, { forwardRef, useMemo, useSyncExternalStore } from "react";
import { chatStore, type ChatEntry } from "../store.js";
import {
  VirtualMessageList,
  type VirtualMessageListHandle,
  type VirtualMessageListProps,
} from "./VirtualMessageList.js";

export function isSelectableChatEntry(entry: ChatEntry): boolean {
  return entry.type === "user" || entry.type === "assistant_text" || entry.type === "tool_result";
}

type ChatMessageListProps = Omit<
  VirtualMessageListProps,
  "entries" | "streamingEntryId" | "selectedEntryId"
> & {
  agentEntries?: ChatEntry[];
  cursorIndex: number | null;
};

export const ChatMessageList = forwardRef<VirtualMessageListHandle, ChatMessageListProps>(
  function ChatMessageList({ agentEntries, cursorIndex, expanded, ...props }, ref) {
    const chat = useSyncExternalStore(chatStore.subscribe, chatStore.getEntries);
    const selected = useMemo(
      () =>
        expanded && cursorIndex !== null
          ? chat.filter(isSelectableChatEntry)[cursorIndex]?.id
          : null,
      [chat, expanded, cursorIndex],
    );
    const streaming = useMemo(() => {
      for (let i = chat.length - 1; i >= 0; i--) {
        const entry = chat[i]!;
        if (entry.type === "assistant_text" && entry.streaming) return entry.id;
      }
      return null;
    }, [chat]);
    return (
      <VirtualMessageList
        {...props}
        ref={ref}
        entries={agentEntries ?? chat}
        streamingEntryId={streaming}
        selectedEntryId={selected}
        expanded={expanded}
      />
    );
  },
);
