import { randomUUID } from "node:crypto";
import {
  parseMemoryPromotionCommit,
  parseMemoryPromotionPreview,
} from "../../main/profile-memory-promotion-service.js";
import { requireRendererProjectPath } from "../../main/renderer-project-path.js";
import type { HostRequestContext } from "../../main/desktop-host/authority.js";
import {
  InvalidParams,
  WorkerCommandError,
  type DesktopHostMethod,
} from "../../main/desktop-host/server.js";
import type { MemoryOperations } from "../../shared/memory-contracts.js";
import type { HostBusinessCalls } from "./business-calls.js";
import { ProfileMemoryPromotionFlow } from "./profile-memory-promotion-flow.js";

export function workbenchMemoryPromotion(
  business: Pick<HostBusinessCalls, "run" | "revoke">,
  resolveProject = requireRendererProjectPath,
): [string, DesktopHostMethod][] {
  type Method = "memory/previewProfilePromotion" | "memory/commitProfilePromotion";
  async function perform<K extends Method>(
    name: K,
    input: MemoryOperations[K]["input"],
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    const id = randomUUID();
    const cancel = () => business.revoke(id);
    signal.addEventListener("abort", cancel, { once: true });
    try {
      return (await business.run(id, name, input)) as MemoryOperations[K]["result"];
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  }
  const flow = new ProfileMemoryPromotionFlow<HostRequestContext["identity"], string>(
    randomUUID,
    resolveProject,
    {
      preview: (owner, value, signal) =>
        perform("memory/previewProfilePromotion", { owner, value }, signal),
      commit: (owner, value, signal) =>
        perform("memory/commitProfilePromotion", { owner, value }, signal),
      clearOwner: (owner) => {
        void business
          .run(randomUUID(), "memory/discardProfilePromotion", { owner })
          .catch(() => {});
      },
    },
  );
  function route<T>(
    name: Method,
    parse: (raw: unknown) => T,
    run: (ctx: HostRequestContext, input: T) => Promise<unknown>,
  ): [Method, DesktopHostMethod] {
    return [
      name,
      {
        async run(ctx, params) {
          let input: T;
          try {
            input = parse(params);
          } catch (error) {
            throw new InvalidParams(
              error instanceof Error ? error.message : "Invalid memory promotion",
            );
          }
          try {
            return await run(ctx, input);
          } catch (error) {
            ctx.assertCurrent();
            throw new WorkerCommandError({
              code: -32603,
              message: error instanceof Error ? error.message : "Memory promotion failed",
            });
          }
        },
      },
    ];
  }
  return [
    route("memory/previewProfilePromotion", parseMemoryPromotionPreview, (ctx, input) =>
      flow.preview(ctx.identity, input, ctx.documentSignal, ctx.assertCurrent),
    ),
    route("memory/commitProfilePromotion", parseMemoryPromotionCommit, (ctx, input) =>
      flow.commit(ctx.identity, input, ctx.documentSignal, ctx.assertCurrent),
    ),
  ];
}
