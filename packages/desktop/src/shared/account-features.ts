import type { AccountFeatureSnapshot } from "@cjhyy/code-shell-web/account";
export type {
  AccountFeatureId,
  AccountFeatureMap,
  AccountFeatureView,
  AccountFeatureSnapshot,
  AccountFeaturePendingReason,
} from "@cjhyy/code-shell-web/account";
/** Shared invoke contract; events keep their separate subscription surface. */
export type AccountFeatureRequest = { op: "snapshot" } | { op: "refresh"; origin?: string };
export interface AccountFeatureIpc {
  "accountFeatures:request": {
    args: [action: AccountFeatureRequest];
    result: AccountFeatureSnapshot;
  };
}

export interface AccountFeaturesApi {
  snapshot(): Promise<AccountFeatureSnapshot>;
  refresh(origin?: string): Promise<AccountFeatureSnapshot>;
  onChanged(callback: (snapshot: AccountFeatureSnapshot) => void): () => void;
}
