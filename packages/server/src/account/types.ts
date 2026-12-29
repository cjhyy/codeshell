import type { AccountFeatureMap } from "@cjhyy/code-shell-web/account";
/** Public account state. Tokens and OAuth receipts never cross the preload bridge. */
export const DEFAULT_CLOUD_ACCOUNT_ORIGIN = "https://codeshell.site";

export interface CloudAccountIdentity {
  id: string;
  username: string;
  /** Optional for grants saved before profile support. */
  displayName?: string;
}

export interface CloudAccountStatus {
  state: "signed-out" | "signed-in" | "signing-in" | "storage-error";
  origin?: string;
  account?: CloudAccountIdentity;
  /** Data connection progress; independent from the account session and never persisted here. */
  githubConnection?: { state: "pending" | "connected" | "failed" | "skipped" };
}

/** Local credentials are erased even when the service cannot acknowledge revocation. */
export interface CloudAccountLogoutResult {
  state: "signed-out";
  revocation: "confirmed" | "unconfirmed";
}

export interface CloudAccountLogin {
  origin: string;
  username: string;
  password: string;
  deviceName?: string;
}

export interface CloudAccountBrowserLogin {
  origin: string;
  deviceName?: string;
}

export type CloudAccountManagementSection = "profile" | "security" | "sessions" | "connections";

export interface CloudAccountCapabilities {
  features: AccountFeatureMap;
  registrationAllowed: boolean;
  githubEnabled: boolean;
  browserLoginEnabled?: boolean;
  githubLinkEnabled?: boolean;
  linkManagementEnabled?: boolean;
  profileEnabled?: boolean;
  relay?:
    | { enabled: false }
    | { enabled: true; directoryOrigin: string; protocolVersion: 1; accountHandoffVersion: 1 };
}

export type CloudAccountProfileRequest = { origin: string; accountId: string } & (
  | { action: "read" }
  | { action: "update"; displayName?: string; username?: string }
);

/** Account-owned metadata only. Provider credentials and global clients are never exposed. */
export interface CloudAccountLinkView {
  linkOrigin: string;
  connections: Array<{
    id: string;
    provider: string;
    account: { id: string; login?: string; label?: string };
    revoked: boolean;
  }>;
  grants: Array<{
    id: string;
    connectionId: string;
    client: { id: string; name: string };
    scopes: string[];
    resources: string[];
    revoked: boolean;
  }>;
}

export type CloudAccountLinksRequest = { origin: string; accountId: string } & (
  | { action: "list" }
  | { action: "revoke"; kind: "connections" | "grants"; id: string }
);
export type CloudAccountLinksResult =
  | { action: "list"; view: CloudAccountLinkView }
  | { action: "revoke"; revoked: true; kind: "connections" | "grants"; id: string };

/** `legacy` is a sign-in from an app that predates device identity. */
export interface CloudAccountDevice {
  id: string;
  kind: "phone" | "browser" | "desktop" | "cli" | "legacy";
  name: string;
  model?: string;
  createdAt: number;
  lastSeenAt?: number;
  current: boolean;
  online: boolean;
  /** Names of the computers it is connected to now. */
  using: string[];
}
export type CloudAccountDevicesRequest = { origin: string; accountId: string } & (
  | { action: "list" }
  | { action: "rename"; id: string; name: string }
  | { action: "remove"; id: string }
);
export interface CloudAccountDevicesResult {
  devices: CloudAccountDevice[];
}

export type CloudAccountGitHubRequest =
  | { mode: "login"; input: CloudAccountGitHubLogin }
  | { mode: "link" };

export interface CloudAccountGitHubLogin {
  origin: string;
  deviceName?: string;
  connectGitHub?: boolean;
}

export interface CloudAccountApi {
  openRegistration(origin: string): Promise<void>;
  openManagement(section: CloudAccountManagementSection): Promise<void>;
  signInWithBrowser(input: CloudAccountBrowserLogin): Promise<CloudAccountStatus>;
  status(): Promise<CloudAccountStatus>;
  resume?(): Promise<CloudAccountStatus>;
  capabilities(origin: string): Promise<CloudAccountCapabilities>;
  login(input: CloudAccountLogin): Promise<CloudAccountStatus>;
  register(input: CloudAccountLogin): Promise<CloudAccountStatus>;
  signInWithGitHub(input: CloudAccountGitHubLogin): Promise<CloudAccountStatus>;
  linkGitHub(): Promise<CloudAccountStatus>;
  manageLinks(input: CloudAccountLinksRequest): Promise<CloudAccountLinksResult>;
  manageDevices(input: CloudAccountDevicesRequest): Promise<CloudAccountDevicesResult>;
  profile(input: CloudAccountProfileRequest): Promise<CloudAccountStatus>;
  cancelSignIn(): Promise<void>;
  logout(): Promise<CloudAccountLogoutResult>;
  onStatus(callback: (status: CloudAccountStatus) => void): () => void;
}

/** Bounded public projection; no grants, service secrets, or server-only fields. */
export interface CloudAccountOverview {
  account: CloudAccountIdentity;
  features: AccountFeatureMap;
}
