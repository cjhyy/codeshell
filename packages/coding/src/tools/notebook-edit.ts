/**
 * NotebookEditTool — read and edit Jupyter notebook (.ipynb) cells.
 */

import {
  decodeUserText,
  followFileLink,
  isFileOutdated,
  rememberFile,
  rememberFileEdit,
  writeUserFile,
  type ToolContext,
  type ToolDefinition,
} from "@cjhyy/code-shell-core/extension";
import { randomUUID } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

export const notebookEditToolDef: ToolDefinition = {
  name: "NotebookEdit",
  description:
    "Edit a Jupyter notebook (.ipynb) file. Supports actions: " +
    "'read' to view cells, 'insert' to add a cell, 'replace' to update a cell, " +
    "'delete' to remove a cell.",
  inputSchema: {
    type: "object",
    properties: {
      file_path: {
        type: "string",
        description: "Path to the .ipynb file",
      },
      action: {
        type: "string",
        enum: ["read", "insert", "replace", "delete"],
        description: "Operation to perform",
      },
      cell_index: {
        type: "number",
        description: "Cell index (0-based). Required for replace and delete.",
      },
      cell_type: {
        type: "string",
        enum: ["code", "markdown", "raw"],
        description: "Cell type for insert/replace (default: 'code')",
      },
      source: {
        type: "string",
        description: "Cell content for insert/replace. A replace without it keeps the content.",
      },
    },
    required: ["file_path", "action"],
  },
};

interface NotebookCell {
  cell_type: string;
  id?: string;
  /** The whole text, or its lines. */
  source: string | string[];
  metadata: Record<string, unknown>;
  attachments?: unknown;
  outputs?: unknown[];
  execution_count?: number | null;
}

interface Notebook {
  cells: NotebookCell[];
  metadata: Record<string, unknown>;
  nbformat: number;
  nbformat_minor: number;
}

export async function notebookEditTool(
  args: Record<string, unknown>,
  ctx?: ToolContext,
): Promise<string> {
  const rawPath = args.file_path as string;
  const action = args.action as string;

  if (!rawPath) return "Error: file_path is required";
  const cwd = ctx?.cwd ?? process.cwd();
  const filePath = isAbsolute(rawPath) ? rawPath : resolve(cwd, rawPath);
  if (!filePath.endsWith(".ipynb")) return "Error: file must be a .ipynb file";

  if (!["read", "replace", "insert", "delete"].includes(action)) return `Unknown action: ${action}`;
  const text = existsSync(filePath) ? decodeUserText(filePath, readFileSync(filePath)) : undefined;
  if (text === undefined && action !== "insert") return `Error: File not found: ${filePath}`;
  if (action !== "read" && text !== undefined && isFileOutdated(ctx?.sessionId, filePath, text)) {
    return "Error: The notebook has changed since you last read it. Read it again before editing cells.";
  }
  const nb: Notebook = text === undefined ? createEmptyNotebook() : JSON.parse(text);
  if (action === "read") {
    rememberFile(ctx?.sessionId, filePath, text!);
    const lines: string[] = [`Notebook: ${filePath} (${nb.cells.length} cells)\n`];
    nb.cells.forEach((cell, i) => {
      const source = [cell.source].flat().join("");
      const preview = source.slice(0, 200);
      lines.push(`[${i}] ${cell.cell_type}: ${preview}${source.length > 200 ? "..." : ""}`);
    });
    return lines.join("\n");
  }

  if (action === "insert") {
    const cellType = (args.cell_type as string) ?? "code";
    const source = (args.source as string) ?? "";
    const index = (args.cell_index as number) ?? nb.cells.length;

    nb.cells.splice(index, 0, createCell(nb, cellType, source));
    writeNotebook(filePath, nb, text, ctx?.sessionId);
    return `Inserted ${cellType} cell at index ${index}.`;
  }

  if (action === "replace") {
    const index = args.cell_index as number;
    if (index === undefined || index < 0 || index >= nb.cells.length) {
      return `Error: Invalid cell_index ${index}. Notebook has ${nb.cells.length} cells.`;
    }
    const cell = nb.cells[index];
    const cellType = (args.cell_type as string) ?? cell.cell_type;
    const source = args.source as string | undefined;
    if (cellType !== "code") {
      delete cell.outputs;
      delete cell.execution_count;
    } else if (source !== undefined || cell.cell_type !== "code") {
      // The output was that of the old code, and only text cells have attachments.
      cell.outputs = [];
      cell.execution_count = null;
      delete cell.attachments;
    }
    cell.cell_type = cellType;
    if (source !== undefined) cell.source = splitLines(source);
    writeNotebook(filePath, nb, text, ctx?.sessionId);
    return `Replaced cell ${index} with ${cellType} cell.`;
  }

  if (action === "delete") {
    const index = args.cell_index as number;
    if (index === undefined || index < 0 || index >= nb.cells.length) {
      return `Error: Invalid cell_index ${index}. Notebook has ${nb.cells.length} cells.`;
    }
    nb.cells.splice(index, 1);
    writeNotebook(filePath, nb, text, ctx?.sessionId);
    return `Deleted cell ${index}. Notebook now has ${nb.cells.length} cells.`;
  }

  return `Unknown action: ${action}`;
}

function writeNotebook(
  filePath: string,
  nb: Notebook,
  before: string | undefined,
  sessionId: string | undefined,
): void {
  const path = followFileLink(filePath);
  const after = JSON.stringify(nb, null, 1) + "\n";
  writeUserFile(path, after);
  rememberFileEdit(sessionId, { path, before, after });
}

function createEmptyNotebook(): Notebook {
  return {
    cells: [],
    metadata: {
      kernelspec: { display_name: "Python 3", language: "python", name: "python3" },
      language_info: { name: "python", version: "3.10.0" },
    },
    nbformat: 4,
    nbformat_minor: 5,
  };
}

function createCell(nb: Notebook, type: string, source: string): NotebookCell {
  const cell: NotebookCell = { cell_type: type, source: splitLines(source), metadata: {} };
  // Mandatory since format 4.5, and not allowed before it.
  if (nb.nbformat > 4 || (nb.nbformat === 4 && nb.nbformat_minor >= 5)) cell.id = randomUUID();
  if (type === "code") {
    cell.outputs = [];
    cell.execution_count = null;
  }
  return cell;
}

function splitLines(source: string): string[] {
  return source.split("\n").map((line, i, all) => (i < all.length - 1 ? line + "\n" : line));
}
