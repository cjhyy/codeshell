import React from "react";
import { detectMention, filterMentionSkills } from "../src/lib/composer-mention.js";
import { isImeComposing } from "./composer-input.js";
import { useFileMentions } from "./useFileMentions.js";
import { useWorkbenchLanguage } from "./workbench-i18n.js";
import type { ApiScope } from "./api-context.js";
import type { HubSkill } from "./configuration.js";

type Props = React.TextareaHTMLAttributes<HTMLTextAreaElement> & {
  inputRef: React.RefObject<HTMLTextAreaElement | null>;
  scope: string;
  value: string;
  skills?: readonly HubSkill[];
  workspace?: ApiScope;
  compact?: boolean;
  onComplete(value: string): void;
};

function completionAt(text: string, at: number, mentions: boolean, compact: boolean) {
  if (compact && at === text.length && /^\/[a-z]*$/.test(text) && "/compact".startsWith(text)) {
    return { start: 0, query: text.slice(1), prefix: "/" as const };
  }
  const found = mentions && detectMention(text, at);
  return found ? { ...found, prefix: "@" as const } : null;
}

export function ComposerInput({
  inputRef,
  scope,
  skills,
  onComplete,
  compact = false,
  workspace,
  value,
  onKeyDown,
  onChange,
  ...props
}: Props) {
  const { translate } = useWorkbenchLanguage();
  const list = React.useId();
  const [cursor, setCursor] = React.useState<{ scope: string; text: string; at: number }>();
  const [selected, setSelected] = React.useState(0);
  const composing = React.useRef(false);
  const pendingCaret = React.useRef<{ scope: string; text: string; at: number } | null>(null);
  const canMention = !!skills?.length || !!workspace;
  const range =
    cursor?.scope === scope && cursor.text === value
      ? completionAt(value, cursor.at, canMention, compact)
      : null;
  const slash = range?.prefix === "/";
  const query = range?.prefix === "@" ? range.query : undefined;
  const files = useFileMentions(scope, workspace, query);
  const options = React.useMemo(() => {
    if (slash) return [{ type: "command", name: "compact", hint: translate("compactCommand") }];
    const enabled = skills?.filter((skill) => skill.enabled) ?? [];
    const found = query !== undefined ? filterMentionSkills(enabled, query) : [];
    return [
      ...found.map((skill) => ({ type: "skill", name: skill.name, hint: skill.description ?? "" })),
      ...(files?.files ?? []).map((entry) => ({
        type: entry.kind,
        name: entry.path,
        hint: translate(entry.kind === "directory" ? "mentionDirectory" : "mentionFile"),
      })),
    ];
  }, [skills, query, files, slash, translate]);
  const index = Math.min(selected, options.length - 1);

  React.useEffect(() => {
    if (index >= 0)
      document.getElementById(list + "-" + index)?.scrollIntoView({ block: "nearest" });
  }, [index, list]);

  // A newly authenticated Hub can resolve its workspace after the user has started typing.
  React.useLayoutEffect(() => {
    const input = inputRef.current;
    if (
      !input ||
      document.activeElement !== input ||
      composing.current ||
      input.selectionStart !== input.selectionEnd ||
      !completionAt(input.value, input.selectionStart, canMention, compact)
    )
      return;
    setSelected(0);
    setCursor({ scope, text: input.value, at: input.selectionStart });
  }, [scope, canMention, compact, inputRef]);

  function track(input: HTMLTextAreaElement) {
    if (
      composing.current ||
      input.selectionStart !== input.selectionEnd ||
      !completionAt(input.value, input.selectionStart, canMention, compact)
    ) {
      setCursor(undefined);
      return;
    }
    const next = { scope, text: input.value, at: input.selectionStart };
    if (cursor?.scope !== scope || cursor.text !== next.text || cursor.at !== next.at) {
      setSelected(0);
      setCursor(next);
    }
  }

  function pick(item: (typeof options)[number]) {
    const input = inputRef.current;
    if (
      !input ||
      !range ||
      !cursor ||
      input.value !== value ||
      input.selectionStart !== cursor.at ||
      input.selectionEnd !== cursor.at
    )
      return;
    const insert = range.prefix + item.name + (slash ? "" : " ");
    const text = value.slice(0, range.start) + insert + value.slice(cursor.at);
    pendingCaret.current = { scope, text, at: range.start + insert.length };
    setCursor(undefined);
    onComplete(text);
  }

  React.useLayoutEffect(() => {
    const target = pendingCaret.current;
    pendingCaret.current = null;
    if (
      target?.scope === scope &&
      target.text === value &&
      document.activeElement === inputRef.current
    ) {
      inputRef.current?.setSelectionRange(target.at, target.at);
    }
  }, [scope, value, inputRef]);

  return (
    <>
      <textarea
        {...props}
        ref={inputRef}
        value={value}
        aria-autocomplete={skills || workspace || compact ? "list" : undefined}
        aria-controls={options.length ? list : undefined}
        aria-activedescendant={index >= 0 ? list + "-" + index : undefined}
        onChange={(event) => {
          track(event.currentTarget);
          onChange?.(event);
        }}
        onSelect={(event) => track(event.currentTarget)}
        onBlur={() => setCursor(undefined)}
        onCompositionStart={() => {
          composing.current = true;
          setCursor(undefined);
        }}
        onCompositionEnd={(event) => {
          composing.current = false;
          track(event.currentTarget);
        }}
        onKeyDown={(event) => {
          if (composing.current || isImeComposing(event)) return;
          if (range && event.key === "Escape") {
            event.preventDefault();
            setCursor(undefined);
            return;
          }
          if (index >= 0 && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              setSelected(
                (index + (event.key === "ArrowDown" ? 1 : options.length - 1)) % options.length,
              );
              return;
            }
            if (
              event.key === "Tab" ||
              (event.key === "Enter" && !(slash && value === "/compact"))
            ) {
              event.preventDefault();
              pick(options[index]!);
              return;
            }
          }
          onKeyDown?.(event);
        }}
      />
      {files?.error && <span role="status">{translate("mentionFailed")}</span>}
      {files?.truncated && <span role="status">{translate("mentionRefine")}</span>}
      {options.length > 0 && (
        <div
          id={list}
          role="listbox"
          aria-label={translate(slash ? "slashOptions" : "mentionOptions")}
          className="composer-mentions"
        >
          {options.map((item, i) => (
            <button
              key={item.type + ":" + item.name}
              type="button"
              role="option"
              aria-selected={i === index}
              id={list + "-" + i}
              tabIndex={-1}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pick(item)}
            >
              <strong>
                {range?.prefix}
                {item.name}
              </strong>
              {item.hint && <span>{item.hint}</span>}
            </button>
          ))}
        </div>
      )}
    </>
  );
}
