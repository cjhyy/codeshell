/**
 * Trust state and approval for native plugins, plus the one action that
 * approves everything executable in a plugin at once (command hooks, MCP
 * servers and the native entry).
 */

import { isDeepStrictEqual } from "node:util";
import { mutateInstalledPlugins, readInstalledPlugins } from "../installedPlugins.js";
import { checkPluginReview, pluginReviewDigest } from "../pluginReview.js";
import {
  approveHookEntry,
  matchingInstallKeys,
  pluginNameFromKey,
  revokeHookEntry,
} from "../pluginHookApproval.js";
import {
  inspectPluginHooks,
  pluginHookApprovalState,
  type PluginHookApprovalState,
} from "../pluginHookIntegrity.js";
import { approveMcpEntry, reviewMcpEntry, revokeMcpEntry } from "../pluginMcpApproval.js";
import type { PluginMcpApprovalState } from "../pluginMcpIntegrity.js";
import {
  approvePluginContent,
  pluginContentState,
  pluginTreeDigest,
  type InstallRecordOptions,
} from "../pluginTreeDigest.js";
import type { PluginInstallEntry } from "../types.js";
import { isNativePanelCapability, type NativePanelCapability } from "./panel-capabilities.js";
import {
  diffNativeSurface,
  NATIVE_PLUGIN_API_VERSION,
  nativeNamingProblem,
  nativePluginSurface,
  readNativePluginManifest,
  type NativePluginManifest,
  type NativePluginSurface,
  type NativeSurfaceDiff,
} from "./manifest.js";

/**
 * - `none`: the plugin has no native entry.
 * - `invalid`: it has one, but the manifest or its names cannot be used.
 * - `incompatible`: it was written against a newer `ctx` than this host has.
 * - `pending` / `approved`: as for hooks and MCP servers. Only `approved` may
 *   start a process.
 */
export type NativePluginState = "none" | "invalid" | "incompatible" | "pending" | "approved";

export interface NativePluginInspection {
  state: NativePluginState;
  manifest?: NativePluginManifest;
  surface?: NativePluginSurface;
  error?: string;
}

/**
 * Why a readable manifest cannot run under this install key on this host.
 * Checked when the plugin is inspected, and again on the copy that is about
 * to run.
 */
export function nativeManifestProblem(
  installKey: string,
  manifest: NativePluginManifest,
): { state: "invalid" | "incompatible"; error: string } | undefined {
  const naming = nativeNamingProblem(pluginNameFromKey(installKey), manifest);
  if (naming) return { state: "invalid", error: naming };
  if (manifest.apiVersion > NATIVE_PLUGIN_API_VERSION) {
    return {
      state: "incompatible",
      error: `needs plugin API ${manifest.apiVersion}; this CodeShell provides ${NATIVE_PLUGIN_API_VERSION}`,
    };
  }
  return undefined;
}

/**
 * Read one install's native manifest and decide whether it may run. Approval
 * binds to the plugin as it was installed, like hooks and MCP servers, and has
 * its own record so that approving another executable kind never starts this
 * one. The manifest is read from disk as it is now: local edits count.
 */
export function inspectNativePlugin(
  installKey: string,
  entry: PluginInstallEntry,
): NativePluginInspection {
  const read = readNativePluginManifest(entry.installPath);
  if (read.kind === "none") return { state: "none" };
  if (read.kind === "invalid") return { state: "invalid", error: read.error };
  const manifest = read.manifest;
  const surface = nativePluginSurface(manifest);
  const problem = nativeManifestProblem(installKey, manifest);
  if (problem) return { ...problem, manifest, surface };
  return {
    state:
      pluginContentState(entry) === "approved" && entry.approvedNativeDigest === entry.contentDigest
        ? "approved"
        : "pending",
    manifest,
    surface,
  };
}

/**
 * Fields written at install/update. The native approval survives a download
 * only for a byte-identical tree, and any update from the user's own
 * directory (`keepApprovals`). The approved surface is kept across updates
 * because it is what the next review is compared against.
 */
export function pluginNativeInstallRecord(
  contentDigest: string | undefined,
  previousEntries: PluginInstallEntry[] = [],
  options: InstallRecordOptions = {},
): Pick<PluginInstallEntry, "approvedNativeDigest" | "approvedNativeSurface"> {
  const approved =
    contentDigest !== undefined &&
    previousEntries.some(
      (entry) =>
        entry.contentDigest !== undefined &&
        entry.approvedNativeDigest === entry.contentDigest &&
        (options.keepApprovals === true || entry.contentDigest === contentDigest),
    );
  const baseline = previousEntries.find(
    (entry) => entry.approvedNativeSurface !== undefined,
  )?.approvedNativeSurface;
  return {
    ...(approved ? { approvedNativeDigest: contentDigest } : {}),
    ...(baseline ? { approvedNativeSurface: baseline } : {}),
  };
}

function approveNativeEntry(
  installKey: string,
  entry: PluginInstallEntry,
  inspection: NativePluginInspection,
): boolean {
  if (inspection.state === "invalid" || inspection.state === "incompatible") {
    throw new Error(
      `plugin "${installKey}" native entry cannot be approved: ${inspection.error ?? inspection.state}`,
    );
  }
  let changed = approvePluginContent(installKey, entry);
  if (entry.approvedNativeDigest !== entry.contentDigest) {
    entry.approvedNativeDigest = entry.contentDigest;
    changed = true;
  }
  // Without a native entry there is no surface to review; keep the last one.
  if (inspection.surface && !isDeepStrictEqual(entry.approvedNativeSurface, inspection.surface)) {
    entry.approvedNativeSurface = inspection.surface;
    changed = true;
  }
  return changed;
}

export interface PluginApprovalSummary {
  installKey: string;
  plugin: string;
  hooks: PluginHookApprovalState;
  mcp: PluginMcpApprovalState;
  native: NativePluginState;
  changed: boolean;
}

function summarize(
  installKey: string,
  entry: PluginInstallEntry,
  changed: boolean,
): PluginApprovalSummary {
  const plugin = pluginNameFromKey(installKey);
  return {
    installKey,
    plugin,
    hooks: pluginHookApprovalState(entry),
    mcp: reviewMcpEntry(installKey, entry).review.status,
    native: inspectNativePlugin(installKey, entry).state,
    changed,
  };
}

/**
 * One decision covers the native entry, hooks and the reviewed MCP declaration.
 * Adding or changing MCP servers later requires a new decision.
 * A plugin with nothing executable has nothing to approve. One registry write
 * covers it all, so a kind that cannot be approved (an unusable native
 * manifest) fails the whole action and leaves the record untouched.
 */
export function approvePlugin(
  target: string,
  beforeCommit?: () => void,
  expected?: { hooks: string; mcp: string },
): PluginApprovalSummary[] {
  return (
    mutateInstalledPlugins((data) => {
      const out: PluginApprovalSummary[] = [];
      let writeNeeded = false;
      for (const installKey of matchingInstallKeys(data, target, "plugin approval")) {
        for (const entry of data.plugins[installKey] ?? []) {
          let changed = false;
          const hooks = inspectPluginHooks(entry.installPath);
          const snapshot = reviewMcpEntry(installKey, entry);
          if (expected !== undefined) {
            checkPluginReview(expected.hooks, pluginReviewDigest(installKey, entry, hooks.digest));
            checkPluginReview(expected.mcp, snapshot.review.reviewDigest);
          }
          const hasServers = snapshot.review.servers.length > 0;
          const native = inspectNativePlugin(installKey, entry);
          if (hooks.hasExecutableHooks || hasServers || native.state !== "none") {
            changed = approvePluginContent(installKey, entry);
            // A definition that does not parse runs nothing either way.
            if (hooks.state !== "invalid") {
              changed = approveHookEntry(installKey, entry, hooks) || changed;
            }
            changed = approveMcpEntry(installKey, entry, snapshot) || changed;
            changed = approveNativeEntry(installKey, entry, native) || changed;
          }
          writeNeeded ||= changed;
          out.push(summarize(installKey, entry, changed));
        }
      }
      if (writeNeeded) beforeCommit?.();
      return { ...(writeNeeded ? { value: data } : {}), result: out };
    }) ?? []
  );
}

const hostCapabilityFields = {
  notifications: "approvedNativeNotificationDigest",
  external: "approvedNativeExternalDigest",
  automations: "approvedNativeAutomationDigest",
} as const;
type FixedNativeHostCapability = keyof typeof hostCapabilityFields;
export type NativePluginHostCapability = FixedNativeHostCapability | NativePanelCapability;
const coreCapabilityFields = {
  "tools.call": "approvedNativeToolCallDigest",
  llm: "approvedNativeModelDigest",
  "sessions.read": "approvedNativeSessionReadDigest",
  events: "approvedNativeEventsDigest",
  "session.inject": "approvedNativeSessionInjectionDigest",
} as const;
export type NativePluginCoreCapability = keyof typeof coreCapabilityFields;
type NativeCapabilityField =
  | (typeof hostCapabilityFields)[FixedNativeHostCapability]
  | (typeof coreCapabilityFields)[NativePluginCoreCapability];

function nativeCapabilityGrantMatches(
  entry: PluginInstallEntry,
  digest: string,
  grantedDigest: string | undefined,
): boolean {
  return (
    entry.contentDigest === digest &&
    entry.approvedNativeDigest === digest &&
    grantedDigest === digest &&
    pluginContentState(entry) === "approved"
  );
}

function nativePluginCapabilityGranted(
  installKey: string,
  digest: string,
  readGrant: (entry: PluginInstallEntry) => string | undefined,
): boolean {
  const { plugins } = readInstalledPlugins();
  const entry = Object.hasOwn(plugins, installKey) ? plugins[installKey]?.at(-1) : undefined;
  return !!entry && nativeCapabilityGrantMatches(entry, digest, readGrant(entry));
}

function hostCapabilityGrantReader(capability: string) {
  if (isNativePanelCapability(capability)) {
    return (entry: PluginInstallEntry) => entry.approvedNativePanelGrants?.[capability];
  }
  if (Object.hasOwn(hostCapabilityFields, capability)) {
    const field = hostCapabilityFields[capability as FixedNativeHostCapability];
    return (entry: PluginInstallEntry) => entry[field];
  }
}

function coreCapabilityGrantReader(capability: string) {
  if (Object.hasOwn(coreCapabilityFields, capability)) {
    const field = coreCapabilityFields[capability as NativePluginCoreCapability];
    return (entry: PluginInstallEntry) => entry[field];
  }
}

export function nativePluginHostCapabilityGranted(
  installKey: string,
  digest: string,
  capability: NativePluginHostCapability,
): boolean {
  const readGrant = hostCapabilityGrantReader(capability);
  return !!readGrant && nativePluginCapabilityGranted(installKey, digest, readGrant);
}

export function nativePluginCoreCapabilityGranted(
  installKey: string,
  digest: string,
  capability: NativePluginCoreCapability,
): boolean {
  const readGrant = coreCapabilityGrantReader(capability);
  return !!readGrant && nativePluginCapabilityGranted(installKey, digest, readGrant);
}

export function setNativePluginNotifications(installKey: string, grant: boolean): void {
  setNativePluginHostCapability(installKey, "notifications", grant);
}

export function nativePluginNotificationsGranted(installKey: string, digest: string): boolean {
  return nativePluginHostCapabilityGranted(installKey, digest, "notifications");
}

type NativeGrantWrite = {
  expectedDigest: string;
  beforeCommit(): void;
};

export function setNativePluginHostCapability(
  installKey: string,
  capability: NativePluginHostCapability,
  grant: boolean,
  write?: NativeGrantWrite,
): void {
  if (isNativePanelCapability(capability)) {
    setNativePluginCapability(installKey, capability, undefined, "hostCapabilities", grant, write);
    return;
  }
  if (!Object.hasOwn(hostCapabilityFields, capability)) throw new Error("Unknown Host capability");
  setNativePluginCapability(
    installKey,
    capability,
    hostCapabilityFields[capability],
    "hostCapabilities",
    grant,
    write,
  );
}

export function setNativePluginCoreCapability(
  installKey: string,
  capability: NativePluginCoreCapability,
  grant: boolean,
  write?: NativeGrantWrite,
): void {
  if (!Object.hasOwn(coreCapabilityFields, capability)) throw new Error("Unknown Core capability");
  setNativePluginCapability(
    installKey,
    capability,
    coreCapabilityFields[capability],
    "coreCapabilities",
    grant,
    write,
  );
}

function setNativePluginCapability(
  installKey: string,
  capability: string,
  field: NativeCapabilityField | undefined,
  declaration: "hostCapabilities" | "coreCapabilities",
  grant: boolean,
  write?: NativeGrantWrite,
): void {
  mutateInstalledPlugins((data) => {
    const entry = Object.hasOwn(data.plugins, installKey)
      ? data.plugins[installKey]?.at(-1)
      : undefined;
    if (!entry) throw new Error("An exact installed plugin key is required");
    const inspection = grant || write ? inspectNativePlugin(installKey, entry) : undefined;
    if (
      write &&
      (entry.contentDigest !== write.expectedDigest ||
        inspection?.state !== "approved" ||
        !inspection.manifest?.[declaration].includes(capability))
    )
      throw new Error("The installed plugin changed; refresh its details before making a decision");
    const previous = field ? entry[field] : entry.approvedNativePanelGrants?.[capability];
    if (!grant) {
      if (previous === undefined) return {};
      write?.beforeCommit();
      if (field) delete entry[field];
      else {
        delete entry.approvedNativePanelGrants?.[capability];
        if (!Object.keys(entry.approvedNativePanelGrants ?? {}).length)
          delete entry.approvedNativePanelGrants;
      }
      return { value: data };
    }
    const tree = pluginTreeDigest(entry.installPath);
    if (
      inspection?.state !== "approved" ||
      !inspection.manifest?.[declaration].includes(capability) ||
      !tree.ok ||
      tree.digest !== entry.contentDigest
    ) {
      throw new Error(`Approve the installed plugin declaring ${capability} before granting it`);
    }
    if (previous === tree.digest) return {};
    write?.beforeCommit();
    if (field) entry[field] = tree.digest;
    else (entry.approvedNativePanelGrants ??= {})[capability] = tree.digest;
    return { value: data };
  });
}

/**
 * Revoke everything executable in a plugin, the approval of the plugin itself
 * included. The approved surface is kept: it is display metadata and the
 * baseline for the next review.
 */
export function revokePlugin(target: string, beforeCommit?: () => void): PluginApprovalSummary[] {
  return (
    mutateInstalledPlugins((data) => {
      const out: PluginApprovalSummary[] = [];
      let writeNeeded = false;
      for (const installKey of matchingInstallKeys(data, target, "plugin approval")) {
        for (const entry of data.plugins[installKey] ?? []) {
          let changed = revokeHookEntry(entry);
          changed = revokeMcpEntry(entry) || changed;
          for (const field of [
            "approvedNativeDigest",
            "approvedContentDigest",
            "approvedNativeNotificationDigest",
            "approvedNativeExternalDigest",
            "approvedNativeAutomationDigest",
            "approvedNativeToolCallDigest",
            "approvedNativeModelDigest",
            "approvedNativeSessionReadDigest",
            "approvedNativeEventsDigest",
            "approvedNativeSessionInjectionDigest",
            "approvedNativePanelGrants",
          ] as const) {
            if (entry[field] !== undefined) {
              delete entry[field];
              changed = true;
            }
          }
          writeNeeded ||= changed;
          out.push(summarize(installKey, entry, changed));
        }
      }
      if (writeNeeded) beforeCommit?.();
      return { ...(writeNeeded ? { value: data } : {}), result: out };
    }) ?? []
  );
}

// A review is made of these; hosts that show one need their types.
export type { NativePluginSurface, NativeSurfaceDiff } from "./manifest.js";

type NativeCapabilityGrantState = "granted" | "not-granted" | "unsupported";

export interface NativePluginReview {
  installKey: string;
  plugin: string;
  state: NativePluginState;
  /** Absent only when the manifest could not be read at all. */
  surface?: NativePluginSurface;
  /** Whether an earlier approval exists to compare against. */
  baselineAvailable: boolean;
  /** The installed version a capability decision can target, if approved. */
  capabilityGrantDigest?: string;
  /** Only the capabilities in the current declaration, interpreted by this host implementation. */
  capabilityGrants?: {
    core: Record<string, NativeCapabilityGrantState>;
    host: Record<string, NativeCapabilityGrantState>;
  };
  /** What the current manifest adds or drops relative to the last approval. */
  diff?: NativeSurfaceDiff;
  error?: string;
}

function review(installKey: string, entry: PluginInstallEntry): NativePluginReview {
  const inspection = inspectNativePlugin(installKey, entry);
  const digest = inspection.state === "approved" ? entry.contentDigest : undefined;
  const grantState = (
    readGrant: ((entry: PluginInstallEntry) => string | undefined) | undefined,
  ): NativeCapabilityGrantState =>
    !readGrant
      ? "unsupported"
      : digest && nativeCapabilityGrantMatches(entry, digest, readGrant(entry))
        ? "granted"
        : "not-granted";
  return {
    installKey,
    plugin: pluginNameFromKey(installKey),
    state: inspection.state,
    baselineAvailable: entry.approvedNativeSurface !== undefined,
    ...(inspection.surface
      ? {
          surface: inspection.surface,
          ...(digest ? { capabilityGrantDigest: digest } : {}),
          capabilityGrants: {
            core: Object.fromEntries(
              inspection.surface.coreCapabilities.map((name) => [
                name,
                grantState(coreCapabilityGrantReader(name)),
              ]),
            ),
            host: Object.fromEntries(
              inspection.surface.hostCapabilities.map((name) => [
                name,
                grantState(hostCapabilityGrantReader(name)),
              ]),
            ),
          },
          diff: diffNativeSurface(entry.approvedNativeSurface, inspection.surface),
        }
      : {}),
    ...(inspection.error ? { error: inspection.error } : {}),
  };
}

/** Every install that has a native entry, in registry (install) order. */
export function listNativePlugins(): NativePluginReview[] {
  const data = readInstalledPlugins();
  return Object.entries(data.plugins).flatMap(([installKey, entries]) =>
    entries.map((entry) => review(installKey, entry)).filter((item) => item.state !== "none"),
  );
}

/** Review the native entry of the installs the target names. */
export function reviewNativePlugin(target: string): NativePluginReview[] {
  const data = readInstalledPlugins();
  return matchingInstallKeys(data, target, "plugin review").flatMap((installKey) =>
    (data.plugins[installKey] ?? []).map((entry) => review(installKey, entry)),
  );
}
