import { randomUUID } from "node:crypto";
import { SessionManager, type SessionState } from "@cjhyy/code-shell-core";
import { creationMount } from "@cjhyy/code-shell-core/internal";
import {
  unassignedSessionProject,
  type SessionSettingChoices,
} from "@cjhyy/code-shell-core/session-v2";
import type { RoomMeta } from "@cjhyy/code-shell-host/external-rooms";
import type { SessionV2Directory } from "@cjhyy/code-shell-host/session-v2";
import { resolveNoRepoCwd } from "../no-repo-cwd.js";
import { getProjectStore } from "../project-store.js";

export class SessionCreationConflict extends Error {}

export type Creation = Parameters<SessionV2Directory["commitCreation"]>[0];
export type RuntimeConfirmation = Parameters<SessionV2Directory["confirmRuntime"]>[0];
type Result = ReturnType<SessionV2Directory["commitCreation"]>;
export type NativeCreation = {
  sessionId: string;
  proofId: string;
  cwd: string;
  projectId: string;
  rootId: string;
  settings?: SessionSettingChoices;
  createdAt?: number;
};
export type ExternalCreation = {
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

  private async commit(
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
    const input: Creation = {
      ...this.identity(state),
      sessionId: state.sessionId,
      cwd: state.cwd,
      createdAt: state.startedAt,
      proofId: proof.id,
      incarnation: proof.coverage,
      source,
      settings,
    };
    // A lost reply can follow COMMIT. Only repeat the same idempotent storage
    // command. Never repeat a provider launch or accepted input.
    for (let attempt = 0; attempt < 3; attempt++) {
      let result: Result | null;
      try {
        result = await this.write(input);
      } catch (error) {
        if (attempt === 2) throw error;
        continue;
      }
      if (result === "conflict")
        throw new SessionCreationConflict("Session creation identity conflict: " + state.sessionId);
      if (result) return result;
    }
    throw Error("Session creation commit is unconfirmed: " + state.sessionId);
  }

  async native(event: NativeCreation) {
    const state = this.sessions.readSessionState(event.sessionId);
    if (
      !state ||
      state.sessionV2Creation?.id !== event.proofId ||
      (event.createdAt !== undefined && event.createdAt !== state.startedAt)
    )
      return false;
    const identity = this.identity(state);
    if (
      identity.projectId !== event.projectId ||
      identity.rootId !== event.rootId ||
      creationMount(event.cwd) !== creationMount(state.cwd)
    )
      return false;
    await this.commit(state, { origin: "desktop", runtime: "native" }, event.settings);
    return true;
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
    const result = await this.commit(
      state,
      {
        origin: event.occurrence === undefined ? "desktop" : "automation",
        runtime: event.runtime,
      },
      event.settings,
    );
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
