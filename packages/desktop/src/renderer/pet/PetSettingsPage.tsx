import type { ModelOption } from "../chat/ModelPill";
import { ChatGatewayPanel } from "../credentials/ChatGatewayPanel";
import type { MimiPresencePatch, MimiPresenceSnapshot } from "../../shared/mimi-presence";
import { AppearanceSection } from "./settings/AppearanceSection";
import { ConversationSection } from "./settings/ConversationSection";
import { MemorySection } from "./settings/MemorySection";
import { NotificationsSection } from "./settings/NotificationsSection";
import { PetSettingsShell } from "./settings/PetSettingsShell";
import { RulesSection } from "./settings/RulesSection";
import type { MimiSettingsSection } from "./settings/mimiSettingsSections";

export interface PetSettingsPageProps {
  section: MimiSettingsSection;
  onSectionChange: (section: MimiSettingsSection) => void;
  backLabel: string;
  onBack: () => void;
  activeModelKey: string | null;
  modelOptions: ModelOption[];
  onModelPickerOpenChange?: (open: boolean) => void;
  hasModelOverride: boolean;
  onSelectModel: (option: ModelOption) => void;
  onResetModel: () => void;
  widgetVisible: boolean;
  /** Actual presence from the main-process owner; null until it is known. */
  presence?: MimiPresenceSnapshot | null;
  presenceError?: string | null;
  onDismissPresenceError?: () => void;
  onWidgetVisibleChange: (visible: boolean) => void;
  onPresenceChange?: (patch: MimiPresencePatch) => void;
  onPreviewMoving?: () => Promise<void>;
  onRetryPresence?: () => void;
  onOpenMemoryCenter: () => void;
  /** Open a rule's work Session (the rule list's jump). */
  onOpenSession?: (sessionId: string) => void;
}

/**
 * Mimi's own settings page, separate from the global settings center (which
 * links here). One section at a time; the shell owns navigation and "back".
 */
export function PetSettingsPage({
  section,
  onSectionChange,
  backLabel,
  onBack,
  activeModelKey,
  modelOptions,
  onModelPickerOpenChange,
  hasModelOverride,
  onSelectModel,
  onResetModel,
  widgetVisible,
  presence = null,
  presenceError,
  onDismissPresenceError,
  onWidgetVisibleChange,
  onPresenceChange,
  onPreviewMoving,
  onRetryPresence,
  onOpenMemoryCenter,
  onOpenSession,
}: PetSettingsPageProps) {
  return (
    <PetSettingsShell
      section={section}
      onSectionChange={onSectionChange}
      backLabel={backLabel}
      onBack={onBack}
    >
      {(jumpTo) => (
        <>
          {section === "appearance" && (
            <AppearanceSection
              widgetVisible={widgetVisible}
              presence={presence}
              presenceError={presenceError}
              onDismissPresenceError={onDismissPresenceError}
              onVisibleChange={onWidgetVisibleChange}
              onPresenceChange={onPresenceChange}
              onPreviewMoving={onPreviewMoving}
              onRetryPresence={onRetryPresence}
            />
          )}
          {section === "conversation" && (
            <ConversationSection
              appearance={presence?.appearance}
              activeModelKey={activeModelKey}
              modelOptions={modelOptions}
              onModelPickerOpenChange={onModelPickerOpenChange}
              hasModelOverride={hasModelOverride}
              onSelectModel={onSelectModel}
              onResetModel={onResetModel}
            />
          )}
          {section === "notifications" && (
            <NotificationsSection onManageChannels={() => jumpTo("connections")} />
          )}
          {section === "rules" && (
            <RulesSection
              onOpenNotifications={() => jumpTo("notifications")}
              onOpenMemory={() => jumpTo("memory")}
              onOpenSession={onOpenSession}
            />
          )}
          {section === "memory" && (
            <MemorySection
              onOpenMemoryCenter={onOpenMemoryCenter}
              modelOptions={modelOptions}
              onModelPickerOpenChange={onModelPickerOpenChange}
            />
          )}
          {section === "connections" && <ChatGatewayPanel />}
        </>
      )}
    </PetSettingsShell>
  );
}
