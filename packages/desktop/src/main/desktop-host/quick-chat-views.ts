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

export interface QuickChatEndpoints {
  service: QuickChatService;
  dispatch(
    context: HostRequestContext,
    operation: QuickChatOperation,
    params: Record<string, unknown>,
  ): Promise<unknown>;
  stop(
    context: HostRequestContext,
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
  ref: string | undefined,
  run: (authorized: SessionReadAuthority, operation: QuickChatOperation) => Promise<T>,
): Promise<T> {
  const { connection, principal } = authority;
  const view = connection && endpoints.service.viewFor(connection, principal, sessionId);
  if (!view || (ref !== undefined && ref !== view.ref)) throw new HostRevokedError();
  const answer = await endpoints.service.withView(view.client, view, async (operation) => {
    const { access } = operation.grant;
    const current = () => {
      authority.assertCurrent();
      if (
        operation.signal.aborted ||
        !authority.visible(sessionId) ||
        !authority.visible(access.sessionId)
      )
        throw new HostRevokedError();
    };
    current();
    const value = await run(
      {
        ...authority,
        quickGrant: operation.grant,
        assertCurrent: current,
        async projects(id) {
          const projects = await authority.projects(id);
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
  if (!("value" in answer)) throw new HostRevokedError();
  return answer.value;
}
