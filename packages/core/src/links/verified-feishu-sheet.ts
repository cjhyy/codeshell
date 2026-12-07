import { randomUUID } from "node:crypto";
import { feishuSheetRange, feishuSpreadsheetToken, feishuWriteRange } from "@cjhyy/code-shell-link";
import type { CredentialMetadata } from "../credentials/access.js";
import { OperationFailure } from "../operations/controller.js";
import type { OperationPlan } from "../operations/ledger.js";
import { boundToolResult } from "../tool-system/bound-tool-result.js";
import type { ToolContext } from "../tool-system/context.js";
import { asRecord } from "./http.js";

export async function verifiedFeishuSheetWrite({
  ctx,
  connection,
  action,
  params,
  assertConnected,
  execute,
}: {
  ctx: ToolContext;
  connection: CredentialMetadata;
  action: "append_row" | "update_cell";
  params: Record<string, unknown>;
  assertConnected(): void;
  execute(): Promise<unknown>;
}) {
  const { operations, executeBoundTool } = ctx;
  const account = connection.meta?.linkAccountId;
  if (!operations || !executeBoundTool || !account) throw new OperationFailure("permission");
  const token = feishuSpreadsheetToken(params.spreadsheet_token);
  const { target, values } = feishuWriteRange(params, action);
  const read = async (range: string) => {
    assertConnected();
    const result = boundToolResult(
      await executeBoundTool(
        {
          id: "feishu-read-" + randomUUID(),
          toolName: "LinkAction",
          args: {
            provider: "feishu",
            action: "verify_row",
            connectionId: connection.id,
            params: { spreadsheet_token: token, range },
          },
        },
        { signal: ctx.signal, assertAuthorized: assertConnected },
      ),
    );
    assertConnected();
    if (result.isError || typeof result.result !== "string")
      throw new OperationFailure("permission");
    const response = asRecord(JSON.parse(result.result));
    const data = asRecord(response?.data);
    if (
      response?.kind !== "action_result" ||
      response.provider !== "feishu" ||
      response.connectionId !== connection.id ||
      response.action !== "verify_row" ||
      !data ||
      data.range !== range ||
      !Array.isArray(data.values)
    )
      throw new OperationFailure("validation");
    return data.values;
  };
  const acceptedRange = (range: unknown) => {
    const written = feishuSheetRange(range);
    if (
      written.sheet !== target.sheet ||
      written.left !== target.left ||
      written.right !== target.right ||
      written.rows !== 1 ||
      // values_append may land on the first empty row below the requested range.
      (action === "append_row" ? written.top < target.top : written.top !== target.top)
    )
      throw new OperationFailure("validation");
    return written.range;
  };

  const plan: OperationPlan = {
    sessionId: operations.sessionId,
    intentId: ctx.originClientMessageId ?? operations.runId,
    service: "feishu",
    action,
    channel: "local-link",
    account: { id: account, connectionId: connection.id },
    target: { spreadsheet_token: token, sheet: target.sheet },
    parameters: { range: target.range, values },
    postcondition: { kind: "feishu.sheet.values-match", values },
    conflictScope: {
      format: "feishu-sheet-v1",
      target: { spreadsheet_token: token, sheet: target.sheet },
    },
  };
  const receipt = await operations.controller.run(plan, {
    assertAuthorized: assertConnected,
    preflight: async () => {},
    validate: async () => {
      await read(target.range);
    },
    authorize: async () => true,
    execute: async () => {
      const data = asRecord(await execute());
      return { id: Buffer.from(acceptedRange(data?.range), "utf8").toString("base64url") };
    },
    verify: async (reference) => {
      const range = acceptedRange(Buffer.from(reference.id, "base64url").toString("utf8"));
      const [observed] = await read(range);
      return (
        Array.isArray(observed) &&
        observed.length === values.length &&
        values.every(
          (value, index) => value === observed[index] || (value === null && observed[index] === ""),
        )
      );
    },
  });
  return {
    receipt,
    data:
      receipt.state === "verified" && receipt.reference
        ? { range: acceptedRange(Buffer.from(receipt.reference.id, "base64url").toString("utf8")) }
        : undefined,
  };
}
