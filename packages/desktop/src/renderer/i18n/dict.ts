/**
 * UI translation dictionary (中文 / English) — assembled from per-area
 * namespace files under `./ns`.
 *
 * The **zh** tree is the source of truth — its shape drives the
 * `TranslationKey` type, so every key is statically checked at the call site
 * (`t("...")`). The `en` tree is a *partial* mirror: missing English entries
 * fall back to zh at runtime (see `translate.ts`), so you can add zh keys
 * first and translate later without breaking the build.
 *
 * --- How to add keys ---
 * Each namespace file in `./ns/<area>.ts` exports `{ zh, en } as const` with a
 * single distinct top-level key (e.g. `chat`, `panels`, `settingsAdvanced`).
 * Because every area owns its own top-level key there are NO collisions, so
 * `messages` is just a shallow spread of all namespaces — parallel work can add
 * new namespace files without touching `dict.ts` or each other.
 *
 * To add a new area:
 * 1. Create `./ns/<area>.ts` exporting `export const <area> = { zh: {...}, en: {...} } as const`
 *    using a unique top-level namespace key.
 * 2. Import it here and add it to both the `zh` and `en` spreads below.
 * 3. Use it: `const { t } = useT(); t("<area>.someKey")`.
 *    Interpolate `{name}`-style placeholders: `t("greeting.hello", { name: "Ada" })`.
 */

import { core } from "./ns/core";
import { chat } from "./ns/chat";
import { sessionItemsNs } from "./ns/session-items";
import { messagesNs } from "./ns/messages";
import { panels } from "./ns/panels";
import { runtimeSettingsNs } from "./ns/runtime-settings";
import { settingsNs } from "./ns/settings";
import { extensions } from "./ns/extensions";
import { automation } from "./ns/automation";
import { misc } from "./ns/misc";
import { mobile } from "@cjhyy/code-shell-web";
import { pet } from "./ns/pet";
import { mimiSettings } from "./ns/mimi-settings";
import { digitalHumans } from "./ns/digital-humans";
import { taskInbox } from "./ns/task-inbox";
import { optimizationLab } from "./ns/optimization-lab";
import { projectConfig } from "./ns/project-config";
import { sourceCollections } from "./ns/source-collections";
import { activity } from "./ns/activity";
import { activityApprovals } from "./ns/activity-approvals";
import { activitySessions } from "./ns/activity-sessions";
import { observability } from "./ns/observability";
import { usagePage } from "./ns/usage";
import { perfDebug } from "./ns/perf-debug";
import { focus } from "./ns/focus";

export const messages = {
  zh: {
    ...usagePage.zh,
    ...perfDebug.zh,
    ...observability.zh,
    ...activity.zh,
    ...activityApprovals.zh,
    ...activitySessions.zh,
    ...core.zh,
    ...chat.zh,
    ...messagesNs.zh,
    ...sessionItemsNs.zh,
    ...panels.zh,
    ...settingsNs.zh,
    ...runtimeSettingsNs.zh,
    ...extensions.zh,
    ...automation.zh,
    ...misc.zh,
    ...mobile.zh,
    ...pet.zh,
    ...mimiSettings.zh,
    ...digitalHumans.zh,
    ...projectConfig.zh,
    ...sourceCollections.zh,
    ...taskInbox.zh,
    ...optimizationLab.zh,
    ...focus.zh,
  },
  en: {
    ...usagePage.en,
    ...perfDebug.en,
    ...observability.en,
    ...activity.en,
    ...activityApprovals.en,
    ...activitySessions.en,
    ...core.en,
    ...chat.en,
    ...messagesNs.en,
    ...sessionItemsNs.en,
    ...panels.en,
    ...settingsNs.en,
    ...runtimeSettingsNs.en,
    ...extensions.en,
    ...automation.en,
    ...misc.en,
    ...mobile.en,
    ...pet.en,
    ...mimiSettings.en,
    ...digitalHumans.en,
    ...projectConfig.en,
    ...sourceCollections.en,
    ...taskInbox.en,
    ...optimizationLab.en,
    ...focus.en,
  },
} as const;

/**
 * Recursively flattens the nested zh tree into dotted key paths,
 * e.g. `{ common: { cancel: string } }` → `"common.cancel"`.
 */
type Dict = Record<string, unknown>;
type DottedKeys<T extends Dict, Prefix extends string = ""> = {
  [K in keyof T & string]: T[K] extends Dict ? DottedKeys<T[K], `${Prefix}${K}.`> : `${Prefix}${K}`;
}[keyof T & string];

/** Type-safe union of every translation key, derived from the zh tree. */
export type TranslationKey = DottedKeys<typeof messages.zh>;

export type Messages = typeof messages;
