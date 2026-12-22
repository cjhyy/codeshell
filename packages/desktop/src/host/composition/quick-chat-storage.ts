import type { StateStorage } from "@cjhyy/code-shell-core/internal/storage";
import type { QuickChatStorage, SessionV2Directory } from "@cjhyy/code-shell-host/session-v2";

type Directory = SessionV2Directory["quickChats"];
type Method = keyof QuickChatStorage | "retireInterrupted";
type Command = {
  [K in Method]: { method: K; args: Parameters<Directory[K]> };
}[Method];

export const quickChatCommand = "session-v2/quickChat";

/** The envelope distinguishes a denied operation from an unavailable worker. */
export function quickChatStorage(storage: Promise<StateStorage>) {
  const invoke =
    <K extends Method>(method: K) =>
    async (...args: Parameters<Directory[K]>): Promise<ReturnType<Directory[K]>> => {
      const reply = await (
        await storage
      ).request<{ value: ReturnType<Directory[K]> }>(quickChatCommand, { method, args });
      if (!reply) throw Error("Quick Chat storage unavailable");
      return reply.value;
    };
  return {
    inspect: invoke("inspect"),
    begin: invoke("begin"),
    publish: invoke("publish"),
    resolve: invoke("resolve"),
    retire: invoke("retire"),
    retireInterrupted: invoke("retireInterrupted"),
    retireParent: invoke("retireParent"),
  };
}

/** Private Host storage lane. Never dispatch a method named by an IPC peer. */
export function runQuickChatCommand(directory: Directory, payload: unknown) {
  const input = payload as Command;
  switch (input.method) {
    case "inspect":
      return { value: directory.inspect(...input.args) };
    case "begin":
      return { value: directory.begin(...input.args) };
    case "publish":
      return { value: directory.publish(...input.args) };
    case "resolve":
      return { value: directory.resolve(...input.args) };
    case "retire":
      return { value: directory.retire(...input.args) };
    case "retireInterrupted":
      return { value: directory.retireInterrupted() };
    case "retireParent":
      return { value: directory.retireParent(...input.args) };
    default:
      throw Error("Unknown Quick Chat storage command");
  }
}
