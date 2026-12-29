import React, { useLayoutEffect, useMemo, useRef } from "react";

import { PanelArea } from "../panels/PanelArea";
import {
  PanelTerminalFocus,
  returnFromLauncher,
  type PanelTerminalTarget,
} from "../panels/panelTerminalNavigation";
import { DesktopConsoleStartup } from "../panels/desktopConsoleStartup";
import { QuickChatPanelHost } from "../panels/QuickChatPanelHost";
import type { DesktopBuiltinPanelAppHost } from "../panels/DesktopBuiltinPanelApp";
import {
  QUICK_CHAT_PANEL_APP_ID,
  type QuickChatPanelAppService,
} from "../panels/apps/quickChatPanelApp";
import { anchorsIn, type AnchorsByBucket } from "../chat/anchorBuckets";
import type { ImageAttachment } from "../chat/attachments";
import type { QuickChatImageComposer } from "../chat/useQuickChatImages";
import {
  toCorePermissionMode,
  toExternalRuntimePermission,
  type PermissionMode,
} from "../chat/PermissionPill";
import { quickChatTabKey, type QuickChatSessionRef } from "../quickChatSession";
import { panelBindingModelKey } from "./sessionModelRoute";
import type { TrackedProject } from "../projects";
import type { ApprovalRequestEnvelope } from "../../preload/types";
import type { MainChatLocalMap } from "./mainChatLocal";
import type { AskUserAnswerHandler } from "../types";
import type { ApproveChoice, ApprovePathScope } from "../approvals/approvalDecision";
import {
  emptyPanelBucketState,
  EMPTY_ATTACHMENTS,
  parsePanelBucket,
  type PanelBucketState,
} from "./appUtils";

import type { PanelPreloads } from "./usePanelPreloads";

interface SessionPanelDockProps {
  preloads?: PanelPreloads;
  panelBuckets: string[];
  panelByBucket: Record<string, PanelBucketState>;
  activeBucket: string;
  isChatView: boolean;
  /** Only a resolved local runtime may mount a previously unseen bucket. */
  localPanelsReady?: boolean;
  /** The shared app host owns the TopBar opener used after the focused last tab closes. */
  onRestorePanelFocus?: () => void;
  projects: TrackedProject[];
  updatePanelBucket: (
    bucket: string,
    updater: (state: PanelBucketState) => PanelBucketState,
  ) => void;
  onRevealConsumed: (bucket: string, nonce: number) => void;
  onOpenCliSessionConsumed: (bucket: string, nonce: number) => void;
  panelWidth: number;
  beginPanelResize: (startX: number, startWidth: number, target: HTMLElement) => void;
  onAttachImage: (path: string) => void;
  anchorsByBucket: AnchorsByBucket;
  removeAnchor: (id: string) => void;
  updateAnchorComment: (id: string, comment: string) => void;
  resolveEngineSessionIdForBucket: (bucket: string) => string | undefined;
  quickChatSessions: Record<string, QuickChatSessionRef>;
  setBusyForKey: (bucket: string, busy: boolean) => void;
  /** Main-chat Goal control state, by conversation. */
  mainChat: MainChatLocalMap;
  busyKeys: Set<string>;
  approvalForBucket: (bucket: string) => ApprovalRequestEnvelope | null;
  noRepoCwd: string | null;
  permissionOverrides: Record<string, PermissionMode>;
  defaultPermissionMode: PermissionMode | null;
  modelOverrides: Record<string, string>;
  defaultSessionModelKey: string | null;
  quickChatDrafts: Record<string, string>;
  quickChatAttachments: Record<string, ImageAttachment[]>;
  quickChatImageComposer: (session: QuickChatSessionRef) => QuickChatImageComposer;
  imageDetail: "low" | "standard" | "high" | undefined;
  ensureQuickChatSession: (ownerBucket: string, tabId: string, cwd: string | null) => void;
  activeWorkspace?: string | null;
  restartQuickChatSession: (session: QuickChatSessionRef) => void;
  setQuickChatDraft: React.ComponentProps<typeof QuickChatPanelHost>["onDraftChange"];
  setQuickChatAttachmentState: React.ComponentProps<
    typeof QuickChatPanelHost
  >["onAttachmentsChange"];
  sendQuickChat: React.ComponentProps<typeof QuickChatPanelHost>["onSend"];
  stop: React.ComponentProps<typeof QuickChatPanelHost>["onStop"];
  handleAskUserAnswer: AskUserAnswerHandler;
  decideEnvelope: (
    env: ApprovalRequestEnvelope,
    decision: "approve" | "deny",
    reason?: string,
    scope?: ApproveChoice,
    pathScope?: ApprovePathScope,
  ) => void;
}

interface BucketCallbacks {
  onReturnToTerminal: (target: PanelTerminalTarget) => void;
  onClose: () => void;
  onRevealConsumed: (nonce: number) => void;
  onOpenCliSessionConsumed: (nonce: number) => void;
  setTabs: React.ComponentProps<typeof PanelArea>["setTabs"];
  setActiveId: React.ComponentProps<typeof PanelArea>["setActiveId"];
}

/**
 * Keeps every session-owned panel body mounted while only one dock is visible.
 *
 * App re-renders on every stream batch and composer keystroke. PanelArea is
 * memoized, so everything handed to it must keep its identity unless its value
 * changed: callbacks are stable wrappers that call the latest props.
 */
export function SessionPanelDock(props: SessionPanelDockProps) {
  // Assigned during render: the built-in app host renders Quick Chat content
  // from these props inside the same render pass.
  const latest = useRef(props);
  latest.current = props;
  const localPanelsReady = props.localPanelsReady ?? true;
  const bucketCallbacks = useRef(new Map<string, BucketCallbacks>());
  // The user's first dock click gives the welcome screen a draft ID. Preserve
  // only a project-only standby tree, never move saved tabs between Sessions.
  const mounted = useRef(
    new Map<
      string,
      { key: string; identity: string; admittedReal: boolean; standbyRoot?: string }
    >(),
  );
  const instance = useRef(0);
  let nextInstance = instance.current;
  const plans = new Map(
    Object.entries(props.preloads ?? {}).map(([source, plan]) => {
      const draft = plan.firstDraftBucket;
      const transfer =
        plan.sessionId === null &&
        draft &&
        props.panelBuckets.includes(draft) &&
        parsePanelBucket(draft).projectId === parsePanelBucket(source).projectId &&
        (mounted.current.has(draft) || (props.activeBucket === draft && localPanelsReady));
      return [transfer ? draft : source, { plan, source }] as const;
    }),
  );
  const buckets = new Set([...props.panelBuckets, ...plans.keys()]);
  const targets = [...buckets].flatMap((bucket) => {
    const { projectId } = parsePanelBucket(bucket);
    const project = projectId
      ? (props.projects.find((candidate) => candidate.id === projectId) ?? null)
      : null;
    const engineSessionId = props.resolveEngineSessionIdForBucket(bucket) ?? null;
    const identity = JSON.stringify([engineSessionId, project?.path ?? null]);
    if (projectId && !project) return [];
    const previous = mounted.current.get(bucket);
    const mayMount = localPanelsReady && bucket === props.activeBucket;
    // A standby guest never admits the bucket's saved tabs or terminals.
    const admittedReal =
      props.panelBuckets.includes(bucket) &&
      (mayMount || (previous?.admittedReal === true && previous.identity === identity));
    const selected = plans.get(bucket);
    const plan = selected?.plan;
    const claiming =
      selected &&
      selected.source !== bucket &&
      admittedReal &&
      engineSessionId === parsePanelBucket(bucket).sessionId;
    const prepared =
      plan && (plan.sessionId === engineSessionId || claiming) && plan.projectPath === project?.path
        ? plan.panels
        : undefined;
    if (!admittedReal && !prepared?.length) return [];
    const standby = claiming && prepared ? mounted.current.get(selected.source) : undefined;
    const key =
      previous?.identity === identity
        ? previous.key
        : standby?.standbyRoot && standby.standbyRoot === project?.path
          ? standby.key
          : String(++nextInstance);
    const standbyRoot =
      !admittedReal && !engineSessionId && !parsePanelBucket(bucket).sessionId
        ? project?.path
        : undefined;
    return [
      {
        bucket,
        project,
        engineSessionId,
        identity,
        admittedReal,
        prepared,
        key,
        standbyRoot,
        welcomeDraft: Boolean(claiming && prepared),
      },
    ];
  });
  // Remember only committed bodies. An abandoned ready render must not admit a
  // new bucket that a later pending/cloud render would otherwise mount.
  useLayoutEffect(() => {
    instance.current = nextInstance;
    mounted.current = new Map(
      targets.map(({ bucket, key, identity, standbyRoot, admittedReal }) => [
        bucket,
        { key, identity, standbyRoot, admittedReal },
      ]),
    );
    for (const bucket of bucketCallbacks.current.keys())
      if (!mounted.current.has(bucket)) bucketCallbacks.current.delete(bucket);
  });

  const callbacksFor = (bucket: string): BucketCallbacks => {
    let callbacks = bucketCallbacks.current.get(bucket);
    if (!callbacks) {
      callbacks = {
        onReturnToTerminal: (target) => {
          const current = latest.current;
          if (
            current.activeBucket !== bucket ||
            !current.isChatView ||
            current.localPanelsReady === false
          )
            return;
          current.updatePanelBucket(bucket, (state) => returnFromLauncher(state, target));
        },
        onClose: () =>
          latest.current.updatePanelBucket(bucket, (state) => ({
            ...state,
            open: false,
            requestNonce: state.requestNonce + 1,
            requestKind: null,
            terminalFocus: undefined,
            startupSettings: undefined,
            desktopConsoles: undefined,
            openUrl: undefined,
            openCliSession: undefined,
          })),
        onRevealConsumed: (nonce) => latest.current.onRevealConsumed(bucket, nonce),
        onOpenCliSessionConsumed: (nonce) => latest.current.onOpenCliSessionConsumed(bucket, nonce),
        setTabs: (next) =>
          latest.current.updatePanelBucket(bucket, (state) => {
            const tabs = typeof next === "function" ? next(state.tabs) : next;
            const activeId =
              state.activeId && tabs.some((tab) => tab.id === state.activeId)
                ? state.activeId
                : (tabs[0]?.id ?? null);
            return { ...state, tabs, activeId };
          }),
        setActiveId: (next) =>
          latest.current.updatePanelBucket(bucket, (state) => ({
            ...state,
            activeId: typeof next === "function" ? next(state.activeId) : next,
          })),
      };
      bucketCallbacks.current.set(bucket, callbacks);
    }
    return callbacks;
  };

  const shared = useMemo(
    () => ({
      onRestoreFocus: () => latest.current.onRestorePanelFocus?.(),
      onResizeStart: (startX: number, startWidth: number, target: HTMLElement) =>
        latest.current.beginPanelResize(startX, startWidth, target),
      onAttachImage: (path: string) => latest.current.onAttachImage(path),
      removeAnchor: (id: string) => latest.current.removeAnchor(id),
      updateAnchorComment: (id: string, comment: string) =>
        latest.current.updateAnchorComment(id, comment),
    }),
    [],
  );

  const builtinPanelAppHost = useMemo<DesktopBuiltinPanelAppHost>(
    () => ({
      getService(appId) {
        if (appId !== QUICK_CHAT_PANEL_APP_ID) return undefined;
        const service: QuickChatPanelAppService = {
          ensure: ({ bucket: ownerBucket, tabId, cwd }) => {
            const props = latest.current;
            const workspace = ownerBucket === props.activeBucket ? props.activeWorkspace : null;
            props.ensureQuickChatSession(ownerBucket, tabId, workspace ?? cwd ?? props.noRepoCwd);
          },
          // A dock remount (including materializing a draft) is not a tab
          // close. usePanelBuckets releases views when their tabs disappear.
          release: () => {},
          render: (context) => {
            const props = latest.current;
            const ownerBucket = context.bucket;
            const { tabId, cwd } = context;
            const key = quickChatTabKey(ownerBucket, tabId);
            const session = props.quickChatSessions[key];
            const questions = session ? (props.mainChat[session.bucket]?.messages ?? []) : [];
            const busy = session ? props.busyKeys.has(session.bucket) : false;
            const approval = session ? props.approvalForBucket(session.bucket) : null;
            const quickCwd = cwd ?? props.noRepoCwd;
            return (
              <QuickChatPanelHost
                cwd={quickCwd}
                session={session}
                questions={questions}
                setBusyForKey={props.setBusyForKey}
                busy={busy}
                draft={session ? (props.quickChatDrafts[session.bucket] ?? "") : ""}
                attachments={
                  session
                    ? (props.quickChatAttachments[session.bucket] ?? EMPTY_ATTACHMENTS)
                    : EMPTY_ATTACHMENTS
                }
                imageComposer={session ? props.quickChatImageComposer(session) : undefined}
                imageDetail={props.imageDetail}
                onRetry={props.restartQuickChatSession}
                onDraftChange={props.setQuickChatDraft}
                onAttachmentsChange={props.setQuickChatAttachmentState}
                onSend={props.sendQuickChat}
                onStop={props.stop}
                onAskUserAnswer={props.handleAskUserAnswer}
                pendingApproval={approval}
                onApprovalDecide={
                  approval
                    ? (decision, reason, scope, pathScope) =>
                        props.decideEnvelope(approval, decision, reason, scope, pathScope)
                    : undefined
                }
              />
            );
          },
        };
        return service;
      },
    }),
    [],
  );

  // Quick Chat content depends on App state the host reads from `latest`.
  // A bucket that owns a Quick Chat session re-renders with every dock render,
  // as before; every other bucket re-renders only when its own props change.
  const quickChatOwners = new Set(
    Object.values(props.quickChatSessions).map((session) => session.ownerBucket),
  );
  const renderToken = {};

  return targets.map((target) => {
    const {
      bucket: panelBucket,
      project: panelProject,
      engineSessionId: panelEngineSessionId,
      key,
    } = target;
    const panelState =
      (target.admittedReal ? props.panelByBucket[panelBucket] : undefined) ??
      emptyPanelBucketState();
    const isActivePanelBucket = panelBucket === props.activeBucket;
    const hidden =
      !localPanelsReady || !isActivePanelBucket || !props.isChatView || !panelState.open;
    const keepActiveBodyLive =
      panelState.open && (!localPanelsReady || !isActivePanelBucket || !props.isChatView);
    const uiPermissionMode =
      props.permissionOverrides[panelBucket] ?? props.defaultPermissionMode ?? "default";
    // Same derivation as the chat send in useRunController: main keys external
    // runtime reuse on these values, so a Panel submission that computed them
    // differently would restart the live Codex/Claude thread.
    const panelPermission = toExternalRuntimePermission(toCorePermissionMode(uiPermissionMode));
    const panelHasGoal = Boolean(props.mainChat[panelBucket]?.activeGoal);
    const callbacks = callbacksFor(panelBucket);
    const settings = panelState.startupSettings;

    const area = (
      <PanelArea
        preloads={target.prepared}
        welcomeDraft={target.welcomeDraft}
        hidden={hidden}
        keepActiveBodyLive={keepActiveBodyLive}
        onRestoreFocus={props.onRestorePanelFocus ? shared.onRestoreFocus : undefined}
        projectPath={panelProject?.path ?? null}
        project={panelProject}
        onClose={callbacks.onClose}
        onReturnToTerminal={callbacks.onReturnToTerminal}
        requestNonce={panelState.requestNonce}
        requestKind={panelState.requestKind}
        startupSettingsRequest={
          settings &&
          settings.tabId === panelState.activeId &&
          settings.projectPath === panelProject?.path &&
          settings.nonce === panelState.requestNonce
            ? settings.nonce
            : undefined
        }
        reviewFiles={panelState.reviewFiles}
        reviewDiff={panelState.reviewDiff}
        reviewCapture={panelState.reviewCapture}
        revealFile={panelState.revealFile}
        onRevealConsumed={callbacks.onRevealConsumed}
        openUrl={panelState.openUrl}
        openCliSession={panelState.openCliSession}
        subagentSelection={panelState.subagentSelection}
        onOpenCliSessionConsumed={callbacks.onOpenCliSessionConsumed}
        width={props.panelWidth}
        onResizeStart={shared.onResizeStart}
        onAttachImage={shared.onAttachImage}
        browserAnchors={anchorsIn(props.anchorsByBucket, panelBucket)}
        onRemoveBrowserAnchor={isActivePanelBucket ? shared.removeAnchor : undefined}
        onUpdateBrowserAnchor={isActivePanelBucket ? shared.updateAnchorComment : undefined}
        engineSessionId={panelEngineSessionId}
        busy={props.busyKeys.has(panelBucket)}
        modelKey={panelBindingModelKey(
          props.modelOverrides[panelBucket],
          props.defaultSessionModelKey,
        )}
        permissionMode={panelPermission.permissionMode}
        planMode={panelPermission.planMode}
        hasGoal={panelHasGoal}
        tabs={panelState.tabs}
        setTabs={callbacks.setTabs}
        activeId={panelState.activeId}
        setActiveId={callbacks.setActiveId}
        builtinPanelAppHost={builtinPanelAppHost}
        builtinContentToken={quickChatOwners.has(panelBucket) ? renderToken : undefined}
        bucket={panelBucket}
      />
    );
    const targetTab = panelState.terminalFocus;
    const focus =
      !hidden && targetTab && targetTab.dockId === panelState.activeId
        ? {
            target: targetTab,
            consume: () =>
              latest.current.updatePanelBucket(panelBucket, (state) =>
                state.terminalFocus === targetTab ? { ...state, terminalFocus: undefined } : state,
              ),
          }
        : null;
    const request = panelState.desktopConsoles;
    const boot =
      request && !hidden && !panelState.requestNonce
        ? {
            request,
            consume: () =>
              latest.current.updatePanelBucket(panelBucket, (state) =>
                state.desktopConsoles === request
                  ? { ...state, desktopConsoles: undefined }
                  : state,
              ),
          }
        : null;
    return (
      <PanelTerminalFocus.Provider key={key} value={focus}>
        <DesktopConsoleStartup.Provider value={boot}>{area}</DesktopConsoleStartup.Provider>
      </PanelTerminalFocus.Provider>
    );
  });
}
