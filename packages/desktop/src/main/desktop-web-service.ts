import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { app } from "electron";
import { registeredProjectTrust } from "@cjhyy/code-shell-core/internal";
import {
  codeShellHome,
  resolvePanelAppBindingProjectPath,
  sessionsRoot,
  type RemoteLinkConfiguration,
} from "@cjhyy/code-shell-core";
import {
  createDesktopWebApi,
  type DesktopWebRequestContext,
  type DesktopWebApiOptions,
} from "@cjhyy/code-shell-server/desktop-web";
import { createLinkHttp, remoteLinkFromEnvironment } from "@cjhyy/code-shell-server/links";
import {
  createPanelHttp,
  type SharedPanelToolHost,
  type PanelDirectoryAuthorizer,
  type PanelAutomationHost,
  type PanelProjectScopeBinding,
} from "@cjhyy/code-shell-server/panels";
import type { TrustedDeviceStore } from "@cjhyy/code-shell-server/mobile-remote";
import { headlessWorkerEnv } from "@cjhyy/code-shell-server/worker";
import type { AgentBridge } from "./agent-bridge.js";
import type { CaptureLinkAccountAccess } from "./link-account-access.js";
import { createDesktopModelTraceScopeResolver } from "./desktop-model-trace-scopes.js";
import { accountComputerListUrl, type DesktopRelayStatus } from "../shared/device-relay.js";
import type { AccountFeatureView } from "../shared/account-features.js";

/**
 * A registered HTTPS origin is trusted deployment configuration, never a request
 * header; it is offered only while the desktop account may use remote Link.
 */
export function deploymentRemoteLink(
  authorize: () => unknown,
  env: NodeJS.ProcessEnv = process.env,
): RemoteLinkConfiguration | undefined {
  try {
    authorize();
  } catch {
    return undefined;
  }
  const origin = env.CODE_SHELL_REMOTE_LINK_WEB_ORIGIN;
  return origin ? remoteLinkFromEnvironment(env, origin, "/mobile/link/callback") : undefined;
}

/** Host wiring only. Pages and management services live in shared packages. */
export function createDesktopWebService(options: {
  mimi?: DesktopWebApiOptions["mimi"];
  usage?: DesktopWebApiOptions["usage"];
  sessionAttachmentV3?: DesktopWebApiOptions["sessionAttachmentV3"];
  sessionAttachmentThumbnail?: DesktopWebApiOptions["sessionAttachmentThumbnail"];
  workbench?: (req:IncomingMessage,res:ServerResponse,ctx:DesktopWebRequestContext)=>Promise<boolean>;
  devices: TrustedDeviceStore;
  sharedToolJobs: SharedPanelToolHost;
  automations?: PanelAutomationHost;
  authorizePanelDirectory: PanelDirectoryAuthorizer;
  resolveProjectScope?: (
    projectPath: string,
    cwd: string,
  ) => Promise<PanelProjectScopeBinding | undefined>;
  /** The project a workspace's Panels bind to; native binds every project root at its primary. */
  resolvePanelProjectPath?: (cwd: string) => string;
  getBridge: () => AgentBridge | null;
  removeSession?: (sessionId: string, check?: () => Promise<void>) => Promise<void>;
  remoteLink?: () => RemoteLinkConfiguration | undefined;
  captureRemoteAuthority?: CaptureLinkAccountAccess;
  resolveWorkspace: (input: string | undefined, deviceId: string) => Promise<string | undefined>;
  onSessionsChanged: (cwd: string, sessionId: string) => void;
  onPanelsChanged?: (id: string, kind: "install" | "update" | "binding" | "remove") => void;
  /** Same entry as the settings QR: an account computer opens from the account's list. */
  relayStatus?: () => DesktopRelayStatus;
  /** The account's `relay.phone` feature, which gates that entry. */
  phoneFeature?: () => AccountFeatureView;
}) {
  const panelProjectPath = options.resolvePanelProjectPath ?? resolvePanelAppBindingProjectPath;
  const removeSession = options.removeSession;
  const contexts = new WeakMap<IncomingMessage, DesktopWebRequestContext>();
  const links = new Map<string, { handler: ReturnType<typeof createLinkHttp>; active: number }>();
  const panels = new Map<string, { handler: ReturnType<typeof createPanelHttp>; active: number }>();
  const withMutation = <T>(cwd: string, write: () => Promise<T>): Promise<T> => {
    const bridge = options.getBridge();
    if (!bridge) return Promise.reject(Object.assign(new Error("桌面尚未就绪。"), { status: 503 }));
    return bridge.withWebConfigurationMutation(cwd, write);
  };
  const authorized = async (request: IncomingMessage) =>
    (await contexts.get(request)?.isAuthorized()) ?? false;
  const panelAuthorized = async (request: IncomingMessage) => {
    const context = contexts.get(request);
    return (await (context?.isCapabilityAuthorized ?? context?.isAuthorized)?.()) ?? false;
  };
  const api = createDesktopWebApi({
    devices: options.devices,
    mimi: options.mimi,
    usage: options.usage,
    sessionAttachmentV3: options.sessionAttachmentV3,
    sessionAttachmentThumbnail: options.sessionAttachmentThumbnail,
    dataDir: join(codeShellHome(), "desktop"),
    sessionRootDir: sessionsRoot(),
    resolveWorkspace: options.resolveWorkspace,
    resolveModelTraceScopes: createDesktopModelTraceScopeResolver({
      resolveBindingProjectPath: panelProjectPath,
      resolveWorkspace: options.resolveWorkspace,
    }),
    withConfigurationMutation: withMutation,
    isRunning: (id) => options.getBridge()?.isSessionRunning(id) ?? false,
    removeSession: removeSession
      ? (id, withCurrent) => withCurrent(() => removeSession(id, () => withCurrent(() => {})))
      : undefined,
    onSessionsChanged: options.onSessionsChanged,
    accountComputers: () => {
      const relay = options.relayStatus?.();
      const phone = options.phoneFeature?.();
      return relay && phone ? accountComputerListUrl(relay, phone) : undefined;
    },
    onSessionRevoked: (owner) => {
      for (const value of links.values()) value.handler.cancelOwner(owner);
      for (const value of panels.values()) value.handler.cancelOwner(owner);
    },
    onClose: async () => {
      const entries = [...links.values(), ...panels.values()];
      links.clear();
      panels.clear();
      await Promise.allSettled(entries.map((entry) => entry.handler.close()));
    },
    async handleExtra(request, response, context) {
      const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
      if (pathname.startsWith("/api/v1/mobile-workbench/") && options.workbench) return options.workbench(request,response,context);
      if (pathname === "/api/v1/panels" || pathname.startsWith("/api/v1/panels/")) {
        contexts.set(request, context);
        let entry = panels.get(context.cwd);
        if (!entry) {
          if (panels.size >= 32) {
            const idle = [...panels].find(([, candidate]) => candidate.active === 0);
            if (!idle) throw Object.assign(new Error("正在访问的工作区过多。"), { status: 503 });
            panels.delete(idle[0]);
            await idle[1].handler.close();
          }
          const cwd = context.cwd;
          const bindingCwd = panelProjectPath(cwd);
          if (
            bindingCwd !== cwd &&
            (await options.resolveWorkspace(bindingCwd, context.deviceId)) !== bindingCwd
          ) {
            response.writeHead(403, {
              "Content-Type": "application/json; charset=utf-8",
              "Cache-Control": "no-store",
            });
            response.end(JSON.stringify({ error: "面板所属项目尚未获得桌面授权。" }));
            return true;
          }
          entry = {
            active: 0,
            handler: createPanelHttp({
              traceStorageDir: join(sessionsRoot(), ".model-traces"),
              cwd,
              bindingCwd,
              // Match Electron's existing panel storage exactly, including custom profiles.
              dataDir: app.getPath("userData"),
              host: "desktop",
              isWorkspaceTrusted: (path) => registeredProjectTrust(path) === true,
              projectScope: () =>
                options.resolveProjectScope?.(bindingCwd, cwd) ?? Promise.resolve(undefined),
              projectPackages: true,
              sharedToolJobs: options.sharedToolJobs,
              automations: options.automations,
              authorizePanelDirectory: options.authorizePanelDirectory,
              agentTaskOptions: {
                buildEnv: () =>
                  headlessWorkerEnv(process.env, {
                    ELECTRON_RUN_AS_NODE: "1",
                  }),
              },
              ownerId: async (req) =>
                (await panelAuthorized(req)) ? contexts.get(req)?.sessionId : undefined,
              isAuthorized: panelAuthorized,
              withMutation: (write) => withMutation(cwd, write),
              onChanged: async (id, kind) => {
                try {
                  await Promise.all(
                    [...panels.entries()]
                      .filter(([otherCwd]) => {
                        const otherProject = panelProjectPath(otherCwd);
                        if (kind === "remove" || otherProject === bindingCwd) return true;
                        // An install or update supersedes every project's pin.
                        return kind !== "binding";
                      })
                      .map(([, value]) => value.handler.invalidate(id)),
                  );
                } finally {
                  options.onPanelsChanged?.(id, kind);
                  options.getBridge()?.notifyWebConfigurationChanged();
                }
              },
            }),
          };
          panels.set(cwd, entry);
        }
        entry.active++;
        try {
          return await entry.handler.handle(request, response);
        } finally {
          entry.active--;
        }
      }
      if (!(request.url ?? "").startsWith("/api/v1/links")) return false;
      contexts.set(request, context);
      let entry = links.get(context.cwd);
      if (!entry) {
        if (links.size >= 32) {
          const idle = [...links].find(([, candidate]) => candidate.active === 0);
          if (!idle) throw Object.assign(new Error("正在访问的工作区过多。"), { status: 503 });
          links.delete(idle[0]);
          await idle[1].handler.close();
        }
        const cwd = context.cwd;
        entry = {
          active: 0,
          handler: createLinkHttp({
            cwd,
            remoteLink: options.remoteLink,
            captureRemoteAuthority: options.captureRemoteAuthority,
            ownerId: async (req) =>
              (await authorized(req)) ? contexts.get(req)?.sessionId : undefined,
            isAuthorized: authorized,
            withMutation: (write) => withMutation(cwd, write),
            onChanged: () => options.getBridge()?.notifyWebConfigurationChanged(),
          }),
        };
        links.set(cwd, entry);
      }
      entry.active++;
      try {
        return await entry.handler.handle(request, response);
      } finally {
        entry.active--;
      }
    },
  });
  const handlePanelAsset = async (request: IncomingMessage, response: ServerResponse) => {
    const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
    if (!pathname.startsWith("/api/v1/panel-assets/")) return false;
    // Opaque-origin modules cannot send the Desktop or public-access cookies.
    // Match an existing capability before the outer gate can delegate here;
    // handleAssets rechecks the original paired owner and binding on every read.
    const entry = [...panels.values()].find((value) => value.handler.ownsAssets(request));
    if (!entry) return false;
    entry.active++;
    try {
      return await entry.handler.handleAssets(request, response);
    } finally {
      entry.active--;
    }
  };
  return {
    ...api,
    async handleCapabilityAsset(request, response) {
      if (!["GET", "HEAD", "OPTIONS"].includes(request.method ?? "")) return false;
      if (request.method !== "OPTIONS" && (await handlePanelAsset(request, response))) return true;
      return (await api.handleCapabilityAsset?.(request, response)) ?? false;
    },
    async handle(request, response, context) {
      const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
      if (pathname.startsWith("/api/v1/panel-assets/")) {
        if (!(await handlePanelAsset(request, response))) {
          response.writeHead(404, {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
          });
          response.end(JSON.stringify({ error: "面板资源授权不存在或已失效。" }));
        }
        return true;
      }
      return api.handle(request, response, context);
    },
  } satisfies ReturnType<typeof createDesktopWebApi>;
}
