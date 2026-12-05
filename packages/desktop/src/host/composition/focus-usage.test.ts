import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UsageLedger } from "@cjhyy/code-shell-core";
import { focusUsage } from "./focus-usage.js";

test("Focus partitions one known receipt total across exclusive, shared, and summary usage", () => {
  const sessionsRoot = mkdtempSync(join(tmpdir(), "focus-usage-"));
  try {
    const ledger = new UsageLedger({ sessionsRoot });
    const model = { provider: "local", model: "synthetic" };
    const tokens = { promptTokens: 10, completionTokens: 5, totalTokens: 15 };
    const parent = ledger.owner("parent");
    ledger.settle(ledger.begin(parent, model), tokens);
    const child = ledger.owner("child", "proof-run", ["parent"]);
    ledger.settle(ledger.begin(child, model), tokens);
    const ambiguous = ledger.owner("ambiguous");
    ledger.recordExternal(ambiguous, {
      ...model,
      requestId: "external-fixture",
      source: "external-cli-demo",
    });
    const summary = ledger.owner("focus-analysis", "batch-one", [], "focus_summary");
    ledger.settle(ledger.begin(summary, model), tokens);
    const privateOwner = ledger.owner("unmounted-private-project");
    ledger.settle(ledger.begin(privateOwner, model), tokens);
    const data = focusUsage(
      { db: null, sessionsRoot },
      {
        since: 0,
        until: Date.now(),
        incomplete: false,
        allowedSessionIds: ["parent", "child", "ambiguous"],
        associations: [
          { itemId: "item-one", sessionId: "parent" },
          { itemId: "item-one", sessionId: "child", runId: "proof-run" },
          { itemId: "item-one", sessionId: "ambiguous", runId: "old" },
          { itemId: "item-two", sessionId: "ambiguous", runId: "other" },
        ],
      },
    );
    expect(data.byItem["item-one"]).toMatchObject({ providerRequests: 2, totalTokens: 30 });
    expect(data.byItem["item-two"]).toBeUndefined();
    expect(data.shared).toMatchObject({ externalRounds: 1, unknownUsage: 1 });
    expect(data.summary).toMatchObject({ providerRequests: 1, totalTokens: 15 });
    expect(data.total).toMatchObject({ providerRequests: 3, externalRounds: 1, totalTokens: 45 });
  } finally {
    rmSync(sessionsRoot, { force: true, recursive: true });
  }
});
