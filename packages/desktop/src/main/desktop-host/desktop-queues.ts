import {
  SessionQueueDispatcher,
  type SessionDirectoryService,
} from "@cjhyy/code-shell-host/session-v2";
import { isExternalRuntimeModelKey } from "@cjhyy/code-shell-core/browser/session";
import { buildItemHandoff } from "../../shared/session-handoff.js";
import { sessionV3, unassignedSessionProject } from "@cjhyy/code-shell-core/session-v2";
import {
  admittedRunFields,
  ownerRunFieldsThrough,
  type AdmitRun,
} from "../run-admission-client.js";
import type { HostRequestContext } from "./authority.js";
import { boundSessionInputs, openAnswer, type HostRunFields } from "./bound-session-inputs.js";
import type { bindHostWorker } from "./host-worker.js";
import type { DesktopSessionRuntime } from "./session-runtime.js";
import type {
  NativeInputDispatch,
  SessionReadAuthority,
  sessionV2Methods,
} from "./session-v2-methods.js";

export function desktopQueues(deps: {
  sessions: ReturnType<typeof sessionV2Methods>;
  service: SessionDirectoryService;
  hostId(): Promise<string>;
  authority: SessionReadAuthority;
  idle(id: string): Promise<boolean>;
  admit: AdmitRun;
  window(id: string): HostRequestContext | undefined;
  /** The turn this Session is running now. */
  running(id: string): string | undefined;
  append: DesktopSessionRuntime["append"];
  worker(): ReturnType<typeof bindHostWorker> | undefined;
  notify: Parameters<typeof boundSessionInputs>[0]["notify"];
}) {
  const { sessions, hostId, idle, authority } = deps;
  const fields = ownerRunFieldsThrough(deps.admit);
  const ready = () => !!deps.worker()?.hasLiveWorker();
  const startWorker = () => deps.worker()?.requestStart();
  async function dispatch(
    ...[params, context, owner, limits]: [
      ...Parameters<NativeInputDispatch>,
      owner: boolean,
      limits?: HostRunFields,
    ]
  ) {
    const { modelPin, ownPermission, ...narrower } = limits ?? {};
    for (;;) {
      const sessionId = String(params.sessionId);
      // A reply from anyone but the owner is held to accepting edits.
      const settings = ownPermission
        ? await admittedRunFields(deps.admit, { sessionId, version: 3, requested: {} }, modelPin)
        : await fields(sessionId, owner ? true : undefined);
      const pending = context.progress.pendingStop?.();
      if (pending) {
        await pending;
        continue;
      }
      const worker = deps.worker();
      if (!worker) throw Error("Worker is unavailable");
      return worker.sendBoundInput({ ...params, ...settings, ...narrower }, context);
    }
  }
  const bound = boundSessionInputs({
    sessions,
    hostId,
    idle,
    notify: deps.notify,
    ready,
    startWorker,
    dispatch,
    authority: { ...authority, key: "im-bound", principal: "im-bound", visible: () => true },
  });
  const local = { ...authority, hostClaim: true as const };
  async function queuedContext(projectId: string, sessionId: string) {
    const project = (await local.projects(projectId)).find((p) => p.id === projectId);
    const root = project?.roots.find((r) => r.primary) ?? project?.roots[0];
    if (!root) throw Error("Session project unavailable");
    const snapshot = await sessions.directorySnapshot(local, projectId);
    const rows = snapshot.sessions.filter(
      (row) => row.projectId === projectId && !row.archivedAt && !row.parentSessionId,
    );
    const sender = rows.find((row) => row.sessionId === sessionId);
    if (!sender) throw Error("Session unavailable");
    // Team peers can still be unmaterialized. Resolve the original roster
    // and @mentions after reservation, exactly as for a foreground reply.
    if (sender.team?.role === "lead" && sender.team.id.startsWith("team."))
      return { botReply: sender.team.id };
    const targets = rows
      .sort(
        (a, b) =>
          Number(b.pinnedAt !== undefined) - Number(a.pinnedAt !== undefined) ||
          b.lastActivityAt - a.lastActivityAt ||
          (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0),
      )
      .map((row) => ({
        sessionId: row.sessionId,
        title: row.title,
        workspaceRoot: root.path,
        ...(row.profileChoice?.kind === "profile" && { workspaceProfile: row.profileChoice.name }),
      }));
    return { sessionMessageTargets: targets };
  }
  const dispatcher = new SessionQueueDispatcher({
    heads: async () =>
      (await deps.service.dispatchHeads()).filter((head) => head.dispatchId === "desktop"),
    async authorize({ dispatchId, principal, sessionId, projectId }) {
      if (dispatchId !== "desktop" || principal !== "desktop" || !authority.visible(sessionId))
        return;
      const window = deps.window(sessionId);
      const settings = await deps.admit({ sessionId, version: 3, requested: {} });
      const { model, permissionMode, planMode, effort, modelExplicit } = settings.admission;
      const external = isExternalRuntimeModelKey(model);
      // Starting a window-bound adapter requires its own approved UI surface.
      if (external && !window) return;
      if (!external && !ready()) {
        startWorker();
        return;
      }
      return {
        async queue(action) {
          const snapshot = await sessions.boundQueue(
            local,
            { hostId: await hostId(), sessionId, action, waitInfo: 1 },
            idle,
          );
          return sessionV3["session-v2/sessions/queue"].result.parse(snapshot);
        },
        running: () => deps.running(sessionId),
        async append({ id, inputId, text, payload }, expectedRunId, queueOnly) {
          const reply = await deps.append(
            sessionId,
            {
              kind: "append",
              expectedRunId,
              id,
              inputId,
              text,
              ...(Array.isArray(payload?.attachments) && { attachments: payload.attachments }),
              ...(queueOnly && { queueOnly: true }),
            },
            async (params) => deps.worker()?.steerWork(params),
            window,
          );
          return reply.kind === "completed" ? "unknown" : reply.kind;
        },
        async submit({ text, inputId, payload }, hostId, dispatchToken) {
          const answer = payload?.goalReplyKey ? openAnswer(sessionId) : undefined;
          if (payload?.goalReplyKey && answer?.questionKey !== payload.goalReplyKey)
            return "rejected";
          // Derive context from the current authorized directory and history.
          // Reopening a window or paging its transcript cannot change this input.
          const initialContext = external
            ? buildItemHandoff(await sessions.queuedHistory(local, hostId, sessionId), inputId)
            : undefined;
          const context =
            projectId !== unassignedSessionProject
              ? await queuedContext(projectId, sessionId)
              : undefined;
          await settings.assertCurrent();
          const { receipt } = await sessions.submitQueuedDesktop(
            { hostId, sessionId, projectId, inputId, operationId: inputId },
            {
              task: text,
              ...(initialContext && { initialContext }),
              ...context,
              displayText: typeof payload?.displayText === "string" ? payload.displayText : text,
              ...(Array.isArray(payload?.attachments) && { attachments: payload.attachments }),
              ...(payload?.suppressGoal === true && { disableGoal: true }),
              ...(answer && { action: answer }),
              ...(model && (modelExplicit || external) && { model }),
              ...(effort && { effort }),
              permissionMode,
              planMode,
            },
            window
              ? { desktop: window, dispatchToken }
              : {
                  local: { ...local, dispatchToken },
                  send: (params, ctx) => dispatch(params, ctx, true),
                },
          );
          return receipt.status === "missing" ? "unknown" : receipt.status;
        },
      };
    },
  });
  return { dispatcher, bound };
}
