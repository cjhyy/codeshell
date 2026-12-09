import { randomUUID } from "node:crypto";
import type { StateStorage } from "@cjhyy/code-shell-core/internal/storage";
import type { HostRequestContext } from "../../main/desktop-host/authority.js";
import { businessRead } from "../../main/desktop-host/business-read.js";
import {
  InvalidParams,
  WorkerCommandError,
  type DesktopHostMethod,
} from "../../main/desktop-host/server.js";
import type {
  ApprovalLogEdits,
  ApprovalLogPage,
  ApprovalLogReads,
} from "../../shared/approval-log.js";
import { approvalLogOperations, approvalLogQuery, legacyApprovalImport } from "./approval-log.js";

type Reserve = (
  context: HostRequestContext,
  abort?: () => void,
) => { permit: Int32Array; release(): void };

/** A malformed request is the caller's error, refused before anything is reserved or sent. */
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
 * The approvals page's two calls on the log over the workbench port: a page
 * of records, and the one import of the window's former history. Both go to
 * the storage thread that owns the file, with the same checks it applies.
 */
export function approvalLogWorkbench(
  storage: Promise<Pick<StateStorage, "request">>,
  reserve: Reserve,
): [keyof ApprovalLogReads | keyof ApprovalLogEdits, DesktopHostMethod][] {
  const operations = approvalLogOperations(storage);
  const parseImport = checked(legacyApprovalImport);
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
    [
      "approvals/importLegacy",
      {
        run(context, params) {
          const input = parseImport(params);
          return importOnce(context, input);
        },
      },
    ],
  ];

  async function importOnce(
    context: HostRequestContext,
    input: ApprovalLogEdits["approvals/importLegacy"]["input"],
  ) {
    const controller = new AbortController();
    const lease = reserve(context, () => controller.abort());
    try {
      return await operations["approvalLog/importLegacy"](input, {
        requestId: randomUUID(),
        permit: lease.permit,
        signal: controller.signal,
        assertCurrent: context.assertCurrent,
      });
    } catch (error) {
      return reported(context, error, "Approval history import failed");
    } finally {
      lease.release();
    }
  }
}
