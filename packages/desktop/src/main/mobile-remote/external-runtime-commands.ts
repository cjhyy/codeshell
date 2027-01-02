import {
  EXTERNAL_RUNTIME_GOAL_QUESTION_OPEN,
  type ExternalApprovalDecision,
  goalReplyQuestionDigest,
  type ExternalGoalAttention,
  type ExternalRuntimeControl,
  type ExternalRuntimeMirror,
  createExternalGoalRpcHandler,
} from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import type { ExternalRuntimeAttachment } from "@cjhyy/code-shell-capability-coding/external-runtimes";
import { formatAttachmentReferences, historyAttachmentInput } from "@cjhyy/code-shell-core/internal";
import type { SessionState } from "@cjhyy/code-shell-core";
import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import { parseExternalRuntimeModelKey, goalReplyKey } from "@cjhyy/code-shell-core/browser/session";
import type { ApprovalLogViaSource } from "../../shared/approval-log.js";
import type {
  DispatchMobileChatTurnInput,
  MobileClientEvent,
  MobileServerEvent,
} from "@cjhyy/code-shell-server/mobile-remote";
import type { InputAttachmentMeta } from "@cjhyy/code-shell-server/storage";
import { dlog } from "../desktop-logger.js";
import type {
  ExternalApprovalEvent,
  ExternalRuntimeApprovals,
} from "../external-runtime-approvals.js";

/** Mirrors external-runtime-service's EXTERNAL_RUNTIME_CONFIGURATION_LOCKED
 * (kept local so this module stays free of the service's runtime imports). */
const EXTERNAL_RUNTIME_CONFIGURATION_LOCKED = "EXTERNAL_RUNTIME_CONFIGURATION_LOCKED";

export {
  isPersistedExternalRuntime,
  persistedExternalRuntimeModelKey,
} from "@cjhyy/code-shell-core/browser/session";

type Authority = {
  stamp: string;
  cwd: string;
  mainRoot?: string;
  projectId?: string | null;
  rootId?: string | null;
  assertCurrent: () => void;
};
type GoalConsentReply = Extract<MobileClientEvent, { type: "goal.consent.reply" }>;
type GoalConsentEvent = Extract<
  MobileServerEvent,
  { type: "goal.consent.state" | "goal.consent.result" }
>;
type PendingConsent = NonNullable<
  Extract<GoalConsentEvent, { type: "goal.consent.state" }>["consent"]
>;
type GoalConsentQuestion = Omit<PendingConsent, "requestId">;
type ConsentReceipt = NonNullable<
  Extract<GoalConsentEvent, { type: "goal.consent.result" }>["receipt"]
>;
type SelectedConsent = {
  card: PendingConsent;
  operationId: string;
  attempt?: { owner: number; ownerRevision: unknown };
  receipt?: { answer: "Agree" | "Disagree"; value: ConsentReceipt };
  inFlight?: { answer: "Agree" | "Disagree"; done: Promise<void> };
};

type Selection = {
  lifetime: AbortController;
  token: string;
  sessionId: string;
  deviceId: string;
  external: boolean;
  authority?: Authority;
  selecting?: Promise<Authority>;
  owner?: number;
  /** Approval cards sent to this tab; they retire even after the Session's window changed. */
  shownApprovals?: Set<string>;
  fresh?: boolean;
  minted?: true;
  goalConsentId?: string;
  consent?: SelectedConsent;
  previousConsent?: SelectedConsent;
  acceptedConsent?: Map<string, SelectedConsent>;
};
export interface MobileRuntimeStart {
  sessionId: string;
  cwd: string;
  mainRoot?: string;
  modelKey: string;
  permissionMode?: "default" | "acceptEdits" | "bypassPermissions";
  owner?: number;
  createNew?: boolean;
  assertCurrent: () => void;
}
export interface MobileExternalRuntimeCommandsDeps {
  authenticated: (viewer: string, device: string) => boolean;
  authority: (sessionId: string) => Promise<Authority>;
  owner: (sessionId: string) => number | undefined;
  ownerRevision?: (sessionId: string) => unknown;
  control: () =>
    | (Pick<ExternalRuntimeControl, "epoch" | "isEnabled" | "send" | "interrupt"> &
        Partial<
          Pick<
            ExternalRuntimeControl,
            | "stop"
            | "answerRunningGoal"
            | "canResumeGoal"
            | "getGoal"
            | "updateGoal"
            | "deleteGoal"
            | "extendGoal"
          >
        >)
    | null;
  mirror: Pick<ExternalRuntimeMirror, "runtimeEpoch" | "getCwd" | "captureActiveRun"> &
    Partial<Pick<ExternalRuntimeMirror, "isSessionRunning">>;
  isExternal: (sessionId: string) => boolean;
  exists: (sessionId: string) => boolean;
  /** Files of a first message are still arriving for this device's new Session. */
  uploading?: (device: string, sessionId: string) => boolean;
  attachmentPath: (path: string, cwd: string) => Promise<string>;
  modelKey?: (sessionId: string) => string | undefined;
  startRuntime?: (request: MobileRuntimeStart) => Promise<void>;
  approvals?: () => ExternalRuntimeApprovals | null;
  approvalEvent?: (viewer: string, event: ExternalApprovalEvent) => void;
  isGoalConsentTrusted?: (mainRoot: string) => boolean;
  readGoalAttention?: (sessionId: string) => ExternalGoalAttention | undefined;
  readGoalReply?: (
    sessionId: string,
    goal: {
      goalId: string;
      revision: number;
    },
  ) => SessionState["externalGoalReply"];
  goalConsentEvent?: (viewer: string, event: GoalConsentEvent) => void;
}

/** Staging put this exact file into the Session's own attachment folder. */
function stagedForSession(meta: InputAttachmentMeta, sessionId: string): boolean {
  const relPath = meta.relPath ?? meta.path;
  const folder = `.code-shell/attachments/${sessionId}/`;
  return (
    meta.sessionId === sessionId &&
    relPath.startsWith(folder) &&
    /^[^/\\]+$/.test(relPath.slice(folder.length)) &&
    meta.absPath.replace(/\\/g, "/").endsWith(`/${relPath}`)
  );
}

/** Independent command authority from the paired socket, never a recovery/read grant. */
export class MobileExternalRuntimeCommands {
  private readonly selections = new Map<string, Selection>();
  /** Why a tab's last selection was refused, for the answer to its next command. */
  private readonly refusals = new Map<
    string,
    { sessionId: string; deviceId: string; error: unknown }
  >();
  // A retired external selection cannot become a native producer merely
  // because its state disappeared or was recreated under the same ID.
  private readonly externalRoutes = new Map<string, string>();
  /**
   * New Sessions whose tab went away while the files of their first message
   * were arriving. Nothing is on disk yet, so only the same device can take
   * its grant to the connection that continues the upload.
   */
  private readonly heldFresh = new Map<string, Pick<Selection, "deviceId" | "authority">>();
  /** Per-Session startup queue; a later preparation waits for the earlier one. */
  private readonly preparing = new Map<string, Promise<void>>();
  constructor(private readonly deps: MobileExternalRuntimeCommandsDeps) {}

  /** One private queue selection. It can neither change a connected tab's view
   * nor acquire a view's Goal consent or receive its private prompts. */
  async queuedSelection(viewerId: string, deviceId: string, sessionId: string, valid: () => boolean) {
    const commands = new MobileExternalRuntimeCommands({
      ...this.deps,
      authenticated: (viewer, device) => viewer === viewerId && device === deviceId && valid(),
      goalConsentEvent: () => {},
      approvalEvent: () => {},
    });
    await commands.observe({ type: "session.select", sessionId, viewerId, deviceId });
    commands.captureSelectedAuthority(viewerId, deviceId, sessionId);
    return commands;
  }

  /** Only the Host's successful session.create path may grant a fresh, unpersisted ID. */
  created(
    viewer: string | undefined,
    device: string | undefined,
    sessionId: string,
    authority: Authority,
  ): void {
    if (!viewer || !device || !this.deps.authenticated(viewer, device)) return;
    if (this.selections.size >= 128 && !this.selections.has(viewer)) return;
    authority.assertCurrent();
    this.revoke(viewer, true);
    this.selections.set(viewer, {
      lifetime: new AbortController(),
      token: randomUUID(),
      sessionId,
      deviceId: device,
      external: false,
      fresh: true,
      minted: true,
      authority,
    });
  }

  private assertSelection(viewer: string, device: string, selection: Selection): void {
    if (this.selections.get(viewer) !== selection || !this.deps.authenticated(viewer, device))
      throw new Error("External command selection changed");
    selection.authority?.assertCurrent();
  }

  private async ensureRuntime(
    viewer: string | undefined,
    device: string | undefined,
    sessionId: string,
    options?: {
      modelKey?: string;
      permissionMode?: MobileRuntimeStart["permissionMode"];
      assertSubmissionCurrent?: () => void;
    },
  ): Promise<void> {
    const selection = viewer ? this.selections.get(viewer) : undefined;
    if (
      !viewer ||
      !device ||
      !selection?.authority ||
      selection.deviceId !== device ||
      selection.sessionId !== sessionId
    )
      throw new Error("External command selection unavailable");
    this.assertSelection(viewer, device, selection);
    const control = this.deps.control();
    if (!this.deps.startRuntime) return;
    if (!control?.isEnabled()) throw new Error("请先在桌面端启用外部 Agent 运行时。");
    const persisted = this.deps.modelKey?.(sessionId);
    const modelKey = options?.modelKey ?? persisted;
    if (!modelKey || !parseExternalRuntimeModelKey(modelKey))
      throw new Error("Select a Claude Code or Codex model before starting this session");
    // No active-run shortcut: even while a turn runs, every request goes
    // through the service's lifecycle queue (ensureContinuation). It reuses a
    // runtime whose model/permission configuration is unchanged — so a
    // same-mode send queues behind the turn — and refuses a model or
    // permission change under an open run before anything is persisted or
    // announced as applied. Concurrent preparations of one Session queue here.
    const previous = this.preparing.get(sessionId);
    let releaseSlot!: () => void;
    const slot = new Promise<void>((resolve) => {
      releaseSlot = resolve;
    });
    this.preparing.set(sessionId, slot);
    try {
      if (previous) {
        await previous;
        this.assertSelection(viewer, device, selection);
        options?.assertSubmissionCurrent?.();
      }
      if (selection.fresh && this.deps.exists(sessionId))
        throw new Error("New mobile Session was replaced before startup");
      if (!selection.fresh) {
        const current = await this.deps.authority(sessionId);
        this.assertSelection(viewer, device, selection);
        if (current.stamp !== selection.authority.stamp)
          throw new Error("External command authority changed");
      }
      if (!this.externalRoutes.has(viewer) && this.externalRoutes.size >= 128)
        throw new Error("Too many external runtime selections");
      this.externalRoutes.set(viewer, sessionId);
      selection.external = true;
      const assertCurrent = () => {
        options?.assertSubmissionCurrent?.();
        this.assertSelection(viewer, device, selection);
        if (
          this.deps.control()?.epoch !== control.epoch ||
          this.deps.owner(sessionId) !== selection.owner
        )
          throw new Error("External runtime owner changed while starting");
      };
      // startRuntime establishes an owner once. Subsequent checks use the returned owner;
      // its own start fence validates the captured BrowserWindow across every await.
      const oldOwner = selection.owner;
      try {
        await this.deps.startRuntime({
          sessionId,
          cwd: selection.authority.cwd,
          mainRoot: selection.authority.mainRoot,
          modelKey,
          permissionMode: options?.permissionMode,
          owner: oldOwner,
          ...(selection.fresh ? { createNew: true } : {}),
          assertCurrent: () => {
            options?.assertSubmissionCurrent?.();
            this.assertSelection(viewer, device, selection);
            if (
              this.deps.control()?.epoch !== control.epoch ||
              (oldOwner !== undefined &&
                this.deps.owner(sessionId) !== undefined &&
                this.deps.owner(sessionId) !== oldOwner)
            )
              throw new Error("External runtime owner changed while starting");
          },
        });
      } catch (error) {
        if ((error as { code?: unknown } | null)?.code === EXTERNAL_RUNTIME_CONFIGURATION_LOCKED)
          throw Object.assign(
            new Error(
              "当前任务仍在运行，不能更改权限模式或模型。请先停止任务；新设置在下次发送时生效。",
            ),
            { code: EXTERNAL_RUNTIME_CONFIGURATION_LOCKED },
          );
        throw error;
      }
      this.assertSelection(viewer, device, selection);
      if (this.deps.control()?.epoch !== control.epoch)
        throw new Error("External runtime service changed");
      const authority = await this.deps.authority(sessionId);
      this.assertSelection(viewer, device, selection);
      selection.authority = authority;
      selection.owner = this.deps.owner(sessionId);
      selection.fresh = false;
      assertCurrent();
    } finally {
      try {
        // Startup can persist the canonical Session before a CLI launch fails. Keep
        // that exact authorized root retryable without inventing a new native route.
        if (
          selection.fresh &&
          this.deps.exists(sessionId) &&
          this.deps.modelKey?.(sessionId) === modelKey
        ) {
          try {
            this.assertSelection(viewer, device, selection);
            const authority = await this.deps.authority(sessionId);
            this.assertSelection(viewer, device, selection);
            if (authority.cwd === selection.authority.cwd) {
              selection.authority = authority;
              selection.owner = this.deps.owner(sessionId);
              selection.fresh = false;
            }
          } catch {
            /* A revoked or replaced workspace stays rejected. */
          }
        }
      } finally {
        if (this.preparing.get(sessionId) === slot) this.preparing.delete(sessionId);
        releaseSlot();
      }
    }
  }

  /**
   * Desktop parity (`switchActiveModel`): the selected Codex / Claude Code Session
   * continues on a native model under the same ID. The CLI is stopped first, then
   * `persist` records the native model so every reader classifies it as native.
   */
  async leaveExternal(
    viewer: string | undefined,
    device: string | undefined,
    sessionId: string,
    persist: (cwd: string, assertCurrent: () => void) => void,
  ): Promise<void> {
    const selection = viewer ? this.selections.get(viewer) : undefined;
    if (
      !viewer ||
      !device ||
      !selection?.authority ||
      !selection.external ||
      selection.sessionId !== sessionId ||
      selection.deviceId !== device
    )
      throw new Error("请重新打开这个会话后再切换模型。");
    const assertCurrent = () => this.assertSelection(viewer, device, selection);
    assertCurrent();
    const control = this.deps.control();
    if (!control?.stop) throw new Error("外部运行时尚未就绪，未切换到原生模型。");
    if (this.preparing.has(sessionId) || this.deps.mirror.isSessionRunning?.(sessionId))
      throw new Error("当前外部会话仍在运行，请等待本轮结束后再切换模型。");
    await control.stop(sessionId);
    assertCurrent();
    if (this.deps.control()?.epoch !== control.epoch)
      throw new Error("会话运行环境已改变，请重试。");
    persist(selection.authority.cwd, assertCurrent);
    selection.external = false;
    this.refreshGoalConsent(viewer, selection);
    // Other tabs still hold an external route to this Session; they re-select.
    for (const [other, routed] of this.externalRoutes)
      if (routed === sessionId) this.externalRoutes.delete(other);
    for (const [other, held] of this.selections)
      if (other !== viewer && held.sessionId === sessionId) this.revoke(other);
  }

  /** The viewer's connection ended. */
  left(viewer: string): void {
    const selected = this.selections.get(viewer);
    if (selected && this.continues(selected)) {
      const { sessionId, deviceId, authority } = selected;
      for (const [id, held] of this.heldFresh)
        if (!this.deps.uploading!(held.deviceId, id)) this.heldFresh.delete(id);
      this.heldFresh.set(sessionId, { deviceId, authority });
    }
    this.revoke(viewer, true);
  }

  private continues({ minted, fresh, deviceId, sessionId }: Selection): boolean {
    return (
      !!minted &&
      !!fresh &&
      !this.deps.exists(sessionId) &&
      !!this.deps.uploading?.(deviceId, sessionId)
    );
  }

  /** Move a new Session, and the upload of its first message, to the device's new connection. */
  private continueFresh(viewer: string, device: string, sessionId: string): boolean {
    if (this.deps.exists(sessionId) || !this.deps.uploading?.(device, sessionId)) return false;
    // A renewed connection can be ready before the one it replaces has closed.
    const previous = [...this.selections].find(
      ([, selection]) =>
        selection.sessionId === sessionId &&
        selection.deviceId === device &&
        this.continues(selection),
    );
    const held = this.heldFresh.get(sessionId);
    const authority = previous?.[1].authority ?? (held?.deviceId === device && held.authority);
    if (!authority) return false;
    try {
      this.created(viewer, device, sessionId, authority);
    } catch {
      return false;
    }
    if (this.selections.get(viewer)?.sessionId !== sessionId) return false;
    this.heldFresh.delete(sessionId);
    if (previous && previous[0] !== viewer) this.revoke(previous[0], true);
    return true;
  }

  /**
   * A phone gives up its new Session. From here on nothing can be written there, also
   * not by a connection of that phone that is still open. False if it was registered.
   */
  endFresh(device: string, sessionId: string): boolean {
    if (this.deps.exists(sessionId)) return false;
    if (this.heldFresh.get(sessionId)?.deviceId === device) this.heldFresh.delete(sessionId);
    for (const [viewer, selection] of this.selections)
      if (selection.sessionId === sessionId && selection.deviceId === device)
        this.revoke(viewer, true);
    return true;
  }

  revoke(viewer: string, releaseRoute = false): void {
    const selected = this.selections.get(viewer);
    if (selected?.consent) this.publishGoalConsent(viewer, selected, undefined);
    selected?.lifetime.abort();
    this.selections.delete(viewer);
    this.refusals.delete(viewer);
    if (releaseRoute) this.externalRoutes.delete(viewer);
  }

  /** A checkpoint retires every tab's prior command route for this Session. */
  revokeSession(sessionId: string): void {
    this.heldFresh.delete(sessionId);
    for (const [viewer, selection] of this.selections) {
      if (selection.sessionId === sessionId) this.revoke(viewer, true);
    }
    for (const [viewer, routed] of this.externalRoutes) {
      if (routed === sessionId) this.externalRoutes.delete(viewer);
    }
  }

  /** A lifetime for joining the same in-flight stop, never a command grant. */
  stopScope(viewer: string, device: string, sessionId: string) {
    const selected = this.selections.get(viewer);
    if (!selected || selected.sessionId !== sessionId || selected.deviceId !== device ||
        !this.deps.authenticated(viewer, device)) throw Error("Session selection unavailable");
    return selected.lifetime.signal;
  }

  /** Capture a selected tab without starting a runtime or granting a new producer. */
  captureSelectedAuthority(viewer: string, device: string, sessionId: string) {
    const selection = this.selections.get(viewer);
    if (
      !selection ||
      selection.deviceId !== device ||
      selection.sessionId !== sessionId ||
      !selection.authority
    ) {
      const refused = this.refusals.get(viewer);
      if (refused?.deviceId === device && refused.sessionId === sessionId) throw refused.error;
      throw new Error("Session selection unavailable");
    }
    const authority = selection.authority;
    const owner = this.deps.owner(sessionId);
    const assertCurrent = () => {
      this.assertSelection(viewer, device, selection);
      if (selection.authority !== authority || this.deps.owner(sessionId) !== owner)
        throw new Error("Session selection authority changed");
    };
    assertCurrent();
    return {
      signal: selection.lifetime.signal,
      key: selection.token,
      fresh: selection.fresh === true,
      minted: selection.minted === true,
      projectId: authority.projectId,
      rootId: authority.rootId,
      stamp: authority.stamp,
      cwd: authority.cwd,
      owner,
      assertCurrent,
    };
  }
  boundModel(sessionId: string) {
    return this.deps.modelKey?.(sessionId);
  }

  isExternal(sessionId: string, viewer?: string, newlyMintedNative = false): boolean {
    const selection = viewer ? this.selections.get(viewer) : undefined;
    const exists = this.deps.exists(sessionId);
    const freshNative = newlyMintedNative && !exists;
    return (
      (!freshNative && !exists) ||
      this.deps.isExternal(sessionId) ||
      (!!viewer && this.externalRoutes.get(viewer) === sessionId) ||
      // An evicted/refused/unselected viewer has no proof that an explicit
      // Session still uses its native producer. Never fall through to Core.
      (!!viewer &&
        !freshNative &&
        (!selection || selection.sessionId !== sessionId || selection.external))
    );
  }

  /** Native model selection uses the same authenticated, selected Session authority. */
  async authorizeNative(viewer: string | undefined, device: string | undefined, sessionId: string) {
    const selected = viewer ? this.selections.get(viewer) : undefined;
    if (
      !viewer ||
      !device ||
      !selected?.authority ||
      selected.sessionId !== sessionId ||
      selected.deviceId !== device ||
      selected.external ||
      this.deps.isExternal(sessionId) ||
      this.externalRoutes.get(viewer) === sessionId
    )
      throw new Error("Native Session command requires the current native Session");
    this.assertSelection(viewer, device, selected);
    const authority = selected.authority;
    const owner = this.deps.owner(sessionId),
      revision = this.deps.ownerRevision?.(sessionId);
    if (!selected.fresh) {
      const current = await this.deps.authority(sessionId);
      this.assertSelection(viewer, device, selected);
      if (current.stamp !== authority.stamp) throw new Error("Session command authority changed");
    }
    const assertCurrent = () => {
      this.assertSelection(viewer, device, selected);
      if (
        selected.authority !== authority ||
        this.deps.owner(sessionId) !== owner ||
        this.deps.ownerRevision?.(sessionId) !== revision ||
        selected.external ||
        this.deps.isExternal(sessionId) ||
        this.externalRoutes.get(viewer) === sessionId ||
        (selected.fresh && this.deps.exists(sessionId))
      )
        throw new Error("Native Session changed before submission");
    };
    assertCurrent();
    return { ...authority, fresh: selected.fresh === true, assertCurrent };
  }

  async observe(
    event: MobileClientEvent & { viewerId?: string; deviceId?: string },
  ): Promise<void> {
    const viewer = event.viewerId,
      device = event.deviceId;
    if (!viewer || !device) return;
    if (event.type !== "session.select") {
      if (
        event.type === "session.create" ||
        ["session-v2/rooms/open", "session-v2/rooms/create", "session-v2/rooms/send", "session-v2/rooms/cli/openSession"].includes(event.type)
      )
        this.revoke(viewer, event.type === "session.create");
      return;
    }
    const current = this.selections.get(viewer);
    if (
      current?.fresh &&
      current.sessionId === event.sessionId &&
      current.deviceId === device &&
      !this.deps.exists(event.sessionId)
    ) {
      // Re-selecting this tab's own just-created Session (output recovery, list
      // click) keeps its creation grant: nothing is persisted to reload yet.
      try {
        if (!this.deps.authenticated(viewer, device)) throw new Error("unauthenticated");
        current.authority?.assertCurrent();
      } catch {
        this.revoke(viewer);
      }
      return;
    }
    this.revoke(viewer);
    if (!this.deps.authenticated(viewer, device)) return;
    if (this.continueFresh(viewer, device, event.sessionId)) return;
    // Match the bounded recovery subscriptions; no unbounded per-socket state.
    if (this.selections.size >= 128) return;
    // Initial classification uses persisted producer identity. The command
    // routing guard above separately requires a current accepted selection.
    const external =
      this.deps.isExternal(event.sessionId) || this.externalRoutes.get(viewer) === event.sessionId;
    // A native worker can acknowledge the first turn before its state is on disk.
    // Leave an unknown selection unbound until a later select can identify it.
    if (!external && !this.deps.exists(event.sessionId)) return;
    if (external) {
      if (!this.externalRoutes.has(viewer) && this.externalRoutes.size >= 128) return;
      this.externalRoutes.set(viewer, event.sessionId);
    }
    const selection: Selection = {
      lifetime: new AbortController(),
      token: randomUUID(),
      sessionId: event.sessionId,
      deviceId: device,
      external,
      goalConsentId: event.goalConsentId,
    };
    this.selections.set(viewer, selection);
    try {
      selection.selecting = this.deps.authority(event.sessionId);
      const authority = await selection.selecting;
      if (this.selections.get(viewer) !== selection || !this.deps.authenticated(viewer, device))
        return;
      if (!external) this.externalRoutes.delete(viewer);
      selection.authority = authority;
      selection.owner = this.deps.owner(event.sessionId);
      this.refreshGoalConsent(viewer, selection);
    } catch (error) {
      if (this.selections.get(viewer) !== selection) return;
      this.revoke(viewer);
      this.refusals.set(viewer, { sessionId: event.sessionId, deviceId: device, error });
    } finally {
      selection.selecting = undefined;
    }
  }

  /** A select and the first input can arrive in the same socket read. */
  async captureInputSelection(viewer: string, device: string, sessionId: string) {
    const pending = this.selections.get(viewer);
    if (pending?.selecting && pending.deviceId === device && pending.sessionId === sessionId) {
      await pending.selecting;
      if (pending !== this.selections.get(viewer)) throw Error("Session selection changed");
    }
    return this.captureSelectedAuthority(viewer, device, sessionId);
  }

  private async authorize(
    viewer: string | undefined,
    device: string | undefined,
    sessionId: string,
    options?: { bindOwner: "first" | "current" },
  ) {
    const selection = viewer ? this.selections.get(viewer) : undefined;
    if (
      !viewer ||
      !device ||
      !selection?.authority ||
      selection.sessionId !== sessionId ||
      selection.deviceId !== device
    )
      throw new Error("External command selection unavailable");
    this.assertSelection(viewer, device, selection);
    const selectedAuthority = selection.authority;
    const selectedOwner = selection.owner;
    // This tab may have opened the Session before any Desktop window ran it, or before
    // another one took it over. A consent card binds only the first owner; approvals and
    // Stop belong to the run, so they follow its current one. Inputs bind neither here.
    const bind = options?.bindOwner;
    const owner =
      bind === "current" || (bind && selectedOwner === undefined)
        ? this.deps.owner(sessionId)
        : selectedOwner;
    if (owner === undefined) throw new Error("External command selection unavailable");
    const ownerRevision = bind ? this.deps.ownerRevision?.(sessionId) : undefined;
    const control = this.deps.control();
    const runtime = this.deps.mirror.runtimeEpoch(sessionId);
    if (!control || runtime === undefined)
      throw new Error("Start this external runtime in its Desktop owner first");
    const current = await this.deps.authority(sessionId);
    this.assertSelection(viewer, device, selection);
    current.assertCurrent();
    if (
      selection.authority !== selectedAuthority ||
      (selection.owner !== selectedOwner && selection.owner !== owner) ||
      current.stamp !== selectedAuthority.stamp ||
      this.deps.owner(sessionId) !== owner ||
      (bind && this.deps.ownerRevision?.(sessionId) !== ownerRevision) ||
      this.deps.control()?.epoch !== control.epoch ||
      this.deps.mirror.runtimeEpoch(sessionId) !== runtime ||
      this.deps.mirror.getCwd(sessionId) !== current.cwd
    )
      throw new Error("External command authority changed");
    if (bind) selection.owner = owner;
    return { selection, control, runtime, owner, ownerRevision, authority: current };
  }

  async goalOwner(viewer: string | undefined, device: string | undefined, sessionId: string) {
    const captured = await this.authorize(viewer, device, sessionId);
    const { control, owner, authority, runtime, selection } = captured;
    const assertCurrent = () => {
      this.assertSelection(viewer!, device!, selection);
      authority.assertCurrent();
      if (
        !selection.external ||
        !control.isEnabled() ||
        !this.deps.isGoalConsentTrusted?.(authority.mainRoot ?? authority.cwd) ||
        this.deps.control()?.epoch !== control.epoch ||
        this.deps.owner(sessionId) !== owner ||
        this.deps.mirror.runtimeEpoch(sessionId) !== runtime
      )
        throw Error("External Goal authority changed");
    };
    assertCurrent();
    if (
      !control.getGoal ||
      !control.updateGoal ||
      !control.deleteGoal ||
      !control.extendGoal ||
      !(await control.canResumeGoal?.(sessionId, owner))
    )
      throw Error("External Goal tools unavailable");
    assertCurrent();
    return { control, owner, runtime, assertCurrent };
  }

  async goalControl(
    viewer: string | undefined,
    device: string | undefined,
    sessionId: string,
    method: string,
    params: Record<string, unknown>,
  ) {
    if (method === "agent/goalClear") throw Error("请先刷新目标版本。");
    const { control, owner, assertCurrent } = await this.goalOwner(viewer, device, sessionId);
    const { getGoal, updateGoal, deleteGoal, extendGoal } = control;
    if (!getGoal || !updateGoal || !deleteGoal || !extendGoal) throw Error("目标操作不可用。");
    const run = createExternalGoalRpcHandler({
      isExternalSession: (id) => id === sessionId,
      authorize: assertCurrent,
      prepareResume: async () => assertCurrent(),
      service: () => ({ getGoal, updateGoal, deleteGoal, extendGoal }),
    });
    const reply = await run({ method, params }, owner, assertCurrent);
    if (!reply || reply.error) throw Error("目标已变化，请重新查看。");
    return { ok: true as const, result: reply.result };
  }

  async prepare(
    viewer: string | undefined,
    device: string | undefined,
    sessionId: string,
    options?: {
      modelKey?: string;
      permissionMode?: MobileRuntimeStart["permissionMode"];
      checkAdmission?: () => Promise<void>;
      checkGoal?: () => Promise<void>;
      /**
       * The submission's own authority: a phone Stop fence (run admission) and,
       * for a Host-queued turn, its queue admission. Asserted before a runtime
       * is started, after each startup wait, and synchronously right before the
       * input reaches the provider.
       */
      assertSubmissionCurrent?: () => void;
    },
  ) {
    options?.assertSubmissionCurrent?.();
    // Goal inputs target an existing, proven owner. Never restart or replace its runtime.
    if (this.deps.startRuntime && !options?.checkGoal)
      await this.ensureRuntime(viewer, device, sessionId, options);
    const captured = await this.authorize(viewer, device, sessionId);
    const submit: NonNullable<DispatchMobileChatTurnInput["submit"]> = async (request) => {
      // Server staging supplies trusted metadata, never client-specified absolute paths.
      const metas = (request.params.attachments ?? []) as InputAttachmentMeta[];
      const text = String(request.params.task ?? "");
      const sessionInputToken =
        typeof request.params.sessionInputToken === "string"
          ? request.params.sessionInputToken
          : undefined;
      const names = metas.map(({ originalName }) =>
        posix.basename((originalName ?? "").replace(/\\/g, "/")).replace(/[\x00-\x1f\x7f]/g, ""),
      );
      // A file history cannot offer again (over its size limit) is only marked
      // unavailable there. Ownership comes from the staged location instead.
      const historyAttachments = sessionInputToken
        ? historyAttachmentInput(
            metas.map((meta, index) => ({ ...meta, originalName: names[index] })),
            sessionId,
            text,
          )
        : undefined;
      let attachments: ExternalRuntimeAttachment[];
      try {
        attachments = await Promise.all(
          metas.map(async (meta, index) => {
            const path = await this.deps.attachmentPath(meta.absPath, captured.authority.cwd);
            if (sessionInputToken && (path !== meta.absPath || !stagedForSession(meta, sessionId)))
              throw new Error("External input attachment is not a staged file of this Session");
            const image = meta.kind === "image";
            return {
              path,
              kind: meta.kind,
              // An image type makes engines read pixels; other files go by path.
              ...(image && { mime: meta.mime }),
              ...(names[index] && { name: names[index] }),
              size: meta.size,
            };
          }),
        );
      } catch {
        return {
          ok: false,
          answered: true,
          message: "附件已改变或不属于这个会话，这条消息没有发送，请重新添加附件后重试。",
        };
      }
      const images = attachments.filter(({ kind }) => kind === "image");
      let expired = false;
      // The runtime may write this input only after the synchronous check below.
      // Until it has passed, a refusal proves that nothing was sent.
      let admitted = false;
      let refused = false;
      const refuse = (error: unknown): never => {
        refused = true;
        throw error;
      };
      return new Promise((resolve) => {
        let settled = false;
        const finish = (result: { ok: true } | { ok: false; message: string; answered?: true }) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(result);
        };
        // Expiry closes the gate first, so a turn that starts later can no longer
        // send this input: the answer is a definite refusal, never "unknown".
        const timer = setTimeout(() => {
          expired = true;
          finish({
            ok: false,
            answered: true,
            message: "上一轮还没有结束，这条消息没有发送，请稍后重试。",
          });
        }, 5_000);
        const task = captured.control.send(
          sessionId,
          {
            text,
            ...(options?.checkGoal &&
              typeof request.params.goal === "string" && {
                goal: request.params.goal,
                mobileGoalBase: request.params.mobileGoalBase as
                  | { goalId: string; revision: number }
                  | null
                  | undefined,
              }),
            ...(typeof request.params.modelTraceSource === "string" &&
            /^panel:[a-z][a-z0-9-]{0,63}$/.test(request.params.modelTraceSource)
              ? { modelTraceSource: request.params.modelTraceSource }
              : {}),
            // The actual canonical input is published with its journal cursor, including attachments-only.
            displayText: text || (images.length === attachments.length ? "图片" : "附件"),
            clientMessageId: String(request.params.clientMessageId),
            ...(sessionInputToken ? { sessionInputToken } : {}),
            attachments,
            ...(historyAttachments
              ? { historyAttachments, transcriptContent: text }
              : attachments.length
                ? {
                    transcriptContent:
                      formatAttachmentReferences(
                        text,
                        attachments.flatMap(({ kind, ...file }) =>
                          kind && kind !== "image" ? [{ kind, ...file }] : [],
                        ),
                      ) +
                      (images.length
                        ? `\n\n<attached-image-paths>\n${images.map((item) => item.path).join("\n")}\n</attached-image-paths>`
                        : ""),
                  }
                : {}),
          },
          captured.owner,
          options?.checkGoal
            ? (request.params.goalContinuation as { goalId: string; revision: number } | undefined)
            : undefined,
          {
            beforeInput: () => (async () => {
              await options?.checkGoal?.();
              const current = await this.authorize(viewer, device, sessionId);
              if (
                expired ||
                current.control.epoch !== captured.control.epoch ||
                current.runtime !== captured.runtime ||
                current.owner !== captured.owner ||
                current.selection !== captured.selection
              )
                throw new Error("External queued submission was revoked");
              for (const attachment of attachments)
                if (
                  (await this.deps.attachmentPath(attachment.path, current.authority.cwd)) !==
                  attachment.path
                )
                  throw new Error("External attachment changed before input");
              await options?.checkAdmission?.();
              // Path validation awaits; check the socket/selection/runtime again before returning to send.
              const final = await this.authorize(viewer, device, sessionId);
              if (
                expired ||
                final.selection !== captured.selection ||
                final.runtime !== captured.runtime
              )
                throw new Error("External queued submission was revoked");
            })().catch(refuse),
            assertInputOwner: () => {
              try {
                options?.assertSubmissionCurrent?.();
                captured.authority.assertCurrent();
                if (
                  expired ||
                  !viewer ||
                  !device ||
                  this.selections.get(viewer) !== captured.selection ||
                  !this.deps.authenticated(viewer, device) ||
                  this.deps.owner(sessionId) !== captured.owner ||
                  this.deps.control()?.epoch !== captured.control.epoch ||
                  this.deps.mirror.runtimeEpoch(sessionId) !== captured.runtime
                )
                  throw new Error("External queued submission was revoked");
                // From here the input may be written. Only acceptance or the
                // runtime's own outcome can answer, not a queue deadline.
                admitted = true;
                clearTimeout(timer);
              } catch (error) {
                refuse(error);
              }
            },
            accepted: () => finish({ ok: true }),
          },
        );
        void task.then(
          // The runtime records an input before it reports acceptance.
          (outcome) =>
            finish({
              ok: false,
              message: (!outcome.ok && outcome.text?.trim()) || "External input was not accepted",
              ...(outcome.reason !== "replay_incomplete" && { answered: true as const }),
            }),
          (error: unknown) =>
            finish(
              sessionInputToken && error instanceof Error &&
              "code" in error && (error.code === "SESSION_COMMAND_STOPPED" ||
                error.code === EXTERNAL_RUNTIME_GOAL_QUESTION_OPEN)
                ? { ok: false, answered: true, message: error.message }
                : refused && !admitted
                ? { ok: false, answered: true, message: "会话或授权已改变，这条消息没有发送，请重新打开会话后重试。" }
                : { ok: false, message: "External submission rejected; recover history before retrying" },
            ),
        );
      });
    };
    return { ...captured.authority, submit, modelKey: this.deps.modelKey?.(sessionId) };
  }

  /** Runtime views and cold control output are invalidation signals. Read the
   * persisted question so replay and live updates use the same authority. */
  goalConsentChanged(sessionId: string, viewers?: ReadonlySet<string>): void {
    for (const [viewer, selection] of this.selections) {
      if (selection.sessionId === sessionId && (!viewers || viewers.has(viewer)))
        this.refreshGoalConsent(viewer, selection);
    }
  }

  private assertGoalConsentAuthority(viewer: string, selection: Selection): Authority {
    this.assertSelection(viewer, selection.deviceId, selection);
    const authority = selection.authority;
    if (
      !selection.external ||
      !authority ||
      !this.deps.isGoalConsentTrusted?.(authority.mainRoot ?? authority.cwd)
    )
      throw new Error("External Goal project authority unavailable");
    return authority;
  }

  private readGoalConsent(viewer: string, selection: Selection) {
    if (!selection.authority || !selection.external || !this.deps.control()?.isEnabled()) return;
    this.assertGoalConsentAuthority(viewer, selection);
    const attention = this.deps.readGoalAttention?.(selection.sessionId);
    if (attention?.kind === "question" && attention.question.level === "consent") {
      return {
        text: attention.question.text,
        goalId: attention.goalId,
        revision: attention.revision,
      };
    }
  }

  private publishGoalConsent(
    viewer: string,
    selection: Selection,
    consent: SelectedConsent | undefined,
  ) {
    if (!consent && selection.consent) selection.previousConsent = selection.consent;
    if (consent) selection.previousConsent = undefined;
    selection.consent = consent;
    if (selection.goalConsentId && this.deps.authenticated(viewer, selection.deviceId))
      this.deps.goalConsentEvent?.(viewer, {
        type: "goal.consent.state",
        sessionId: selection.sessionId,
        selectionId: selection.goalConsentId,
        consent: consent?.card ?? null,
      });
  }

  private readGoalReply(selection: Selection, question: GoalConsentQuestion) {
    const claim = this.deps.readGoalReply?.(selection.sessionId, question);
    const key = goalReplyKey(question, question.text)!;
    if (
      claim?.deviceId === selection.deviceId &&
      claim.questionDigest === goalReplyQuestionDigest(key)
    )
      return claim;
  }

  private refreshGoalConsent(viewer: string, selection: Selection): void {
    if (
      this.selections.get(viewer) !== selection ||
      !selection.goalConsentId ||
      !selection.authority
    )
      return;
    let next: SelectedConsent | undefined;
    try {
      const question = this.readGoalConsent(viewer, selection);
      const previous = selection.consent?.card;
      if (question) {
        if (
          question.goalId === previous?.goalId &&
          question.revision === previous.revision &&
          question.text === previous.text
        )
          return;
        const requestId = randomUUID();
        // A new card issued while the question is open can resume a staged
        // reply from this device. Existing cards retain their own operation.
        const claim = this.readGoalReply(selection, question);
        const recoverable =
          claim?.phase === "recording" &&
          ![...this.selections.values()].some(
            (other) =>
              other !== selection &&
              other.deviceId === selection.deviceId &&
              other.sessionId === selection.sessionId &&
              (other.consent ?? other.previousConsent)?.operationId === claim.operationId,
          );
        next = {
          card: { ...question, requestId },
          operationId: recoverable ? claim.operationId : requestId,
        };
      }
    } catch {
      // A revoked workspace must retire an already visible request.
    }
    if (next || selection.consent) this.publishGoalConsent(viewer, selection, next);
  }

  async replyGoalConsent(event: GoalConsentReply, viewer: string, device: string): Promise<void> {
    const { sessionId, selectionId, requestId, goalId, revision } = event;
    const selection = this.selections.get(viewer);
    const result = (
      ok: boolean,
      receipt?: Extract<GoalConsentEvent, { type: "goal.consent.result" }>["receipt"],
    ) => {
      if (this.deps.authenticated(viewer, device))
        this.deps.goalConsentEvent?.(viewer, {
          type: "goal.consent.result",
          sessionId,
          selectionId,
          requestId,
          ok,
          ...(receipt ? { receipt } : {}),
        });
    };
    const consent =
      (selection?.consent?.card.requestId === requestId ? selection.consent : undefined) ??
      (selection?.previousConsent?.card.requestId === requestId
        ? selection.previousConsent
        : undefined) ??
      selection?.acceptedConsent?.get(requestId);
    if (
      !selection ||
      selection.sessionId !== sessionId ||
      selection.deviceId !== device ||
      selection.goalConsentId !== selectionId ||
      consent?.card.requestId !== requestId ||
      consent.card.goalId !== goalId ||
      consent.card.revision !== revision
    ) {
      result(false);
      return;
    }
    const { card, operationId } = consent;
    const key = goalReplyKey(card, card.text)!;
    const answer = event.decision === "agree" ? "Agree" : "Disagree";
    let acceptedReceipt: ConsentReceipt | undefined;
    const assertReceiptAuthority = () => {
      const authority = this.assertGoalConsentAuthority(viewer, selection);
      if (
        !consent.attempt ||
        selection.owner !== consent.attempt.owner ||
        this.deps.owner(sessionId) !== consent.attempt.owner ||
        this.deps.ownerRevision?.(sessionId) !== consent.attempt.ownerRevision ||
        !this.deps.isExternal(sessionId)
      )
        throw new Error("External Goal receipt authority changed");
      return authority;
    };
    const replyWithReceipt = async () => {
      let receipt: ConsentReceipt | undefined;
      try {
        // A receipt can outlive the provider. The selected device, owner and
        // trusted project must still authorize it when it leaves Main.
        const selectedAuthority = assertReceiptAuthority();
        const current = await this.deps.authority(sessionId);
        current.assertCurrent();
        if (
          assertReceiptAuthority() !== selectedAuthority ||
          current.stamp !== selectedAuthority.stamp
        )
          throw new Error("External Goal receipt project changed");

        const claim = this.readGoalReply(selection, card);
        if (
          claim?.operationId === operationId &&
          claim.phase !== "recording" &&
          claim.decision === answer
        ) {
          receipt = {
            operationId: claim.operationId,
            turnId: claim.runId,
            delivery: claim.phase === "delivered" ? "delivered" : "unknown",
          };
        } else {
          receipt =
            (consent.receipt?.answer === answer ? consent.receipt.value : undefined) ??
            acceptedReceipt;
        }
      } catch {
        /* Disclose no receipt when the original selection loses its authority. */
      }
      if (receipt) {
        consent.receipt = { answer, value: receipt };
        (selection.acceptedConsent ??= new Map()).set(requestId, consent);
      }
      result(!!receipt, receipt);
    };
    const assertConsent = () => {
      const current = this.readGoalConsent(viewer, selection);
      if (
        selection.consent !== consent ||
        !current ||
        current.goalId !== goalId ||
        current.revision !== revision ||
        current.text !== card.text
      )
        throw new Error("This Goal question is no longer open.");
    };
    const flight = consent.inFlight;
    if (flight) {
      if (flight.answer !== answer) {
        result(false);
        return;
      }
      await flight.done;
      await replyWithReceipt();
      return;
    }
    const completion = Promise.withResolvers<void>();
    consent.inFlight = { answer, done: completion.promise };
    try {
      this.refreshGoalConsent(viewer, selection);
      if (selection.consent !== consent) return;
      assertConsent();
      if (this.deps.mirror.runtimeEpoch(sessionId) === undefined) {
        await this.ensureRuntime(viewer, device, sessionId, {
          assertSubmissionCurrent: assertConsent,
        });
      }
      const captured = await this.authorize(viewer, device, sessionId, { bindOwner: "first" });
      const assertOwner = () => {
        assertConsent();
        captured.authority.assertCurrent();
        if (
          this.deps.control()?.epoch !== captured.control.epoch ||
          this.deps.mirror.runtimeEpoch(sessionId) !== captured.runtime ||
          this.deps.owner(sessionId) !== captured.owner ||
          this.deps.ownerRevision?.(sessionId) !== captured.ownerRevision
        )
          throw new Error("External Goal owner changed");
      };
      const hooks = {
        beforeInput: async () => {
          assertOwner();
        },
        assertInputOwner: assertOwner,
        accepted: (receipt?: { operationId: string; sessionId: string; turnId: string }) => {
          if (receipt?.operationId === operationId && receipt.sessionId === sessionId)
            acceptedReceipt = { operationId, turnId: receipt.turnId, delivery: "unknown" };
        },
      };
      assertOwner();
      if (!captured.control.answerRunningGoal)
        throw new Error("External Goal consent is unavailable");
      consent.attempt ??= { owner: captured.owner, ownerRevision: captured.ownerRevision };
      assertReceiptAuthority();
      const answered = await captured.control.answerRunningGoal(
        sessionId,
        key,
        answer,
        captured.owner,
        operationId,
        { hooks, runtimeEpoch: captured.runtime, deviceId: device },
      );
      if (answered) return;
      // Same fallback as the desktop reply card: the provider has reached a
      // turn boundary or parked. The serialized send rechecks the question.
      assertOwner();
      const { promise: accepted, resolve } = Promise.withResolvers<void>();
      const turn = captured.control.send(
        sessionId,
        {
          text: answer,
          displayText: answer,
          goalReplyKey: key,
          clientMessageId: operationId,
          goalConsentDeviceId: device,
        },
        captured.owner,
        { goalId, revision },
        {
          ...hooks,
          accepted: (receipt) => {
            hooks.accepted(receipt);
            resolve();
          },
        },
      );
      const settled = () => resolve();
      void turn.then(settled, settled);
      await accepted;
    } catch {
      /* A failed response can still have a durable acceptance receipt. */
    } finally {
      try {
        await replyWithReceipt();
      } finally {
        consent.inFlight = undefined;
        completion.resolve();
        this.refreshGoalConsent(viewer, selection);
      }
    }
  }

  async replayApprovals(
    viewer: string | undefined,
    device: string | undefined,
    sessionId: string,
  ): Promise<void> {
    // A read selection may have no running runtime; it grants no approval authority.
    if (!this.deps.approvals?.()?.hasPendingSession(sessionId)) return;
    try {
      const current = await this.authorize(viewer, device, sessionId, { bindOwner: "current" });
      current.authority.assertCurrent();
      for (const pending of this.deps.approvals?.()?.pendingForSession(sessionId, current.owner) ??
        [])
        this.showApproval(viewer!, current.selection, {
          type: "requested",
          ...pending,
          ownerWebContentsId: current.owner,
        });
    } catch (error) {
      dlog("external-runtime", "approval.phone_replay_failed", { sessionId, error: String(error) });
    }
  }

  private showApproval(viewer: string, selection: Selection, event: ExternalApprovalEvent): void {
    (selection.shownApprovals ??= new Set()).add(event.requestId);
    this.deps.approvalEvent?.(viewer, event);
  }

  async mirrorApproval(event: ExternalApprovalEvent): Promise<void> {
    if (event.ownerWebContentsId === undefined) return;
    const deliveries = await Promise.allSettled(
      [...this.selections]
        .filter(([, selection]) => selection.sessionId === event.sessionId)
        .map(async ([viewer, selection]) => {
          if (event.type === "resolved") {
            // Stop tears down the runtime before asynchronous mirroring finishes.
            // Retiring a card needs the original selected viewer, not a live CLI.
            this.assertSelection(viewer, selection.deviceId, selection);
            const shown = selection.shownApprovals?.delete(event.requestId);
            if (shown || selection.owner === event.ownerWebContentsId)
              this.deps.approvalEvent?.(viewer, event);
            return;
          }
          const current = await this.authorize(viewer, selection.deviceId, event.sessionId, {
            bindOwner: "current",
          });
          current.authority.assertCurrent();
          if (current.owner !== event.ownerWebContentsId) return;
          if (
            !this.deps
              .approvals?.()
              ?.pendingForSession(event.sessionId, current.owner)
              .some((item) => item.requestId === event.requestId)
          )
            return;
          this.showApproval(viewer, selection, event);
        }),
    );
    for (const delivery of deliveries)
      if (delivery.status === "rejected")
        dlog("external-runtime", "approval.phone_push_failed", {
          sessionId: event.sessionId,
          requestId: event.requestId,
          type: event.type,
          error: String(delivery.reason),
        });
  }

  /** `via`: the phone that answered, named when the approval log records it. */
  async respondApproval(
    viewer: string | undefined,
    device: string | undefined,
    sessionId: string,
    requestId: string,
    decision: ExternalApprovalDecision,
    via?: ApprovalLogViaSource,
  ): Promise<boolean> {
    const current = await this.authorize(viewer, device, sessionId, { bindOwner: "current" });
    current.authority.assertCurrent();
    return (
      this.deps
        .approvals?.()
        ?.settleForSession(sessionId, requestId, decision, current.owner, via) ?? false
    );
  }

  async stop(
    viewer: string | undefined,
    device: string | undefined,
    sessionId: string,
    expectedRunId?: string,
  ): Promise<boolean> {
    const captured = await this.authorize(viewer, device, sessionId, { bindOwner: "current" });
    const run = this.deps.mirror.captureActiveRun(sessionId, captured.owner);
    if (!run || (expectedRunId !== undefined && run.runId !== expectedRunId)) return false;
    const final = await this.authorize(viewer, device, sessionId, { bindOwner: "current" });
    if (
      final.selection !== captured.selection ||
      final.runtime !== captured.runtime ||
      final.owner !== captured.owner
    )
      throw new Error("External cancel authority changed");
    final.authority.assertCurrent();
    await captured.control.interrupt(sessionId, captured.owner, run);
    return true;
  }
}
