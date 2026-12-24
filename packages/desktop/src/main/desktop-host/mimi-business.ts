import { randomUUID } from "node:crypto";

type MimiBusinessMethod =
  | "mimi/tasks"
  | "mimi/records"
  | "mimi/turnStorage"
  | "mimi/rules"
  | "automation/command";

/** Mimi's own business calls in the Host; aborting the caller revokes the call. */
export function mimiBusinessCalls(
  run: (id: string, method: MimiBusinessMethod, input: unknown) => Promise<unknown>,
  revoke: (id: string) => void,
) {
  return async (method: MimiBusinessMethod, input: unknown, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    const id = `mimi:${randomUUID()}`;
    const cancel = () => revoke(id);
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      return await run(id, method, input);
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  };
}
