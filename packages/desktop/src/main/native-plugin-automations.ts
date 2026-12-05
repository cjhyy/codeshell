import { createHash, randomUUID } from "node:crypto";
import type { PluginAutomationInput, PluginAutomationSummary } from "@cjhyy/code-shell-core/plugin";
import { assertDesktopSessionId } from "./session-validation.js";
import {
  desktopAutomationAuthorityDeps,
  resolveAutomationCreateAuthority,
  type AutomationAuthorityDeps,
} from "./automation-authority.js";
import {
  createAutomation,
  listAutomations,
  requireAutomationScheduler,
  type AutomationSummary,
} from "./automation-service.js";

function publicAutomation(job: AutomationSummary): PluginAutomationSummary {
  const { id, name, schedule, timezone, enabled, once, nextRun } = job;
  return { id, name, schedule, timezone: timezone ?? "UTC", enabled, once, nextRun };
}

/** Resolve workspace and optional resume ownership from the active Session. */
export async function runNativePluginAutomation(
  sessionId: string,
  operation: { method: "list" } | { method: "create"; input: PluginAutomationInput },
  assertCurrent: () => void,
  deps: AutomationAuthorityDeps = desktopAutomationAuthorityDeps(),
  requestId: string = randomUUID(),
): Promise<PluginAutomationSummary | PluginAutomationSummary[]> {
  assertDesktopSessionId(sessionId);
  assertCurrent();
  const authorityDeps: AutomationAuthorityDeps = {
    ...deps,
    resolveSessionAuthority: async (id) => {
      const session = id === sessionId ? await deps.resolveSessionAuthority(id) : undefined;
      assertCurrent();
      if (!session || session.archivedAt !== undefined) throw new Error("SESSION_REQUIRED");
      return session;
    },
  };
  const affinity = `native-plugin:${createHash("sha256").update(sessionId).digest("hex")}:`;
  if (operation.method === "create") {
    const { continueInSession, ...options } = operation.input;
    return publicAutomation(
      await createAutomation(
        {
          ...options,
          permissionLevel: options.permissionLevel ?? "read-only",
          authoritySessionId: sessionId,
          creationKey: affinity + createHash("sha256").update(requestId).digest("hex"),
          ...(continueInSession ? { resumeSessionId: sessionId } : {}),
        },
        authorityDeps,
        assertCurrent,
      ),
    );
  }
  const owner = await resolveAutomationCreateAuthority(
    { authoritySessionId: sessionId },
    authorityDeps,
  );
  assertCurrent();
  const jobs = listAutomations();
  const ownedUnboundJobs = !owner.projectId
    ? new Set(
        requireAutomationScheduler()
          .list()
          .filter((job) => job.creationKey?.startsWith(affinity))
          .map((job) => job.id),
      )
    : undefined;
  const result = jobs
    .filter((job) =>
      owner.projectId && owner.rootId
        ? job.projectId === owner.projectId && job.rootId === owner.rootId
        : !job.projectId &&
          !job.rootId &&
          (job.resumeSessionId === sessionId || ownedUnboundJobs?.has(job.id)),
    )
    .map(publicAutomation);
  if (Buffer.byteLength(JSON.stringify(result)) > 256 * 1024) throw new Error("RESULT_TOO_LARGE");
  return result;
}
