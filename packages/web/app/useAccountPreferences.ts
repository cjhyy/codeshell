import React from "react";
import { browserId } from "./auth.js";
import { AccountPreferencesController } from "../src/account/preferences-controller.js";
export { AccountPreferencesController } from "../src/account/preferences-controller.js";
import type { AccountWebClient } from "./account-api.js";
import { setAccountUILanguage } from "../src/lib/uiLanguage.js";
import { setAccountTheme } from "./theme.js";

export function useAccountPreferences(
  api: AccountWebClient,
  origin: string,
  accountId?: string,
  root?: string,
) {
  const controller = React.useMemo(
    () =>
      new AccountPreferencesController(
        api,
        (theme, language) => {
          setAccountTheme(theme);
          setAccountUILanguage(language);
        },
        browserId,
      ),
    [api],
  );
  React.useLayoutEffect(() => {
    controller.bind(accountId ? { accountId, accountOrigin: origin } : undefined, root);
    if (accountId && root) window.addEventListener("focus", controller.refresh);
    return () => {
      window.removeEventListener("focus", controller.refresh);
      controller.bind();
    };
  }, [controller, origin, accountId, root]);
  const view = React.useSyncExternalStore(
    controller.subscribe,
    controller.snapshot,
    controller.snapshot,
  );
  return {
    available: Boolean(accountId && root),
    ...view,
    refresh: controller.refresh,
    save: controller.save,
    keepRemote: controller.keepRemote,
  };
}
