import { useEffect, useReducer, useRef } from "react";
import type { PanelBucketState } from "./appUtils";
import { getEnabledPanelEntries } from "../panels/PanelRegistry";
import { addStartupPanels, firstStartupPanel, panelOpensOnStartup } from "../panels/panelStartup";
import { panelConsoleChoices } from "../panels/panelConsoleChoices";
import { scheduleDesktopConsoles } from "../panels/desktopConsoleStartup";

function terminalChoices(projectPath: string) {
  if (!window.codeshell.panelDesktopConsolePreference) return [];
  return panelConsoleChoices(
    getEnabledPanelEntries({ projectPath, cwd: projectPath, engineSessionId: null }),
  );
}

function startupKinds(projectPath: string) {
  const preferred = firstStartupPanel(projectPath);
  const kinds: string[] = [];
  for (const entry of getEnabledPanelEntries({
    projectPath,
    cwd: projectPath,
    engineSessionId: null,
  })) {
    if (
      entry.owner.kind !== "panel-app" ||
      entry.internalOnly ||
      !panelOpensOnStartup(projectPath, entry.owner.appId)
    )
      continue;
    if (entry.owner.appId === preferred) kinds.unshift(entry.key);
    else kinds.push(entry.key);
  }
  return kinds;
}

/** Restore the chosen tabs once per local project and window, only into an existing conversation. */
export function usePanelStartup(
  projectPath: string | null,
  bucket: string,
  ready: boolean,
  updatePanelBucket: (key: string, change: (state: PanelBucketState) => PanelBucketState) => void,
  catalogError?: string | null,
) {
  const progress = useRef(new Map<string, "views" | "done">());
  const [trustDecision, recheckTrust] = useReducer((revision: number) => revision + 1, 0);
  useEffect(() => {
    if (!ready || !projectPath || progress.current.get(projectPath) === "done") return;
    const selected = progress.current.has(projectPath) ? [] : startupKinds(projectPath);
    const candidates = terminalChoices(projectPath);
    if (!selected.length && !candidates.length) {
      // A partial catalog may be missing this project. Retry when discovery recovers.
      if (!catalogError) progress.current.set(projectPath, "done");
      return;
    }
    let current = true;
    void window.codeshell
      .getTrust(projectPath)
      .then(async (trust) => {
        if (!current || trust !== "trusted") return;
        // View startup is independent of CLI package inspection. Remember
        // successful scheduling across a catalog refresh so a view the user
        // closed while awaiting Main cannot reappear on the next attempt.
        const kinds = selected.length
          ? startupKinds(projectPath).filter((kind) => selected.includes(kind))
          : [];
        if (kinds.length) {
          progress.current.set(projectPath, "views");
          updatePanelBucket(bucket, (state) => addStartupPanels(state, kinds));
        }
        const read = window.codeshell.panelDesktopConsolePreference;
        const approved = new Map<string, string>();
        if (read && candidates.length) {
          await Promise.all(
            candidates.map(async (choice) => {
              const pref = await read(projectPath, choice.appId).catch(() => undefined);
              if (
                pref?.selection?.current &&
                pref.selection.appId === choice.appId &&
                pref.selection.version === choice.version
              )
                approved.set(choice.appId, choice.packageDigest);
            }),
          );
        }
        if (!current) return;
        // Re-check the package identity after all asynchronous preference reads.
        const consoles = terminalChoices(projectPath)
          .filter((choice) => approved.get(choice.appId) === choice.packageDigest)
          .map(({ appId, title, packageDigest, version }) => ({
            appId,
            title,
            packageDigest,
            version,
          }));
        if (!catalogError || progress.current.has(projectPath) || consoles.length)
          progress.current.set(projectPath, "done");
        if (consoles.length)
          updatePanelBucket(bucket, (state) =>
            scheduleDesktopConsoles(state, projectPath, consoles),
          );
      })
      .catch(() => {
        // A failed trust read must never open a panel.
      });
    return () => {
      current = false;
    };
  }, [projectPath, bucket, ready, updatePanelBucket, catalogError, trustDecision]);

  // The first trust dialog can resolve after both the conversation and the
  // catalog. Retry that deferred read, still letting Main decide access.
  return (level: "trusted" | "untrusted") => {
    if (level === "trusted") recheckTrust();
  };
}
