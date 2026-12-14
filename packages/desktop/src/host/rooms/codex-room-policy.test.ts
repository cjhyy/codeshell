import { describe, expect, test } from "bun:test";
import type {
  ExternalRuntimeSession,
  ExternalRuntimeSessionOptions,
} from "@cjhyy/code-shell-capability-coding/external-runtimes";
import { sandboxForMode } from "@cjhyy/code-shell-capability-coding/external-runtimes/legacy-rooms";
import type { RoomMeta, RoomTurnContext } from "@cjhyy/code-shell-host/external-rooms";
import { CodexSessionRoomAgent } from "./codex-session-agent.js";
import { codexRoomLaunch } from "./codex-room-launch.js";

// In memory only: the session factory is injected and records its options;
// no app-server, bridge or process is created.

const room = (permissionMode: RoomMeta["permissionMode"]): RoomMeta => ({
  id: "room-c",
  name: "C",
  cwd: "/synthetic/project",
  kind: "codex",
  permissionMode,
  createdAt: 1,
  lastActiveAt: 1,
});

async function launchOptions(
  meta: RoomMeta,
  canApproveNative?: () => boolean,
): Promise<ExternalRuntimeSessionOptions> {
  let captured: ExternalRuntimeSessionOptions | undefined;
  const launch = codexRoomLaunch(async () => ({ providerLaunch: { command: "/opt/bin/codex" } }));
  const agent = new CodexSessionRoomAgent(
    meta,
    async (target, signal) => ({
      ...(await launch(target, signal)),
      ...(canApproveNative ? { canApproveNative } : {}),
    }),
    { request: async () => ({ behavior: "deny", message: "" }), cancelRoom: () => {} } as never,
    () => {},
    undefined,
    async (options) => {
      captured = options;
      // A session that does not confirm a thread ends the attempt right here.
      return {
        runtimeSessionId: undefined,
        interrupt: async () => {},
        close: async () => {},
      } as unknown as ExternalRuntimeSession;
    },
  );
  agent.start();
  const context: RoomTurnContext = {
    signal: new AbortController().signal,
    authorize: async () => {},
    handoff: () => {},
    confirmThread: () => {},
    emit: () => {},
  };
  await agent
    .submitTurn({ text: "x", clientMessageId: "m", attachments: [] }, context)
    .catch(() => {});
  return captured!;
}

describe("Codex room production policy (unchanged from the exec driver)", () => {
  test.each([
    ["default", "read-only"],
    ["acceptEdits", "workspace-write"],
    ["bypassPermissions", "danger-full-access"],
  ] as const)("%s → sandbox %s with native approvals declined", async (mode, sandbox) => {
    const options = await launchOptions(room(mode));
    expect(options.sandbox).toBe(sandbox);
    expect(options.approvalPolicy).toBe("never");
    // Same tier the previous `codex exec` driver used for this mode.
    const legacy = sandboxForMode(mode);
    expect(legacy.bypass ? "danger-full-access" : legacy.sandbox).toBe(sandbox);
    expect(options.projectTrusted).toBe(false);
    expect(options.registry.listTools()).toEqual([]);
  });

  test("only an explicit native-approval grant enables on-request, never under bypass", async () => {
    expect((await launchOptions(room("default"), () => true)).approvalPolicy).toBe("on-request");
    expect((await launchOptions(room("bypassPermissions"), () => true)).approvalPolicy).toBe(
      "never",
    );
  });

  test("a built-in model key reaches the provider; another runtime's key is refused", async () => {
    const options = await launchOptions({ ...room("default"), modelKey: "codex/gpt-6-sol" });
    expect(options.model).toBe("gpt-6-sol");
    for (const modelKey of ["claude-code/sonnet", "external-runtime/codex-app-server/other/x"]) {
      expect(await launchOptions({ ...room("default"), modelKey })).toBeUndefined();
    }
  });
});
