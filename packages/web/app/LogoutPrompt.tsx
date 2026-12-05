import React from "react";
import { useWorkbenchLanguage } from "./workbench-i18n.js";

/** The paired-device card looks informational, so signing out must be a deliberate second step. */
export function LogoutPrompt({
  deviceName,
  hostLabel,
  connected,
  onStay,
  onLogout,
}: {
  deviceName: string;
  hostLabel: string;
  connected: boolean;
  onStay: () => void;
  onLogout: () => void;
}) {
  const { translate } = useWorkbenchLanguage();
  const dialog = React.useRef<HTMLDialogElement>(null);
  React.useEffect(() => {
    const modal = dialog.current;
    const opener = document.activeElement;
    if (modal && !modal.open) modal.showModal();
    return () => {
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);
  return (
    <dialog
      className="navigation-prompt"
      ref={dialog}
      aria-labelledby="logout-prompt-title"
      onCancel={(event) => {
        event.preventDefault();
        onStay();
      }}
      onClick={(event) => {
        if (event.target === dialog.current) onStay();
      }}
    >
      <h2 id="logout-prompt-title">{deviceName}</h2>
      <p>
        {translate(connected ? "deviceConnected" : "deviceDisconnected", { host: hostLabel })}
        {translate("devicePairAgain")}
      </p>
      <div className="library-actions">
        <button className="library-button primary" onClick={onStay} autoFocus>
          {translate("cancel")}
        </button>
        <button className="library-button danger" onClick={onLogout}>
          {translate("signOutDevice")}
        </button>
      </div>
    </dialog>
  );
}
