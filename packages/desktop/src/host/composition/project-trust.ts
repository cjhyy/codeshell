import type { StateStorage } from "@cjhyy/code-shell-core/internal/storage";
import type { BusinessMethods } from "./business-calls.js";
import type { ShellBusinessOperations } from "../../shared/shell-business-contracts.js";
import type { TrustLevel } from "@cjhyy/code-shell-host/project-trust";

export function projectTrustOperations(
  storage: Promise<StateStorage>,
  cache: import("./external-project-trust.js").ExternalProjectTrust,
  /** This Session's folder may no longer be read. */
  revoked: (sessionId: string) => void,
) {
  return {
    async "trust/set"(input, grant) {
      grant.assertCurrent();
      const settled = cache.changing(input.path);
      try {
        const db = await storage;
        grant.assertCurrent();
        const receipt = await db.request<{ revoked: string[] }>("trust/set", {
          input,
          permit: grant.permit,
        });
        if (!receipt) throw new Error("Project trust storage unavailable");
        for (const sessionId of receipt.revoked) revoked(sessionId);
      } finally {
        settled();
      }
    },
    async "trust/readProjection"(input: ShellBusinessOperations["trust/readProjection"]["input"]) {
      const db = await storage;
      const value = await db.request<TrustLevel | "unknown">("trust/readProjection", input);
      if (!value) throw new Error("Project trust storage unavailable");
      return value;
    },
  } satisfies Pick<BusinessMethods, "trust/set" | "trust/readProjection">;
}
