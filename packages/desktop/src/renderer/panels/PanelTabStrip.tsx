import React, { useEffect, useRef, useState } from "react";
import { X, type LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { usePanelTextComposition } from "./usePanelComposition";

interface PanelStripTab {
  id: string;
  label: string;
  icon: LucideIcon;
  renameLabel?: string;
  closeLabel?: string;
}

interface Props {
  tabs: PanelStripTab[];
  activeId: string | null;
  idPrefix: string;
  hidden: boolean;
  label: string;
  closeLabel: string;
  onActivate: (id: string) => void;
  onRename?: (id: string, label: string) => void;
  onClose: (id: string) => void;
  /** The focused last tab disappeared; its host owns the surviving opener. */
  onRestoreFocus?: () => void;
}

/** Only the tabs scroll; dock actions remain visible beside this strip. */
export function PanelTabStrip({
  tabs,
  activeId,
  idPrefix,
  hidden,
  label,
  closeLabel,
  onActivate,
  onRename,
  onClose,
  onRestoreFocus,
}: Props) {
  const tabButtons = useRef(new Map<string, HTMLButtonElement>());

  const [renaming, setRenaming] = useState<string | null>(null);
  const renameInput = useRef<HTMLInputElement>(null);
  const ime = usePanelTextComposition();
  useEffect(() => {
    if (renaming) {
      renameInput.current?.focus();
      renameInput.current?.select();
    }
  }, [renaming]);
  useEffect(() => {
    if (hidden || !activeId) return;
    // The label and close button are siblings. Reveal both when changing
    // tabs or resizing the dock, without pinning ordinary manual scrolling.
    const item = tabButtons.current.get(activeId)?.parentElement;
    const strip = item?.parentElement;
    if (!item || !strip) return;
    const reveal = () => item.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    reveal();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(reveal);
    observer.observe(strip);
    observer.observe(item);
    return () => observer.disconnect();
  }, [activeId, hidden, tabs.length, renaming]);

  const close = (id: string, retainFocus: boolean) => {
    const index = tabs.findIndex((tab) => tab.id === id);
    const remaining = tabs.filter((tab) => tab.id !== id);
    const nextId = id === activeId ? remaining[Math.max(0, index - 1)]?.id : activeId;
    onClose(id);
    if (!retainFocus) return;
    if (nextId) tabButtons.current.get(nextId)?.focus();
    else if (remaining.length === 0) onRestoreFocus?.();
  };

  return (
    <div
      role="tablist"
      aria-label={label}
      aria-orientation="horizontal"
      className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto px-1 py-1"
    >
      {tabs.map((tab, index) => {
        const active = tab.id === activeId;
        const Icon = tab.icon;
        const closeTitle = tab.closeLabel ?? `${closeLabel}: ${tab.label}`;
        return (
          <div
            key={tab.id}
            role="presentation"
            className={cn(
              "group flex h-8 min-w-0 max-w-full shrink-0 items-center rounded-lg border transition-colors",
              active
                ? "border-primary/15 bg-primary/10 font-medium text-primary"
                : "border-transparent text-muted-foreground hover:bg-accent/60 hover:text-foreground",
            )}
          >
            {renaming === tab.id && tab.renameLabel ? (
              <input
                ref={renameInput}
                {...ime.handlers}
                defaultValue={tab.label}
                maxLength={64}
                className="mx-1 h-6 w-32 min-w-0 rounded border border-ring bg-background px-1.5 text-xs text-foreground"
                aria-label={tab.renameLabel}
                onBlur={(event) => {
                  onRename?.(tab.id, event.currentTarget.value.trim());
                  setRenaming(null);
                }}
                onKeyDown={(event) => {
                  if (ime.ownsKey(event) || (event.key !== "Enter" && event.key !== "Escape"))
                    return;
                  event.preventDefault();
                  if (event.key === "Enter") onRename?.(tab.id, event.currentTarget.value.trim());
                  setRenaming(null);
                  requestAnimationFrame(() => tabButtons.current.get(tab.id)?.focus());
                }}
              />
            ) : (
              <Button
                ref={(node) => {
                  if (node) tabButtons.current.set(tab.id, node);
                  else tabButtons.current.delete(tab.id);
                }}
                type="button"
                role="tab"
                id={`${idPrefix}-tab-${tab.id}`}
                aria-controls={`${idPrefix}-body-${tab.id}`}
                aria-selected={active}
                tabIndex={active ? 0 : -1}
                title={tab.renameLabel ? `${tab.label} · ${tab.renameLabel} (F2)` : tab.label}
                onDoubleClick={tab.renameLabel ? () => setRenaming(tab.id) : undefined}
                variant="ghost"
                className="h-full min-w-0 max-w-44 justify-start gap-1.5 rounded-l-lg rounded-r-none py-0 pl-2.5 pr-1.5 text-xs hover:bg-transparent focus-visible:ring-inset"
                onClick={() => onActivate(tab.id)}
                onKeyDown={(event) => {
                  if (event.altKey || event.ctrlKey || event.metaKey) return;
                  let nextIndex: number;
                  switch (event.key) {
                    case "F2":
                      if (tab.renameLabel) {
                        event.preventDefault();
                        setRenaming(tab.id);
                      }
                      return;
                    case "ArrowLeft":
                      nextIndex = (index - 1 + tabs.length) % tabs.length;
                      break;
                    case "ArrowRight":
                      nextIndex = (index + 1) % tabs.length;
                      break;
                    case "Home":
                      nextIndex = 0;
                      break;
                    case "End":
                      nextIndex = tabs.length - 1;
                      break;
                    case "Delete":
                      event.preventDefault();
                      close(tab.id, event.currentTarget === document.activeElement);
                      return;
                    default:
                      return;
                  }
                  event.preventDefault();
                  const nextId = tabs[nextIndex].id;
                  onActivate(nextId);
                  tabButtons.current.get(nextId)?.focus();
                }}
              >
                <Icon className={cn("size-3.5", active && "text-primary")} />
                <span className="truncate">{tab.label}</span>
              </Button>
            )}
            <Button
              type="button"
              aria-label={closeTitle}
              title={closeTitle}
              tabIndex={active ? 0 : -1}
              variant="ghost"
              size="icon"
              className={cn(
                "mr-1 size-6 shrink-0 rounded-md text-muted-foreground hover:bg-muted hover:text-foreground group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100 focus-visible:ring-inset",
                active ? "opacity-100" : "opacity-40",
              )}
              onClick={(event) => close(tab.id, event.currentTarget === document.activeElement)}
            >
              <X className="size-3" />
            </Button>
          </div>
        );
      })}
    </div>
  );
}
