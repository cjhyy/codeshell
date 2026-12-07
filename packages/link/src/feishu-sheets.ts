export const FEISHU_SHEET_ACTIONS = [
  "resolve_table",
  "read_rows",
  "append_row",
  "update_cell",
  "verify_row",
] as const;

export function feishuSpreadsheetToken(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(value))
    throw new Error("Supply the exact Feishu spreadsheet token");
  return value;
}

export function feishuSheetRange(value: unknown) {
  const match =
    typeof value === "string" &&
    /^([A-Za-z0-9_-]{1,64})!([A-Z]{1,3})([1-9][0-9]{0,5})(?::([A-Z]{1,3})([1-9][0-9]{0,5}))?$/.exec(
      value,
    );
  if (!match) throw new Error("Supply an exact Feishu range such as SHEET!A1:C10");
  const [, sheet, firstColumn, firstRow, lastColumn = firstColumn, lastRow = firstRow] = match;
  const number = (column: string) =>
    [...column].reduce((sum, letter) => sum * 26 + letter.charCodeAt(0) - 64, 0);
  const left = number(firstColumn);
  const right = number(lastColumn);
  const top = Number(firstRow);
  const bottom = Number(lastRow);
  const rows = bottom - top + 1;
  const columns = right - left + 1;
  if (rows < 1 || columns < 1 || rows * columns > 512)
    throw new Error("The requested Feishu range must contain between 1 and 512 cells");
  return {
    sheet,
    left,
    right,
    top,
    bottom,
    rows,
    columns,
    range: `${sheet}!${firstColumn}${firstRow}:${lastColumn}${lastRow}`,
  };
}

export type FeishuCell = string | number | boolean | null;
export function feishuCell(value: unknown): FeishuCell {
  if (
    value === null ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  )
    return value;
  if (typeof value === "string" && value.length <= 4096 && !value.startsWith("=")) return value;
  throw new Error("Feishu writes accept plain text, finite numbers, booleans, and null cells");
}

/**
 * A cell read back from Feishu. Rich text (links, mentions) arrives as segment
 * objects; their visible text is what a plain write is compared against.
 */
export function feishuReadCell(value: unknown): FeishuCell {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  )
    return value;
  const segments = Array.isArray(value) ? value : [value];
  const texts = segments.map((segment) =>
    segment &&
    typeof segment === "object" &&
    typeof (segment as { text?: unknown }).text === "string"
      ? (segment as { text: string }).text
      : undefined,
  );
  if (texts.length > 0 && texts.every((text) => text !== undefined)) return texts.join("");
  // Unknown structured values never compare equal to a written plain cell.
  return JSON.stringify(value)?.slice(0, 4096) ?? "";
}

export function feishuWriteRange(
  params: Record<string, unknown>,
  action: "update_cell" | "append_row",
) {
  const target = feishuSheetRange(params.range);
  const values =
    action === "update_cell"
      ? [feishuCell(params.value)]
      : Array.isArray(params.values)
        ? params.values.map(feishuCell)
        : [];
  if (values.length !== target.columns || (action === "update_cell" && target.rows !== 1))
    throw new Error("The values must fill exactly the selected Feishu columns");
  return { target, values };
}
