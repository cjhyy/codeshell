import {
  asRecord,
  linkRequestJson,
  type LocalLinkActionContext,
  type LocalLinkProviderSpec,
} from "@cjhyy/code-shell-core/extension";
import {
  FEISHU_SHEET_ACTIONS,
  feishuReadCell,
  feishuSheetRange,
  feishuSpreadsheetToken,
  feishuWriteRange,
} from "@cjhyy/code-shell-link";

type Action = (typeof FEISHU_SHEET_ACTIONS)[number];

async function request(
  context: Omit<LocalLinkActionContext, "params">,
  url: URL,
  method: "GET" | "POST" | "PUT" = "GET",
  body?: unknown,
) {
  const envelope = asRecord(
    await linkRequestJson({
      url,
      method,
      body,
      signal: context.signal,
      fetchImpl: context.fetchImpl,
      headers: {
        Authorization: "Bearer " + context.token,
        "Content-Type": "application/json; charset=utf-8",
      },
    }),
  );
  if (envelope?.code !== 0)
    throw new Error(
      "Feishu rejected the authorized request (code " +
        (typeof envelope?.code === "number" ? envelope.code : "invalid response") +
        ")",
    );
  const data = asRecord(envelope.data);
  if (!data) throw new Error("Feishu returned an incomplete response");
  return data;
}

function api(path: string): URL {
  return new URL("https://open.feishu.cn/open-apis/" + path);
}

async function execute(action: Action, context: LocalLinkActionContext) {
  const token = feishuSpreadsheetToken(context.params.spreadsheet_token);
  if (action === "resolve_table") {
    const data = await request(context, api(`sheets/v3/spreadsheets/${token}/sheets/query`));
    if (!Array.isArray(data.sheets)) throw new Error("Feishu returned no sheet inventory");
    return {
      sheets: data.sheets
        .slice(0, 100)
        .map((raw) => {
          const row = asRecord(raw);
          return { sheetId: row?.sheet_id, title: row?.title };
        })
        .filter((sheet) => typeof sheet.sheetId === "string" && typeof sheet.title === "string"),
    };
  }
  const base = `sheets/v2/spreadsheets/${token}/`;
  if (action === "read_rows" || action === "verify_row") {
    const target = feishuSheetRange(context.params.range);
    const url = api(base + "values/" + encodeURIComponent(target.range));
    url.searchParams.set("valueRenderOption", "UnformattedValue");
    const data = await request(context, url);
    const value = asRecord(data.valueRange);
    if (feishuSheetRange(value?.range).range !== target.range || !Array.isArray(value?.values))
      throw new Error("Feishu did not return the exact authorized range");
    const rows = value.values;
    return {
      range: target.range,
      values: Array.from({ length: target.rows }, (_, row) => {
        const cells = rows[row];
        return Array.from({ length: target.columns }, (_, column) => {
          const cell = Array.isArray(cells) ? (cells[column] ?? null) : null;
          return feishuReadCell(cell);
        });
      }),
    };
  }
  const { target, values } = feishuWriteRange(context.params, action);
  const append = action === "append_row";
  const data = await request(
    context,
    api(base + (append ? "values_append" : "values")),
    append ? "POST" : "PUT",
    {
      valueRange: { range: target.range, values: [values] },
    },
  );
  const updates = asRecord(data.updates) ?? data;
  const written = feishuSheetRange(updates.updatedRange);
  if (
    (data.spreadsheetToken && data.spreadsheetToken !== token) ||
    written.sheet !== target.sheet ||
    written.left !== target.left ||
    written.right !== target.right ||
    written.rows !== 1 ||
    // values_append writes to the first empty row at or below the range start,
    // which can lie past the requested rows; later reads verify that exact row.
    (append ? written.top < target.top : written.top !== target.top)
  )
    throw new Error("Feishu did not acknowledge the exact sheet and columns");
  return { range: written.range };
}

export const feishuSheetProvider: LocalLinkProviderSpec = {
  id: "feishu",
  displayName: "飞书电子表格",
  tokenLabel: "User access token",
  tokenPlaceholder: "u-…",
  async validate(context) {
    const identity = await request(context, api("authen/v1/user_info"));
    if (typeof identity.open_id !== "string" || !identity.open_id)
      throw new Error("Feishu did not identify the connected user");
    return {
      externalAccountId: identity.open_id,
      label: typeof identity.name === "string" ? identity.name : "飞书",
    };
  },
  actions: FEISHU_SHEET_ACTIONS.map((id) => ({
    id,
    title: id,
    description: "Feishu spreadsheet " + id,
    risk: id === "append_row" || id === "update_cell" ? "write" : "read",
    execute: (context) => execute(id, context),
  })),
};
