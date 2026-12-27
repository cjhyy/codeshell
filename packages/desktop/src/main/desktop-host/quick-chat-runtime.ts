import { randomUUID } from "node:crypto";
import { SessionManager } from "@cjhyy/code-shell-core";
import type { StateStorage } from "@cjhyy/code-shell-core/internal/storage";
import { unassignedSessionProject } from "@cjhyy/code-shell-core/session-v2";
import {
  QuickChatService, quickChatSnapshots,
  type QuickChatParent,
  type QuickChatAccess,
} from "@cjhyy/code-shell-host/session-v2";
import { quickChatStorage } from "../../host/composition/quick-chat-storage.js";
import {
  isExternalRuntimeModelKey,
  isPersistedExternalRuntime,
} from "@cjhyy/code-shell-core/browser/session";
import { inspectExternalRuntimeBinding } from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import { HostRevokedError } from "./authority.js";
import type { bindHostWorker } from "./host-worker.js";
import type { QuickChatEndpoints } from "./quick-chat-views.js";
import type { SessionCreation } from "./session-creation.js";
import type { RunAdmissionRequest, SessionRunAdmissions } from "./session-run-admission.js";

export type QuickChatWorker = Pick<
  ReturnType<typeof bindHostWorker>,
  "quickChatsReady" | "cancelQuickChat" | "disposeQuickChat" | "rendererCommand"
>;

type Options = {
  root: string;
  snapshotUrl: URL;
  storage: Promise<StateStorage>;
  creation: SessionCreation;
  admissions: SessionRunAdmissions;
  worker(): QuickChatWorker | undefined;
  onDesktopViewsGone(sessionId: string): void;
};

/** The native adapter is the only layer that interprets the desktop runtime
 * binding. Neither availability nor settings depend on a models request. */
export function desktopQuickChats(options: Options): QuickChatEndpoints & {
  /** What a turn the chat starts itself is admitted by: its main chat, as for its user's. */
  settingsRequest(sessionId: string): Promise<RunAdmissionRequest | undefined>;
} {
  const { root, snapshotUrl, storage, creation, admissions } = options;
  const sessions = new SessionManager(root);
  const store = quickChatStorage(storage);
  const worker = () => {
    const handle = options.worker();
    if (!handle) throw Error("Quick Chat worker unavailable");
    return handle;
  };
  const request = (parent: QuickChatParent, access: QuickChatAccess): RunAdmissionRequest => ({
    sessionId: access.sessionId,
    version: 3,
    requested: parent.draft ? parent.settings : {},
    ...(parent.draft && { created: { mainRoot: access.cwd } }),
  });
  function native(parent: QuickChatParent, access: QuickChatAccess, model?: string) {
    if (isExternalRuntimeModelKey(model)) return false;
    if (parent.draft) return true;
    if (parent.source.origin !== "unknown" && parent.source.runtime !== "native") return false;
    const state = sessions.readSessionState(access.sessionId);
    return (
      !!state &&
      !isPersistedExternalRuntime(state) &&
      !inspectExternalRuntimeBinding(access.sessionId, root)
    );
  }

  const service = new QuickChatService(store, {
    async supports(parent, access) {
      await worker().quickChatsReady();
      if (!native(parent, access, parent.settings.model)) return false;
      const { admission } = await admissions.admit(request(parent, access));
      return native(parent, access, admission.model);
    },
    create: quickChatSnapshots(snapshotUrl, root, creation),
    async stop(sessionId) {
      await worker().cancelQuickChat(sessionId);
    },
    dispose: (sessionId) => worker().disposeQuickChat(sessionId),
  }, async () => {
    await worker().quickChatsReady();
    return store.retireInterrupted();
  }, (sessionId, principal) => {
    if (principal === "desktop") options.onDesktopViewsGone(sessionId);
  });
  return {
    service,
    async settingsRequest(sessionId) {
      const open = await service.parentOf(sessionId);
      return open && request(open.parent, open.access);
    },
    async dispatch(context, { grant, target, signal }, params) {
      const { access, ref } = grant;
      const { parent, sessionId } = target;
      const { projectId } = access;
      if (params.sessionId !== sessionId || !context.progress) throw new HostRevokedError();
      const settings = request(parent, access);
      const { admission } = await admissions.admit(settings);
      const cwd = parent.workspace?.root ?? access.cwd;
      const check = () => {
        context.assertCurrent();
        if (signal.aborted || !native(parent, access, admission.model))
          throw new HostRevokedError();
      };
      check();
      const quickChat = {
        sessionId,
        // A child is already registered, even if its parent is a draft.
        admission: { ...admission, creating: undefined, modelExplicit: !!admission.model },
        async assertCurrent() {
          const current = await store.resolve(access, ref);
          if (
            !current ||
            current.incarnation !== target.incarnation ||
            current.parent.incarnation !== parent.incarnation ||
            (parent.draft && (!current.parent.draft ||
              current.parent.settings.model !== parent.settings.model ||
              current.parent.settings.permission !== parent.settings.permission ||
              current.parent.settings.effort !== parent.settings.effort)) ||
            (current.parent.workspace?.root ?? access.cwd) !== cwd
          )
            throw new HostRevokedError();
          await admissions.assertCurrent(settings, admission);
          check();
        },
      };
      // Select fields explicitly. No parent id, view, binding, model or
      // permission from the input is forwarded to the native executor.
      const { text, displayText, attachments, clientMessageId, sessionInputToken } = params;
      return worker().rendererCommand(
        {
          ...(context.identity ? { identity: context.identity } : { quickChat: true as const }),
          id: "workbench:" + randomUUID(),
          method: "agent/run",
          sessionProtocol: 3,
          params: {
            sessionId,
            cwd,
            task: text,
            displayText,
            attachments,
            clientMessageId,
            sessionInputToken,
            ...(projectId !== unassignedSessionProject && { projectId }),
            requireExisting: true,
            requireUnarchived: true,
            behaviorMode: "quickChatRestricted",
          },
        },
        check,
        check,
        undefined,
        { ...context.progress, quickChat },
      );
    },
    async stop(context, id, expectedRunId) {
      context.assertCurrent();
      return worker().cancelQuickChat(id, expectedRunId);
    },
  };
}
