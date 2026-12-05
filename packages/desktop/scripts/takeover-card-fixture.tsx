import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type { BrowserTakeoverReceipt } from "@cjhyy/code-shell-core";
import { BrowserTakeoverCard } from "../src/renderer/tool-cards/BrowserTakeoverCard.js";
import { I18nProvider } from "../src/renderer/i18n/I18nProvider.js";

function Fixture() {
  const [receipt, setReceipt] = useState<BrowserTakeoverReceipt>();
  useEffect(() => {
    const load = (event: Event) =>
      setReceipt((event as CustomEvent<BrowserTakeoverReceipt>).detail);
    window.addEventListener("fixture:card", load);
    document.body.dataset.ready = "true";
    return () => window.removeEventListener("fixture:card", load);
  }, []);
  return (
    receipt && (
      <BrowserTakeoverCard
        key={receipt.id}
        receipt={receipt}
        sessionId={new URLSearchParams(location.search).get("session")}
      />
    )
  );
}
createRoot(document.getElementById("card")!).render(
  <I18nProvider>
    <Fixture />
  </I18nProvider>,
);
