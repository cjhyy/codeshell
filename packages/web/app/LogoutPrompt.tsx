import React from "react";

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
        {connected ? `已连接到${hostLabel}。` : `与${hostLabel}的连接已断开。`}
        退出后，这台设备需要在电脑上重新扫码配对才能再次使用。
      </p>
      <div className="library-actions">
        <button className="library-button primary" onClick={onStay} autoFocus>
          取消
        </button>
        <button className="library-button danger" onClick={onLogout}>
          退出此设备
        </button>
      </div>
    </dialog>
  );
}
