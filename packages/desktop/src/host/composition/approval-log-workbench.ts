import type { StateStorage } from "@cjhyy/code-shell-core/internal/storage";
import type { HostRequestContext } from "../../main/desktop-host/authority.js";
import { businessRead } from "../../main/desktop-host/business-read.js";
import {
  InvalidParams,
  WorkerCommandError,
  type DesktopHostMethod,
} from "../../main/desktop-host/server.js";
import type { ApprovalLogPage, ApprovalLogReads } from "../../shared/approval-log.js";
import { approvalLogQuery } from "./approval-log.js";

/** A malformed request is the caller's error, refused before anything is sent. */
function checked<T>(check: (input: unknown) => T): (params: unknown) => T {
  return (params) => {
    try {
      return check(params);
    } catch (error) {
      throw new InvalidParams(error instanceof Error ? error.message : undefined);
    }
  };
}

/** A failure the document that asked may still hear; a document that changed hears nothing. */
function reported(context: HostRequestContext, error: unknown, otherwise: string): never {
  context.assertCurrent();
  throw new WorkerCommandError({
    code: -32603,
    message: error instanceof Error ? error.message : otherwise,
  });
}

/**
 * The approvals page's read of the log over the workbench port: a page of
 * records from the storage thread that owns the file, with the same checks it applies.
 */
export function approvalLogWorkbench(
  storage: Promise<Pick<StateStorage, "request">>,
): [keyof ApprovalLogReads, DesktopHostMethod][] {
  return [
    businessRead("approvals/log", checked(approvalLogQuery), async (query, context) => {
      const owner = await storage;
      context.assertCurrent();
      try {
        const page = await owner.request<ApprovalLogPage>("approvalLog/list", { input: query });
        if (page === null) throw Error("Approval log storage unavailable");
        return page;
      } catch (error) {
        return reported(context, error, "Approval log read failed");
      }
    }),
  ];
}
