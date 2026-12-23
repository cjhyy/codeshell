import {
  createExternalRuntimeControl,
  type ExternalRuntimeControl,
} from "../external-runtime-control.js";
import { createExternalRuntimeCommands } from "../../host/composition/external-runtime-commands.js";
import type { ExternalRuntimeMainCallbacks } from "../external-runtime-main-callbacks.js";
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
