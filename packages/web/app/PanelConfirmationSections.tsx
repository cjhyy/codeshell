import React from "react";
import type { UILanguage } from "../src/lib/uiLanguage.js";
import { workbenchText } from "./workbench-i18n.js";

/** One section of a host confirmation; the host already chose the language. */
export interface PanelConfirmationSection {
  label: string;
  text: string;
  /** Present when the host itself could only send the beginning. */
  truncated?: string;
  /** The AI's own words, not something the host knows. */
  ai?: boolean;
}

const FOLDED_CHARS = 600;
const FOLDED_LINES = 12;

const optional = (value: unknown, type: "string" | "boolean") =>
  value === undefined || typeof value === type;
export function validConfirmationSections(value: unknown): value is PanelConfirmationSection[] {
  return (
    Array.isArray(value) &&
    value.length <= 16 &&
    value.every(
      (section) =>
        !!section &&
        typeof section === "object" &&
        typeof section.label === "string" &&
        typeof section.text === "string" &&
        section.text.length <= 30_000 &&
        optional(section.truncated, "string") &&
        optional(section.ai, "boolean"),
    )
  );
}

/** Long text starts folded, and always says that something is missing. */
function Section({
  section,
  language,
}: {
  section: PanelConfirmationSection;
  language: UILanguage;
}) {
  const [open, setOpen] = React.useState(false);
  const start = section.text.split("\n").slice(0, FOLDED_LINES).join("\n").slice(0, FOLDED_CHARS);
  const hidden = section.text.length - start.length;
  return (
    <div className={`panel-host-confirm-section${section.ai ? " panel-host-confirm-ai" : ""}`}>
      <h3>{section.label}</h3>
      <pre className={open ? "is-open" : undefined}>{open ? section.text : start}</pre>
      {hidden > 0 && (
        <p>
          {!open && <span>{workbenchText(language, "panelConfirmFolded", { hidden })}</span>}
          <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
            {workbenchText(language, open ? "collapse" : "panelConfirmShowAll")}
          </button>
        </p>
      )}
      {section.truncated && <p>{section.truncated}</p>}
    </div>
  );
}

export function PanelConfirmationSections({
  sections,
  language,
}: {
  sections: PanelConfirmationSection[];
  language: UILanguage;
}) {
  return sections.map((section, index) => (
    <Section key={index} section={section} language={language} />
  ));
}
