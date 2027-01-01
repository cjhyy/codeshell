import { createContext } from "react";

export const BotChatContext = createContext<{
  id: string;
  label: string;
  tone?: number;
  portrait?: { roster: string[]; lead: string };
  sessionId: string | null;
} | null>(null);
