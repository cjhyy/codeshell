import React from "react";
import { detectMention, filterMentionSkills } from "../src/lib/composer-mention.js";
import { isImeComposing } from "./composer-input.js";
import type { HubSkill } from "./configuration.js";

type Props = React.TextareaHTMLAttributes<HTMLTextAreaElement> & {
  inputRef: React.RefObject<HTMLTextAreaElement | null>;
  scope: string;
  value: string;
  skills?: readonly HubSkill[];
  onPickSkill(value: string): void;
};

export function ComposerInput({
  inputRef,
  scope,
  skills,
  onPickSkill,
  value,
  onKeyDown,
  onChange,
  ...props
}: Props) {
  const list = React.useId();
  const [cursor, setCursor] = React.useState<{ scope: string; text: string; at: number }>();
  const [selected, setSelected] = React.useState(0);
  const composing = React.useRef(false);
  const pendingCaret = React.useRef<{ scope: string; text: string; at: number } | null>(null);
  const range =
    cursor?.scope === scope && cursor.text === value ? detectMention(value, cursor.at) : null;
  const query = range?.query;
  const options = React.useMemo(
    () =>
      query !== undefined && skills
        ? filterMentionSkills(
            skills.filter((skill) => skill.enabled),
            query,
          )
        : [],
    [skills, query],
  );
  const index = Math.min(selected, options.length - 1);

  React.useEffect(() => {
    if (index >= 0)
      document.getElementById(list + "-" + index)?.scrollIntoView({ block: "nearest" });
  }, [index, list]);

  function track(input: HTMLTextAreaElement) {
    if (
      !skills?.length ||
      composing.current ||
      input.selectionStart !== input.selectionEnd ||
      !detectMention(input.value, input.selectionStart)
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

  function pick(skill: HubSkill) {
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
    const insert = "@" + skill.name + " ";
    const text = value.slice(0, range.start) + insert + value.slice(cursor.at);
    pendingCaret.current = { scope, text, at: range.start + insert.length };
    setCursor(undefined);
    onPickSkill(text);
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
        aria-autocomplete={skills ? "list" : undefined}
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
          if (index >= 0 && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              setSelected(
                (index + (event.key === "ArrowDown" ? 1 : options.length - 1)) % options.length,
              );
              return;
            }
            if (event.key === "Enter" || event.key === "Tab") {
              event.preventDefault();
              pick(options[index]!);
              return;
            }
            if (event.key === "Escape") {
              event.preventDefault();
              setCursor(undefined);
              return;
            }
          }
          onKeyDown?.(event);
        }}
      />
      {options.length > 0 && (
        <div id={list} role="listbox" aria-label="提及技能" className="composer-mentions">
          {options.map((skill, i) => (
            <button
              key={skill.name}
              type="button"
              role="option"
              aria-selected={i === index}
              id={list + "-" + i}
              tabIndex={-1}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pick(skill)}
            >
              <strong>@{skill.name}</strong>
              {skill.description && <span>{skill.description}</span>}
            </button>
          ))}
        </div>
      )}
    </>
  );
}
