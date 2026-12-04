import React from "react";
import { api, ApiError } from "./auth.js";
import type { ApiScope } from "./api-context.js";

interface FileMention {
  path: string;
  kind: "file" | "directory";
}

function safeEntry(value: unknown): value is FileMention {
  if (!value || typeof value !== "object" || !("kind" in value) || !("path" in value)) return false;
  return (
    (value.kind === "file" || value.kind === "directory") &&
    typeof value.path === "string" &&
    value.path.length <= 4096 &&
    !/[\u0000-\u001f\u007f\\]/u.test(value.path) &&
    value.path.split("/").every((part) => part && part !== "." && part !== "..")
  );
}

/** An old Hub may offer skills but lack file lookup. Only apply results to the originating draft. */
export function useFileMentions(scope: string, workspace: ApiScope | undefined, query?: string) {
  const cwd = workspace?.workspace;
  const projectId = workspace?.projectId ?? null;
  const key = JSON.stringify([scope, cwd, projectId, query]);
  const [result, setResult] = React.useState<{
    key: string;
    files: FileMention[];
    truncated?: boolean;
    error?: string;
  }>();
  React.useEffect(() => {
    if (!cwd || query === undefined) return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const data = await api<{ files?: unknown; truncated?: boolean }>(
          "/api/v1/files/mentions?q=" + encodeURIComponent(query),
          { signal: controller.signal },
          { workspace: cwd, projectId },
        );
        if (!controller.signal.aborted && Array.isArray(data.files)) {
          setResult({
            key,
            files: data.files.filter(safeEntry).slice(0, 12),
            truncated: data.truncated === true,
          });
        }
      } catch (error) {
        if (
          !controller.signal.aborted &&
          !(error instanceof ApiError && [400, 404].includes(error.status))
        )
          setResult({ key, files: [], error: "无法读取项目文件。" });
      }
    }, 150);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [key, cwd, projectId, query]);
  return result?.key === key ? result : undefined;
}
