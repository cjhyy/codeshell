import { supportsPanelPreload } from "./panel-preload.js";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import * as path from "node:path";
import {
  isPanelAppBound,
  listInstalledPanelApps,
  inspectProjectPanelApps,
  projectPanelAppPackagePins,
  resolvePanelAppBindingPolicy,
  resolvePanelAppBindingProjectPath,
  SettingsManager,
  type InstalledPanelApp,
  type PanelAppInspectionReads,
} from "@cjhyy/code-shell-core";
import {
  createPanelSnapshotReads,
  hasPanelConsole,
  PanelAuthorityUnreadableError,
  panelTurnedOff,
} from "@cjhyy/code-shell-server/panels";
import type { PanelAppDescriptor, PanelAppExtensionSummary } from "../shared/panel-apps.js";
import { dlog } from "./desktop-logger.js";
import { replacePanelAppResources, type PanelAppProtocolResource } from "./panel-app-protocol.js";
import { isPanelAppAvailable, summarizePanelApp, type PanelAppPolicy } from "./panel-app-policy.js";
import { createPanelAppPolicyMemo } from "./panel-app-policy-memo.js";

import { createDesktopPanelManagement } from "./panel-app-management.js";
import { PanelAppDiscoveryQueue } from "./panel-app-discovery-queue.js";
import { unreadableSettings } from "./panel-app-project-packages.js";
import { readTrustSync } from "@cjhyy/code-shell-host/project-trust";

function localizedTitle(app: InstalledPanelApp, locale: string): string {
  return locale.toLowerCase().startsWith("zh")
    ? (app.title["zh-CN"] ?? app.title.default)
    : (app.title.en ?? app.title.default);
}

export function installedPanelAppRevision(app: InstalledPanelApp): string {
  const hash = createHash("sha256");
  for (const relative of [".codeshell-panel/panel.json", ".cs-panel-app-meta.json", app.entry]) {
    const file = path.join(app.installPath, relative);
    try {
      const info = statSync(file);
      hash.update(relative).update("\0").update(String(info.size)).update("\0");
      if (relative.endsWith(".json")) hash.update(readFileSync(file));
      else hash.update(String(info.mtimeMs));
    } catch {
      hash.update(relative).update("\0missing\0");
    }
  }
  return hash.digest("hex");
}

async function installedPanelAppRevisionAsync(app: InstalledPanelApp): Promise<string> {
  const hash = createHash("sha256");
  for (const relative of [".codeshell-panel/panel.json", ".cs-panel-app-meta.json", app.entry]) {
    const file = path.join(app.installPath, relative);
    // Every revision component belongs to the verified installed package.
    // Failed reads must abort discovery, not mint a new "missing" revision.
    const info = await stat(file);
    hash.update(relative).update("\0").update(String(info.size)).update("\0");
    if (relative.endsWith(".json")) hash.update(await readFile(file));
    else hash.update(String(info.mtimeMs));
  }
  return hash.digest("hex");
}

async function discoverPanelApps(
  locale: string,
  projectPath = "",
  reads?: PanelAppInspectionReads,
): Promise<{
  descriptors: PanelAppDescriptor[];
  resources: PanelAppProtocolResource[];
  sources: Map<string, InstalledPanelApp>;
}> {
  let apps: InstalledPanelApp[];
  let pins: ReturnType<typeof projectPanelAppPackagePins>;
  try {
    const inspected = projectPath
      ? await inspectProjectPanelApps(projectPath, undefined, reads)
      : undefined;
    pins = inspected?.pins ?? {};
    apps = inspected?.apps ?? (await listInstalledPanelApps());
    if (
      projectPath &&
      apps.some(
        (app) =>
          JSON.stringify(pins[app.id]) !==
          JSON.stringify(projectPanelAppPackagePins(projectPath, app.id)[app.id]),
      )
    )
      throw new Error("Project package changed during discovery");
    if (
      apps.some(
        (app) =>
          pins[app.id] &&
          (pins[app.id]!.version !== app.version ||
            pins[app.id]!.packageDigest !== app.packageDigest),
      )
    )
      throw new Error("Project package changed during discovery");
  } catch (error) {
    if (projectPath && error instanceof Error && error.name === "ZodError") {
      // A parsed but invalid project selection is permanently unavailable,
      // unlike a failed storage read. Preserve the per-project fail-closed
      // catalog contract without hiding other projects' valid packages.
      pins = {};
      apps = [];
    } else {
      // A failed scan is not an empty installation. Preserve published resources.
      throw new Error("Unable to discover Panel Apps", { cause: error });
    }
  }

  const descriptors: PanelAppDescriptor[] = [];
  const resources: PanelAppProtocolResource[] = [];
  for (const app of apps) {
    const [revision, hasConsole, supportsPreload] = await Promise.all([
      installedPanelAppRevisionAsync(app),
      hasPanelConsole(app.installPath),
      app.singleton && supportsPanelPreload(app.installPath),
    ]);
    const hostId = createHash("sha256")
      .update("codeshell-panel-app-v1")
      .update("\0")
      .update(app.id)
      .update("\0")
      .update(app.installPath)
      .update("\0")
      .update(revision)
      .digest("hex")
      .slice(0, 32);
    const descriptor: PanelAppDescriptor = {
      id: `panel-app:${app.id}`,
      appId: app.id,
      title: localizedTitle(app, locale),
      version: app.version,
      packageDigest: app.packageDigest,
      packagePinned: !!pins[app.id],
      ...(hasConsole ? { hasConsole: true } : {}),
      ...(supportsPreload ? { supportsPreload: true } : {}),
      ...(projectPath ? { projectPaths: [projectPath] } : {}),
      ...(app.description ? { description: app.description } : {}),
      icon: app.icon,
      singleton: app.singleton,
      permissions: [...app.permissions],
      ...(app.nativeEntries ? { nativeEntries: structuredClone(app.nativeEntries) } : {}),
      ...(app.backgroundServices
        ? { backgroundServices: structuredClone(app.backgroundServices) }
        : {}),
      ...(app.agent
        ? {
            agent: {
              tools: app.agent.tools.map((tool) => ({
                ...tool,
                inputSchema: { ...tool.inputSchema },
              })),
              skills: [...app.agent.skills],
            },
          }
        : {}),
      hostId,
      revision,
    };
    descriptors.push(descriptor);
    resources.push({ descriptor, root: app.installPath, entry: app.entry });
  }
  return { descriptors, resources, sources: new Map(apps.map((app) => [app.id, app])) };
}

function updateSource(app: InstalledPanelApp): PanelAppExtensionSummary["updateSource"] {
  if (typeof app.source !== "string") {
    const repository = new URL(app.source.url).pathname.replace(/^\/|\.git$/g, "");
    return {
      kind: "git",
      label: `${repository}${app.source.subdir ? `/${app.source.subdir}` : ""}`,
      available: true,
    };
  }
  let kind: "dir" | "zip" = path.extname(app.source).toLowerCase() === ".zip" ? "zip" : "dir";
  let available = false;
  try {
    const info = statSync(app.source);
    if (info.isDirectory()) {
      kind = "dir";
      available = true;
    } else if (info.isFile() && path.extname(app.source).toLowerCase() === ".zip") {
      kind = "zip";
      available = true;
    }
  } catch {
    // The installed snapshot stays runnable when its original source moves.
  }
  return { kind, label: path.basename(app.source), available };
}

/** Throws when the project's settings cannot be read; `strict` asks the same of the user's. */
function readPanelAppPolicy(cwd: string, strict = false): PanelAppPolicy {
  const projectPath = cwd ? resolvePanelAppBindingProjectPath(cwd) : "";
  const settings = new SettingsManager(projectPath || process.cwd(), "full");
  const global = settings.getRawForScope("user", undefined, { strict });
  const scoped = projectPath
    ? settings.getRawForScope("project", projectPath, { strict: true })
    : undefined;
  const binding = resolvePanelAppBindingPolicy(global, scoped, Boolean(projectPath));
  const projectOverrides: Record<string, "on" | "off"> = {};
  const rawOverrides =
    scoped?.panelAppOverrides &&
    typeof scoped.panelAppOverrides === "object" &&
    !Array.isArray(scoped.panelAppOverrides)
      ? (scoped.panelAppOverrides as Record<string, unknown>)
      : {};
  for (const [id, value] of Object.entries(rawOverrides)) {
    if (value !== "on" && value !== "off") continue;
    projectOverrides[id] = value;
  }
  return {
    boundApps: binding.boundApps,
    globalDisabledApps: binding.globalDisabledApps,
    projectOverrides,
  };
}

function logUnreadable(cwd: string, error: unknown): void {
  dlog("main", "panel_app.policy_read_failed", {
    cwd,
    error: error instanceof Error ? error.message : String(error),
  });
}

function panelAppPolicy(cwd: string): PanelAppPolicy {
  try {
    return readPanelAppPolicy(cwd);
  } catch (error) {
    // A settings read error must not list every installed app as bound.
    logUnreadable(cwd, error);
    return { boundApps: new Set(), globalDisabledApps: new Set(), projectOverrides: {} };
  }
}

// Only successful reads are memoized: an unreadable file affects this call alone.
const guardPolicy = createPanelAppPolicyMemo((cwd) => readPanelAppPolicy(cwd, true), {
  ttlMs: 500,
  maxEntries: 64,
});

/** Call after any in-process write to Panel App bindings or global disables. */
export function invalidatePanelAppBindingGuard(): void {
  guardPolicy.invalidate();
}

/**
 * Synchronous runtime guard used by the WebView bridge on every bind/call. Throws
 * PanelAuthorityUnreadableError when the settings cannot be read, which is not "not bound".
 */
export function isPanelAppBoundToProject(cwd: string, appId: string): boolean {
  if (!cwd || !appId) return false;
  let policy: PanelAppPolicy;
  try {
    policy = guardPolicy.get(cwd);
  } catch (error) {
    logUnreadable(cwd, error);
    if (panelTurnedOff(resolvePanelAppBindingProjectPath(cwd), appId)) return false;
    throw unreadableSettings();
  }
  return isPanelAppBound(appId, {
    hasProject: true,
    boundApps: policy.boundApps,
    globalDisabledApps: policy.globalDisabledApps,
  });
}

/** The same guard for the folder the panel works in. */
export function isPanelWorkspaceTrusted(cwd: string): boolean {
  try {
    return readTrustSync(cwd) === "trusted";
  } catch (error) {
    logUnreadable(cwd, error);
    throw new PanelAuthorityUnreadableError(
      "CodeShell cannot read which folders are trusted, so it cannot tell whether this panel may run here. Try again once it can.",
    );
  }
}

export async function listPanelAppExtensions(
  cwd: string,
  locale: string,
): Promise<PanelAppExtensionSummary[]> {
  const policy = panelAppPolicy(cwd);
  // The catalog and binding reads below verify the same packages; share them.
  const reads = createPanelSnapshotReads();
  const discovered = await discoverPanelApps(
    locale,
    cwd ? resolvePanelAppBindingProjectPath(cwd) : "",
    reads.inspection,
  );
  const bindings = cwd ? await createDesktopPanelManagement(cwd).snapshot(reads) : [];
  return discovered.descriptors.map((app) => {
    const binding = bindings.find((item) => item.appId === app.appId);
    const installed = discovered.sources.get(app.appId);
    if (
      cwd &&
      (!binding || binding.version !== app.version || binding.packageDigest !== app.packageDigest)
    )
      throw new Error("项目面板版本已改变，请刷新后重试。");
    return {
      ...summarizePanelApp(
        app,
        policy,
        installed ? updateSource(installed) : { kind: "dir", label: "", available: false },
      ),
      ...(binding
        ? {
            bindingRevision: binding.revision,
            projectBound: binding.bound,
            enabled: binding.bound && !binding.globalDisabled,
          }
        : {}),
    };
  });
}

const projectDiscoveries = new PanelAppDiscoveryQueue();

/** Runtime variants keep the stable dock ID but select package bytes per project. */
export async function listPanelAppsForProjects(
  projectPaths: readonly string[],
  locale: string,
): Promise<{
  descriptors: PanelAppDescriptor[];
  boundProjectPathsByAppId: Record<string, string[]>;
}> {
  const variants = new Map<string, PanelAppDescriptor>();
  const boundProjectPathsByAppId: Record<string, string[]> = {};
  const byCanonical = new Map<string, Set<string>>();
  // One pass hashes the installed catalog once instead of once per project.
  const reads: PanelAppInspectionReads = { packages: new Map() };
  for (const requested of new Set(projectPaths.filter(Boolean))) {
    const canonical = resolvePanelAppBindingProjectPath(requested);
    if (!canonical) continue;
    const paths = byCanonical.get(canonical) ?? new Set([canonical]);
    paths.add(requested);
    byCanonical.set(canonical, paths);
  }
  for (const [canonical, paths] of byCanonical) {
    // Every caller needs a complete snapshot. Dropping an older overlapping
    // read made a normal refresh look like all of this project's apps vanished.
    const enabled = await projectDiscoveries.read(canonical, async () => {
      const discovered = await discoverPanelApps(locale, canonical, reads);
      const policy = readPanelAppPolicy(canonical);
      const available = discovered.descriptors.filter((app) => isPanelAppAvailable(app, policy));
      const enabledHosts = new Set(available.map((app) => app.hostId));
      replacePanelAppResources(
        discovered.resources.filter((resource) => enabledHosts.has(resource.descriptor.hostId)),
        canonical,
      );
      return available;
    });
    for (const app of enabled) {
      const bound = (boundProjectPathsByAppId[app.appId] ??= []);
      for (const projectPath of paths) if (!bound.includes(projectPath)) bound.push(projectPath);
      const existing = variants.get(app.hostId);
      const projectPaths = new Set([...(existing?.projectPaths ?? []), ...paths]);
      variants.set(app.hostId, { ...app, projectPaths: [...projectPaths] });
    }
  }
  return { descriptors: [...variants.values()], boundProjectPathsByAppId };
}

/** Runtime descriptors for one project; other windows keep their own resources. */
export async function listPanelApps(cwd: string, locale: string): Promise<PanelAppDescriptor[]> {
  return (await listPanelAppsForProjects(cwd ? [cwd] : [], locale)).descriptors;
}
