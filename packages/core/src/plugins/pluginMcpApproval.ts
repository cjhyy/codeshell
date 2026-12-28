import { checkPluginReview, pluginReviewDigest } from "./pluginReview.js";
import { describePluginServer, type PluginMcpServerReview } from "./pluginMcpReview.js";
import { mutateInstalledPlugins, readInstalledPlugins } from "./installedPlugins.js";
import { matchingInstallKeys, pluginNameFromKey } from "./pluginHookApproval.js";
import { pluginMcpSnapshot } from "./installer/loadPluginMcp.js";
import { pluginMcpApprovalState, type PluginMcpApprovalState } from "./pluginMcpIntegrity.js";
import { approvePluginContent } from "./pluginTreeDigest.js";
import type { PluginInstallEntry } from "./types.js";

export { formatPluginMcpServer } from "./pluginMcpReview.js";

export interface PluginMcpTrustEntry {
  installKey: string;
  plugin: string;
  serverNames: string[];
  servers: PluginMcpServerReview[];
  reviewDigest: string;
  status: PluginMcpApprovalState;
}

export interface PluginMcpApprovalResult extends PluginMcpTrustEntry {
  changed: boolean;
}

export function reviewMcpEntry(installKey: string, entry: PluginInstallEntry) {
  const plugin = pluginNameFromKey(installKey);
  const snapshot = pluginMcpSnapshot(entry.installPath, plugin);
  const servers = Object.keys(snapshot.servers)
    .sort()
    .map((key) => describePluginServer(key.slice(plugin.length + 1), snapshot.servers[key]!));
  const review: PluginMcpTrustEntry = {
    installKey,
    plugin,
    servers,
    serverNames: servers.map((server) => server.name),
    reviewDigest: pluginReviewDigest(installKey, entry, snapshot.digest, servers),
    status: pluginMcpApprovalState(entry, servers.length > 0, snapshot.digest),
  };
  return { review, digest: snapshot.digest };
}

/** List every installed plugin's MCP trust without merging user MCP config. */
export function listPluginMcpTrust(): PluginMcpTrustEntry[] {
  const data = readInstalledPlugins();
  const out: PluginMcpTrustEntry[] = [];
  for (const [installKey, entries] of Object.entries(data.plugins)) {
    for (const entry of entries) {
      out.push(reviewMcpEntry(installKey, entry).review);
    }
  }
  return out.sort((a, b) => a.installKey.localeCompare(b.installKey));
}

/** Keep the original install digest for provenance. Approve the exact declaration reviewed. */
export function approveMcpEntry(
  installKey: string,
  entry: PluginInstallEntry,
  snapshot: ReturnType<typeof reviewMcpEntry>,
): boolean {
  let changed = snapshot.review.servers.length > 0 && approvePluginContent(installKey, entry);
  if (!entry.mcpDigest) {
    entry.mcpDigest = snapshot.digest;
    changed = true;
  }
  if (entry.approvedMcpDigest !== snapshot.digest) {
    entry.approvedMcpDigest = snapshot.digest;
    changed = true;
  }
  return changed;
}

/**
 * Revoke one install entry's MCP servers in place. The content approval is
 * left alone: it is shared with the plugin's other executable kinds, and
 * without an MCP approval it connects nothing. Servers the user adds
 * afterwards stay disconnected too. Returns whether it changed.
 */
export function revokeMcpEntry(entry: PluginInstallEntry): boolean {
  if (entry.approvedMcpDigest === undefined) return false;
  delete entry.approvedMcpDigest;
  return true;
}

function mutateMcpTrust(
  target: string,
  beforeCommit: (() => void) | undefined,
  action: "approve" | "revoke",
  expectedDigest?: string,
): PluginMcpApprovalResult[] {
  return (
    mutateInstalledPlugins((data) => {
      const out: PluginMcpApprovalResult[] = [];
      let writeNeeded = false;
      for (const installKey of matchingInstallKeys(data, target, "plugin MCP approval")) {
        for (const entry of data.plugins[installKey] ?? []) {
          const snapshot = reviewMcpEntry(installKey, entry);
          if (expectedDigest !== undefined)
            checkPluginReview(expectedDigest, snapshot.review.reviewDigest);
          const entryChanged =
            action === "approve"
              ? approveMcpEntry(installKey, entry, snapshot)
              : revokeMcpEntry(entry);
          writeNeeded ||= entryChanged;
          out.push({ ...reviewMcpEntry(installKey, entry).review, changed: entryChanged });
        }
      }
      if (writeNeeded) beforeCommit?.();
      return { ...(writeNeeded ? { value: data } : {}), result: out };
    }) ?? []
  );
}

/** Approve the MCP servers of every install entry the target names. */
export function approvePluginMcp(
  target: string,
  beforeCommit?: () => void,
  expectedDigest?: string,
): PluginMcpApprovalResult[] {
  return mutateMcpTrust(target, beforeCommit, "approve", expectedDigest);
}

/** Revoke MCP execution for every install entry the target names. */
export function revokePluginMcp(
  target: string,
  beforeCommit?: () => void,
): PluginMcpApprovalResult[] {
  return mutateMcpTrust(target, beforeCommit, "revoke");
}
