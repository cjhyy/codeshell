import { app, ipcMain } from "electron";
import { summarizeProjectTrust } from "@cjhyy/code-shell-core/internal";
import { showSystemNotification } from "./system-notification.js";
import type { ExternalRuntimeControl } from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import { setProjectTrustWithRevocation } from "./project-trust-lifecycle.js";
import { requireRendererProjectPath } from "./renderer-project-path.js";
import { loadRecents } from "./recents-store.js";
import { updateHostedProjectTrust } from "./hosted-project-trust.js";
import type { CallShellBusiness } from "../shared/shell-business-contracts.js";
import type { IpcMainInvokeEvent } from "electron";
import { getTrust, type TrustLevel } from "@cjhyy/code-shell-host/project-trust";

export interface TrustNotificationIpcDeps {
  host: { callBusiness: CallShellBusiness; documentSignal(event: IpcMainInvokeEvent): AbortSignal };
  externalRuntimeControl: () => Pick<ExternalRuntimeControl, "revokeProjectTrust"> | null;
  /** The project's own settings started or stopped applying. */
  onChanged: () => void;
}

/** Project trust, recents, native notification and dock-badge routes. */
export function registerTrustNotificationIpc(deps: TrustNotificationIpcDeps) {
  ipcMain.handle("trust:get", async (_e, p: string) => {
    if (typeof p !== "string") throw new Error("trust:get requires path");
    return getTrust(await requireRendererProjectPath(p));
  });

  ipcMain.handle("trust:set", async (event, p: string, level: TrustLevel) => {
    const signal = deps.host.documentSignal(event);
    if (typeof p !== "string") throw new Error("trust:set requires path");
    if (level !== "trusted" && level !== "untrusted") throw new Error("invalid level");
    const cwd = await requireRendererProjectPath(p);
    try {
      await setProjectTrustWithRevocation(cwd, level, {
        setTrust: (path, level) =>
          updateHostedProjectTrust(deps.host.callBusiness, path, level, signal),
        revokeExternalRuntimeTrust: async (cwd) =>
          deps.externalRuntimeControl()?.revokeProjectTrust(cwd),
      });
    } finally {
      deps.onChanged();
    }
  });

  ipcMain.handle("trust:risks", async (_e, p: string) => {
    if (typeof p !== "string") throw new Error("trust:risks requires path");
    return summarizeProjectTrust(await requireRendererProjectPath(p));
  });

  ipcMain.handle("recents:list", async () => loadRecents());

  ipcMain.handle(
    "notify:show",
    async (_e, opts: { title: string; body?: string; subtitle?: string }) => {
      if (
        !opts ||
        typeof opts.title !== "string" ||
        !opts.title ||
        opts.title.length > 512 ||
        (opts.body !== undefined && (typeof opts.body !== "string" || opts.body.length > 4_096)) ||
        (opts.subtitle !== undefined &&
          (typeof opts.subtitle !== "string" || opts.subtitle.length > 1_024))
      ) {
        throw new Error("notify:show requires bounded text");
      }
      showSystemNotification(opts);
    },
  );

  ipcMain.handle("badge:set", async (_e, count: number) => {
    if (typeof count !== "number") throw new Error("badge:set requires number");
    if (process.platform === "darwin") {
      app.dock?.setBadge(count > 0 ? String(count) : "");
    } else {
      app.setBadgeCount?.(count);
    }
  });
}
