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

// A standalone reader (v3 conformance, or the Chromium relay) needs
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
  } finally {
    await cdp.detach();
  }
}

export async function startSessionReader(page) {
  await loadReaderDocument(page);
  return page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        window.sessionNotices = [];
        window.codeshell.sessionV3.listen((event) => {
          if (event.type === "notice") window.sessionNotices.push(event.notice);
          if (event.type !== "ready") return;
          window.readSession = async (method, params) => {
            const reply = await event.request(method, params);
            if (!reply.ok)
              throw Object.assign(new Error(String(reply.code)), { delivery: reply.delivery });
            return reply.result;
          };
          window
            .readSession("initialize", {
              sessionVersions: [3],
              inputReceipts: true,
              ordinaryInput: true,
            })
            .then(resolve, reject);
        });
      }),
  );
}
