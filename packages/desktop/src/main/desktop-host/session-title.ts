import {
  SessionManager,
  SettingsManager,
  SettingsSchema,
  UsageLedger,
  createLLMClient,
  resolveLLMConfigForTag,
  type SessionState,
} from "@cjhyy/code-shell-core";
import {
  buildSessionTitle,
  creationMount,
  outputCoverageIncarnation,
} from "@cjhyy/code-shell-core/internal";
import type { SessionV2Directory } from "@cjhyy/code-shell-host/session-v2";
import type { RoomMeta } from "@cjhyy/code-shell-host/external-rooms";
import { withDesktopSessionModelTrace, usageOwnerFor } from "../auxiliary-model-tracing.js";
import { getPersistedTrustSync } from "../trust-store.js";
import { resolveNoRepoCwd } from "../no-repo-cwd.js";
import { mountedProject } from "./session-creation.js";

type TitleCommand = Parameters<SessionV2Directory["generatedTitle"]>[0];
export interface FirstCompletion {
  sessionId: string;
  runId: string;
  displayText: string;
  answer: string;
  signal?: AbortSignal;
  assertCurrent(): void;
  publish?(title: string): void;
}

function authorize(state: SessionState) {
  if (!state.project) {
    if (creationMount(state.cwd) !== creationMount(resolveNoRepoCwd()))
      throw Error("Unavailable Session root");
    return;
  }
  const root = mountedProject(state.cwd);
  if (
    root?.projectId !== state.project.projectId ||
    root.mainRootId !== state.project.mainRootId ||
    getPersistedTrustSync(state.cwd) !== "trusted"
  )
    throw Error("Title workspace authorization changed");
}

async function auxiliary(state: SessionState) {
  const manager = new SettingsManager(state.cwd, "full");
  const settings = state.project
    ? manager.get()
    : SettingsSchema.parse(manager.getForScope("user"));
  const key = settings.defaults?.auxText;
  if (!key) return;
  // A missing auxiliary account must not send CLI content to a different one.
  const config = resolveLLMConfigForTag(
    {
      ...settings,
      modelConnections: settings.modelConnections?.filter(({ id }) => id === key),
    },
    "text",
    key,
  );
  if (config) return createLLMClient(config);
}

export class SessionTitles {
  constructor(
    private readonly write: (command: TitleCommand) => Promise<boolean | null>,
    private readonly sessions = new SessionManager(),
    private readonly client = auxiliary,
    private readonly check = authorize,
  ) {}

  /** Count accepted controlled inputs even when their terminal never arrives.
   * No synthetic run or output is created for rooms. */
  roomAccepted(room: Readonly<RoomMeta>, displayText: string, runId: string, current: () => void) {
    const sessionId = "room-" + room.id;
    const state = this.sessions.readSessionState(sessionId);
    if (
      state?.sessionV2Creation?.origin !== "cli-room" ||
      state.runId ||
      state.sessionV2Creation.runtime !== room.kind
    )
      return;
    const count = (state.turnCount ?? 0) + 1;
    this.sessions.updateSessionState(sessionId, { turnCount: count });
    if (count !== 1) return;
    return (answer: string) => {
      void this.generate({ sessionId, runId, displayText, answer, assertCurrent: current }, true);
    };
  }

  async generate(input: FirstCompletion, room = false) {
    const { sessionId, runId, displayText, answer, signal } = input;
    if (!displayText.trim() || !answer.trim() || signal?.aborted) return "skipped";
    try {
      const root = this.sessions.getStorageDir();
      const initial = this.sessions.readSessionState(sessionId);
      if (
        !initial ||
        initial.title ||
        initial.kind !== "work" ||
        initial.ephemeral ||
        initial.parentSessionId !== null
      )
        return "skipped";
      const { cwd, startedAt } = initial;
      const mount = creationMount(cwd);
      if (initial.sessionV2Creation && initial.sessionV2Creation.mount !== mount) return "skipped";
      const incarnation = outputCoverageIncarnation(root, sessionId, startedAt);
      const target = { sessionId, incarnation, runId, cwd, mount, room };
      const current = () => {
        signal?.throwIfAborted();
        input.assertCurrent();
        const state = this.sessions.readSessionState(sessionId);
        if (
          !state ||
          state.title ||
          state.startedAt !== startedAt ||
          state.archivedAt !== undefined ||
          state.outputRecoveryIncomplete ||
          creationMount(state.cwd) !== mount ||
          outputCoverageIncarnation(root, sessionId, startedAt) !== incarnation ||
          (room ? state.turnCount !== 1 : state.runId !== runId)
        )
          throw Error("Stale first completion");
        this.check(state);
        return state;
      };
      current();
      if (!(await this.write(target))) return "skipped";
      const client = await this.client(current());
      if (!client) return "failed";
      if (room && !current().costState) {
        const ledger = new UsageLedger({ sessionsRoot: root });
        this.sessions.initializeUsageReference(
          sessionId,
          ledger.sessionReference(sessionId, root),
          current,
        );
      }
      const owner = usageOwnerFor(root, sessionId, current(), "title");
      if (!owner) return "failed";
      const title = await withDesktopSessionModelTrace(root, sessionId, "title", () =>
        buildSessionTitle(
          client,
          displayText,
          answer,
          (usage) => {
            const state = this.sessions.readSessionState(sessionId);
            if (
              state?.costState?.accountingSessionId === owner.accountingSessionId &&
              outputCoverageIncarnation(root, sessionId, startedAt) === incarnation
            )
              this.sessions.recordAuxiliaryUsage(sessionId, usage);
          },
          signal,
        ),
      );
      if (!title) return "failed";
      current();
      if (!(await this.write({ ...target, title }))) return "skipped";
      input.assertCurrent();
      input.publish?.(title);
      return "saved";
    } catch {
      // The original turn and its receipt are final even if the optional job fails.
      return "failed";
    }
  }
}
