import { randomUUID } from "node:crypto";
import { businessArguments } from "../../main/desktop-host/business-read.js";
import type { HostRequestContext } from "../../main/desktop-host/authority.js";
import { WorkerCommandError, type DesktopHostMethod } from "../../main/desktop-host/server.js";
import {
  workbenchMemoryFields,
  type MemoryOperations,
  type WorkbenchMemoryMethod,
} from "../../shared/memory-contracts.js";
import type { BusinessMethods } from "./business-calls.js";

export function workbenchMemoryEdits(
  operations: Pick<BusinessMethods, WorkbenchMemoryMethod>,
  reserve: (
    context: HostRequestContext,
    abort?: () => void,
  ) => { permit: Int32Array; release(): void },
): [WorkbenchMemoryMethod, DesktopHostMethod][] {
  function route<K extends WorkbenchMemoryMethod>(name: K): [K, DesktopHostMethod] {
    return [
      name,
      {
        async run(context, params) {
          // Only these keys cross the renderer boundary. Existing owners resolve the registered
          // project path and validate the memory payload before using their commit permit.
          const input = businessArguments(
            params,
            workbenchMemoryFields[name],
          ) as MemoryOperations[K]["input"];
          const controller = new AbortController();
          const lease = reserve(context, () => controller.abort());
          try {
            return await operations[name](input, {
              requestId: randomUUID(),
              permit: lease.permit,
              signal: controller.signal,
              assertCurrent: context.assertCurrent,
            });
          } catch (error) {
            context.assertCurrent();
            throw new WorkerCommandError({
              code: -32603,
              message: error instanceof Error ? error.message : "Memory operation failed",
            });
          } finally {
            lease.release();
          }
        },
      },
    ];
  }
  return (Object.keys(workbenchMemoryFields) as WorkbenchMemoryMethod[]).map(route);
}
