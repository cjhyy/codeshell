import React from "react";
import { useT } from "../i18n";

/** Wide desktop artwork follows the selected theme, including installed accent packs. */
function Lake() {
  const id = React.useId();
  return (
    <svg
      aria-hidden="true"
      className="cs-lake"
      viewBox="0 0 460 168"
      preserveAspectRatio="xMaxYMid slice"
    >
      <defs>
        <linearGradient id={id} x2="0" y2="1">
          <stop stopColor="currentColor" stopOpacity=".43" />
          <stop offset=".52" stopColor="#ffcfba" stopOpacity=".54" />
          <stop offset=".72" stopColor="currentColor" stopOpacity=".32" />
          <stop offset="1" stopColor="currentColor" stopOpacity=".58" />
        </linearGradient>
        <path id={id + "fir"} d="M0 0l-4 10 2-1-5 8 4-1-6 10 8-2v4h2v-4l8 2-6-10 4 1-5-8 2 1Z" />
      </defs>
      <path fill={"url(#" + id + ")"} d="M0 0h460v168H0z" />
      <circle cx="310" cy="69" r="27" fill="#fff9e5" />
      <path
        fill="white"
        opacity=".38"
        d="M156 43l30-3q8-8 21-6 17-13 32 0l22 2 12 4ZM335 53l18-2q13-9 26-5 10-12 28 0l34 5Z"
      />
      <path
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        d="M196 66q6-2 10 3 1-7 9-8m9-12q4-1 7 3 2-6 7-6m2 20q4-1 7 3 2-6 7-6"
      />
      <g fill="currentColor">
        <path
          opacity=".3"
          d="M0 57l86 19 36-11 49 14 18-4 50 11 27-7 44 12 45-14 22 5 83-37v65H0Z"
        />
        <path
          opacity=".46"
          d="M0 79l74-11 77 16 21-2 36 13 26-5 52 12 57-13 22 1 41-17 20 2 34-14v51H0Z"
        />
        <path
          opacity=".72"
          d="M0 92l94-6 63 11 8-3 89 16 27 5H0ZM460 78l-33 7-47 19-38 5-13 3h131Z"
        />
        <path opacity=".85" d="M0 96l79 5 118 20 30 4H0ZM460 98l-55 14-30 12-26 4h111Z" />
      </g>
      <path
        stroke="#fff8e6"
        opacity=".76"
        strokeWidth="1.6"
        d="M298 115h27m-37 4h29m-18 6h33m-41 4h15m-6 6h22m-64-14h22m-34 13h18m-54-4h19m101-13h25m-12 21h21"
      />
      <g fill="var(--cs-bank)">
        <path d="M0 116q100 7 190 43l46 9H0ZM460 113q-48 30-146 55h146Z" />
        {Array.from({ length: 42 }, (_, i) => {
          const x = 348 + ((i * 41) % 116);
          const rise = (x - 348) / 116;
          const height = 6 + rise * ((i * 13) % 41);
          return (
            <use
              key={i}
              href={"#" + id + "fir"}
              transform={`translate(${x} ${168 - 43 * rise * rise - height}) scale(${height / 24})`}
            />
          );
        })}
      </g>
    </svg>
  );
}

export function WorkspaceWelcome({ projectName, pet }: { projectName?: string; pet: string }) {
  const { t } = useT();
  return (
    <div className="cs-chat-welcome w-full min-w-0 max-w-2xl px-3">
      <div className="cs-welcome-banner">
        <Lake />
        <div className="cs-welcome-copy">
          <img
            src={pet}
            alt="CodeShell"
            draggable={false}
            className="mb-2 size-10 select-none rounded-xl object-contain"
          />
          <h1 className="text-balance break-words text-2xl font-semibold tracking-tight text-foreground">
            {projectName
              ? t("misc.app.welcomeTitleRepo", { name: projectName })
              : t("misc.app.welcomeTitleNoRepo")}
          </h1>
          <p className="mt-1 text-sm leading-6 text-foreground/70">
            {t(projectName ? "misc.app.welcomeHintRepo" : "misc.app.welcomeHintNoRepo")}
          </p>
        </div>
      </div>
    </div>
  );
}
