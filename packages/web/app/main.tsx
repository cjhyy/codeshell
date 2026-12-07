import { LinkCallbackPage } from "./LinkCallback.js";
import { readBrowserLinkCallback } from "./remote-link-authorization.js";
import React from "react";
import { createRoot } from "react-dom/client";
import { WebsiteEntry } from "./WebsiteShell.js";
import { takeSetupToken } from "./auth.js";
import { registerServiceWorker } from "./register-service-worker.js";
import { initWebsiteLanguage } from "./website-language.js";
import { initThemePreference } from "./theme.js";
import "./app.css";

// Apply the stored light/dark choice before the first render to avoid a flash.
initThemePreference();
initWebsiteLanguage();

const linkCallback = readBrowserLinkCallback();
const setupToken = takeSetupToken(window.location, window.history);

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    {linkCallback ? (
      <LinkCallbackPage callback={linkCallback} />
    ) : (
      <WebsiteEntry setupToken={setupToken} />
    )}
  </React.StrictMode>,
);

registerServiceWorker(import.meta.env.BASE_URL);
