import { useEffect, useEffectEvent, type Dispatch, type SetStateAction } from "react";

type Toggle = Dispatch<SetStateAction<boolean>>;

export function useWorkbenchShortcuts({
  page,
  sessions,
  projectId,
  order,
  select,
  setPaletteOpen,
  setSearchOpen,
  setSessionSearchOpen,
  toggleSidebar,
  navigateFromSidebar,
}: {
  page: string;
  sessions?: readonly { id: string; archived?: boolean }[];
  projectId: string | null;
  order?: { current?: { projectId: string; ids: string[] } };
  select(id: string): void;
  setPaletteOpen: Toggle;
  setSearchOpen: Toggle;
  setSessionSearchOpen: Toggle;
  toggleSidebar(): void;
  navigateFromSidebar(action: () => void): void;
}) {
  const handler = useEffectEvent((e: KeyboardEvent): void => {
    if (page === "settings_page" || page === "project_config" || e.isComposing) return;
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key.toLowerCase() === "k") {
      e.preventDefault();
      navigateFromSidebar(() => setPaletteOpen((o) => !o));
    } else if (mod && e.key.toLowerCase() === "p") {
      e.preventDefault();
      navigateFromSidebar(() => setSessionSearchOpen(true));
    } else if (mod && e.key.toLowerCase() === "f") {
      e.preventDefault();
      navigateFromSidebar(() => setSearchOpen(true));
    } else if (mod && e.key.toLowerCase() === "b") {
      e.preventDefault();
      toggleSidebar();
    } else if (mod && e.key >= "1" && e.key <= "9") {
      // Jump to the visible row marked ⌘1, never a folded team member.
      const n = Number(e.key) - 1;
      const visible = order?.current;
      const target =
        visible && visible.projectId === projectId
          ? sessions?.find((s) => s.id === visible.ids[n] && !s.archived)
          : sessions?.[n];
      if (target) {
        e.preventDefault();
        navigateFromSidebar(() => select(target.id));
      }
    } else if (e.key === "Escape") {
      setPaletteOpen(false);
      setSearchOpen(false);
      setSessionSearchOpen(false);
    }
  });
  useEffect(() => {
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []);
}
