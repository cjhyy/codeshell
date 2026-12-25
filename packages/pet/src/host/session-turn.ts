import type {
  InjectMobileRun,
  MobileRunAcceptance,
  MobileRunBridge,
  MobileRunRequest,
  OwnerRunFields,
  WorkerFrameMeta,
} from "./host-contracts.js";

/** Send a native Session's next turn with the settings the Host gives it, unless it refuses. */
export async function submitSessionTurn(
  deps: { worker: MobileRunBridge; injectRun: InjectMobileRun; ownerRunFields: OwnerRunFields },
  { id, params }: MobileRunRequest & { params: { sessionId: string } },
  meta: WorkerFrameMeta,
  fromOwner: true | undefined,
): Promise<MobileRunAcceptance> {
  let settings: Record<string, unknown>;
  try {
    settings = await deps.ownerRunFields(params.sessionId, fromOwner);
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
  return deps.injectRun(deps.worker, { id, params: { ...params, ...settings } }, meta);
}
