/* global window, document */
import assert from "node:assert/strict";

// Desktop Host readiness precedes the document's session handshake. Wait
// for issuance, never retry the run itself or supply a replacement id.
export async function createWorkbenchDraft(page, projectId = null) {
  const draft = await page.waitForFunction((project) => {
    try {
      return window.codeshell.sessionV3.createDraftId(project);
    } catch {
      return false;
    }
  }, projectId);
  return draft.jsonValue();
}

// A standalone reader (frozen v2 conformance, or the Chromium relay) needs
// its own document. Keep the production sandbox preload, frame and Host
// checks. Do not boot a second reader alongside the workbench on its port.
export async function loadReaderDocument(page) {
  const entry = await page.evaluate(() => document.querySelector('script[type="module"]').src);
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("Network.enable");
    await cdp.send("Network.setBlockedURLs", { urls: [entry] });
    await page.reload();
    assert.equal(await page.locator("#root > *").count(), 0);
    await page.waitForFunction(() => !!window.codeshell?.sessionV3);
    // This document has no React catalog projection or buffered writes.
    // Main still flushes every live document on quit.
    await page.evaluate(() => {
      window.codeshell.sessionCatalog.onFlushRequested(async () => {});
    });
  } finally {
    await cdp.detach();
  }
}
