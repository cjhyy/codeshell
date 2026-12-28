import {
  approvePlugin,
  setNativePluginCoreCapability,
  setNativePluginHostCapability,
  revokePlugin,
  approvePluginHooks,
  revokePluginHooks,
  approvePluginMcp,
  revokePluginMcp,
  listPluginHooks,
  listPluginMcpTrust,
} from "@cjhyy/code-shell-core";
import {
  createMarketplaceLifetime,
  recoverInterruptedUpdates,
} from "@cjhyy/code-shell-core/internal";
import { seedDefaults } from "../../main/seed-defaults.js";
import { bootstrapCorePlugins } from "../../main/bootstrap-core-plugins.js";
import { applyGitPathFromSettings } from "../../main/git-path-settings.js";
import { registerProjectSettingsTrust } from "@cjhyy/code-shell-host/project-trust";
import { parentPort, workerData } from "node:worker_threads";
import * as market from "../../main/marketplace-service.js";
import { uninstallPluginEntry, updatePluginEntry } from "../../main/plugins-service.js";
import type { MarketplaceOperations } from "../../shared/plugin-library.js";
import { claimBusinessCommit } from "./business-calls.js";
import { skipCurrentDirectoryForPrograms } from "@cjhyy/code-shell-core/internal/programs";

skipCurrentDirectoryForPrograms();

type Handlers = {
  [K in keyof MarketplaceOperations]: (
    input: MarketplaceOperations[K]["input"],
    accept: () => void,
  ) => MarketplaceOperations[K]["result"] | Promise<MarketplaceOperations[K]["result"]>;
};
registerProjectSettingsTrust();
const lifetime = new AbortController();
const { closingFlag } = workerData as { closingFlag: Int32Array };
const isClosing = () => Atomics.load(closingFlag, 0) !== 0;
const operations = createMarketplaceLifetime(lifetime.signal, isClosing);
function assertOpen(): void {
  if (isClosing()) throw Error("Marketplace is closing");
}

const handlers: Handlers = {
  "plugins/nativeCapability": (decision, claim) => {
    const write = { expectedDigest: decision.expectedDigest, beforeCommit: claim };
    if (decision.scope === "core")
      setNativePluginCoreCapability(
        decision.installKey,
        decision.capability,
        decision.grant,
        write,
      );
    else
      setNativePluginHostCapability(
        decision.installKey,
        decision.capability,
        decision.grant,
        write,
      );
  },
  "plugins/approve": ({ installKey, review }, claim) => approvePlugin(installKey, claim, review ?? { hooks: "", mcp: "" }),
  "plugins/revoke": ({ installKey }, claim) => revokePlugin(installKey, claim),
  "plugins/approveHooks": ({ installKey, review }, claim) => approvePluginHooks(installKey, claim, review ?? ""),
  "plugins/revokeHooks": ({ installKey }, claim) => revokePluginHooks(installKey, claim),
  "plugins/approveMcp": ({ installKey, review }, claim) => approvePluginMcp(installKey, claim, review ?? ""),
  "plugins/revokeMcp": ({ installKey }, claim) => revokePluginMcp(installKey, claim),
  "plugins/hooks": ({ disabledPlugins }) => listPluginHooks(disabledPlugins),
  "mcp/pluginTrust": () => listPluginMcpTrust(),
  async "marketplace/bootstrap"({ resourcesDir }) {
    recoverInterruptedUpdates();
    await seedDefaults(resourcesDir, undefined, lifetime.signal);
    lifetime.signal.throwIfAborted();
    await bootstrapCorePlugins(undefined, lifetime.signal);
  },
  "marketplace/list": () => market.listMarketplacesForUi(),
  "marketplace/load": ({ name }) => market.loadMarketplaceForUi(name),
  "marketplace/jobs": () => market.listPluginInstallJobsForUi(),
  "marketplace/recommended": () => market.listRecommendedMarketplacesForUi(),
  "marketplace/add": ({ source }, claim) => market.addMarketplaceFromInput(source, claim),
  "marketplace/addRecommended": ({ id }, claim) => market.addRecommendedMarketplaceForUi(id, claim),
  "marketplace/remove": ({ name }, claim) => market.removeMarketplaceForUi(name, claim),
  "marketplace/refresh": ({ name }, claim) => market.refreshMarketplaceForUi(name, claim),
  "marketplace/install": ({ pluginName, marketplaceName }, claim) =>
    market.installPluginForUi(pluginName, marketplaceName, claim),
  "marketplace/retry": ({ id }, claim) => market.retryPluginInstallJobForUi(id, claim),
  "marketplace/uninstall": ({ pluginName, marketplaceName }, claim) =>
    uninstallPluginEntry(pluginName, marketplaceName, claim),
  "marketplace/updatePlugin": ({ installKey }, claim) =>
    updatePluginEntry(installKey, undefined, claim),
};
if (!parentPort) throw Error("Marketplace requires its Host thread");
const port = parentPort;
market.onPluginInstallJobsChanged((jobs) => port.postMessage({ type: "jobs", jobs }));
let active = 0;
let drainId: number | undefined;
const tryDrain = () => {
  if (
    drainId !== undefined &&
    active === 0 &&
    !market
      .listPluginInstallJobsForUi()
      .some((j) => j.status === "queued" || j.status === "installing")
  ) {
    port.postMessage({ id: drainId, error: operations.cleanupError });
    drainId = undefined;
  }
};
market.onPluginInstallJobsChanged(tryDrain);
port.on(
  "message",
  async <K extends keyof Handlers>({
    id,
    method,
    input,
    permit,
  }: {
    id: number;
    method: K;
    input: MarketplaceOperations[K]["input"];
    permit?: Int32Array;
  }) => {
    if ((method as string) === "drain") {
      drainId = id;
      lifetime.abort(new Error("Marketplace is closing"));
      market.cancelQueuedPluginInstalls();
      tryDrain();
      return;
    }
    ++active;
    try {
      if (!Object.hasOwn(handlers, method)) throw Error("Unknown marketplace operation");
      if (permit && Atomics.load(permit, 0) < 0) throw Error("Document write was revoked");
      if (
        [
          "marketplace/bootstrap",
          "marketplace/add",
          "marketplace/addRecommended",
          "marketplace/refresh",
          "marketplace/install",
          "marketplace/retry",
          "marketplace/updatePlugin",
        ].includes(method)
      )
        await applyGitPathFromSettings();
      assertOpen();
      const value = await operations.run(() =>
        handlers[method](input, () => {
          assertOpen();
          if (!permit) throw Error("Missing marketplace write permit");
          claimBusinessCommit(permit);
        }),
      );
      port.postMessage({
        id,
        value,
        commands:
          !!permit &&
          Atomics.load(permit, 0) === 1 &&
          (method === "marketplace/uninstall" || method === "marketplace/updatePlugin"),
      });
    } catch (error) {
      port.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
    } finally {
      --active;
      tryDrain();
    }
  },
);
