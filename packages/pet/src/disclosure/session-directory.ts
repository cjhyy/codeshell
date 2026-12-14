import { join } from "node:path";
import { parseSessionReference, type SessionDirectoryReader } from "../sessions-directory.js";
import {
  listWorkSessionsOnDisk,
  readWorkSessionBySelectorOnDisk,
  readWorkSessionOnDisk,
} from "./catalog.js";
import { LATEST_RESULT_MAX_CHARS } from "./constants.js";
import {
  boundedSessionText,
  readInitialWorkRequest,
  readLatestWorkContext,
} from "./latest-result.js";
import { searchSessionTranscripts } from "./search.js";
import { readSessionTodos } from "./todo-snapshot.js";

const LIST_LIMIT = 50;
const STEP_LIMIT = 30;
const STEP_CHARS = 256;

export function createCodeShellSessionDirectory(
  root: string,
  options?: { visible: () => Promise<ReadonlySet<string>>; since?: number },
): SessionDirectoryReader {
  return async (query) => {
    const allowed = await options?.visible();
    if (query.action === "list") {
      const rows = await listWorkSessionsOnDisk(root, {
        limit: LIST_LIMIT + 1,
        allowedIds: allowed,
        include: (session) => session.updatedAt >= (options?.since ?? 0),
      });
      return {
        action: "list",
        sessions: rows.slice(0, LIST_LIMIT).map((row) => ({ ...row, source: "codeshell" })),
        truncated: rows.length > LIST_LIMIT,
      };
    }
    if (query.action === "search") {
      const result = await searchSessionTranscripts(root, query.query, { allowedIds: allowed });
      return {
        action: "search",
        matches: result.matches.map((row) => ({ ...row, source: "codeshell" })),
        truncated: result.truncated,
      };
    }
    const ref = parseSessionReference(query.session_id);
    if (ref?.source !== "codeshell") return { action: "describe", session: null };
    const row = ref.id.startsWith("~")
      ? await readWorkSessionBySelectorOnDisk(root, ref.id.slice(1), allowed)
      : ((!allowed || allowed.has(ref.id) ? await readWorkSessionOnDisk(root, ref.id) : null) ??
        (!query.session_id.includes(":")
          ? await readWorkSessionBySelectorOnDisk(root, ref.id, allowed)
          : null));
    if (!row) return { action: "describe", session: null };

    const dir = join(root, row.sessionId);
    const limits = { maxChars: LATEST_RESULT_MAX_CHARS };
    const [context, initialRequest, steps] = await Promise.all([
      readLatestWorkContext(dir, limits),
      readInitialWorkRequest(dir, limits),
      readSessionTodos(dir),
    ]);
    const unfinished = steps?.filter((step) => step.status !== "completed");
    let truncated = (unfinished?.length ?? 0) > STEP_LIMIT;
    const openSteps =
      unfinished?.slice(0, STEP_LIMIT).map((step) => {
        const subject = boundedSessionText(step.subject, STEP_CHARS);
        const activeForm = boundedSessionText(step.activeForm, STEP_CHARS);
        truncated ||= subject.truncated || activeForm.truncated;
        return {
          ...step,
          subject: subject.text,
          activeForm: activeForm.text,
        };
      }) ?? null;
    return {
      action: "describe",
      session: {
        ...row,
        ...context,
        source: "codeshell",
        availability:
          initialRequest || context.latestRequest || context.latestResult || steps
            ? "readable"
            : "unreadable",
        initialRequest,
        openSteps,
        truncated,
      },
    };
  };
}
