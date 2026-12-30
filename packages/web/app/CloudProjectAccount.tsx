import React from "react";
import { useAccountSession } from "./AccountSessionProvider.js";
import { validProjectId } from "./api-context.js";
import {
  CloudModelButton,
  CloudModelDialog,
  type CloudModel,
  type CloudModelDefaults,
} from "./CloudModelDialog.js";
import { useWorkbenchLanguage } from "./workbench-i18n.js";
import type { WorkbenchController, ConversationLink } from "./workbench-types.js";

interface DialogSummary {
  id: string;
  title: string;
  updated: number;
}
interface Profile {
  dialogs: DialogSummary[];
  taskDialogs?: DialogSummary[];
  model: string | null;
  provider: CloudModel["provider"] | null;
  modelDefaults?: CloudModelDefaults;
}

export interface AccountProject {
  id: string;
  name: string;
  related: ConversationLink[];
  recent: Map<string, { name: string; dialogs: DialogSummary[] }>;
  open: (kind: "chat" | "tasks", id: string) => void;
}

// Only metadata crosses workspaces. Project input, attachments, approvals and
// session restoration always go through the original Hub controller.
export function CloudProjectAccount({
  project,
  controller,
  children,
}: {
  project: AccountProject;
  controller: WorkbenchController;
  children: (controller: WorkbenchController) => React.ReactNode;
}) {
  const { request } = useAccountSession();
  const { translate } = useWorkbenchLanguage();
  const [profile, setProfile] = React.useState<Profile>();
  const [offline, setOffline] = React.useState(false);
  const [open, setOpen] = React.useState(false);
  const pending = React.useRef<AbortController | null>(null);
  const { configuration, sessions, connection } = controller;
  const managed = configuration?.connections.find(
    (item) => item.accountModel && item.id === configuration.defaults.text,
  );
  const inherited = !!managed && !controller.modelSelector;

  const refresh = React.useCallback(async () => {
    pending.current?.abort();
    const lookup = new AbortController();
    pending.current = lookup;
    try {
      const next = await request<Profile>("/chat", "GET", undefined, lookup.signal);
      if (lookup.signal.aborted) return;
      setProfile(next);
      setOffline(false);
    } catch {
      if (!lookup.signal.aborted) setOffline(true);
    }
  }, [request]);
  React.useEffect(() => {
    if (open) return;
    void refresh();
    window.addEventListener("focus", refresh);
    return () => {
      pending.current?.abort();
      window.removeEventListener("focus", refresh);
    };
  }, [refresh, open]);

  const { recent, id, name } = project;
  React.useEffect(() => {
    if (connection !== "open" || (!sessions.length && !controller.sessionsVersion)) return;
    recent.set(id, {
      name,
      dialogs: sessions.slice(0, 50).map((item) => ({
        id: item.sessionId,
        title: item.customTitle || item.title || translate("newConversation"),
        updated: item.lastActiveAt ?? item.startedAt,
      })),
    });
  }, [recent, id, name, connection, controller.sessionsVersion, sessions, translate]);

  const related: ConversationLink[] = [...project.related];
  for (const kind of ["chat", "tasks"] as const) {
    const dialogs = kind === "chat" ? profile?.dialogs : profile?.taskDialogs;
    for (const dialog of dialogs ?? []) {
      if (!validProjectId(dialog.id)) continue;
      related.push({
        key: kind + ":" + dialog.id,
        title: dialog.title || translate("newConversation"),
        source: translate("generalConversation"),
        updated: dialog.updated,
        open: () => project.open(kind, dialog.id),
      });
    }
  }
  const model =
    profile?.provider && profile.model
      ? { provider: profile.provider, model: profile.model }
      : null;
  const unavailable = offline || !profile;
  return (
    <>
      {children({
        ...controller,
        relatedConversations: related,
        refreshSessions: async () => {
          await Promise.all([controller.refreshSessions(), refresh()]);
        },
        ...(inherited
          ? {
              modelSelector: (
                <CloudModelButton
                  model={model}
                  offline={offline}
                  loading={!profile && !offline}
                  onClick={() => (offline ? void refresh() : setOpen(true))}
                />
              ),
              sendBlockedReason:
                controller.sendBlockedReason ||
                (unavailable ? translate(offline ? "cloudOffline" : "connecting") : undefined),
              send(options) {
                if (unavailable) return false;
                if (!model) {
                  setOpen(true);
                  return false;
                }
                return controller.send(options);
              },
            }
          : {}),
      })}
      {open && inherited && profile && (
        <CloudModelDialog
          model={model}
          defaults={profile.modelDefaults}
          onChange={(next) =>
            setProfile({ ...profile, model: next?.model ?? null, provider: next?.provider ?? null })
          }
          onDismiss={() => setOpen(false)}
        />
      )}
    </>
  );
}
