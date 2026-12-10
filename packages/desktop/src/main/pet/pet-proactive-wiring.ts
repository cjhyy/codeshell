import type { PetLongTask } from "@cjhyy/code-shell-pet";
import type { FocusOrganizeResult } from "../../shared/focus-log.js";
import type { FocusOrganizeRead } from "../../shared/focus-settings.js";
import {
  createReplyModels,
  type ExternalReplyModel,
  type ReplyModelOptions,
} from "./pet-notice-reply-models.js";
import type { PetNoticeWiring } from "./pet-notice-wiring-types.js";
import { createPetProactive, type PetProactive } from "./pet-proactive.js";
import type { MimiProactiveAccess } from "../../shared/mimi-proactive-state.js";
import type { DesktopPetProjectionSnapshot } from "./pet-state-aggregator.js";
import { createPetSummaryStore } from "./pet-summary-store.js";
import type {
  MimiRecentExternalSession,
  MimiRecentRange,
} from "../../shared/mimi-recent-sessions.js";

/** A brief's write-up is longer than a reply reading. */
const BRIEF_MAX_TOKENS = 2_000;

/**
 * Main's composition of Mimi's briefs, heartbeat and daily Focus organize over
 * the notice wiring: its rule table, ledger, settings and router; state in
 * `<userData>/pet/proactive.json`; each question snapshots Mimi's effective
 * provider (the Focus organize asks its own, through Focus's organizer).
 */
export function wirePetProactive(input: {
  notices: Pick<
    PetNoticeWiring,
    | "ruleStore"
    | "ledger"
    | "settings"
    | "onSettingsChange"
    | "submitNotice"
    | "wasSessionViewedSince"
  >;
  state: MimiProactiveAccess;
  /** `pet.focus.organize` with defaults. */
  focusOrganize(): FocusOrganizeRead;
  /** Focus's organizer: the same run as the 「整理」 button. */
  organizeFocus?(trigger: "schedule"): Promise<FocusOrganizeResult>;
  /** Settings cwd for the models. */
  cwd: string;
  externalReplyModel?: ExternalReplyModel;
  accounting?: ReplyModelOptions["accounting"];
  tasks(): readonly PetLongTask[] | Promise<readonly PetLongTask[]>;
  projection(): Pick<DesktopPetProjectionSnapshot, "sessions" | "pending">;
  /** `<userData>/pet/summaries.json`, the workbench's closure lines; read only, never written here. */
  summariesFile?: string;
  /** The workbench's Claude Code / Codex list (`mimi/recentSessions`). */
  recentExternal?(
    sinceDays: MimiRecentRange,
  ): Promise<{ sessions: readonly MimiRecentExternalSession[] }>;
  /** Record a sent brief in Mimi's chat (display-only). */
  showInChat?(input: { key: string; text: string }): Promise<void>;
  log(event: string, data: Record<string, unknown>): void;
}): PetProactive {
  const { notices } = input;
  return createPetProactive({
    rules: notices.ruleStore,
    state: input.state,
    ledger: notices.ledger,
    tasks: input.tasks,
    sessions: () => input.projection().sessions,
    pending: () => input.projection().pending,
    ...(input.summariesFile
      ? {
          closureSummaries: async () => {
            // A fresh read each brief: the host process owns and writes this file.
            const store = createPetSummaryStore(input.summariesFile!);
            await store.load();
            return (sessionId: string) => store.get(sessionId)?.text || undefined;
          },
        }
      : {}),
    ...(input.recentExternal
      ? {
          externalSessions: async (sinceDays: MimiRecentRange) =>
            (await input.recentExternal!(sinceDays)).sessions,
        }
      : {}),
    ...(input.showInChat ? { showInChat: input.showInChat } : {}),
    wasSessionViewedSince: notices.wasSessionViewedSince,
    settings: notices.settings,
    focusOrganize: input.focusOrganize,
    ...(input.organizeFocus ? { organizeFocus: input.organizeFocus } : {}),
    onSettingsChange: notices.onSettingsChange,
    submit: notices.submitNotice,
    models: () =>
      createReplyModels(input.cwd, {
        maxTokens: BRIEF_MAX_TOKENS,
        external: input.externalReplyModel,
        ...(input.accounting ? { accounting: input.accounting } : {}),
      }),
    log: input.log,
  });
}
