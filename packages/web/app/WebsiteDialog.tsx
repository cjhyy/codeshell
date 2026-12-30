import React from "react";

/** Keep the workbench mounted. The native modal owns focus and makes its backdrop inert. */
export function WebsiteDialog({
  title,
  onDismiss,
  navigation,
  variant,
  suspended,
  children,
}: {
  title: string;
  onDismiss: () => void;
  navigation?: React.ReactNode;
  variant?: "workspace" | "projects";
  suspended?: boolean;
  children: React.ReactNode;
}) {
  const ref = React.useRef<HTMLDialogElement>(null);
  const titleId = React.useId();
  React.useLayoutEffect(() => {
    if (suspended) return;
    const dialog = ref.current!;
    if (variant === "projects") {
      const trigger = document.querySelector(".cloud-project-trigger")?.getBoundingClientRect();
      if (trigger?.height) dialog.style.setProperty("--project-top", trigger.top + "px");
    }
    dialog.showModal();
    dialog.querySelector<HTMLElement>("h2")?.focus();
    return () => dialog.close();
  }, [variant, suspended]);
  return (
    <dialog
      ref={ref}
      className="workbench-dialog"
      data-picker={variant}
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        onDismiss();
      }}
      onClick={(event) => {
        if (event.target !== event.currentTarget) return;
        const box = event.currentTarget.getBoundingClientRect();
        if (
          event.clientX < box.left ||
          event.clientX > box.right ||
          event.clientY < box.top ||
          event.clientY > box.bottom
        )
          onDismiss();
      }}
    >
      <header className="workbench-dialog-header">
        <h2 id={titleId} tabIndex={-1}>
          {title}
        </h2>
        <button
          type="button"
          className="icon-button"
          aria-label={`关闭${title}`}
          onClick={onDismiss}
        >
          <svg
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <path d="m6 6 12 12M18 6 6 18" />
          </svg>
        </button>
      </header>
      {navigation && <div className="workbench-dialog-nav">{navigation}</div>}
      <div className="workbench-dialog-content">{children}</div>
    </dialog>
  );
}
