import { fetch as nativeFetch } from "expo/fetch";
import { remoteDeviceCredential } from "@codeshell/web/lib/accountRelaySession";

class SessionExpired extends Error {}

export function workbenchApi(origin: string) {
  let auth: Promise<void> | undefined;
  async function withDeadline<T>(
    ms: number,
    timeoutMessage: string,
    run: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(timeoutMessage));
        controller.abort();
      }, ms);
    });
    try {
      return await Promise.race([run(controller.signal), timeout]);
    } finally {
      clearTimeout(timer!);
    }
  }
  const request = async (
    path: string,
    body?: object,
    cwd?: string,
    signal?: AbortSignal,
    method?: "PUT" | "POST",
  ) => {
    const response = await nativeFetch(origin + path, {
      method: method ?? (body ? "POST" : "GET"),
      redirect: "error",
      credentials: "include",
      signal,
      headers: {
        Origin: origin,
        ...(body ? { "Content-Type": "application/json" } : {}),
        ...(cwd ? { "X-CodeShell-Workspace": encodeURIComponent(cwd) } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!response.ok) {
      if (response.status === 401) {
        auth = undefined;
        throw new SessionExpired("电脑连接已失效，请重新验证。");
      }
      const detail = await response
        .json()
        .then((value: { error?: unknown; message?: unknown }) =>
          typeof value?.error === "string"
            ? value.error
            : typeof value?.message === "string"
              ? value.message
              : "",
        )
        .catch(() => "");
      if (detail && response.status !== 404) throw new Error(detail);
      throw new Error(
        response.status === 404
          ? "这台电脑尚未提供此能力，请更新桌面端。"
          : `电脑请求失败（${response.status}）`,
      );
    }
    return response.json();
  };
  async function ready() {
    auth ??= withDeadline(10000, "连接电脑超时，请重试。", (signal) =>
      request("/api/v1/desktop/session", remoteDeviceCredential(), undefined, signal),
    ).then(
      () => {},
      (e) => {
        auth = undefined;
        throw e;
      },
    );
    await auth;
  }
  return {
    ready,
    async read<T>(path: string, cwd?: string, signal?: AbortSignal): Promise<T> {
      await ready();
      try {
        return await request(path, undefined, cwd, signal);
      } catch (error) {
        if (!(error instanceof SessionExpired) || signal?.aborted) throw error;
        await ready();
        return request(path, undefined, cwd, signal);
      }
    },
    /** Writes a configuration resource; the Host answers with the new snapshot. */
    async put<T>(path: string, body: object, cwd?: string): Promise<T> {
      await ready();
      return request(path, body, cwd, undefined, "PUT");
    },
    async chat(message: string): Promise<{ text: string; queued: boolean }> {
      await ready();
      return withDeadline(120000, "等待回复超时，消息可能已送达。", (signal) =>
        request("/api/v1/mobile-workbench/mimi", { message }, undefined, signal),
      );
    },
  };
}
export type WorkbenchApi = ReturnType<typeof workbenchApi>;
