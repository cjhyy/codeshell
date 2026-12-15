import { phoneText } from "./phone-messages";
import type { AccountWebClient } from "@codeshell/account-ui/account-api";

export type CloudMode = "chat" | "tasks";
export interface CloudDialog {
  id: string;
  title: string;
  updated: number;
  turnCount: number;
}
export interface CloudTurn {
  id: string;
  prompt: string;
  reply: string;
  sandboxUsed?: boolean;
}
type Client = Pick<AccountWebClient, "request">;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export async function listCloudDialogs(api: Client, mode: CloudMode, signal: AbortSignal) {
  const result = await api.request<{
    dialogs: CloudDialog[];
    model: string | null;
    tasksAvailable?: boolean;
  }>(mode === "chat" ? "/chat" : "/chat/tasks", "GET", undefined, signal);
  if (
    !result ||
    !Array.isArray(result.dialogs) ||
    !result.dialogs.every(
      (row) =>
        row &&
        uuid.test(row.id) &&
        typeof row.title === "string" &&
        Number.isSafeInteger(row.turnCount) &&
        Number.isSafeInteger(row.updated),
    ) ||
    (result.model !== null && typeof result.model !== "string")
  )
    throw new Error(phoneText("invalidCloudSessions"));
  return result;
}

export async function cloudTurns(
  api: Client,
  mode: CloudMode,
  id: string,
  signal: AbortSignal,
  message?: { turnId: string; after: number; text: string },
) {
  if (!uuid.test(id)) throw new Error(phoneText("invalidCloudSessionId"));
  const path = mode === "chat" ? "/chat/dialogs/" : "/chat/tasks/";
  const result = await api.request<{ turns: CloudTurn[] }>(
    path + id,
    message ? "POST" : "GET",
    message,
    signal,
  );
  if (
    !result ||
    !Array.isArray(result.turns) ||
    !result.turns.every(
      (turn) =>
        turn &&
        uuid.test(turn.id) &&
        typeof turn.prompt === "string" &&
        typeof turn.reply === "string",
    )
  )
    throw new Error(phoneText("invalidCloudHistory"));
  return result.turns;
}
