import { SettingsManager, sessionsRoot } from "@cjhyy/code-shell-core";
import type { BrowserWindow } from "electron";
import { FOCUS_QUESTION_PREFIX } from "../../shared/focus-log.js";
import { focusOrganizeFromSettings } from "../../shared/focus-settings.js";
import type { CallShellBusiness } from "../../shared/shell-business-contracts.js";
import { resolveNoRepoCwd } from "../no-repo-cwd.js";
import { dlog } from "../desktop-logger.js";
import type { ExternalRuntimeControl } from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import { createPetExternalReplyModel } from "../pet/pet-external-reply-model.js";
import {
  createReplyModels,
  replyModelChannel,
  type ReplyModelOptions,
} from "../pet/pet-notice-reply-models.js";
import { createFocusActions, type FocusLog } from "./focus-ipc.js";
import { createFocusOrganizer } from "./focus-organize.js";
import { createFocusWeekly } from "./focus-week.js";

/**
 * An answer at every text limit is about 11,000 tokens, a usual one about
 * 2,000. The rest is room for a model that thinks before it answers: thinking
 * counts against the same limit, and at 6,000 such a model returned nothing,
 * or half an object. The client lowers this to the model's own ceiling.
 */
const ORGANIZE_MAX_TOKENS = 16_000;

/**
 * For the log only, never the notice reply's words: a window tells each failure
 * by its reason (`FocusExternalFailure`), in its own language. Organizing and
 * the week report ask the same kind of question, so these say neither.
 */
const FOCUS_QUESTION_MESSAGES = {
  invalidModel: "Mimi's external model setting is not valid",
  notReady: "the external runtime is not ready",
  changed: "the external runtime changed while the question was out",
  cancelled: "the Focus question was cancelled",
  failed: "the external runtime ended the turn without an answer",
};

/**
 * Main's composition of Focus: the log and session reads live in the Host,
 * the model question is asked from here (starting an external runtime is
 * authorized in Main), and windows hear `taskInbox:focusChanged`.
 */
export function createDesktopFocus(deps: {
  callBusiness: CallShellBusiness;
  externalControl(): Pick<ExternalRuntimeControl, "epoch" | "ensure" | "send" | "stop"> | null;
  windows(): BrowserWindow[];
  /** API-model calls are charged to Mimi's own Session once it is known. */
  mimiSessionId(): string | undefined;
  /** Reports the registered projects to the Host's external-session readers, as Mimi does. */
  reportProjects(): Promise<void>;
  /** The organize lease's owner, the same for this app's data folder across restarts. */
  leaseOwner?: string;
  /** The clock a week report takes "this week" from; tests set it. */
  now?: () => number;
  /** The settings each question reads, once (`focusModels`); tests set it. */
  readSettings?: () => ReturnType<SettingsManager["get"]>;
}) {
  const cwd = resolveNoRepoCwd();
  const log: FocusLog = (call) => deps.callBusiness("focus/log", call) as never;
  const changed = () => {
    for (const window of deps.windows()) {
      if (window.isDestroyed() || window.webContents.isDestroyed()) continue;
      try {
        window.webContents.send("taskInbox:focusChanged");
      } catch {
        // A closing window cannot make a Focus update fail.
      }
    }
  };
  const external = createPetExternalReplyModel({
    service: deps.externalControl,
    cwd,
    kind: {
      preset: "focus-organize",
      traceSource: "focus-organize-external",
      sessionPrefix: FOCUS_QUESTION_PREFIX,
      messages: FOCUS_QUESTION_MESSAGES,
      // Each question leaves a hidden Session behind; the CLI's own record is not ours to remove.
      discard: (sessionId) => deps.callBusiness("sessions/deleteFiles", { sessionId }),
    },
  });
  // Organizing and week reports ask through this one function, so both always use the same
  // model, and each question reads the settings once (`focusModels`).
  const models = () =>
    focusModels(cwd, {
      readSettings:
        deps.readSettings ??
        (() => {
          const manager = new SettingsManager(cwd, "full");
          // Ordinary merged loads skip corrupt layers. Don't silently lose the
          // owner's Focus choice and ask a default provider in its place.
          manager.getRawForScope("user", undefined, { strict: true });
          return manager.get();
        }),
      maxTokens: ORGANIZE_MAX_TOKENS,
      external,
      accounting: {
        sessionsRootDir: sessionsRoot(),
        sessionId: deps.mimiSessionId,
        purpose: "aux_summary",
      },
    });
  const organizer = createFocusOrganizer({
    log,
    digests: async (request) => {
      // The Host reads no Claude Code or Codex session until it knows the projects,
      // and Mimi reports them late in its start: an organize right after launch would skip them.
      await deps
        .reportProjects()
        .catch((error) => dlog("main", "focus.digests.projects_failed", { error: String(error) }));
      const digests = await deps.callBusiness("focus/digests", request);
      // Source names only: which could not be read, and which left its oldest sessions for later.
      for (const [source, state] of Object.entries(digests.sources)) {
        if (state.error)
          dlog("main", "focus.digests.source_failed", { source, error: state.error });
        if (state.truncated) dlog("main", "focus.digests.source_truncated", { source });
      }
      if (digests.native?.truncated)
        dlog("main", "focus.digests.source_truncated", { source: "codeshell" });
      return digests;
    },
    models,
    changed,
    owner: deps.leaseOwner,
    // Counts only (focus-organize.ts): which batch, how many questions and answers, how it ended.
    trace: ({ event, ...counts }) => dlog("main", `focus.organize.${event}`, counts),
  });
  const weekly = createFocusWeekly({
    log,
    models,
    changed,
    now: deps.now,
    // Counts and how it ended (focus-week.ts), never a title or a record's text.
    trace: (counts) => dlog("main", "focus.week.finished", counts),
  });
  return { organizer, weekly, actions: createFocusActions({ log, organizer, weekly, changed }) };
}

/**
 * The models one organize question or week report asks, from one settings
 * snapshot so the channel reported is the chain that is asked. The model chosen
 * for Focus (`pet.focus.organize.modelKey`) is asked alone; without one, Mimi's.
 * A chosen model that no longer resolves is "unavailable": nothing else is
 * asked in its place, and an external one that fails is never followed by
 * an API model.
 */
export function focusModels(
  cwd: string,
  options: Omit<ReplyModelOptions, "modelKey" | "malformedModelKey" | "readSettings"> & {
    readSettings: NonNullable<ReplyModelOptions["readSettings"]>;
  },
) {
  // One read for the whole organize, a failed one included: retried, a read
  // that then succeeded would follow Mimi's model in place of the chosen one.
  let settings: ReturnType<SettingsManager["get"]>;
  try {
    settings = options.readSettings();
  } catch {
    return { channel: "settings-unreadable" as const, models: [] };
  }
  const modelKey = focusOrganizeFromSettings(settings).modelKey;
  const chain: ReplyModelOptions = {
    ...options,
    readSettings: () => settings,
    modelKey,
    malformedModelKey: modelKey === "",
  };
  const channel = replyModelChannel(cwd, chain);
  return {
    channel,
    models: createReplyModels(cwd, chain),
  };
}
