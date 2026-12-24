import {
  createExternalRuntimeControl,
  type ExternalRuntimeControl,
  createExternalRuntimeCommands,
  type ExternalRuntimeMainCallbacks,
} from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import type { ExternalRuntimeService as Service } from "../external-runtime-service.js";

/** Same command surface when the in-process implementation owns the lifecycle. */
export function inProcessControl(
  service: Service,
  epoch: number,
  callbacks: ExternalRuntimeMainCallbacks,
  inputs?: Parameters<typeof createExternalRuntimeCommands>[2],
): ExternalRuntimeControl {
  const { methods } = createExternalRuntimeCommands(service, undefined, inputs);
  return createExternalRuntimeControl(
    epoch,
    () => service.isEnabled(),
    async (method, ...args) => Reflect.apply(methods[method], undefined, args),
    callbacks,
  );
}
