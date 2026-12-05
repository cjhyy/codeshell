import React from "react";
import { loadUILanguage, type UILanguage } from "../src/lib/uiLanguage.js";
import type {
  AccountFeatureId,
  AccountFeatureSnapshot,
  AccountFeatureView,
} from "../src/account/features.js";
import { useWebsiteLanguage } from "./website-language.js";

/** Absent for an independent Hub: cloud identity never gates its local capabilities. */
export const AccountFeaturesContext = React.createContext<AccountFeatureSnapshot | null>(null);

export function useOptionalAccountFeature(id: AccountFeatureId): AccountFeatureView | null {
  return React.useContext(AccountFeaturesContext)?.[id] ?? null;
}

export function useAccountFeature(id: AccountFeatureId): AccountFeatureView {
  return useOptionalAccountFeature(id) ?? { id, state: "hidden" };
}

const accountFeatureMessages = {
  "sign-in": { zh: "登录后可用", en: "Available after sign-in" },
  pending: {
    zh: "账号服务暂时无法连接，请重试。",
    en: "Could not connect to the account service. Try again.",
  },
};

export function accountFeatureMessage(
  feature: AccountFeatureView,
  language: UILanguage = loadUILanguage(),
): string {
  return feature.state === "sign-in" || feature.state === "pending"
    ? accountFeatureMessages[feature.state][language]
    : "";
}

export function AccountFeatureEntry({
  id,
  children,
  onClick,
}: {
  id: AccountFeatureId;
  children: React.ReactNode;
  onClick: () => void;
}) {
  const feature = useAccountFeature(id);
  const language = useWebsiteLanguage();
  if (feature.state === "hidden") return null;
  return (
    <button
      className="website-button"
      disabled={feature.state === "pending"}
      title={accountFeatureMessage(feature, language) || undefined}
      onClick={() => {
        if (feature.state === "ready") onClick();
        else if (feature.state === "sign-in") window.location.assign("/");
      }}
    >
      {children}
      {feature.state === "sign-in" ? " · 登录后可用" : null}
      {feature.state === "pending" ? " · 暂时无法连接" : null}
    </button>
  );
}
