/**
 * MentionPopover — the picker that opens when the user types `@` in the
 * composer. The available sections depend on the conversation:
 *
 *   成员 — reachable teammates of the current flexible team lead
 *   插件 — installed skills filtered by the query after `@`
 *   文件 — fuzzy file search in the active repo
 *
 * The popover is fully controlled by ChatView: ChatView decides when the
 * mention is "open" (caret is inside an @-token) and what the current
 * query is. The popover loads skills once per `open` and re-runs the
 * file search whenever the query changes. Keyboard navigation (↑/↓ to
 * move, Enter to insert, Esc to close) is wired from ChatView via
 * `selected` + the imperative `onMoveSelection` callbacks — the popover
 * exposes its flat item list through `items` so ChatView can drive the
 * cursor without owning render details.
 */
import React, { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { Clock, FileText, Folder, Puzzle, Search } from "lucide-react";
import type {
  SkillSummary,
  FileSearchHit,
  InputAttachmentMeta,
  RendererConfigurationTarget,
} from "../../preload/types";
import { cn } from "@/lib/utils";
import { useT } from "../i18n/I18nProvider";
import { filterMentionSkills } from "./mention";
import { ComposerSuggestions, suggestionOptionId } from "./ComposerSuggestions";
import { nativeBasename } from "../nativePath";
import { TeamAvatar } from "../digital-humans/TeamAvatar";
import type { TeamMemberSlot } from "../../shared/digital-human-team-briefing";

export type MentionItem =
  | { kind: "member"; member: TeamMemberSlot }
  | { kind: "skill"; skill: SkillSummary }
  | { kind: "file"; file: FileSearchHit }
  | { kind: "recent"; attachment: InputAttachmentMeta };

interface Props {
  listboxId: string;
  anchorRef: RefObject<HTMLElement | null>;
  /** Active repo cwd. Null keeps only group members and skips repository reads. */
  cwd: string | null;
  /** Authoritative root within a multi-root project. */
  rootId: string | null;
  configurationTarget: RendererConfigurationTarget;
  projectId?: string | null;
  projectRoots?: Array<{ id: string; path: string }>;
  /** Query string after the `@` — empty when user has only typed `@`. */
  query: string;
  members?: readonly TeamMemberSlot[];
  /** Index into the flat list in display order. */
  selected: number;
  /** Pick callback — ChatView turns this into a textarea replacement. */
  onPick: (item: MentionItem) => void;
  /** Bubble the flat list back up so ChatView can clamp `selected`. */
  onItemsChange: (items: MentionItem[]) => void;
}

const EMPTY_PROJECT_ROOTS: Array<{ id: string; path: string }> = [];

export function MentionPopover({
  listboxId,
  anchorRef,
  cwd,
  rootId,
  configurationTarget,
  projectId,
  projectRoots = EMPTY_PROJECT_ROOTS,
  members,
  query,
  selected,
  onPick,
  onItemsChange,
}: Props) {
  const { t } = useT();
  const [skills, setSkills] = useState<SkillSummary[]>([]);
  const [files, setFiles] = useState<FileSearchHit[]>([]);
  const [recent, setRecent] = useState<InputAttachmentMeta[]>([]);
  const activeOptionRef = useRef<HTMLLIElement | null>(null);

  // Skills list: loaded once per cwd. Stable across keystrokes; we
  // filter renderer-side so the @-prefix typing is instant.
  useEffect(() => {
    let cancelled = false;
    if (!cwd) {
      setSkills([]);
      return;
    }
    void window.codeshell
      .listSkills(configurationTarget)
      .then((s) => {
        if (!cancelled) setSkills(s);
      })
      .catch(() => {
        if (!cancelled) setSkills([]);
      });
    return () => {
      cancelled = true;
    };
  }, [configurationTarget, cwd]);

  // File search: re-run whenever query changes, with a small debounce so
  // fast typing doesn't fire a search per character.
  useEffect(() => {
    let cancelled = false;
    if (!cwd) {
      setFiles([]);
      return;
    }
    const handle = setTimeout(() => {
      const request =
        projectId && rootId
          ? window.codeshell.searchProjectFiles(projectId, query, rootId).then((hits) =>
              hits
                .filter((hit) => hit.rootId === rootId)
                .map((hit) => {
                  const root = projectRoots.find((candidate) => candidate.id === hit.rootId);
                  if (!root) return hit;
                  const separator = root.path.includes("\\") ? "\\" : "/";
                  return {
                    ...hit,
                    path: `${root.path.replace(/[\\/]+$/, "")}${separator}${hit.path}`,
                  };
                }),
            )
          : Promise.resolve([]);
      void request
        .then((hits) => {
          if (!cancelled) setFiles(hits);
        })
        .catch(() => {
          if (!cancelled) setFiles([]);
        });
    }, 60);
    return () => {
      cancelled = true;
      clearTimeout(handle);
    };
  }, [cwd, projectId, projectRoots, query, rootId]);

  useEffect(() => {
    let cancelled = false;
    if (!cwd) {
      setRecent([]);
      return;
    }
    void window.codeshell
      .inspectAttachments({ cwd })
      .then((items) => {
        if (!cancelled) setRecent(items);
      })
      .catch(() => {
        if (!cancelled) setRecent([]);
      });
    return () => {
      cancelled = true;
    };
  }, [cwd]);

  // Filter skills client-side by insertable identity, not description text.
  // Limit to the first 8 so long lists don't push files off-screen.
  const filteredSkills = useMemo(() => {
    return filterMentionSkills(skills, query, 8);
  }, [skills, query]);

  // Files: search service already capped + sorted; show top 12 here.
  const visibleFolders = useMemo(() => files.filter((f) => f.kind === "dir").slice(0, 8), [files]);
  const visibleFiles = useMemo(() => files.filter((f) => f.kind === "file").slice(0, 12), [files]);
  const visibleRecent = useMemo(() => {
    const q = query.trim().toLowerCase();
    const filtered = q
      ? recent.filter((item) =>
          `${item.path} ${item.originalName ?? ""} ${item.mime ?? ""}`.toLowerCase().includes(q),
        )
      : recent;
    return filtered.slice(0, 8);
  }, [query, recent]);

  const visibleMembers = useMemo(() => {
    const q = query.trim().toLowerCase();
    return members?.filter((m) => !q || m.label.toLowerCase().includes(q) ||
      m.profileName.toLowerCase().includes(q)) ?? [];
  }, [members, query]);
  // Build the flat list (used for keyboard cursor + onPick lookups).
  const items: MentionItem[] = useMemo(
    () => [
      ...visibleMembers.map((member) => ({ kind: "member" as const, member })),
      ...filteredSkills.map((s) => ({ kind: "skill" as const, skill: s })),
      ...visibleFolders.map((f) => ({ kind: "file" as const, file: f })),
      ...visibleFiles.map((f) => ({ kind: "file" as const, file: f })),
      ...visibleRecent.map((a) => ({ kind: "recent" as const, attachment: a })),
    ],
    [visibleMembers, filteredSkills, visibleFiles, visibleFolders, visibleRecent],
  );

  // Publish the keyboard choices before painting the list. A fast Enter
  // must use the visible member, never an old list or the send fallback.
  const lastSentRef = useRef<MentionItem[] | null>(null);
  React.useLayoutEffect(() => {
    // Cheap identity check — if the list is the same reference, skip.
    if (lastSentRef.current === items) return;
    lastSentRef.current = items;
    onItemsChange(items);
  }, [items, onItemsChange]);

  useEffect(() => {
    activeOptionRef.current?.scrollIntoView({ block: "nearest" });
  }, [selected, items]);

  const isEmpty = items.length === 0;

  return (
    <ComposerSuggestions
      id={listboxId}
      anchorRef={anchorRef}
      label={t("chat.mention.ariaLabel")}
      selected={selected}
      items={items}
    >
      {visibleMembers.length > 0 && (
        <div className="py-1">
          <div className="px-2 py-1 text-[11px] font-semibold text-muted-foreground">
            {t("digitalHumans.chat.mentionMembers")}
          </div>
          <ul role="presentation" className="space-y-0.5">
            {visibleMembers.map((member, index) => (
              <li
                key={member.sessionId}
                id={suggestionOptionId(listboxId, JSON.stringify(["member", member.sessionId]))}
                ref={index === selected ? activeOptionRef : undefined}
                role="option"
                aria-selected={index === selected}
                className={cn("flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm",
                  index === selected && "bg-accent text-accent-foreground")}
                onMouseDown={(e) => {
                  e.preventDefault();
                  onPick({ kind: "member", member });
                }}
              >
                <TeamAvatar id={member.profileName} label={member.label} className="size-6 rounded-lg text-[10px] shadow-none" />
                <span className="min-w-0 truncate font-medium">{member.label}</span>
                {!member.label.endsWith("·" + member.profileName) && (
                  <span className="ml-auto max-w-[42%] truncate text-xs text-muted-foreground">{member.profileName}</span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      {filteredSkills.length > 0 && (
        <div className="py-1">
          <div className="px-2 py-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
            {t("chat.mention.skills")}
          </div>
          <ul role="presentation" className="space-y-0.5">
            {filteredSkills.map((s, idx) => {
              const flatIndex = visibleMembers.length + idx;
              const active = flatIndex === selected;
              return (
                <li
                  key={s.filePath}
                  id={suggestionOptionId(listboxId, JSON.stringify(["skill", s.filePath]))}
                  ref={active ? activeOptionRef : undefined}
                  className={cn(
                    "grid cursor-pointer grid-cols-[auto_1fr] gap-x-2 rounded-md px-2 py-1.5 text-sm",
                    active && "bg-accent text-accent-foreground",
                  )}
                  role="option"
                  aria-selected={active}
                  onMouseDown={(e) => {
                    // mousedown (not click) so the textarea keeps focus.
                    e.preventDefault();
                    onPick({ kind: "skill", skill: s });
                  }}
                >
                  <Puzzle size={14} className="mt-0.5 text-muted-foreground" />
                  <span className="min-w-0 truncate font-medium">{s.name}</span>
                  <span className="col-start-2 min-w-0 truncate text-xs text-muted-foreground">
                    {s.description}
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {visibleFolders.length > 0 && (
        <div className="py-1">
          <div className="px-2 py-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
            {t("chat.mention.folders")}
          </div>
          <ul role="presentation" className="space-y-0.5">
            {visibleFolders.map((f, idx) => {
              const flatIndex = visibleMembers.length + filteredSkills.length + idx;
              const active = flatIndex === selected;
              return (
                <li
                  key={f.path}
                  id={suggestionOptionId(listboxId, JSON.stringify(["file", rootId, f.path]))}
                  ref={active ? activeOptionRef : undefined}
                  className={cn(
                    "grid cursor-pointer grid-cols-[auto_1fr] gap-x-2 rounded-md px-2 py-1.5 text-sm",
                    active && "bg-accent text-accent-foreground",
                  )}
                  role="option"
                  aria-selected={active}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    onPick({ kind: "file", file: f });
                  }}
                >
                  <Folder size={14} className="mt-0.5 text-muted-foreground" />
                  <span className="min-w-0 truncate font-medium">{f.name}</span>
                  <span className="col-start-2 min-w-0 truncate text-xs text-muted-foreground">
                    {f.path}
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {visibleFiles.length > 0 && (
        <div className="py-1">
          <div className="px-2 py-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
            {t("chat.mention.files")}
          </div>
          <ul role="presentation" className="space-y-0.5">
            {visibleFiles.map((f, idx) => {
              const flatIndex = visibleMembers.length + filteredSkills.length + visibleFolders.length + idx;
              const active = flatIndex === selected;
              return (
                <li
                  key={f.path}
                  id={suggestionOptionId(listboxId, JSON.stringify(["file", rootId, f.path]))}
                  ref={active ? activeOptionRef : undefined}
                  className={cn(
                    "grid cursor-pointer grid-cols-[auto_1fr] gap-x-2 rounded-md px-2 py-1.5 text-sm",
                    active && "bg-accent text-accent-foreground",
                  )}
                  role="option"
                  aria-selected={active}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    onPick({ kind: "file", file: f });
                  }}
                >
                  <FileText size={14} className="mt-0.5 text-muted-foreground" />
                  <span className="min-w-0 truncate font-medium">{f.name}</span>
                  <span className="col-start-2 min-w-0 truncate text-xs text-muted-foreground">
                    {f.path}
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {visibleRecent.length > 0 && (
        <div className="py-1">
          <div className="px-2 py-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
            {t("chat.mention.recentAttachments")}
          </div>
          <ul role="presentation" className="space-y-0.5">
            {visibleRecent.map((attachment, idx) => {
              const flatIndex =
                visibleMembers.length + filteredSkills.length + visibleFolders.length + visibleFiles.length + idx;
              const active = flatIndex === selected;
              const name =
                attachment.originalName ||
                nativeBasename(attachment.path, window.codeshell?.platform);
              return (
                <li
                  key={attachment.id}
                  id={suggestionOptionId(listboxId, JSON.stringify(["recent", attachment.id]))}
                  ref={active ? activeOptionRef : undefined}
                  className={cn(
                    "grid cursor-pointer grid-cols-[auto_1fr] gap-x-2 rounded-md px-2 py-1.5 text-sm",
                    active && "bg-accent text-accent-foreground",
                  )}
                  role="option"
                  aria-selected={active}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    onPick({ kind: "recent", attachment });
                  }}
                >
                  <Clock size={14} className="mt-0.5 text-muted-foreground" />
                  <span className="min-w-0 truncate font-medium">{name}</span>
                  <span className="col-start-2 min-w-0 truncate text-xs text-muted-foreground">
                    {attachment.path}
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {isEmpty && (
        <div className="flex items-center gap-2 px-2 py-3 text-sm text-muted-foreground">
          <Search size={14} />
          <span>{cwd ? t("chat.mention.noMatch") : t("chat.mention.selectProjectFirst")}</span>
        </div>
      )}
    </ComposerSuggestions>
  );
}
