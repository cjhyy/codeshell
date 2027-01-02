import type { DirectOrder, DirectOrderCommand } from "@cjhyy/code-shell-host/session-v2";
import type { PetWorkOrderPort } from "@cjhyy/code-shell-pet/host";
import type { StateStorage } from "@cjhyy/code-shell-core/internal/storage";

/** Mimi's orders live beside the team record, in the storage worker that owns the directory. */
export function desktopMimiWorkOrders(
  storage: Promise<Pick<StateStorage, "request">>,
  mimiSessionId: () => Promise<string>,
): PetWorkOrderPort {
  const run = async (command: DirectOrderCommand) => {
    const orders = await (await storage).request<DirectOrder[]>("session-v2/directOrder", command);
    if (!orders) throw Error("Work order storage unavailable");
    return orders;
  };
  const issuer = "mimi";
  return {
    open: async (order) =>
      (await run({ kind: "open", issuer, sourceSessionId: await mimiSessionId(), ...order }))
        .length > 0,
    advance: async (order, change) =>
      void (await run({ kind: "advance", issuer, ...order, change })),
    unfinished: () => run({ kind: "unfinished", issuer }),
  };
}
