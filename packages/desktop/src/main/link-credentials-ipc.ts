import { runDesktopCredentialOperation } from "./credential-file-client.js";
import { linkConnectionMetadata } from "@cjhyy/code-shell-link";
import { registerRemoteLinkIpc } from "./remote-link-ipc.js";
import type { CaptureLinkAccountAccess } from "./link-account-access.js";
import { createFigmaMcpLinkAdapter } from "./figma-mcp-link.js";
import {
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  shell,
  type IpcMainInvokeEvent,
} from "electron";
import {
  CredentialStore,
  isRemoteLinkCredential,
  type Credential,
  type CredentialScope,
  getCliLinkStatus,
  isCliLinkProvider,
  sessionsRoot,
  type CliLinkProviderId,
} from "@cjhyy/code-shell-core";
import {
  disableLegacyLinks,
  linkExecutionFence,
  previewLegacyLinkCleanup,
} from "@cjhyy/code-shell-core/internal";
import { AgentBridge } from "./agent-bridge.js";
import { requireRendererProjectPath } from "./renderer-project-path.js";
import { McpOAuthService, type McpOAuthLoginInput } from "./mcp-oauth-service.js";
import { listDesktopLinkProviders } from "./link-provider-catalog.js";
import { createDesktopLinkConnections } from "./link-connections.js";
import {
  copyOrShowDeviceCode,
  isLocalBrowserLinkProvider,
  LinkDeviceOAuthBroker,
  type LocalBrowserAuthToken,
} from "./link-device-oauth.js";
import {
  installManagedLinkCli,
  managedCliInstallStatus,
  type ManagedCliInstallResult,
} from "./link-cli-installer.js";
import { migrateCredentialStore } from "./credential-migration.js";
import { cookieCredentialAutoRefresh } from "./cookie-credential-auto-refresh.js";

export interface LinkCredentialIpcDeps {
  withCaller<T>(event: IpcMainInvokeEvent, work: () => T): T;
  mainWindows: Set<BrowserWindow>;
  bridge: () => AgentBridge | null;
  linkDeviceOAuthBroker: LinkDeviceOAuthBroker;
  managedCliInstallJobs: Map<string, Promise<ManagedCliInstallResult>>;
  getMcpOAuthService: () => McpOAuthService;
  normalizeMcpOAuthLoginInput: (raw: unknown) => McpOAuthLoginInput;
  captureLinkAccount: CaptureLinkAccountAccess;
}

/** Credential listing/mutation, local/CLI/browser Link connections and MCP OAuth routes. */
export function registerLinkCredentialIpc(deps: LinkCredentialIpcDeps) {
  const {
    mainWindows,
    linkDeviceOAuthBroker,
    managedCliInstallJobs,
    getMcpOAuthService,
    normalizeMcpOAuthLoginInput,
    captureLinkAccount,
  } = deps;
  function guarded<A extends unknown[], T>(
    handler: (event: IpcMainInvokeEvent, ...args: A) => Promise<T>,
  ) {
    return (event: IpcMainInvokeEvent, ...args: A) =>
      deps.withCaller(event, () => handler(event, ...args));
  }
  ipcMain.handle(
    "credentials:list",
    guarded(async (_e, cwd: string) => {
      const authorizedCwd = cwd ? await requireRendererProjectPath(cwd) : "";
      await migrateCredentialStore(authorizedCwd || undefined);
      return runDesktopCredentialOperation(
        authorizedCwd || undefined,
        ["user", "project"],
        undefined,
        (store) => {
          const projectIds = new Set(store.list("project").map((credential) => credential.id));
          return store.listMasked().map((credential) => ({
            ...credential,
            meta: credential.meta ? linkConnectionMetadata(credential.meta) : undefined,
            storeScope: projectIds.has(credential.id) ? "project" : "user",
          }));
        },
      );
    }),
  );
  ipcMain.handle(
    "credentials:save",
    guarded(async (_e, cwd: string, scope: CredentialScope, cred: Credential, options: unknown) => {
      const authorizedCwd = cwd ? await requireRendererProjectPath(cwd) : "";
      if (isRemoteLinkCredential(cred)) throw new Error("远程 Link 连接必须通过授权创建。");
      const token = cred.type === "token";
      if (token && (typeof cred.secret !== "string" || !cred.secret.trim()))
        throw new Error("Token 值必填。");
      const replaceToken =
        token && (options as { replaceToken?: unknown } | undefined)?.replaceToken === true;
      if (cred.meta?.recordSchemaVersion === 2) {
        const {
          linkExecutionRuntime: _runtime,
          linkExecutionBackend: _backend,
          linkAuthSource: _source,
          ...meta
        } = cred.meta;
        cred = { ...cred, meta };
      }
      // A save replaces the whole record, and what it held cannot be recovered.
      const conflict = await runDesktopCredentialOperation(
        authorizedCwd || undefined,
        ["user", "project"],
        scope,
        (store) => {
          assertGenericCredentialRecord(store, scope, cred.id);
          const current = store
            .listLayerWithStatus(scope)
            .credentials.find((credential) => credential.id === cred.id);
          if (current && (current.type !== cred.type || (token && !replaceToken)))
            return { type: current.type, label: current.label };
          store.save(scope, cred);
        },
      );
      if (conflict) {
        // Only the Token form lets a person choose the id, so only it can offer another one.
        if (token) return conflict;
        throw new Error("该引用键已被其他类型的凭证占用。");
      }
      cookieCredentialAutoRefresh.detachForCredential(authorizedCwd || undefined, cred.id, scope);
      deps.bridge()?.pushCredentialSnapshot(authorizedCwd || undefined);
    }),
  );
  ipcMain.handle(
    "credentials:remove",
    guarded(async (_e, cwd: string, scope: CredentialScope, id: string) => {
      const authorizedCwd = cwd ? await requireRendererProjectPath(cwd) : "";
      await runDesktopCredentialOperation(
        authorizedCwd || undefined,
        ["user", "project"],
        scope,
        (store) => {
          assertGenericCredentialRecord(store, scope, id);
          store.remove(scope, id);
        },
      );
      cookieCredentialAutoRefresh.detachForCredential(authorizedCwd || undefined, id, scope);
      deps.bridge()?.pushCredentialSnapshot(authorizedCwd || undefined);
    }),
  );
  ipcMain.handle("links:listLocalProviders", () => listDesktopLinkProviders());
  ipcMain.handle(
    "links:cleanupLegacy",
    guarded(async (event) => {
      const frame = event.senderFrame;
      const owner = BrowserWindow.fromWebContents(event.sender);
      const assertCurrent = () => {
        if (
          !owner ||
          owner.isDestroyed() ||
          !mainWindows.has(owner) ||
          !frame ||
          frame.detached ||
          event.sender.mainFrame !== frame
        )
          throw new Error("Link settings window has closed or changed");
      };
      assertCurrent();
      const entries = await runDesktopCredentialOperation(undefined, ["user"], undefined, (store) =>
        previewLegacyLinkCleanup(store, "user").slice(0, 256),
      );
      if (!entries.length) return { removed: 0, changed: 0, remoteCleanupPending: 0 };
      assertCurrent();
      const result = await dialog.showMessageBox(owner!, {
        type: "warning",
        message: `Clean up ${entries.length} legacy Link connections?`,
        detail:
          "CodeShell will disable the selected connections and wait for their active operations before removing them.",
        buttons: ["Cancel", "Clean up"],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      });
      if (result.response !== 1) return { cancelled: true as const };
      assertCurrent();
      const ids = new Set(entries.map(({ id }) => id));
      const bridge = deps.bridge();
      return linkExecutionFence.exclusive([...ids], async (mainDrained) => {
        try {
          const plan = await runDesktopCredentialOperation(
            undefined,
            ["user"],
            "user",
            (store) =>
              disableLegacyLinks({ store, scope: "user", ids, operationRoots: [sessionsRoot()] }),
            assertCurrent,
          );
          let deadline: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([
              Promise.all([
                mainDrained,
                bridge?.drainLinkCleanup(plan.disabled.map(({ id }) => id)),
              ]),
              new Promise<never>((_, reject) => {
                deadline = setTimeout(
                  () => reject(new Error("Link cleanup timed out waiting for active actions")),
                  45_000,
                );
              }),
            ]);
          } finally {
            clearTimeout(deadline);
          }
          assertCurrent();
          const cleanup = await runDesktopCredentialOperation(
            undefined,
            ["user"],
            "user",
            (store) => plan.finish(store),
            assertCurrent,
          );
          return {
            removed: cleanup.removed.length,
            changed: cleanup.changed.length,
            remoteCleanupPending: cleanup.remoteCleanupPending,
          };
        } finally {
          bridge?.notifyWebConfigurationChanged();
        }
      });
    }),
  );

  const remoteLinkIpc = registerRemoteLinkIpc({
    ipcMain,
    withCaller: deps.withCaller,
    requireRendererProjectPath,
    isMainWindow: (sender) =>
      [...mainWindows].some((win) => !win.isDestroyed() && win.webContents === sender),
    withMutation: (cwd, write) => {
      const bridge = deps.bridge();
      return bridge ? bridge.withWebConfigurationMutation(cwd, write) : write();
    },
    onChanged: () => deps.bridge()?.notifyWebConfigurationChanged(),
    captureAccount: captureLinkAccount,
    hostOAuthAdapters: () => [
      createFigmaMcpLinkAdapter({
        oauth: getMcpOAuthService(),
        openExternal: (url) => shell.openExternal(url),
      }),
    ],
  });

  function assertGenericCredentialRecord(
    store: CredentialStore,
    scope: CredentialScope,
    id: string,
  ) {
    const record = store.listLayerWithStatus(scope).credentials.find((c) => c.id === id);
    if (
      (record && isRemoteLinkCredential(record)) ||
      store.list().some((c) => c.id === id && isRemoteLinkCredential(c))
    )
      throw new Error("请在 Link 页的独立服务连接中管理或断开此连接，以同步撤销远端授权。");
  }
  async function assertGenericCredentialMutation(cwd: string, id: string) {
    const credential = await runDesktopCredentialOperation(
      cwd || undefined,
      ["user", "project"],
      undefined,
      (store) => store.resolve(id),
    );
    if (credential && isRemoteLinkCredential(credential))
      throw new Error("请在 Link 页的独立服务连接中管理或断开此连接，以同步撤销远端授权。");
  }

  async function persistLocalLinkCredential(
    event: IpcMainInvokeEvent,
    input: {
      cwd: string;
      providerId: string;
      methodId: string;
      label: string;
      token: string;
      browserOAuthToken?: LocalBrowserAuthToken;
      existingId: string;
      authSource: "manual-token" | "browser-oauth";
    },
  ) {
    const connections = createDesktopLinkConnections({
      withCaller: (work) => deps.withCaller(event, work),
      cwd: input.cwd || undefined,
      onChanged: () => deps.bridge()?.notifyWebConfigurationChanged(),
    });
    try {
      return await connections.connectLocal(input);
    } finally {
      connections.close();
    }
  }

  async function persistCliLinkCredential(
    event: IpcMainInvokeEvent,
    input: {
      cwd: string;
      providerId: CliLinkProviderId;
      methodId: string;
      label: string;
      existingId: string;
      loginIfNeeded: boolean;
    },
  ) {
    const connections = createDesktopLinkConnections({
      withCaller: (work) => deps.withCaller(event, work),
      cwd: input.cwd || undefined,
      onChanged: () => deps.bridge()?.notifyWebConfigurationChanged(),
    });
    try {
      return await connections.connectCli(input);
    } finally {
      connections.close();
    }
  }

  ipcMain.handle("links:cliStatus", async (_e, rawProviderId: unknown, rawCwd: unknown) => {
    const providerId = typeof rawProviderId === "string" ? rawProviderId.trim() : "";
    const cwd =
      typeof rawCwd === "string" && rawCwd ? await requireRendererProjectPath(rawCwd) : undefined;
    if (!isCliLinkProvider(providerId)) throw new Error("Unsupported CLI Link provider");
    return getCliLinkStatus(providerId, { cwd });
  });

  ipcMain.handle("links:cliInstallStatus", (_e, rawProviderId: unknown) => {
    const providerId = typeof rawProviderId === "string" ? rawProviderId.trim() : "";
    return managedCliInstallStatus(providerId);
  });

  ipcMain.handle("links:installCli", async (_e, rawProviderId: unknown) => {
    const providerId = typeof rawProviderId === "string" ? rawProviderId.trim() : "";
    if (!isCliLinkProvider(providerId)) throw new Error("Unsupported CLI Link provider");
    const current = managedCliInstallJobs.get(providerId);
    if (current) return current;
    const job = installManagedLinkCli(providerId).finally(() => {
      managedCliInstallJobs.delete(providerId);
    });
    managedCliInstallJobs.set(providerId, job);
    return job;
  });

  ipcMain.handle("links:browserAuthStatus", (_e, rawProviderId: unknown) => {
    const providerId = typeof rawProviderId === "string" ? rawProviderId.trim() : "";
    if (!isLocalBrowserLinkProvider(providerId)) {
      throw new Error("Unsupported browser-login Link provider");
    }
    return linkDeviceOAuthBroker.status(providerId);
  });

  ipcMain.handle("links:startBrowserAuth", async (event, rawProviderId: unknown) => {
    const providerId = typeof rawProviderId === "string" ? rawProviderId.trim() : "";
    if (!isLocalBrowserLinkProvider(providerId)) {
      throw new Error("Unsupported browser-login Link provider");
    }
    const prompt = await linkDeviceOAuthBroker.start(providerId);
    try {
      const codeCopied = await copyOrShowDeviceCode(
        prompt.userCode,
        (code) => clipboard.writeText(code),
        async (code) => {
          const owner = BrowserWindow.fromWebContents(event.sender);
          if (!owner || owner.isDestroyed()) throw new Error("Authorization window closed");
          await dialog.showMessageBox(owner, {
            type: "info",
            title: "CodeShell",
            message: "请在授权页面输入此一次性验证码",
            detail: code,
          });
        },
      );
      await shell.openExternal(prompt.verificationUriComplete ?? prompt.verificationUri);
      return { ...prompt, codeCopied };
    } catch (error) {
      linkDeviceOAuthBroker.cancel(prompt.attemptId);
      throw new Error("Could not start provider authorization", { cause: error });
    }
  });

  ipcMain.handle("links:completeBrowserAuth", async (event, raw: unknown) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("links:completeBrowserAuth requires a connection request");
    }
    const input = raw as Record<string, unknown>;
    const attemptId = typeof input.attemptId === "string" ? input.attemptId.trim() : "";
    const rawCwd = typeof input.cwd === "string" ? input.cwd : "";
    const cwd = rawCwd ? await requireRendererProjectPath(rawCwd) : "";
    const providerId = typeof input.providerId === "string" ? input.providerId.trim() : "";
    const methodId = typeof input.methodId === "string" ? input.methodId.trim() : "";
    const label = typeof input.label === "string" ? input.label.trim() : "";
    const existingId = typeof input.existingId === "string" ? input.existingId.trim() : "";
    if (!attemptId || !isLocalBrowserLinkProvider(providerId)) {
      throw new Error("Invalid browser-login Link attempt");
    }
    if (!/^[a-z0-9][a-z0-9-]{0,80}$/.test(methodId)) {
      throw new Error("Invalid local Link connection method");
    }
    if (label.length > 200) throw new Error("Connection label is too long");
    const token = await linkDeviceOAuthBroker.complete(attemptId);
    if (token.providerId !== providerId) {
      throw new Error("Browser-login provider does not match the connection request");
    }
    return persistLocalLinkCredential(event, {
      cwd,
      providerId,
      methodId,
      label,
      token: token.accessToken,
      browserOAuthToken: token,
      existingId,
      authSource: "browser-oauth",
    });
  });

  ipcMain.handle("links:cancelBrowserAuth", (_e, rawAttemptId: unknown) => {
    const attemptId = typeof rawAttemptId === "string" ? rawAttemptId.trim() : "";
    return attemptId ? linkDeviceOAuthBroker.cancel(attemptId) : false;
  });

  ipcMain.handle("links:connectCli", async (event, raw: unknown) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("links:connectCli requires a connection request");
    }
    const input = raw as Record<string, unknown>;
    const rawCwd = typeof input.cwd === "string" ? input.cwd : "";
    const cwd = rawCwd ? await requireRendererProjectPath(rawCwd) : "";
    const rawProviderId = typeof input.providerId === "string" ? input.providerId.trim() : "";
    const methodId = typeof input.methodId === "string" ? input.methodId.trim() : "";
    const label = typeof input.label === "string" ? input.label.trim() : "";
    const existingId = typeof input.existingId === "string" ? input.existingId.trim() : "";
    const loginIfNeeded = input.loginIfNeeded === true;
    if (!isCliLinkProvider(rawProviderId)) throw new Error("Unsupported CLI Link provider");
    if (!/^[a-z0-9][a-z0-9-]{0,80}$/.test(methodId)) throw new Error("Invalid Link method");
    if (label.length > 200) throw new Error("Connection label is too long");

    return persistCliLinkCredential(event, {
      cwd,
      providerId: rawProviderId,
      methodId,
      label,
      existingId,
      loginIfNeeded,
    });
  });

  ipcMain.handle("links:connectLocal", async (event, raw: unknown) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("links:connectLocal requires a connection request");
    }
    const input = raw as Record<string, unknown>;
    const rawCwd = typeof input.cwd === "string" ? input.cwd : "";
    const cwd = rawCwd ? await requireRendererProjectPath(rawCwd) : "";
    const providerId = typeof input.providerId === "string" ? input.providerId.trim() : "";
    const methodId = typeof input.methodId === "string" ? input.methodId.trim() : "";
    const label = typeof input.label === "string" ? input.label.trim() : "";
    const token = typeof input.token === "string" ? input.token.trim() : "";
    const existingId = typeof input.existingId === "string" ? input.existingId.trim() : "";
    if (!providerId || !methodId || !token) {
      throw new Error("Provider, connection method, and token are required");
    }
    if (!/^[a-z0-9][a-z0-9-]{0,80}$/.test(methodId)) {
      throw new Error("Invalid local Link connection method");
    }
    if (label.length > 200) throw new Error("Connection label is too long");
    if (token.length > 16_384) throw new Error("Token is too long");

    return persistLocalLinkCredential(event, {
      cwd,
      providerId,
      methodId,
      label,
      token,
      existingId,
      authSource: "manual-token",
    });
  });
  // 只改元数据(label/autoUseByAI/meta),保留 secret —— UI 的编辑/AI 开关用,避免清空 jar。
  ipcMain.handle(
    "credentials:patchMeta",
    guarded(
      async (
        _e,
        cwd: string,
        scope: CredentialScope,
        id: string,
        fields: {
          label?: string;
          exposeAsEnv?: string;
          autoUseByAI?: boolean;
          autoInjectByAI?: boolean;
          meta?: unknown;
        },
      ) => {
        const authorizedCwd = cwd ? await requireRendererProjectPath(cwd) : "";
        if (typeof id !== "string" || !id || id.length > 512 || id.includes("\0")) {
          throw new Error("credentials:patchMeta requires id");
        }
        if (!fields || typeof fields !== "object" || Array.isArray(fields)) {
          throw new Error("credentials:patchMeta requires fields");
        }
        await runDesktopCredentialOperation(
          authorizedCwd || undefined,
          ["user", "project"],
          scope,
          (store) => {
            assertGenericCredentialRecord(store, scope, id);
            store.patch(scope, id, fields as never);
          },
        );
        if (
          fields.meta &&
          typeof fields.meta === "object" &&
          "autoRefreshFromBrowser" in fields.meta
        ) {
          if (fields.meta.autoRefreshFromBrowser === true) {
            cookieCredentialAutoRefresh.requestRefreshForCredential(
              authorizedCwd || undefined,
              id,
              scope,
            );
          } else {
            cookieCredentialAutoRefresh.cancelRefreshForCredential(
              authorizedCwd || undefined,
              id,
              scope,
            );
          }
        }
        deps.bridge()?.pushCredentialSnapshot(authorizedCwd || undefined);
      },
    ),
  );
  ipcMain.handle(
    "mcpOAuth:login",
    guarded(async (_e, raw: unknown) => {
      const input = normalizeMcpOAuthLoginInput(raw);
      if (input.credentialId) await assertGenericCredentialMutation("", input.credentialId);
      return getMcpOAuthService().login(input);
    }),
  );
  ipcMain.handle(
    "mcpOAuth:refresh",
    guarded(async (_e, credentialId: unknown) => {
      if (typeof credentialId !== "string" || !credentialId) {
        throw new Error("mcpOAuth:refresh requires credentialId");
      }
      await assertGenericCredentialMutation("", credentialId);
      return getMcpOAuthService().refresh(credentialId);
    }),
  );
  ipcMain.handle(
    "mcpOAuth:logout",
    guarded(async (_e, credentialId: unknown) => {
      if (typeof credentialId !== "string" || !credentialId) {
        throw new Error("mcpOAuth:logout requires credentialId");
      }
      await assertGenericCredentialMutation("", credentialId);
      return getMcpOAuthService().logout(credentialId);
    }),
  );
  return { remoteLinkIpc };
}
