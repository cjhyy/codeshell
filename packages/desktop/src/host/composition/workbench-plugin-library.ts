import { randomUUID } from "node:crypto";
import { HostRevokedError, type HostRequestContext } from "../../main/desktop-host/authority.js";
import { businessArguments } from "../../main/desktop-host/business-read.js";
import {
  InvalidParams,
  WorkerCommandError,
  type DesktopHostMethod,
} from "../../main/desktop-host/server.js";
import {
  workbenchPluginEditNames,
  type WorkbenchPluginEdit,
  type WorkbenchPluginEdits,
} from "../../shared/workbench-plugin-edits.js";
import type { BusinessGrant } from "./business-calls.js";

type Writer<K extends WorkbenchPluginEdit> = (
  input: WorkbenchPluginEdits[K]["input"],
  grant: BusinessGrant,
) => Promise<WorkbenchPluginEdits[K]["result"]>;
export type WorkbenchPluginWriters = { [K in WorkbenchPluginEdit]: Writer<K> };

/** The two package writers of the extension worker that are plain forwards. */
export function pickPluginPackageWriters(methods: {
  "plugins/checkUpdate": WorkbenchPluginWriters["plugins/checkUpdate"];
  "plugins/uninstallLocal": WorkbenchPluginWriters["plugins/uninstallLocal"];
}) {
  return {
    "plugins/checkUpdate": methods["plugins/checkUpdate"],
    "plugins/uninstallLocal": methods["plugins/uninstallLocal"],
  };
}

/** Main acknowledges a native refresh only for this prefix (see main-supervisor). */
const REFRESH_PREFIX = "workbench-settings:plugins:";

// The Main adapters forwarded any value; the writers judge its meaning. Here
// only the shape is fixed, so an empty source still gets the writer's answer.
function text(value: unknown): string {
  if (typeof value !== "string" || value.length > 32_768 || value.includes("\0"))
    throw new InvalidParams("Expected a bounded string");
  return value;
}
const parsers: {
  [K in WorkbenchPluginEdit]: (params: unknown) => WorkbenchPluginEdits[K]["input"];
} = {
  "marketplace/add": (p) => ({ source: text(businessArguments(p, ["source"]).source) }),
  "marketplace/addRecommended": (p) => ({ id: text(businessArguments(p, ["id"]).id) }),
  "marketplace/remove": (p) => ({ name: text(businessArguments(p, ["name"]).name) }),
  "marketplace/refresh": (p) => ({ name: text(businessArguments(p, ["name"]).name) }),
  "marketplace/install": (p) => plugin(p),
  "marketplace/retry": (p) => ({ id: text(businessArguments(p, ["id"]).id) }),
  "marketplace/uninstall": (p) => plugin(p),
  "marketplace/updatePlugin": (p) => ({
    installKey: text(businessArguments(p, ["installKey"]).installKey),
  }),
  "plugins/checkUpdate": (p) => ({ name: text(businessArguments(p, ["name"]).name) }),
  "plugins/uninstallLocal": (p) => ({ name: text(businessArguments(p, ["name"]).name) }),
};
function plugin(params: unknown) {
  const { pluginName, marketplaceName } = businessArguments(params, [
    "pluginName",
    "marketplaceName",
  ]);
  return { pluginName: text(pluginName), marketplaceName: text(marketplaceName) };
}

/**
 * Workbench plugin writes run the Host's own writers under the calling
 * document's commit permit, exactly as Main's business calls did. A write that
 * changed plugin commands answers only after Main has refreshed its windows.
 */
export function workbenchPluginLibrary(
  writers: WorkbenchPluginWriters,
  reserve: (context: HostRequestContext) => { permit: Int32Array; release(): void },
  refreshTimeoutMs = 30_000,
) {
  const refreshes = new Map<string, { done: Promise<boolean>; finish(ok: boolean): void }>();
  let closed = false;
  function method<K extends WorkbenchPluginEdit>(name: K): [K, DesktopHostMethod] {
    return [
      name,
      {
        async run(context, params) {
          if (closed) throw new HostRevokedError();
          const input = parsers[name](params);
          context.assertCurrent();
          const lease = reserve(context);
          const requestId = REFRESH_PREFIX + randomUUID();
          try {
            let value: WorkbenchPluginEdits[K]["result"];
            try {
              value = await (writers[name] as Writer<K>)(input, {
                requestId,
                permit: lease.permit,
                signal: context.documentSignal,
                assertCurrent: context.assertCurrent,
              });
            } catch (error) {
              context.assertCurrent();
              throw new WorkerCommandError({
                code: -32603,
                message: error instanceof Error ? error.message : "Plugin operation failed",
              });
            }
            const refresh = refreshes.get(requestId);
            if (refresh && !(await refresh.done))
              throw new WorkerCommandError({
                code: -32603,
                message:
                  "Plugin change saved, but native refresh was not confirmed. Reload plugins.",
              });
            return value ?? null;
          } finally {
            refreshes.get(requestId)?.finish(false);
            lease.release();
          }
        },
      },
    ];
  }
  return {
    methods: workbenchPluginEditNames.map((name) => method(name)),
    /** Called when a writer changed plugin commands for this request id. */
    changed(requestId: string) {
      if (!requestId.startsWith(REFRESH_PREFIX) || refreshes.has(requestId)) return;
      let finish!: (ok: boolean) => void;
      const done = new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => finish(false), refreshTimeoutMs);
        timer.unref?.();
        finish = (ok) => {
          clearTimeout(timer);
          refreshes.delete(requestId);
          resolve(ok);
        };
      });
      refreshes.set(requestId, { done, finish });
      if (closed) finish(false);
    },
    /** Consumes only Main's acknowledgement for one of these requests. */
    receive(frame: unknown): boolean {
      const ack = frame as { type?: unknown; requestId?: unknown; ok?: unknown } | null;
      if (ack?.type !== "settings-refreshed" || typeof ack.requestId !== "string") return false;
      const refresh = refreshes.get(ack.requestId);
      if (!refresh) return false;
      refresh.finish(ack.ok === true);
      return true;
    },
    close() {
      closed = true;
      for (const refresh of [...refreshes.values()]) refresh.finish(false);
    },
  };
}
