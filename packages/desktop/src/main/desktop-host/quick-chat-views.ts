import { sessionOperationUnsupported } from "@cjhyy/code-shell-core/session-v2";
import { DirectoryError } from "@cjhyy/code-shell-host/session-v2";
import type {
  QuickChatGrant,
  QuickChatService,
  QuickChatTarget,
} from "@cjhyy/code-shell-host/session-v2";
import { HostRevokedError, type HostRequestContext } from "./authority.js";
import type { SessionReadAuthority } from "./session-v2-methods.js";

export interface QuickChatOperation {
  grant: QuickChatGrant;
  target: QuickChatTarget;
  signal: AbortSignal;
}

/** A private phone connection has no workbench identity. */
export type QuickChatContext = Pick<HostRequestContext, "assertCurrent" | "progress"> &
  Partial<Pick<HostRequestContext, "identity">>;

export interface QuickChatEndpoints {
  service: QuickChatService;
  dispatch(
    context: QuickChatContext,
    operation: QuickChatOperation,
    params: Record<string, unknown>,
  ): Promise<unknown>;
  stop(
    context: Pick<HostRequestContext, "assertCurrent">,
    sessionId: string,
    expectedRunId: string,
  ): Promise<{ stopped: boolean }>;
}

/** Existing history, live change, attachment and receipt calls use just the
 * child address. Only a view owned by this connection can supply its parent. */
export async function withQuickChat<T>(
  endpoints: QuickChatEndpoints,
  authority: SessionReadAuthority,
  sessionId: string,
  request: { kind: "read" } | { kind: "submit" | "stop"; ref: string },
  run: (authorized: SessionReadAuthority, operation: QuickChatOperation) => Promise<T>,
): Promise<T> {
  const { connection, principal } = authority;
  const view = connection && endpoints.service.viewFor(connection, principal, sessionId);
  if (!view || (request.kind !== "read" && request.ref !== view.ref)) throw new HostRevokedError();
  const answer = await endpoints.service.withView(view.client, view, request.kind, async (operation) => {
    const { access } = operation.grant;
    const current = () => {
      authority.assertCurrent();
      if (
        operation.signal.aborted ||
        !authority.visible(sessionId) ||
        !authority.visible(access.sessionId) ||
        authority.writable?.(access.sessionId) === false
      )
        throw new HostRevokedError();
    };
    current();
    const value = await run(
      {
        ...authority,
        quickGrant: operation.grant,
        // The public catalog intentionally hides the child. Recheck the parent
        // here, and the child's proof and generation through the grant.
        historyVisible:
          authority.historyVisible &&
          (async (id) => id === sessionId || authority.historyVisible!(id)),
        assertCurrent: current,
        async projects(id) {
          const projects = await authority.projects(id);
          if (authority.historyVisible && !(await authority.historyVisible(access.sessionId)))
            throw new HostRevokedError();
          current();
          if (
            !projects.some(
              (p) =>
                p.id === access.projectId &&
                p.roots.some((r) => r.id === access.rootId && r.identity === access.identity),
            )
          )
            throw new HostRevokedError();
          return projects;
        },
      },
      operation,
    );
    current();
    return { value };
  });
  // withView declines unsupported submissions before calling run. Keep the
  // grant so the same view can continue when the parent's choices change.
  if (!("value" in answer))
    throw new DirectoryError(sessionOperationUnsupported, "Quick Chat is unsupported");
  return answer.value;
}
