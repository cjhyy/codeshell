import {
  PET_DELEGATED_TASKS_QUERY_ACTION,
  PET_FOCUS_QUERY_ACTION,
  parsePetDelegatedTasksQuery,
  parsePetNoticeAct,
  type PetDelegatedTasksQuery,
  PET_NOTICE_ACT_ACTION,
  PET_NOTICES_QUERY_ACTION,
  PET_NOTIFICATION_SETTINGS_QUERY_ACTION,
  PET_TRIGGERS_QUERY_ACTION,
} from "../index.protocol.js";
import {
  parsePetMemoryQuery,
  PET_MEMORY_QUERY_ACTION,
  queryPetMemories,
  type PetRecallMemory,
} from "../index.js";
import type { HostActionHandler } from "./host-contracts.js";
import type { PetHostActionExecutor } from "./pet-dispatch-service.js";
import type { PetNoticeControls } from "./pet-notice-rule-list.js";
import type { PetNoticeTurnGate } from "./pet-notice-turn-gate.js";
import {
  createMimiNoticeChanges,
  type MimiNoticeChangesDeps,
  type MimiNoticeRuleControls,
} from "./pet-mimi-notice-changes.js";
import type { NoticeActionRequest } from "./pet-notice-actions.js";
import type { PetNoticeStateSource } from "./pet-notice-world.js";
import { createMimiFocusReads, type FocusLogRead } from "./pet-mimi-focus-reads.js";
import { createMimiNoticeReads, type MimiNoticeReadsDeps } from "./pet-mimi-notice-reads.js";

export { ownerTurnRefusal, type MimiNoticeRuleControls } from "./pet-mimi-notice-changes.js";
export type { MimiTurnOrigin, PetRecentProactiveNotice } from "./pet-mimi-notice-reads.js";

/**
 * Mimi's notice, task history and Focus tools, Desktop side: the owner-only
 * read loopbacks registered on the worker bridge (Mimi's Session only), the
 * two deferred change executors for the dispatcher, and her turns' recent
 * briefs. Everything is built from main's existing notice wiring and the
 * Focus log.
 */
export interface MimiNoticeToolsDeps
  extends Omit<MimiNoticeReadsDeps, "rules">, Omit<MimiNoticeChangesDeps, "controls"> {
  bridge: { setHostActionHandler(action: string, handler: HostActionHandler): () => void };
  /** Mimi's own Session: the only caller the read loopbacks answer. */
  isMimiSession(sessionId: string): boolean;
  listMemories?(): Promise<readonly PetRecallMemory[]>;
  queryTasks(input: PetDelegatedTasksQuery): Promise<unknown>;
  /** The notices the owner can act on, late-bound like the rule controls. */
  noticeActions():
    | {
        noticeState: PetNoticeStateSource;
        actOnNotice(request: NoticeActionRequest): Promise<string>;
      }
    | undefined;
  /** The Focus log on the Host's storage thread, for the Focus tool's reads. */
  focusRead: FocusLogRead;
  /**
   * The settings page's rule controls (`createPetNoticeControls`), late-bound:
   * main builds them after the dispatcher that runs these executors.
   */
  controls(): Pick<PetNoticeControls, "getState" | "updateRule"> | undefined;
}

const NOTICE_REFUSALS = {
  session: "only Mimi's Session may read notices",
  turn: "notices are readable only in the owner's turn",
};
const FOCUS_REFUSALS = {
  session: "only Mimi's Session may read Focus",
  turn: "Focus is readable only in the owner's turn",
};

export function wireMimiNoticeTools(deps: MimiNoticeToolsDeps) {
  const ruleControls = (): MimiNoticeRuleControls | undefined => {
    const controls = deps.controls();
    return controls
      ? {
          // The daily Focus organize tells no one, so it is not a trigger these
          // tools list or change; the owner switches it in the settings.
          rules: async () =>
            ((await controls.getState()).rules ?? []).filter(
              (rule) => rule.kind !== "system-focus",
            ),
          updateRule: (request) => controls.updateRule(request),
        }
      : undefined;
  };
  const rules = async () => {
    const controls = ruleControls();
    if (!controls) throw new Error("notice rules are not ready yet");
    return controls.rules();
  };
  const reads = createMimiNoticeReads({ ...deps, rules });
  const focus = createMimiFocusReads({
    read: deps.focusRead,
    now: deps.now,
    timezoneOffsetMin: deps.timezoneOffsetMin,
  });
  const changes = createMimiNoticeChanges({ ...deps, controls: ruleControls });
  /** Mimi Sessions whose running turn is the owner's (set by the dispatcher per turn). */
  const ownerTurns = new Map<string, { current(): Promise<boolean>; chat: boolean }>();
  const turnGate: PetNoticeTurnGate = {
    isOwnerConversation: (channel, target) => deps.isOwnerConversation(channel, target),
    begin: (sessionId, owner, current = async () => true, chat = false) => {
      if (owner) ownerTurns.set(sessionId, { current, chat });
      else ownerTurns.delete(sessionId);
    },
    end: (sessionId) => {
      ownerTurns.delete(sessionId);
    },
  };
  const onlyMimi =
    (
      read: (args: Record<string, unknown>) => Promise<unknown>,
      refusals = NOTICE_REFUSALS,
    ): HostActionHandler =>
    async (sessionId, args) => {
      if (!deps.isMimiSession(sessionId)) throw new Error(refusals.session);
      // Tool availability is stable across turns; the host enforces current ownership here.
      const turn = ownerTurns.get(sessionId);
      const assertOwner = async () => {
        if (!turn || !(await turn.current()) || ownerTurns.get(sessionId) !== turn)
          throw new Error(refusals.turn);
      };
      await assertOwner();
      const value = await read(args);
      await assertOwner();
      return value;
    };
  /** The turn a link was asked about in: the owner agrees in a later message, never in that one. */
  const askedIn = new Map<string, unknown>();
  const act: HostActionHandler = async (sessionId, args) => {
    if (!deps.isMimiSession(sessionId)) throw new Error("only Mimi's Session may act on notices");
    const turn = ownerTurns.get(sessionId);
    if (!turn || !(await turn.current()) || ownerTurns.get(sessionId) !== turn)
      throw new Error("notices can be acted on only in the owner's turn");
    const call = parsePetNoticeAct(args);
    if (!call) throw new Error("invalid notice action");
    const actions = deps.noticeActions();
    if (!actions) throw new Error("notice actions are not ready yet");
    const { ref, action, text, index } = call;
    if (action === "confirm" && askedIn.get(ref) === turn)
      return { result: "要等主人在下一条消息里同意，才能打开这个链接。" };
    if (action === "open") askedIn.set(ref, turn);
    const result = await actions.actOnNotice({
      code: ref,
      action,
      ...(text !== undefined ? { text } : {}),
      ...(index !== undefined ? { index } : {}),
      ...(turn.chat ? { fromOwner: true as const } : {}),
    });
    if (action === "confirm") askedIn.delete(ref);
    return { result };
  };
  const readers = new Map<string, HostActionHandler>([
    [
      PET_DELEGATED_TASKS_QUERY_ACTION,
      onlyMimi(async (args) => {
        const query = parsePetDelegatedTasksQuery(args);
        if (!query) throw new Error("Invalid delegated task query");
        return deps.queryTasks(query);
      }),
    ],
    [PET_NOTICES_QUERY_ACTION, onlyMimi(reads.noticesQuery)],
    [PET_NOTICE_ACT_ACTION, act],
    [PET_TRIGGERS_QUERY_ACTION, onlyMimi(reads.triggersQuery)],
    [PET_NOTIFICATION_SETTINGS_QUERY_ACTION, onlyMimi(reads.settingsQuery)],
    [PET_FOCUS_QUERY_ACTION, onlyMimi(focus.focusQuery, FOCUS_REFUSALS)],
  ]);
  const listMemories = deps.listMemories;
  if (listMemories) {
    readers.set(
      PET_MEMORY_QUERY_ACTION,
      onlyMimi(
        async (args) => {
          const query = parsePetMemoryQuery(args);
          if (!query) throw new Error("Invalid memory query");
          return queryPetMemories(await listMemories(), query);
        },
        {
          session: "only Mimi's Session may read memories",
          turn: "memories are readable only in the owner's turn",
        },
      ),
    );
  }
  const removers = [...readers].map(([action, handler]) =>
    deps.bridge.setHostActionHandler(action, handler),
  );
  const hostActions: Record<string, PetHostActionExecutor> = {
    noticeTriggerMutation: changes.noticeTriggerMutation,
    notificationSettingsMutation: changes.notificationSettingsMutation,
  };
  return {
    hostActions,
    recentProactive: reads.recentProactive,
    noticeState: (async (origin) =>
      (origin.kind === "im" && (await deps.noticeActions()?.noticeState(origin))) || {
        open: [],
        answered: [],
      }) satisfies PetNoticeStateSource,
    async readNotice(sessionId: string, action: string, args: Record<string, unknown>) {
      const read = readers.get(action);
      if (!read) throw new Error("Unknown Mimi notice read");
      return read(sessionId, args);
    },
    /** For the dispatcher (`noticeTurns`): whose turn is running. */
    turnGate,
    dispose() {
      ownerTurns.clear();
      for (const remove of removers) remove();
    },
  };
}
