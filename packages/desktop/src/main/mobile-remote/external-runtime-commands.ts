import { PROVIDER_KINDS } from "@cjhyy/code-shell-core/internal";
import { randomUUID } from "node:crypto";
import { parseExternalRuntimeModelKey } from "../../shared/external-runtime-models.js";
import type { ApprovalLogViaSource } from "../../shared/approval-log.js";
import type { ExternalRuntimeControl, ExternalRuntimeMirror } from "../external-runtime-control.js";
import type {
  DispatchMobileChatTurnInput,
  MobileClientEvent,
} from "@cjhyy/code-shell-server/mobile-remote";
import type { InputAttachmentMeta } from "@cjhyy/code-shell-server/storage";
import type {
  ExternalApprovalDecision,
  ExternalApprovalEvent,
  ExternalRuntimeApprovals,
} from "../external-runtime-approvals.js";

/** Mirrors external-runtime-service's EXTERNAL_RUNTIME_CONFIGURATION_LOCKED
 * (kept local so this module stays free of the service's runtime imports). */
const EXTERNAL_RUNTIME_CONFIGURATION_LOCKED = "EXTERNAL_RUNTIME_CONFIGURATION_LOCKED";

/** Persisted provider identity survives a missing/invalid model key. */
export function isPersistedExternalRuntime(
  state: { provider?: string; model?: string } | undefined,
): boolean {
  return (
    state?.provider === "codex" ||
    state?.provider === "claude-code" ||
    (!(state?.provider && Object.hasOwn(PROVIDER_KINDS, state.provider)) &&
      !!parseExternalRuntimeModelKey(state?.model))
  );
}

export function persistedExternalRuntimeModelKey(
  state: { provider?: string; model?: string } | undefined,
): string | undefined {
  if (!isPersistedExternalRuntime(state)) return undefined;
  if (parseExternalRuntimeModelKey(state?.model)) return state?.model;
  if (state?.provider === "codex" || state?.provider === "claude-code")
    return `${state.provider}/${state.model ?? ""}`;
  return undefined;
}

type Authority = {
  stamp: string;
  cwd: string;
  mainRoot?: string;
  projectId?: string | null;
  rootId?: string | null;
  assertCurrent: () => void;
};
type Selection = {
  token: string;
  sessionId: string;
  deviceId: string;
  external: boolean;
  authority?: Authority;
  owner?: number;
  fresh?: boolean;
};
export interface MobileRuntimeStart {
  sessionId: string;
  cwd: string;
  mainRoot?: string;
  modelKey: string;
  permissionMode?: "default" | "acceptEdits" | "bypassPermissions";
  owner?: number;
  assertCurrent: () => void;
}
export interface MobileExternalRuntimeCommandsDeps {
  authenticated: (viewer: string, device: string) => boolean;
  authority: (sessionId: string) => Promise<Authority>;
  owner: (sessionId: string) => number | undefined;
  ownerRevision?: (sessionId: string) => unknown;
  control: () =>
    | (Pick<ExternalRuntimeControl, "epoch" | "isEnabled" | "send" | "interrupt"> &
        Partial<Pick<ExternalRuntimeControl, "stop">>)
    | null;
  mirror: Pick<ExternalRuntimeMirror, "runtimeEpoch" | "getCwd" | "captureActiveRun"> &
    Partial<Pick<ExternalRuntimeMirror, "isSessionRunning">>;
  isExternal: (sessionId: string) => boolean;
  exists: (sessionId: string) => boolean;
  attachmentPath: (path: string, cwd: string) => Promise<string>;
  modelKey?: (sessionId: string) => string | undefined;
  startRuntime?: (request: MobileRuntimeStart) => Promise<void>;
  approvals?: () => ExternalRuntimeApprovals | null;
  approvalEvent?: (viewer: string, event: ExternalApprovalEvent) => void;
}

/** Independent command authority from the paired socket, never a recovery/read grant. */
export class MobileExternalRuntimeCommands {
  private readonly selections = new Map<string, Selection>();
  // A retired external selection cannot become a native producer merely
  // because its state disappeared or was recreated under the same ID.
  private readonly externalRoutes = new Map<string, string>();
  /** Per-Session startup queue; a later preparation waits for the earlier one. */
  private readonly preparing = new Map<string, Promise<void>>();
  constructor(private readonly deps: MobileExternalRuntimeCommandsDeps) {}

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
      token: randomUUID(),
      sessionId,
      deviceId: device,
      external: false,
      fresh: true,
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
    // Other tabs still hold an external route to this Session; they re-select.
    for (const [other, routed] of this.externalRoutes)
      if (routed === sessionId) this.externalRoutes.delete(other);
    for (const [other, held] of this.selections)
      if (other !== viewer && held.sessionId === sessionId) this.revoke(other);
  }

  revoke(viewer: string, releaseRoute = false): void {
    this.selections.delete(viewer);
    if (releaseRoute) this.externalRoutes.delete(viewer);
  }

  /** A checkpoint retires every tab's prior command route for this Session. */
  revokeSession(sessionId: string): void {
    for (const [viewer, selection] of this.selections) {
      if (selection.sessionId === sessionId) this.revoke(viewer, true);
    }
    for (const [viewer, routed] of this.externalRoutes) {
      if (routed === sessionId) this.externalRoutes.delete(viewer);
    }
  }

  /** Capture a selected tab without starting a runtime or granting a new producer. */
  captureSelectedAuthority(viewer: string, device: string, sessionId: string) {
    const selection = this.selections.get(viewer);
    if (
      !selection ||
      selection.deviceId !== device ||
      selection.sessionId !== sessionId ||
      !selection.authority
    )
      throw new Error("Session selection unavailable");
    const authority = selection.authority;
    const owner = this.deps.owner(sessionId);
    const assertCurrent = () => {
      this.assertSelection(viewer, device, selection);
      if (selection.authority !== authority || this.deps.owner(sessionId) !== owner)
        throw new Error("Session selection authority changed");
    };
    assertCurrent();
    return {
      key: selection.token,
      stamp: authority.stamp,
      cwd: authority.cwd,
      owner,
      assertCurrent,
    };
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
        event.type === "session.recovery.cancel" ||
        ["room.open", "room.create", "room.send", "ccRoom.openSession"].includes(event.type)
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
      token: randomUUID(),
      sessionId: event.sessionId,
      deviceId: device,
      external,
    };
    this.selections.set(viewer, selection);
    try {
      const authority = await this.deps.authority(event.sessionId);
      if (this.selections.get(viewer) !== selection || !this.deps.authenticated(viewer, device))
        return;
      if (!external) this.externalRoutes.delete(viewer);
      selection.authority = authority;
      selection.owner = this.deps.owner(event.sessionId);
    } catch {
      if (this.selections.get(viewer) === selection) this.revoke(viewer);
    }
  }

  private async authorize(
    viewer: string | undefined,
    device: string | undefined,
    sessionId: string,
  ) {
    const selection = viewer ? this.selections.get(viewer) : undefined;
    if (
      !viewer ||
      !device ||
      !selection?.authority ||
      selection.sessionId !== sessionId ||
      selection.deviceId !== device ||
      !this.deps.authenticated(viewer, device) ||
      selection.owner === undefined
    )
      throw new Error("External command selection unavailable");
    const control = this.deps.control();
    const runtime = this.deps.mirror.runtimeEpoch(sessionId);
    if (!control || runtime === undefined)
      throw new Error("Start this external runtime in its Desktop owner first");
    const current = await this.deps.authority(sessionId);
    if (
      this.selections.get(viewer) !== selection ||
      !this.deps.authenticated(viewer, device) ||
      current.stamp !== selection.authority.stamp ||
      this.deps.owner(sessionId) !== selection.owner ||
      this.deps.control()?.epoch !== control.epoch ||
      this.deps.mirror.runtimeEpoch(sessionId) !== runtime ||
      this.deps.mirror.getCwd(sessionId, selection.owner) !== current.cwd
    )
      throw new Error("External command authority changed");
    return { selection, control, runtime, owner: selection.owner, authority: current };
  }

  async prepare(
    viewer: string | undefined,
    device: string | undefined,
    sessionId: string,
    options?: {
      modelKey?: string;
      permissionMode?: MobileRuntimeStart["permissionMode"];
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
    if (this.deps.startRuntime) await this.ensureRuntime(viewer, device, sessionId, options);
    const captured = await this.authorize(viewer, device, sessionId);
    const submit: NonNullable<DispatchMobileChatTurnInput["submit"]> = async (request) => {
      // Server staging supplies trusted metadata, never client-specified absolute paths.
      const metas = (request.params.attachments ?? []) as InputAttachmentMeta[];
      const attachments = await Promise.all(
        metas.map(async (meta) => ({
          path: await this.deps.attachmentPath(meta.absPath, captured.authority.cwd),
          kind: "image" as const,
          mime: meta.mime,
        })),
      );
      let expired = false;
      return new Promise((resolve) => {
        let settled = false;
        const finish = (result: { ok: true } | { ok: false; message: string }) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(result);
        };
        const timer = setTimeout(() => {
          expired = true;
          finish({
            ok: false,
            message: "External input was not accepted before the queue deadline",
          });
        }, 5_000);
        const task = captured.control.send(
          sessionId,
          {
            text: String(request.params.task ?? ""),
            ...(typeof request.params.modelTraceSource === "string" &&
            /^panel:[a-z][a-z0-9-]{0,63}$/.test(request.params.modelTraceSource)
              ? { modelTraceSource: request.params.modelTraceSource }
              : {}),
            // The actual canonical input is published with its journal cursor, including attachments-only.
            displayText: String(request.params.task ?? "") || "图片",
            clientMessageId: String(request.params.clientMessageId),
            attachments,
            ...(attachments.length
              ? {
                  transcriptContent: `${String(request.params.task ?? "")}\n\n<attached-image-paths>\n${attachments.map((item) => item.path).join("\n")}\n</attached-image-paths>`,
                }
              : {}),
          },
          captured.owner,
          undefined,
          {
            beforeInput: async () => {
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
              // Path validation awaits; check the socket/selection/runtime again before returning to send.
              const final = await this.authorize(viewer, device, sessionId);
              if (
                expired ||
                final.selection !== captured.selection ||
                final.runtime !== captured.runtime
              )
                throw new Error("External queued submission was revoked");
            },
            assertInputOwner: () => {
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
            },
            accepted: () => finish({ ok: true }),
          },
        );
        void task.then(
          () => finish({ ok: false, message: "External input was not accepted" }),
          () =>
            finish({
              ok: false,
              message: "External submission rejected; recover history before retrying",
            }),
        );
      });
    };
    return { ...captured.authority, submit, modelKey: this.deps.modelKey?.(sessionId) };
  }

  async replayApprovals(
    viewer: string | undefined,
    device: string | undefined,
    sessionId: string,
  ): Promise<void> {
    try {
      const current = await this.authorize(viewer, device, sessionId);
      current.authority.assertCurrent();
      for (const pending of this.deps.approvals?.()?.pendingForSession(sessionId, current.owner) ??
        [])
        this.deps.approvalEvent?.(viewer!, {
          type: "requested",
          ...pending,
          ownerWebContentsId: current.owner,
        });
    } catch {
      /* A read selection may have no running runtime; it grants no approval authority. */
    }
  }

  async mirrorApproval(event: ExternalApprovalEvent): Promise<void> {
    await Promise.allSettled(
      [...this.selections]
        .filter(([, selection]) => selection.sessionId === event.sessionId)
        .map(async ([viewer, selection]) => {
          if (event.type === "resolved") {
            // Stop tears down the runtime before asynchronous mirroring finishes.
            // Retiring a card needs the original selected viewer, not a live CLI.
            this.assertSelection(viewer, selection.deviceId, selection);
            if (selection.owner === event.ownerWebContentsId)
              this.deps.approvalEvent?.(viewer, event);
            return;
          }
          const current = await this.authorize(viewer, selection.deviceId, event.sessionId);
          current.authority.assertCurrent();
          if (current.owner !== event.ownerWebContentsId) return;
          if (
            !this.deps
              .approvals?.()
              ?.pendingForSession(event.sessionId, current.owner)
              .some((item) => item.requestId === event.requestId)
          )
            return;
          this.deps.approvalEvent?.(viewer, event);
        }),
    );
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
    const current = await this.authorize(viewer, device, sessionId);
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
  ): Promise<void> {
    const captured = await this.authorize(viewer, device, sessionId);
    const run = this.deps.mirror.captureActiveRun(sessionId, captured.owner);
    if (!run) return;
    const final = await this.authorize(viewer, device, sessionId);
    if (final.selection !== captured.selection || final.runtime !== captured.runtime)
      throw new Error("External cancel authority changed");
    final.authority.assertCurrent();
    await captured.control.interrupt(sessionId, captured.owner, run);
  }
}
