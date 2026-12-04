import React from "react";
import { createRoot } from "react-dom/client";
import { WebviewHost } from "../src/renderer/browser/WebviewHost.js";

const params = new URLSearchParams(location.search);
createRoot(document.getElementById("panel")!).render(
  <WebviewHost
    initialUrl={params.get("url")!}
    partition={params.get("partition")!}
    bucket="pointer-fixture"
  />,
);
