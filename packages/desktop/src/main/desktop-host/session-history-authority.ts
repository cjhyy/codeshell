import { createHash } from "node:crypto";
import { displayHistoryFile } from "@cjhyy/code-shell-core/internal";
import {
  sessionAttachmentParamsV3,
  unassignedSessionProject,
  type SessionAttachmentParamsV3,
} from "@cjhyy/code-shell-core/session-v2";
import {
  isHostQuickChatId,
  readSessionAttachment,
  type SessionAttachmentRead,
} from "@cjhyy/code-shell-host/session-v2";
import type { OutputHistoryFence } from "../../shared/output-history-fence.js";
import { captureProjectRootIdentity } from "../mounted-project-root.js";
import { withQuickChat } from "./quick-chat-views.js";
import { HostRevokedError } from "./authority.js";
import type { ProjectRead, SessionReadAuthority, SessionV2Storage } from "./session-v2-methods.js";

type Address = Pick<SessionAttachmentParamsV3, "hostId" | "sessionId">;
type ProjectionContext = Address & { access: string; expectedCoverageIdentity: string };
type LocalRead = {
  cwd: string;
  assertCurrent(): Promise<void>;
  /** Use this grant for the directory row too. Never capture a new workspace during a retry. */
  directory: SessionReadAuthority;
  checkDelivery(): void;
};
type LocateAttachment = (
  context: ProjectionContext,
  address: SessionAttachmentParamsV3,
) => Promise<
  | { status: "ok"; file: Parameters<typeof readSessionAttachment>[2] }
  | { status: "invalid" | "denied" | "expired" | "missing" | "damaged" | "unavailable" }
>;

function sameMount(path: string, mainRoot: string) {
  try {
    return captureProjectRootIdentity(path).path === captureProjectRootIdentity(mainRoot).path;
  } catch {
    return false;
  }
}

export function sessionHistoryAuthority(
  storage: SessionV2Storage,
  projectRead: <T>(
    input: Address & { projectId: string },
    ctx: SessionReadAuthority,
    read: ProjectRead<T>,
    history: () => void,
  ) => Promise<T>,
  fence: OutputHistoryFence,
) {
  /** 仅限已通过对应 schema 的地址。执行目录和复核函数留在 Host。 */
  async function withRegisteredHistory<T>(
    { hostId, sessionId }: Address,
    authority: SessionReadAuthority,
    read: (context: ProjectionContext, local: LocalRead) => Promise<T>,
  ): Promise<T> {
    if (storage.quickChat && isHostQuickChatId(sessionId) && !authority.quickGrant)
      return withQuickChat(storage.quickChat, authority, sessionId, { kind: "read" }, (bound) =>
        withRegisteredHistory({ hostId, sessionId }, bound, read),
      );
    const ctx: SessionReadAuthority = {
      ...authority,
      async projects(id) {
        const projects = await authority.projects(id);
        if (authority.historyVisible && !(await authority.historyVisible(sessionId)))
          throw new HostRevokedError();
        return projects;
      },
      assertCurrent() {
        authority.assertCurrent();
        if (!authority.visible(sessionId)) throw new HostRevokedError();
      },
    };
    ctx.assertCurrent();
    if (!storage.historyIdentity || !ctx.capture) throw new HostRevokedError();
    const history = fence.capture(sessionId);
    const projectId = await storage.registeredProject(sessionId);
    ctx.assertCurrent();
    if (!projectId) throw new HostRevokedError();
    const scope = { hostId, sessionId, projectId };
    return projectRead(
      scope,
      ctx,
      async (_ids, projectScope, workspace, current, roots, checkProject) => {
        current();
        if (!workspace?.cwd || !workspace.mainRoot || !workspace.stamp)
          throw new HostRevokedError();
        const { cwd, mainRoot, stamp } = workspace;
        const rootId =
          workspace.rootId ?? (projectId === unassignedSessionProject ? projectId : null);
        const root = roots.find(({ id }) => id === rootId);
        if (!rootId || !root || !sameMount(root.path, mainRoot)) throw new HostRevokedError();

        // 目录按 state.cwd 验证主根。切换工作树不会改变登记身份。
        const identity = async () => {
          current();
          const value = await storage.historyIdentity?.(scope, [root.id], mainRoot, ...(ctx.quickGrant ? [ctx.quickGrant] as const : []));
          current();
          if (!value) throw new HostRevokedError();
          return value;
        };
        const expectedCoverageIdentity = await identity();
        const access = createHash("sha256")
          .update(JSON.stringify([projectScope, ctx.principal, root.id, stamp, cwd]))
          .digest("hex");
        const checkRegistration = async () => {
          if ((await identity()) !== expectedCoverageIdentity) throw new HostRevokedError();
        };
        const assertCurrent = async () => {
          await checkRegistration();
          await checkProject();
          current();
        };
        await checkProject();
        current();
        const result = await read(
          { hostId, sessionId, access, expectedCoverageIdentity },
          {
            cwd,
            assertCurrent,
            directory: {
              ...authority,
              async capture(target) {
                if (target.sessionId !== sessionId || target.projectId !== projectId)
                  throw new HostRevokedError();
                return workspace;
              },
            },
            checkDelivery() {
              ctx.assertCurrent();
              workspace.assertCurrent();
              history();
            },
          },
        );
        await checkRegistration();
        return result;
      },
      history,
    );
  }

  async function mobileAttachmentV3(
    input: unknown,
    authority: SessionReadAuthority,
    signal: AbortSignal,
    locate: LocateAttachment,
  ): Promise<SessionAttachmentRead> {
    try {
      const parsed = sessionAttachmentParamsV3.safeParse(input);
      if (!parsed.success) return { status: "denied" };
      signal.throwIfAborted();
      const address = parsed.data;
      const { sessionId, attachmentId } = address;
      const result = await withRegisteredHistory<SessionAttachmentRead>(
        address,
        authority,
        async (context, { cwd, assertCurrent }) => {
          signal.throwIfAborted();
          const resolved = await locate(context, address);
          signal.throwIfAborted();
          if (resolved.status === "missing") return { status: "missing" };
          if (resolved.status === "denied" || resolved.status === "invalid")
            return { status: "denied" };
          if (resolved.status !== "ok") return { status: "unavailable" };
          const { file } = resolved;
          if (
            file.attachmentId !== attachmentId ||
            file.name.includes("/") ||
            file.name.includes("\\")
          )
            return { status: "denied" };
          await assertCurrent();
          signal.throwIfAborted();
          const content = await readSessionAttachment(cwd, sessionId, file, signal);
          if (content.status !== "ok") return content;
          return { ...content, name: displayHistoryFile(file).name };
        },
      );
      signal.throwIfAborted();
      return result;
    } catch (error) {
      return { status: error instanceof HostRevokedError ? "denied" : "unavailable" };
    }
  }

  return { withRegisteredHistory, mobileAttachmentV3 };
}
