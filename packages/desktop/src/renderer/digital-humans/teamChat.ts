import { createContext, useContext, type MutableRefObject } from "react";
import type { TeamPresentation } from "./teamPresentation";

export type TeamPanelPage = "members" | "workflow" | { sessionId: string };
export type TeamComposer = (insert: { mention: string } | { prompt: string }) => void;

export interface TeamChat extends TeamPresentation {
  page?: TeamPanelPage;
  models?: readonly { key: string; label: string }[];
  composer: MutableRefObject<TeamComposer | null>;
  insert: TeamComposer;
  show(page: TeamPanelPage): void;
  close(): void;
  select(id: string): void;
}

export const TeamChatContext = createContext<TeamChat | null>(null);
export const useTeamChat = () => useContext(TeamChatContext);
