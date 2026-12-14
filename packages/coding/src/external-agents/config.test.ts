import { describe, expect, test } from "bun:test";
import { resolveExternalAgentConfig } from "../index.orchestration.js";

const legacy = { command: "/fixture/legacy", trustedWorkspaces: ["/legacy"] };
const claude = {
  command: "/fixture/claude",
  defaultMode: "dangerous" as const,
  dangerousArgs: ["--fixture"],
  trustedWorkspaces: ["/current"],
  autoStartInTrustedWorkspaces: true,
};
const orchard = { command: "fixture-orchard", args: ["app-server"] };

describe("coding external agent config", () => {
  test("supplies safe CLI defaults and ignores the old settings spelling", () => {
    for (const settings of [undefined, { claudeCode: legacy }]) {
      const cfg = resolveExternalAgentConfig(settings);
      expect(cfg).toEqual({
        "claude-code": {
          command: "claude",
          defaultMode: "safe",
          dangerousArgs: [],
          trustedWorkspaces: [],
          autoStartInTrustedWorkspaces: false,
        },
        codex: { command: "codex", args: [] },
      });
    }
  });

  test("uses the current key alone when both spellings are present", () => {
    const codex = { command: "codex", args: ["--fixture"] };
    for (const retired of [{}, { claudeCode: legacy, claude: legacy }]) {
      const config = resolveExternalAgentConfig({ ...retired, "claude-code": claude, codex, orchard });
      expect(config).toEqual({ "claude-code": claude, codex, orchard });
    }
  });
});
