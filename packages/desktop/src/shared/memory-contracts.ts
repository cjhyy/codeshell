import type { RendererMemoryEntry, SaveMemoryInput, MemoryLevel } from "../preload/types";
import type {
  ProfileMemoryPromotionReview,
  ProfileMemoryPromotionResult,
  PreviewProfileMemoryPromotionInput,
  CommitProfileMemoryPromotionInput,
} from "./profile-memory-promotion.js";
export type MemorySelection = {
  level: MemoryLevel;
  scope: "user" | "dream" | "pending";
  cwd?: string;
  profileName?: string;
};
export interface MemoryReads {
  "memory/list": { params: MemorySelection; result: RendererMemoryEntry[] };
  "memory/read": {
    params: MemorySelection & { name: string };
    result: (RendererMemoryEntry & { content: string }) | null;
  };
  "memory/pending": {
    params: Record<string, never>;
    result: (RendererMemoryEntry & { content: string })[];
  };
}
export interface MemoryOperations {
  "memory/save": { input: SaveMemoryInput; result: string };
  "memory/delete": { input: MemorySelection & { name: string }; result: boolean };
  "memory/approve": { input: { name: string }; result: string | null };
  "memory/demote": { input: { name: string }; result: string | null };
  "memory/reject": { input: { name: string }; result: boolean };
  "memory/promote": { input: { cwd: string; name: string }; result: string | null };
  "memory/previewProfilePromotion": {
    input: { owner: number | string; value: PreviewProfileMemoryPromotionInput };
    result: ProfileMemoryPromotionReview;
  };
  "memory/commitProfilePromotion": {
    input: { owner: number | string; value: CommitProfileMemoryPromotionInput };
    result: ProfileMemoryPromotionResult;
  };
  "memory/discardProfilePromotion": { input: { owner: number | string }; result: void };
  "memory/dream": {
    input: { level: "user" | "project"; cwd?: string };
    result: { ran: boolean; summary: string };
  };
}
export type PrivateMemoryReads = {
  [K in keyof MemoryReads]: { input: MemoryReads[K]["params"]; result: MemoryReads[K]["result"] };
};

/** Fields accepted from a workbench document. Storage validates the domain payload before committing. */
export const workbenchMemoryFields = {
  "memory/save": [
    "level",
    "scope",
    "name",
    "description",
    "type",
    "content",
    "cwd",
    "profileName",
    "pinned",
    "id",
    "origin",
  ],
  "memory/delete": ["level", "scope", "name", "cwd", "profileName"],
  "memory/approve": ["name"],
  "memory/demote": ["name"],
  "memory/reject": ["name"],
  "memory/promote": ["cwd", "name"],
  "memory/dream": ["level", "cwd"],
} as const satisfies Partial<{
  [K in keyof MemoryOperations]: readonly (keyof MemoryOperations[K]["input"])[];
}>;
export type WorkbenchMemoryMethod = keyof typeof workbenchMemoryFields;
export function isWorkbenchMemoryMethod(method: string): method is WorkbenchMemoryMethod {
  return Object.hasOwn(workbenchMemoryFields, method);
}
