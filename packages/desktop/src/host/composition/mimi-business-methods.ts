import type { BusinessGrant } from "@cjhyy/code-shell-pet/host";

/** Host handlers of Mimi's own operations; the loading Host checks them against its full table. */
export type MimiBusinessMethods<
  Operations extends { [K in keyof Operations]: { input: unknown; result: unknown } },
> = {
  [K in keyof Operations]: (
    input: Operations[K]["input"],
    grant: BusinessGrant,
  ) => Operations[K]["result"] | Promise<Operations[K]["result"]>;
};
