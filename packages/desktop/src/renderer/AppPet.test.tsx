import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  effectiveMimiModelKey,
  inheritedMimiModelKey,
  isPetChatModelKey,
} from "@cjhyy/code-shell-pet/browser";
import { defaultSessionModelKeyFromSettingsLayers } from "@cjhyy/code-shell-core/browser/session";

const rendererRoot = join(import.meta.dir);
const appSource = readFileSync(join(rendererRoot, "App.tsx"), "utf8");
const mainSource = readFileSync(join(rendererRoot, "main.tsx"), "utf8");
const sidebarSource = readFileSync(join(rendererRoot, "Sidebar.tsx"), "utf8");
const viewSource = readFileSync(join(rendererRoot, "view.ts"), "utf8");
const sessionNavigationSource = readFileSync(
  join(rendererRoot, "app", "useSessionNavigation.ts"),
  "utf8",
);
const hostSubscriptionsSource = readFileSync(
  join(rendererRoot, "app", "useHostSubscriptions.ts"),
  "utf8",
);
const settingsMenuSource = readFileSync(join(rendererRoot, "settings", "SettingsMenu.tsx"), "utf8");
const petSource = ["pet", join("pet", "settings")]
  .flatMap((dir) =>
    readdirSync(join(rendererRoot, dir))
      .filter((name) => name.endsWith(".ts") || name.endsWith(".tsx"))
      .map((name) => readFileSync(join(rendererRoot, dir, name), "utf8")),
  )
  .join("\n");

describe("App Pet lifecycle boundaries", () => {
  test("keeps the provider outside App and Settings as a mounted-shell overlay", () => {
    expect(mainSource).toContain("<PetStateProvider>");
    expect(mainSource).toContain("<App />");
    // Settings hide the mounted shell instead of unmounting it.
    expect(appSource).toContain('isSettingsPage ? "hidden"');
    expect(appSource).toContain("{isSettingsPage && (");
    expect(appSource).not.toMatch(/if\s*\(isSettingsPage\)\s*return/);
  });

  test("contains no Pet approval, direction, or quick-chat cleanup route", () => {
    expect(petSource).not.toContain("codeshell.approve");
    expect(petSource).not.toContain("ApprovalResult");
    expect(petSource).not.toContain("PetSendDirection");
    expect(petSource).not.toContain("send_direction");
    expect(petSource).not.toContain("cleanupQuickChatSession");
    // Her chat is the Host's chat log, not this window's transcript. The one
    // reset empties the running turn's live stream when the next run starts;
    // nothing else (closing or hiding the Pet included) may empty it.
    expect(petSource.split("setChatState(EMPTY_PET_LIVE_TURN)")).toHaveLength(2);
  });

  test("starts profile-bound project Sessions directly from the Digital Human Center", () => {
    const launchSource = readFileSync(
      join(rendererRoot, "digital-humans", "useDigitalHumanLaunch.ts"),
      "utf8",
    );
    expect(appSource).toContain("const startDigitalHuman = useDigitalHumanLaunch(");
    expect(appSource).toContain("onUse={startDigitalHuman}");
    expect(launchSource).toContain("createSession(activeProjectId, title");
    expect(launchSource).toContain("workspaceProfile: profileName");
    expect(launchSource).toContain('profileChoice: { kind: "profile", name: profileName }');
    expect(appSource).not.toContain("petDigitalHumanSelection");
    expect(launchSource).not.toContain("petDigitalHumanSelection");
  });

  test("keeps Pet independent from digital-human identity and team routing", () => {
    expect(appSource).not.toContain("loadDigitalHumanSelection()");
    expect(appSource).not.toContain("saveDigitalHumanSelection(");
    expect(petSource).not.toContain("digitalHumanTeamId");
    expect(petSource).not.toContain("digitalHumanId");
  });

  test("opens the Pet page only from explicit entry or peek action wiring", () => {
    const openCalls = appSource.match(/viewMode: "pet"/g) ?? [];
    expect(openCalls).toHaveLength(2);
    expect(appSource).toContain("onOpenPetPage");
    expect(appSource).toContain("handlePetPeekAction");
    expect(appSource).not.toContain("set-overview-open");
  });

  test("Pet is a persisted first-class page and never an overlay over chat", () => {
    expect(viewSource).toContain('"pet",');
    expect(petSource).toContain('data-pet-page="standalone"');
    expect(appSource).toContain('const isPetView = view.viewMode === "pet"');
    expect(appSource).toContain('const isPetSettingsView = view.viewMode === "pet_settings"');
    expect(appSource).toContain("{isPetView ? (");
    expect(appSource).toContain("const sessionChromeVisible = !isPetSurface && isChatView");
    expect(appSource).toMatch(
      /sessionTitle={\s*sessionChromeVisible\s*\? cloudSelected[\s\S]*?: sessionTitleForTop\s*: null\s*}/,
    );
    expect(appSource).toContain("statusAvailable={sessionChromeVisible && !cloudSelected}");
    expect(appSource).not.toContain("overviewOpen");
    expect(appSource).not.toContain("aria-hidden={petState.overviewOpen}");
  });

  test("opens a standalone Mimi settings page without leaking its model into work Sessions", () => {
    expect(viewSource).toContain('"pet_settings",');
    // Personalization is the Conversation section now; the old route only redirects.
    expect(viewSource).not.toContain('"pet_personalization",');
    expect(viewSource).toContain('merged.viewMode === "pet_personalization"');
    expect(petSource).toContain('data-pet-settings-page="standalone"');
    expect(petSource).not.toContain('data-pet-personalization-page="standalone"');
    expect(petSource).toContain('t("pet.settings.open")');
    expect(appSource).toContain("onOpenSettings={() => openMimiSettings()}");
    expect(appSource).toContain("onBack={leaveMimiSettings}");
    expect(appSource).toContain('openMimiSettings({ section: "connections" })');
    expect(appSource).toContain("hasModelOverride={petChatModelKey !== null}");
    const petChat = appSource.match(/<PetChatHost\b[\s\S]*?\/>/)?.[0];
    expect(petChat).toContain("defaultModelKey={mimiDefaultModelKey}");
    expect(petChat).not.toContain("defaultActiveModelKey");
    expect(petChat).toContain("modelOptions={petModelOptions}");
    const petSettings = appSource.match(/<PetSettingsPage\b[\s\S]*?\/>/)?.[0];
    expect(petSettings).toContain("activeModelKey={petChatModelKey ?? mimiDefaultModelKey}");
    expect(petSettings).not.toContain("defaultActiveModelKey");
    expect(appSource).toContain('option.provider !== "" && isPetChatModelKey(option.key)');
    expect(appSource).toMatch(
      /inheritedMimiModelKey\(\s*configuredDefault,[\s\S]*?setMimiDefaultModelKey/,
    );
    expect(petSettings).toContain("modelOptions={petModelOptions}");
    // The side chat has no independent model catalog.
    expect(appSource).not.toContain("quickChatDefaultModelKey");
    expect(appSource).not.toContain("quickChatModelOptions");
    expect(appSource).not.toContain("model: petChatModelKey");
  });

  test("filters a workbench-only runtime from Mimi and keeps Mimi's selection out of work defaults", () => {
    const orchard = "external-runtime/codex-app-server/orchard/orchard-spark";
    const native = "native-text";
    const claude = "claude-code/sonnet";
    const codex = "codex/fixture-model";
    const user = { defaults: { text: native } };
    const project = { sessionDefaults: { model: orchard } };
    const workbench = defaultSessionModelKeyFromSettingsLayers(user, project);
    expect(workbench).toBe(orchard);
    expect(inheritedMimiModelKey(workbench, native)).toBe(native);
    expect([orchard, native, claude, codex].filter(isPetChatModelKey)).toEqual([native, claude, codex]);
    const ownModel = { ...user, pet: { chatModelKey: claude } };
    expect(effectiveMimiModelKey({ ...ownModel, ...project })).toBe(claude);
    expect(defaultSessionModelKeyFromSettingsLayers(ownModel, project)).toBe(orchard);
  });

  test("keeps one Pet input while main owns automatic Work Session execution", () => {
    expect(petSource).toContain('data-pet-manager-chat="true"');
    expect(petSource).toContain('data-pet-auto-routing="true"');
    expect(petSource).not.toContain("<ChatView");
    expect(petSource).not.toContain('t("pet.chat.delegate")');
    expect(petSource).not.toContain('t("pet.chat.ask")');
    expect(appSource).not.toContain("PetAutoDelegationHost");
    expect(appSource).not.toContain("delegatePetTask");
    expect(appSource).not.toContain('event.kind !== "delegation-requested"');
    expect(hostSubscriptionsSource).toContain("onPetDelegationSession");
    expect(hostSubscriptionsSource).toContain('announceHostSession(meta, "pet-delegation")');
    expect(hostSubscriptionsSource).toContain("registerBrowserSessionBucket");
  });

  test("clears a Session's completion dot only once the sidebar selection settles", () => {
    // Arrowing through the sidebar must not mark the Sessions it passes over.
    expect(appSource).toContain(
      "const viewedEngineSessionId = settledSession === activeEngineSessionId ? settledSession : null;",
    );
    expect(appSource).toContain("markViewedPetCompletions(viewedEngineSessionId);");
    expect(appSource).not.toContain("markViewedPetCompletions(activeEngineSessionId)");
  });

  test("selecting a normal session exits the Pet surface", () => {
    const start = sessionNavigationSource.indexOf("const selectSession");
    const end = sessionNavigationSource.indexOf("const findSessionByEngineId", start);
    const handler = sessionNavigationSource.slice(start, end);
    expect(handler).toContain('viewMode: "chat"');
  });

  test("keeps the floating Pet toggle in the bottom settings menu", () => {
    expect(sidebarSource).not.toContain("onToggleWidget");
    expect(settingsMenuSource).toContain("onTogglePetWidget");
    expect(settingsMenuSource).toContain('"pet.widget.hide"');
    expect(settingsMenuSource).toContain('"pet.widget.show"');
  });

  test("opens language explicitly from the account menu", () => {
    expect(settingsMenuSource).not.toContain("onMouseEnter");
    expect(settingsMenuSource).not.toMatch(/\bonFocus\s*=/);
    expect(settingsMenuSource).toContain("onPointerMove={(event) => event.preventDefault()}");
    expect(sidebarSource).toContain("<AccountSidebarEntry");
  });

  test("uses the host-owned Mimi preference and starts hidden until its snapshot arrives", () => {
    const presenceSource = readFileSync(join(rendererRoot, "app", "useMimiPresence.ts"), "utf8");
    expect(appSource).toContain("useMimiPresence()");
    expect(presenceSource).toContain(
      "const [petWidgetVisible, setPetWidgetVisible] = useState(false)",
    );
    expect(presenceSource).toContain("pet.getPresence()");
    expect(appSource).not.toContain("loadPetWidgetVisible");
    expect(appSource).not.toContain("savePetWidgetVisible");
  });

  test("mounts the Pet in its own desktop window instead of the App renderer", () => {
    expect(mainSource).toContain('params.get("popout") === "pet"');
    expect(mainSource).toContain("<PetDesktopWindow variant=");
    // Moving Mimi's bubble is the same window component without the widget.
    expect(mainSource).toContain('params.get("role") === "bubble"');
    expect(petSource).toContain("{!bubble && (");
    expect(appSource).not.toContain("<PetWidget");
    expect(petSource).toContain('data-pet-widget="desktop-window"');
    expect(petSource).toContain("window.codeshell.pet.moveWidget");
    expect(petSource).toContain('data-pet-mini-panel="open"');
    expect(petSource).toContain("onDoubleClick");
    expect(petSource).toContain("api.openWidgetOverview()");
    expect(petSource).toContain("api.showWidgetContextMenu?.()");
    expect(petSource).not.toContain("api.setWidgetVisible(false)");
    expect(petSource).toContain("api.onProjectionEvent");
    expect(petSource).toContain("api.onAttentionEvent");
  });

  test("keeps the immediate system Dock approval badge separate from the grace-delayed Pet badge", () => {
    expect(appSource).toContain("setBadgeCount(waitingForYou)");
    expect(appSource).not.toContain("setBadgeCount(surfaceablePendingCount)");
    expect(appSource).toContain("const petPendingCount = surfaceablePendingCount");
  });
});
