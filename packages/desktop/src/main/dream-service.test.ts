import { expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as core from "@cjhyy/code-shell-core";
import { setTestHome } from "../../../../tests/helpers/test-home.js";
import { runDream } from "./dream-service.js";

test("manual consolidation uses the configured background model, independent of chat", async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "dream-service-")));
  const restore = setTestHome(cwd);
  const consolidate = spyOn(core, "runDreamConsolidation").mockImplementation(
    async ({ llmClient }) => ({
      ran: true,
      summary: llmClient.model,
    }),
  );
  const network = spyOn(globalThis, "fetch").mockRejectedValue(
    new Error("unexpected network request"),
  );
  try {
    const home = process.env.CODE_SHELL_HOME!;
    mkdirSync(home, { recursive: true });
    writeFileSync(
      join(home, "settings.json"),
      JSON.stringify({
        credentials: [{ id: "key", catalogId: "openai", apiKey: "unused-fixture-key" }],
        modelConnections: [
          { id: "chat", catalogId: "openai", tag: "text", model: "gpt-4o", credentialId: "key" },
          {
            id: "aux",
            catalogId: "openai",
            tag: "text",
            model: "gpt-4o-mini",
            credentialId: "key",
          },
        ],
        defaults: { text: "chat", auxText: "aux" },
      }),
    );
    const result = await runDream("user", cwd);
    expect(result.summary).toBe("gpt-4o-mini");
  } finally {
    network.mockRestore();
    consolidate.mockRestore();
    restore();
    rmSync(cwd, { recursive: true, force: true });
  }
});
