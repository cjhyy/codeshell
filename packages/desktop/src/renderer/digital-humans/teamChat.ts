import { createContext, useContext, type MutableRefObject } from "react";
import type { TeamPresentation } from "./teamPresentation";
import type { TeamProgress } from "../messages/session/teamReceipts";

export type TeamPanelPage = "members" | "workflow" | { sessionId: string };
export type TeamComposer = (insert: { mention: string } | { prompt: string }) => void;

export interface TeamChat extends TeamPresentation {
  page?: TeamPanelPage;
  progress?: TeamProgress;
  reportProgress(value: TeamProgress | undefined): void;
  models?: readonly { key: string; label: string }[];
  composer: MutableRefObject<TeamComposer | null>;
  insert: TeamComposer;
  mention(id: string): void;
  show(page: TeamPanelPage): void;
  close(): void;
  select(id: string): void;
}

export const TeamChatContext = createContext<TeamChat | null>(null);
export const useTeamChat = () => useContext(TeamChatContext);
