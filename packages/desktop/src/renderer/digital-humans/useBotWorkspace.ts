import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { SessionSummary } from "../../shared/workbench-session";
import { useT } from "../i18n";
import { onRemoteSettingsChange } from "../settingsBus";
import { useOptionalConfirm } from "../ui/DialogProvider";
import { useToast } from "../ui/ToastProvider";
import { botDirectory, type Contact } from "./botDirectory";
import { ensureDigitalHumanRequirements } from "./profileRequirements";
import type { DigitalHumanProfileEntry, DigitalHumanSelection } from "./types";

const MODE_KEY = "codeshell.desktop.navigationMode";
const noProfiles: DigitalHumanProfileEntry[] = [];
const noSessions: SessionSummary[] = [];
type Overlay = { kind: "group" } | { kind: "history" | "profile"; id: string };

export function useBotWorkspace(options: {
  projectId: string | null;
  primaryRootId?: string;
  activeId: string | null;
  sessions?: readonly SessionSummary[];
  page: string;
  select(id: string): void;
  start(
    selection: DigitalHumanSelection,
    prompt?: string,
    profiles?: readonly DigitalHumanProfileEntry[],
  ): void;
}) {
  const { t } = useT();
  const toast = useToast();
  const confirm = useOptionalConfirm();
  const [enabled, setEnabled] = useState(() => {
    try {
      return localStorage.getItem(MODE_KEY) === "bot";
    } catch {
      return false;
    }
  });
  const [overlay, show] = useState<Overlay>();
  const [busy, setBusy] = useState(false);
  const [revision, refresh] = useState(0);
  const [result, setResult] = useState<{ scope: string; profiles?: DigitalHumanProfileEntry[] }>();
  const { projectId, primaryRootId, activeId, sessions, page } = options;
  const scope = enabled && projectId ? JSON.stringify([projectId, primaryRootId]) : undefined;
  const generation = useRef(0);
  const lock = useRef(false);
  // Project contacts and the active Session's execution profile may have
  // different configuration roots. Never use this list to route model requests.
  useEffect(() => {
    if (!scope || !projectId) {
      setResult(undefined);
      return;
    }
    let current = true;
    void window.codeshell.listProfiles({ projectId }).then(
      (profiles) => {
        if (current) setResult({ scope, profiles });
      },
      () => {
        if (current) setResult({ scope });
      },
    );
    const off = onRemoteSettingsChange(() => refresh((v) => v + 1));
    return () => {
      current = false;
      off();
    };
  }, [scope, projectId, revision, page]);
  useLayoutEffect(() => {
    show(undefined);
    setBusy(false);
    lock.current = false;
    return () => {
      generation.current++;
    };
  }, [scope, activeId, page, revision]);
  const catalog = scope && result?.scope === scope ? result : undefined;
  const profiles = catalog?.profiles ?? noProfiles;
  const recentDirect = useMemo(() => new Map<string, string>(), [scope]);
  const directory = useMemo(
    () =>
      botDirectory(scope ? (sessions ?? noSessions) : noSessions, profiles, activeId, recentDirect),
    [scope, sessions, profiles, activeId, recentDirect],
  );
  useLayoutEffect(() => {
    const active = directory.active;
    if (active?.current && !active.current.group && active.current.row.source !== "automation")
      recentDirect.set(active.id, active.current.row.id);
  }, [directory, recentDirect]);
  const launch = async (selection: DigitalHumanSelection) => {
    if (!projectId || !scope || lock.current) return;
    const stamp = generation.current;
    const isCurrent = () => stamp === generation.current;
    lock.current = true;
    setBusy(true);
    try {
      for (const name of selection.kind === "single" ? [selection.id] : selection.members) {
        if (!profiles.some((p) => p.name === name)) {
          toast({ message: t("digitalHumans.team.memberUnavailable", { name }), variant: "error" });
          return;
        }
        if (
          !(await ensureDigitalHumanRequirements({
            name,
            configurationTarget: { projectId },
            api: window.codeshell,
            confirm,
            toast,
            t,
            isCurrent,
          })) ||
          !isCurrent()
        )
          return;
      }
      show(undefined);
      options.start(selection, undefined, profiles);
    } finally {
      if (isCurrent()) {
        lock.current = false;
        setBusy(false);
      }
    }
  };
  const start = (contact: Contact) => {
    if (contact.profile) void launch({ kind: "single", id: contact.id, label: contact.label });
  };
  const select = (id: string) => {
    if (!scope || !sessions?.some((row) => row.id === id && !row.archived)) return;
    show(undefined);
    options.select(id);
  };
  return {
    enabled,
    change(next: boolean) {
      setEnabled(next);
      try {
        localStorage.setItem(MODE_KEY, next ? "bot" : "session");
      } catch {
        /* In-memory preference. */
      }
    },
    directory,
    profiles,
    busy,
    overlay,
    show,
    select,
    start,
    launch,
    loading: !!scope && !catalog,
    failed: !!catalog && !catalog.profiles,
    retry() {
      setResult(undefined);
      refresh((v) => v + 1);
    },
    open(contact: Contact) {
      if (contact.current) select(contact.current.row.id);
      else if (contact.profile) start(contact);
      else show({ kind: "history", id: contact.id });
    },
  };
}
export type BotWorkspace = ReturnType<typeof useBotWorkspace>;
