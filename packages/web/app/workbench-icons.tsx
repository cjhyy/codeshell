import React from "react";

export type WorkbenchIconName =
  | "calendar"
  | "note"
  | "compare"
  | "code"
  | "time"
  | "layers"
  | "grid"
  | "detail"
  | "sort"
  | "arrow"
  | "home"
  | "cloud"
  | "phone"
  | "shield"
  | "switch"
  | "computer"
  | "camera"
  | "panels"
  | "links"
  | "brand"
  | "sidebar"
  | "plus"
  | "chat"
  | "history"
  | "skills"
  | "search"
  | "settings"
  | "documents"
  | "folder"
  | "terminal"
  | "chevron"
  | "attachment"
  | "send"
  | "queue"
  | "stop";

export function WorkbenchIcon({ name }: { name: WorkbenchIconName }) {
  const paths: Record<WorkbenchIconName, React.ReactNode> = {
    calendar: (
      <>
        <rect x="3" y="5" width="18" height="16" rx="3" />
        <path d="M7 3v4m10-4v4M3 10h18m-13 5 2.5 2.5L16 13" />
      </>
    ),
    note: (
      <path d="M13 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7M8 12v4h4L22 6l-4-4zM16 4l4 4" />
    ),
    compare: (
      <path d="M12 3v17m-4 0h8M3 6h18M6 6l-4 9a5 5 0 0 0 8 0L6 6Zm12 0-4 9a5 5 0 0 0 8 0l-4-9Z" />
    ),
    code: <path d="m7 7-5 5 5 5m10-10 5 5-5 5M14 4l-4 16" />,
    grid: (
      <>
        <rect x="3" y="3" width="7" height="7" rx="1.5" />
        <rect x="14" y="3" width="7" height="7" rx="1.5" />
        <rect x="3" y="14" width="7" height="7" rx="1.5" />
        <rect x="14" y="14" width="7" height="7" rx="1.5" />
      </>
    ),
    time: (
      <>
        <circle cx="12" cy="12" r="9" />
        <path d="M12 7v5l3 2" />
      </>
    ),
    layers: <path d="m12 3 10 5-10 5L2 8zM2 12l10 5 10-5M2 16l10 5 10-5" />,
    detail: (
      <path d="M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Zm11 0v16" />
    ),
    sort: <path d="M7 20V4L3 8m14-4v16l4-4" />,
    arrow: <path d="M4 12h15m-6-6 6 6-6 6" />,
    home: <path d="m3 10 9-7 9 7v10a1 1 0 0 1-1 1h-5v-8H9v8H4a1 1 0 0 1-1-1Z" />,
    cloud: <path d="M6 19a4.5 4.5 0 0 1-.5-9A7 7 0 0 1 19 9.5 4.9 4.9 0 0 1 17.5 19Z" />,
    phone: (
      <>
        <rect x="6" y="2" width="12" height="20" rx="3" />
        <path d="M11 18h2" />
      </>
    ),
    shield: <path d="m12 2 8 3v6c0 5-4 9-8 11-4-2-8-6-8-11V5Z M9 12l2 2 4-4" />,
    switch: <path d="M3 8h17l-4-4M21 16H4l4 4" />,
    search: (
      <>
        <circle cx="10.5" cy="10.5" r="6.5" />
        <path d="m16 16 4.5 4.5" />
      </>
    ),
    computer: (
      <>
        <rect x="3" y="4" width="18" height="13" rx="2" />
        <path d="M12 17v3M8 20h8" />
      </>
    ),
    terminal: (
      <>
        <rect x="3" y="4" width="18" height="16" rx="2" />
        <path d="m7 9 3 3-3 3M13 15h4" />
      </>
    ),
    panels: (
      <>
        <rect x="3" y="3" width="18" height="18" rx="2" />
        <path d="M15 3v18M15 10h6" />
      </>
    ),
    camera: (
      <>
        <path d="M3 7h4l2-3h6l2 3h4v13H3Z" />
        <circle cx="12" cy="13" r="4" />
      </>
    ),
    links: (
      <>
        <path d="M10 13a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-2 2" />
        <path d="M14 11a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l2-2" />
      </>
    ),
    brand: (
      <>
        <path d="m5 7 5 5-5 5M13 17h6" />
      </>
    ),
    sidebar: (
      <>
        <rect x="3" y="4" width="18" height="16" rx="2" />
        <path d="M9 4v16" />
      </>
    ),
    plus: <path d="M12 5v14M5 12h14" />,
    chat: (
      <path d="M21 11.5a8.4 8.4 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.4 8.4 0 0 1-3.8-.9L3 21l1.9-5.7a8.4 8.4 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.4 8.4 0 0 1 3.8-.9h.5a8.5 8.5 0 0 1 8 8v.5Z" />
    ),
    history: (
      <>
        <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
        <path d="M3 3v5h5M12 7v5l3 2" />
      </>
    ),
    documents: (
      <>
        <path d="M9 3h6l5 5v10H9a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2ZM15 3v5h5M10.5 12H16M10.5 15H14" />
        <path d="M4 7v12a2 2 0 0 0 2 2h10" />
      </>
    ),
    skills: (
      <>
        <path d="M10 4.5c.8 5.6 2.4 7.2 8 8-5.6.8-7.2 2.4-8 8-.8-5.6-2.4-7.2-8-8 5.6-.8 7.2-2.4 8-8Z" />
        <path d="M18 2v6m-3-3h6m-2 11v4m-2-2h4" />
      </>
    ),
    settings: (
      <>
        <path d="m9 3-.7 3-2.6 1-2.6 2 1.4 3-1.4 3 2.6 2 2.6 1 .7 3h6l.7-3 2.6-1 2.6-2-1.4-3 1.4-3-2.6-2-2.6-1L15 3H9Z" />
        <circle cx="12" cy="12" r="3" />
      </>
    ),
    folder: (
      <path d="M3 7V5a1 1 0 0 1 1-1h5l2 3h9a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V7Z" />
    ),
    chevron: <path d="m9 5 7 7-7 7" />,
    attachment: (
      <path d="m21 11-8 8a6 6 0 0 1-8.5-8.5l9-9A4 4 0 0 1 19 7l-9 9a2 2 0 0 1-2.8-2.8l8-8" />
    ),
    send: <path d="M12 19V5m-6 6 6-6 6 6" />,
    queue: <path d="M4 6h12M4 11h12M4 16h7M17 14v6M14 17h6" />,
    stop: <rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" stroke="none" />,
  };
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {paths[name]}
    </svg>
  );
}
