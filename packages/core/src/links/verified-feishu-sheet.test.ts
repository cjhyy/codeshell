import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CredentialMetadata } from "../credentials/access.js";
import { OperationController } from "../operations/controller.js";
import { OperationLedger } from "../operations/ledger.js";
import type { ToolContext } from "../tool-system/context.js";
import { verifiedFeishuSheetWrite } from "./verified-feishu-sheet.js";

const cleanup: string[] = [];
afterEach(() => {
  for (const dir of cleanup.splice(0)) rmSync(dir, { force: true, recursive: true });
});

for (const variant of ["verified", "below-range", "empty", "wrong-range", "lost-reply"] as const) {
  test("Feishu append " + variant + " keeps durable evidence and sends once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "feishu-sheet-"));
    cleanup.push(dir);
    const plan = { scope: "local", runId: "run", sessionId: "session" };
    const connection = {
      id: "fixture-connection",
      meta: { linkAccountId: "allowed-account" },
    } as unknown as CredentialMetadata;
    const reads: string[] = [];
    let sends = 0;
    const ledger = new OperationLedger(dir);
    const ctx = {
      operations: { ...plan, controller: new OperationController(ledger) },
      executeBoundTool: async (call: { id: string; args: { params: { range: string } } }) => {
        const range = call.args.params.range;
        reads.push(range);
        return {
          id: call.id,
          toolName: "LinkAction",
          result: JSON.stringify({
            kind: "action_result",
            provider: "feishu",
            action: "verify_row",
            connectionId: connection.id,
            data: { range, values: variant === "empty" ? [[null, null]] : [["Ready", 3]] },
          }),
        };
      },
    } as unknown as ToolContext;
    const options = {
      ctx,
      connection,
      action: "append_row" as const,
      params: { spreadsheet_token: "fixture_sheet", range: "abc123!A1:B4", values: ["Ready", 3] },
      assertConnected() {},
      execute: async () => {
        sends++;
        if (variant === "lost-reply") throw new Error("fixture dropped reply after sending");
        // values_append writes to the first empty row, which can lie below the requested range.
        if (variant === "below-range") return { range: "abc123!A12:B12" };
        return { range: variant === "wrong-range" ? "other!A5:B5" : "abc123!A5:B5" };
      },
    };
    const first = await verifiedFeishuSheetWrite(options);
    const replay = await verifiedFeishuSheetWrite(options);
    expect(sends).toBe(1);
    expect(replay.receipt.id).toBe(first.receipt.id);
    if (variant === "verified") {
      expect(replay.receipt.state).toBe("verified");
      expect(replay.data).toEqual({ range: "abc123!A5:B5" });
      expect(reads).toEqual(["abc123!A1:B4", "abc123!A5:B5"]);
    } else if (variant === "below-range") {
      expect(replay.receipt.state).toBe("verified");
      expect(replay.data).toEqual({ range: "abc123!A12:B12" });
      expect(reads).toEqual(["abc123!A1:B4", "abc123!A12:B12"]);
    } else {
      expect(replay.receipt.state).toBe(variant === "empty" ? "succeeded" : "unknown");
      expect(replay.data).toBeUndefined();
      expect(reads[0]).toBe("abc123!A1:B4");
      if (variant !== "empty") expect(reads).toHaveLength(1);
    }
  });
}
