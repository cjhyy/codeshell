import { describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "./engine.js";
import type { RunBehaviorProfile } from "./run-types.js";
import { LLMClientBase } from "../llm/client-base.js";
import { registerProvider } from "../llm/client-factory.js";
import type { CreateMessageOptions } from "../llm/types.js";
import type { LLMResponse } from "../types.js";

const provider = "fake-session-kind";

class SessionKindClient extends LLMClientBase {
  protected initClient(): void {}

  async createMessage(options: CreateMessageOptions): Promise<LLMResponse> {
    const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };
    this.recordUsage(usage, options);
    return { text: "ok", toolCalls: [], stopReason: "stop", usage };
  }
}
registerProvider(provider, SessionKindClient);

function makeEngine(dir: string, behaviorProfiles?: readonly RunBehaviorProfile[]): Engine {
  const engine = new Engine({
    llm: {
      provider,
      model: `${provider}-${Date.now()}-${Math.random()}`,
      apiKey: "test",
    } as never,
    cwd: dir,
    sessionStorageDir: join(dir, "sessions"),
    headless: true,
    behaviorProfiles,
  });
  (engine as unknown as { hooks: { clear(): void } }).hooks.clear();
  return engine;
}

describe("runExclusive session-kind pinning (run-workspace behavior snapshot)", () => {
  it("rejects a resume whose requested kind differs from the persisted kind", async () => {
    const dir = mkdtempSync(join(tmpdir(), "engine-session-kind-"));
    try {
      const engine = makeEngine(dir);
      await engine.run("first turn", { sessionId: "s-kind-pin", cwd: dir });
      await expect(
        engine.run("second turn", {
          sessionId: "s-kind-pin",
          cwd: dir,
          kind: "quick-chat" as never,
        }),
      ).rejects.toThrow(/session kind mismatch/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resumes a custom kind only with its owning profile and keeps it out of filtered lists", async () => {
    const dir = mkdtempSync(join(tmpdir(), "engine-extension-kind-"));
    const id = "custom-kind";
    const kind = "extension.inbox";
    const owner: RunBehaviorProfile = {
      id: "inbox-profile",
      activateForSessionKinds: [kind],
      transcriptReplay: "after-archive",
    };
    const first = makeEngine(dir, [owner]);
    const second = makeEngine(dir, [owner]);
    const withoutOwner = makeEngine(dir);
    try {
      expect((await first.run("first", { sessionId: id, kind })).reason).toBe("completed");
      const manager = second.getSessionManager();
      expect(manager.readSessionKind(id)).toBe(kind);
      expect(manager.list().map((session) => session.kind)).toEqual([kind]);
      expect(manager.list(20, { excludeKinds: [kind] })).toEqual([]);
      expect(() => manager.updateSessionState(id, { kind: "work" })).toThrow(/immutable/);
      const replay = spyOn(manager, "resumeForRun");
      expect((await second.run("resume", { sessionId: id })).reason).toBe("completed");
      expect(replay).toHaveBeenCalledWith(id, "after-archive");
      await expect(withoutOwner.run("resume", { sessionId: id })).rejects.toThrow(
        "session kind has no registered behavior profile: " + kind,
      );
      expect(manager.resume(id).state.kind).toBe(kind);
    } finally {
      await Promise.all([first.dispose(), second.dispose(), withoutOwner.dispose()]);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reuses the persisted kind when a resume omits options.kind", async () => {
    const dir = mkdtempSync(join(tmpdir(), "engine-session-kind-"));
    try {
      const engine = makeEngine(dir);
      const first = await engine.run("first turn", { sessionId: "s-kind-reuse", cwd: dir });
      expect(first.reason).toBe("completed");
      const second = await engine.run("second turn", { sessionId: "s-kind-reuse", cwd: dir });
      expect(second.reason).toBe("completed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
