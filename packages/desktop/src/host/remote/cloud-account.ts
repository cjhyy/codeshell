import { AsyncLocalStorage } from "node:async_hooks";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import {
  CloudAccountManager,
  CloudAccountStore,
  type CloudAccountBrowserLogin,
  type CloudAccountGitHubLogin,
  type CloudAccountLogin,
  deviceIdentityFile,
  type CloudAccountDevicesRequest,
  type CloudAccountLinksRequest,
  type CloudAccountProfileRequest,
  type NativeContextRequest,
} from "@cjhyy/code-shell-server/account";
import type { PrivateHostPeer } from "../native-peer.js";
import { dlog } from "../../main/desktop-logger.js";
import { sendAccountPush, type MobilePushPath } from "@cjhyy/code-shell-server/mobile-remote";

export type AccountIdentity = { origin: string; accountId: string };
export type CloudAuthority = ReturnType<CloudAccountManager["nativeAuthority"]>;
export type CloudAction =
  | { op: "initialize" | "resume" | "linkGitHub" | "cancel" | "logout" }
  | { op: "capabilities"; origin: string }
  | { op: "login" | "register"; input: CloudAccountLogin }
  | { op: "browser"; input: CloudAccountBrowserLogin }
  | { op: "github"; input: CloudAccountGitHubLogin }
  | { op: "links"; input: CloudAccountLinksRequest }
  | { op: "devices"; input: CloudAccountDevicesRequest }
  | { op: "profile"; input: CloudAccountProfileRequest }
  | { op: "overview"; identity: AccountIdentity }
  | { op: "context"; input: NativeContextRequest }
  | { op: "push"; path: MobilePushPath; body: object };
export interface NativeCloudRequest {
  flow: string;
  action: CloudAction;
}

export class HostedCloudAccount {
  readonly manager: CloudAccountManager;
  private readonly scopes = new AsyncLocalStorage<{ flow: string; signal: AbortSignal }>();
  private readonly lifetime = new AbortController();
  constructor(
    private readonly peer: () => PrivateHostPeer,
    grantFile: string,
    request?: ConstructorParameters<typeof CloudAccountManager>[0]["request"],
  ) {
    const native = <T>(method: string, input?: unknown, signal?: AbortSignal) => {
      const flow = this.scopes.getStore()?.flow;
      // A detached refresh can finish sealing on the private port after the
      // account has cancelled all interactive work.
      const lifetime = method === "seal" && !flow ? undefined : this.lifetime.signal;
      return peer().call<T>("cloud/" + method, { flow, input }, signal ?? lifetime);
    };
    const publish = () => {
      if (!this.lifetime.signal.aborted)
        void native("changed", this.manager.nativeAuthority()).catch(() => {});
    };
    const store = CloudAccountStore.hosted(grantFile, {
      readSaved: () => native("readSaved"),
      seal: (grant) => native("seal", grant),
      checkKeyring: () => native("checkKeyring"),
    });
    this.manager = new CloudAccountManager({
      request,
      store,
      device: deviceIdentityFile(join(dirname(grantFile), "device.json"), () => ({
        kind: "desktop",
        name: hostname().slice(0, 100) || "CodeShell",
      })),
      saveRefreshedGrant: (grant, current) => this.scopes.exit(() => store.save(grant, current)),
      changed: publish,
      log: (event, detail) => dlog("desktop-host", `cloud_account.${event}`, detail),
      authorityChanged: publish,
      openExternal: (url) => native("openLogin", url, this.scopes.getStore()?.signal),
      prepareGitHubLink: async (signal, authorized) => {
        if (!authorized()) throw Error("GitHub 授权已取消。");
        const prepared = await native<{ id: string; authorizationUrl: string }>(
          "prepareLink",
          undefined,
          signal,
        );
        return {
          authorizationUrl: prepared.authorizationUrl,
          continue: (url) => native("continueLink", { id: prepared.id, url }, signal),
          cancel: () => {
            void native("cancelLink", { id: prepared.id }).catch(() => {});
          },
        };
      },
      activateRelay: async (identity, allowed) => {
        const lease = this.manager.captureRootAccount(identity.origin, identity.accountId, allowed);
        const flow = this.scopes.getStore();
        if (!flow) throw Error("Account activation unavailable");
        lease.current();
        await native("activate", identity, AbortSignal.any([lease.signal, flow.signal]));
      },
      retireRelay: (identity) => native("retire", identity),
    });
  }
  captureRootAccount(...args: Parameters<CloudAccountManager["captureRootAccount"]>) {
    return this.manager.captureRootAccount(...args);
  }
  run(raw: unknown, signal: AbortSignal) {
    const req = raw as NativeCloudRequest | undefined;
    if (!req || typeof req.flow !== "string" || !/^[a-f0-9-]{36}$/.test(req.flow) || !req.action)
      throw Error("Invalid account action");
    const { action, flow } = req,
      m = this.manager;
    const scoped = AbortSignal.any([signal, this.lifetime.signal]);
    scoped.throwIfAborted();
    const current = () => !scoped.aborted;
    return this.scopes.run({ flow, signal: scoped }, async () => {
      switch (action.op) {
        case "initialize":
          return m.restoredAuthority();
        case "resume":
          return m.resume(current);
        case "capabilities":
          return m.capabilities(action.origin, scoped);
        case "login":
        case "register":
          return m.signIn(action.op, action.input, current);
        case "browser":
          return m.signInWithBrowser(action.input, current);
        case "github":
          return m.signInWithGitHub(action.input, current);
        case "linkGitHub":
          return m.linkGitHub(current);
        case "links":
          return m.manageLinks(action.input, current);
        case "devices":
          return m.manageDevices(action.input, current);
        case "profile":
          return m.profile(action.input, current);
        case "context":
          return m.context(action.input, current, scoped);
        case "overview":
          return m.overview(action.identity, current, scoped);
        case "push": {
          // Phone notifications go through the signed-in account; its token
          // never leaves this process.
          const status = m.status();
          if (status.state !== "signed-in" || !status.origin || !status.account) return undefined;
          const token = await m.getCredential(status.origin, status.account.id, scoped);
          return sendAccountPush(
            { origin: status.origin, token },
            action.path,
            action.body,
            scoped,
          );
        }
        case "cancel":
          return m.cancelSignIn();
        case "logout":
          return m.logout();
        default:
          throw Error("Unknown account action");
      }
    });
  }
  close() {
    this.lifetime.abort(new Error("云账号服务已关闭。"));
    return this.manager.dispose();
  }
}
