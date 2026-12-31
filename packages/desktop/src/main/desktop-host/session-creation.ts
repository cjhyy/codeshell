import { randomUUID } from "node:crypto";
import { SessionManager, type SessionState } from "@cjhyy/code-shell-core";
import {
  creationMount,
  isQuickChatSessionId,
  outputCoverageIncarnation, resolveNoRepoCwd,
} from "@cjhyy/code-shell-core/internal";
import {
  unassignedSessionProject,
  type SessionSettingChoices,
} from "@cjhyy/code-shell-core/session-v2";
import type { RoomMeta } from "@cjhyy/code-shell-host/external-rooms";
import {
  SessionWriters,
  type SessionDirectoryService,
  type SessionV2Directory,
  type SessionV2Registration,
} from "@cjhyy/code-shell-host/session-v2";
import { getProjectStore } from "../project-store.js";
import {
  NativeCreationRetry,
  type NativeRetryContext,
  type NativeRetryScope,
} from "./native-creation-retry.js";

export class SessionCreationConflict extends Error {}

export type Creation = Parameters<SessionV2Directory["commitCreation"]>[0];
export type RuntimeConfirmation = Parameters<SessionV2Directory["confirmRuntime"]>[0];
type Result = ReturnType<SessionV2Directory["commitCreation"]>;
export type NativeCreation = {
  sessionId: string;
  proofId: string;
  /** Present only for a first turn created by a native team delegation. */
  teamId?: string;
  cwd: string;
  projectId: string;
  rootId: string;
  settings?: SessionSettingChoices;
  createdAt?: number;
  mount?: string;
};
export type ExternalCreation = {
  draftToken?: string;
  sessionId: string;
  proofId: string;
  createdAt: number;
  runtime: Exclude<NonNullable<SessionState["sessionV2Creation"]>["runtime"], "native">;
  occurrence?: string;
  settings?: SessionSettingChoices;
};

type Project = { projectId: string; mainRootId: string };
export function mountedProject(cwd: string): Project | undefined {
  const mount = getProjectStore().resolveExactRootSync(cwd);
  return mount && { projectId: mount.project.id, mainRootId: mount.mainRoot.id };
}

/** Private Host events only. Re-resolve the main root independently of the
 * creator and bind the command to the exact directory that won create(). */
export class SessionCreation {
  constructor(
    private readonly write: (input: Creation) => Promise<Result | null>,
    private readonly sessions = new SessionManager(),
    private readonly project = mountedProject,
    private readonly noRepo = resolveNoRepoCwd,
    readonly failed = (error: unknown) =>
      console.warn("[Desktop Host] Session registration failed", error),
  ) {}

  isConflict(error: unknown): boolean {
    return error instanceof SessionCreationConflict;
  }

  workbench(context: NativeRetryContext) {
    const retry = new NativeCreationRetry(context);
    const confirm = async (
      scope: Omit<SessionV2Registration, "createdAt">,
      proof: NativeCreation,
    ) =>
      scope.sessionId === proof.sessionId &&
      scope.projectId === proof.projectId &&
      this.native(proof, retry);
    return {
      register: (receipt: SessionV2Registration, proof: NativeCreation) =>
        confirm(receipt, { ...proof, createdAt: receipt.createdAt }),
      recover: confirm,
      retry: (scope: NativeRetryScope, check: () => void) => this.retryNative(retry, scope, check),
      failed: this.failed,
    };
  }

  private identity(state: SessionState) {
    const mounted = this.project(state.cwd);
    if (
      mounted &&
      state.project?.projectId === mounted.projectId &&
      state.project.mainRootId === mounted.mainRootId
    )
      return { projectId: mounted.projectId, rootId: mounted.mainRootId };
    if (
      !state.project &&
      state.sessionV2Creation?.origin !== "automation" &&
      creationMount(state.cwd) === creationMount(this.noRepo())
    )
      return { projectId: unassignedSessionProject, rootId: unassignedSessionProject };
    throw new SessionCreationConflict(
      "Session creation has no valid project binding: " + state.sessionId,
    );
  }

  private command(
    state: SessionState,
    source: Creation["source"],
    settings?: SessionSettingChoices,
  ) {
    const proof = state.sessionV2Creation;
    if (
      !proof ||
      proof.origin !== source.origin ||
      proof.runtime !== source.runtime ||
      proof.mount !== creationMount(state.cwd)
    )
      throw new SessionCreationConflict("Session creation proof mismatch");
    return {
      ...this.identity(state),
      sessionId: state.sessionId,
      cwd: state.cwd,
      createdAt: state.startedAt,
      proofId: proof.id,
      incarnation: proof.coverage,
      source,
      settings,
    } satisfies Creation;
  }

  private async commit(...args: Parameters<SessionCreation["command"]>) {
    return this.submit(this.command(...args));
  }

  private async submit(input: Creation, pending?: { clear(): void }, check?: () => void) {
    // A lost reply can follow COMMIT. Only repeat the same idempotent storage
    // command. Never repeat a provider launch or accepted input.
    for (let attempt = 0; attempt < 3; attempt++) {
      check?.();
      let result: Result | null;
      try {
        result = await this.write(input);
      } catch (error) {
        if (attempt === 2) throw error;
        continue;
      }
      if (!result) continue;
      pending?.clear();
      if (result === "conflict")
        throw new SessionCreationConflict("Session creation identity conflict: " + input.sessionId);
      return result;
    }
    throw Error("Session creation commit is unconfirmed: " + input.sessionId);
  }

  private matchesNative(state: SessionState, sessionId: string) {
    const proof = state.sessionV2Creation;
    return (
      state.sessionId === sessionId &&
      state.kind === "work" &&
      state.parentSessionId === null &&
      // A Quick Chat is the one ephemeral Session registered (hidden).
      (!state.ephemeral || isQuickChatSessionId(sessionId)) &&
      !state.outputRecoveryIncomplete &&
      state.archivedAt === undefined &&
      state.sessionV2CreatedAt === state.startedAt &&
      proof?.origin === "desktop" &&
      proof.runtime === "native" &&
      proof.coverage ===
        outputCoverageIncarnation(
          this.sessions.getStorageDir(),
          sessionId,
          state.startedAt,
          state.outputJournalBinding ?? null,
        )
    );
  }

  async native(event: NativeCreation, retry?: NativeCreationRetry) {
    const state = this.sessions.readSessionState(event.sessionId);
    if (
      !state ||
      state.sessionV2Creation?.id !== event.proofId ||
      (event.teamId !== undefined &&
        (event.teamId !== state.sessionMessageTeamId || !state.project || state.ephemeral)) ||
      !this.matchesNative(state, event.sessionId) ||
      (event.mount !== undefined && state.sessionV2Creation.mount !== event.mount) ||
      (event.createdAt !== undefined && event.createdAt !== state.startedAt)
    )
      return false;
    const input = this.command(state, { origin: "desktop", runtime: "native" }, event.settings);
    if (
      input.projectId !== event.projectId ||
      input.rootId !== event.rootId ||
      creationMount(event.cwd) !== creationMount(state.cwd)
    )
      return false;
    let pending: ReturnType<NativeCreationRetry["save"]> | undefined;
    if (retry) {
      try {
        const hostId = await retry.context.hostId();
        pending = retry.save({ hostId, input, mount: state.sessionV2Creation.mount });
      } catch (error) {
        // Failure of the retry store must not suppress the original commit.
        this.failed(error);
      }
    }
    await this.submit(input, pending);
    return true;
  }

  /** Only after a new workbench Run has passed Main and Host admission.
   * The receipt expires with its Host, Session incarnation or directory row. */
  private async retryNative(
    retry: NativeCreationRetry,
    scope: NativeRetryScope,
    check: () => void,
  ) {
    const pending = retry.read(scope.sessionId);
    if (!pending) return false;
    const { input, mount } = pending;
    if (scope.registered || pending.hostId !== (await retry.context.hostId())) {
      pending.clear();
      return false;
    }
    if (
      scope.projectId !== input.projectId ||
      (!scope.trusted && scope.projectId !== unassignedSessionProject)
    )
      throw new SessionCreationConflict("Session creation authority unavailable");
    const authority = await retry.context.authorize({
      sessionId: scope.sessionId,
      projectId: scope.projectId,
    });
    await scope.revalidate();
    const current = () => {
      check();
      authority.assertCurrent();
      if (
        (authority.rootId ?? unassignedSessionProject) !== input.rootId ||
        creationMount(authority.mainRoot) !== mount
      )
        throw new SessionCreationConflict("Session creation root changed");
    };
    current();
    const state = this.sessions.readSessionState(scope.sessionId);
    if (
      !state ||
      !this.matchesNative(state, scope.sessionId) ||
      state.sessionV2Creation?.id !== input.proofId ||
      state.startedAt !== input.createdAt ||
      state.sessionV2Creation.coverage !== input.incarnation ||
      state.sessionV2Creation.mount !== mount
    ) {
      pending.clear();
      return false;
    }
    const identity = this.identity(state);
    if (identity.projectId !== input.projectId || identity.rootId !== input.rootId)
      throw new SessionCreationConflict("Session creation project changed");
    await this.submit(input, pending, current);
    return true;
  }

  /**
   * Commit the hidden creation proof after the Host snapshot writer exits.
   */
  async quickChatFork(sessionId: string) {
    const state = this.sessions.readSessionState(sessionId);
    if (
      !state ||
      !isQuickChatSessionId(sessionId) ||
      state.ephemeral !== true ||
      !this.matchesNative(state, sessionId)
    )
      throw new SessionCreationConflict("Quick Chat fork has no creation proof: " + sessionId);
    return this.commit(state, { origin: "desktop", runtime: "native" });
  }

  writers(
    directory: SessionDirectoryService,
    hostId: () => Promise<string>,
    invalidate: (id: string) => void,
  ) {
    return new SessionWriters((id, project) => {
      invalidate(id);
      void hostId()
        .then(host => directory.announce(host, project, id, false))
        .catch(this.failed);
    }, this.writerFork.bind(this));
  }

  async writerFork(
    source: import("@cjhyy/code-shell-core/session-v2").SessionDirectoryEntry,
    bind: (child: string) => void,
    check: () => void,
  ) {
    const sessionId = "s-" + randomUUID();
    const proofId = randomUUID();
    const { runtime } = source.source;
    check();
    if (runtime === "native" || runtime === "other")
      throw new SessionCreationConflict("Branch runtime changed");
    const { bundle: { state } } = this.sessions.fork(source.sessionId, {
      targetSessionId: sessionId,
      externalForkProof: {
        id: proofId,
        runtime,
        title: ("↳ " + source.title).slice(0, 512),
      },
    });
    check();
    const command = this.command(state, { origin: "desktop", runtime });
    if (command.projectId !== source.projectId || state.forkedFrom?.sessionId !== source.sessionId)
      throw new SessionCreationConflict("Branch source changed");
    bind(sessionId);
    await this.submit({
      ...command,
      fork: {
        mode: "full", sessionId: source.sessionId, createdAt: source.createdAt,
        settings: source.settings, effective: source.effective,
      },
    }, undefined, check);
    this.sessions.confirmSessionCreation(sessionId, proofId);
    return sessionId;
  }

  async contextFork(
    sessionId: string,
    source: {
      sessionId: string;
      projectId: string;
      createdAt: number;
      settings: SessionSettingChoices;
      effective: SessionSettingChoices;
    },
    mode: "summary" | "selection",
  ) {
    const state = this.sessions.readSessionState(sessionId);
    if (
      !state ||
      state.ephemeral ||
      !this.matchesNative(state, sessionId) ||
      state.forkedFrom?.sessionId !== source.sessionId ||
      state.forkedFrom.mode !== mode ||
      this.identity(state).projectId !== source.projectId
    )
      throw new SessionCreationConflict(
        "Context fork has no matching creation proof: " + sessionId,
      );
    return this.submit({
      ...this.command(state, { origin: "desktop", runtime: "native" }),
      fork: {
        mode, sessionId: source.sessionId, createdAt: source.createdAt,
        settings: source.settings, effective: source.effective,
      },
    });
  }

  async automation(
    sessionId: string,
    proofId: string,
    createdAt: number,
    cwd: string,
    settings?: SessionSettingChoices,
  ) {
    const state = this.sessions.readSessionState(sessionId);
    if (
      !state ||
      state.sessionV2Creation?.id !== proofId ||
      state.startedAt !== createdAt ||
      creationMount(cwd) !== creationMount(state.cwd)
    )
      throw Error("Automation first binding does not match its Session");
    await this.commit(state, { origin: "automation", runtime: "native" }, settings);
  }

  async external(event: ExternalCreation) {
    const state = this.sessions.readSessionState(event.sessionId);
    if (
      !state ||
      state.sessionV2Creation?.id !== event.proofId ||
      state.sessionV2Creation.occurrence !== event.occurrence ||
      state.startedAt !== event.createdAt ||
      state.provider !== event.runtime
    )
      throw new SessionCreationConflict("External Session creation identity changed");
    const command = this.command(state, {
      origin: event.occurrence === undefined ? "desktop" : "automation",
      runtime: event.runtime,
    }, event.settings);
    const result = await this.submit({
      ...command,
      ...(event.draftToken && { draftToken: event.draftToken }),
    });
    this.sessions.confirmSessionCreation(event.sessionId, event.proofId);
    return result;
  }

  room(room: Readonly<RoomMeta>) {
    const project = this.project(room.cwd);
    // Do not expose an unmounted CLI cwd to generic Session operations.
    const { state } = this.sessions.create(
      project ? room.cwd : this.noRepo(),
      room.modelKey ?? room.kind,
      room.kind,
      "room-" + room.id,
      null,
      "cli-room",
      "work",
      false,
      undefined,
      {
        project,
        proof: { id: randomUUID(), origin: "cli-room", runtime: room.kind },
      },
    );
    return this.commit(state, { origin: "cli-room", runtime: room.kind });
  }
}
