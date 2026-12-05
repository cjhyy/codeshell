import assert from "node:assert/strict";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { BrowserWindow, type WebContents } from "electron";
import type { BrowserBridge, BrowserResult, BrowserSnapshot } from "@cjhyy/code-shell-core";
import {
  handleBrowserAction,
  releaseGuest,
  type AutomationDeps,
  type BrowserActionRequest,
} from "../src/main/browser-driver/automation-host.js";

/** The fixture page and both partitions belong to the smoke's disposable profile. */
export async function checkPageDialogs(
  url: string,
  background: WebContents,
  bridge: BrowserBridge,
) {
  const win = new BrowserWindow({
    show: false,
    webPreferences: { webviewTag: true, contextIsolation: true, sandbox: true },
  });
  const attached = once(win.webContents, "did-attach-webview");
  const results: Array<{ target: string; type: string; outcome: string }> = [];
  let guest: WebContents | undefined;
  try {
    await win.loadURL(new URL("/dialog-panel", url).href);
    [, guest] = (await attached) as [unknown, WebContents];
    if (!guest.getURL() || guest.isLoadingMainFrame()) await once(guest, "did-finish-load");
    for (const [target, contents] of [
      ["background", background],
      ["panel", guest],
    ] as const) {
      const deps: AutomationDeps = {
        activeGuest: () => (target === "panel" ? contents : null),
        backgroundBridge: bridge,
        policy: () => ({ allowedDomains: [] }),
      };
      const act = async <T>(request: BrowserActionRequest): Promise<T> =>
        JSON.parse(await handleBrowserAction(request, deps));
      // A dialog opened inside a click must release both Host and driver queues.
      await contents.executeJavaScript(
        "window.__submissions=0; document.querySelector('button').onclick=()=>{window.__submissions++;window.confirm('Fixture confirmation')};true",
      );
      const original = await act<BrowserSnapshot>({ action: "snapshot" });
      const submitting = original.elements.find(
        (item) => item.name === "Background browser ready",
      )!;
      const submitted = await act<BrowserResult>({ action: "click", ref: submitting.ref });
      // The click may already have been submitted when the dialog interrupted its acknowledgment.
      assert.ok(submitted.ok || submitted.detail);
      const modal = (await act<BrowserSnapshot>({ action: "snapshot" })).dialog;
      assert.equal(modal?.type, "confirm");
      assert.equal(
        (await act<BrowserResult>({ action: "respondToDialog", ref: modal!.ref, accept: false }))
          .ok,
        true,
      );
      assert.equal(
        await contents.executeJavaScript(
          "document.querySelector('button').onclick=null;window.__submissions",
        ),
        1,
      );

      for (const type of ["alert", "confirm", "prompt", "beforeunload"] as const) {
        const first = await act<BrowserSnapshot>({ action: "snapshot" });
        const button = first.elements.find((item) => item.name === "Background browser ready")!;
        const clicked = await act<BrowserResult>({ action: "click", ref: button.ref });
        assert.equal(clicked.ok, true, clicked.detail);
        const trigger =
          type === "beforeunload"
            ? "window.onbeforeunload=e=>{e.preventDefault();e.returnValue=true};setTimeout(()=>location.assign('/?after=dialog'),30)"
            : "setTimeout(()=>{try{window.__dialogResult=window[" +
              JSON.stringify(type) +
              "]('Local fixture')}catch{window.__dialogResult='unsupported'}},30)";
        await contents.executeJavaScript(trigger + ";true");
        await delay(100);
        const snapshot = await act<BrowserSnapshot>({ action: "snapshot" });
        const observed = snapshot.dialog;
        if (observed) {
          assert.equal(observed.type, type);
          assert.equal(observed.origin, new URL(url).origin);
          const accept = type === "alert" || type === "prompt";
          const reply = await act<BrowserResult>({
            action: "respondToDialog",
            ref: observed.ref,
            accept,
            ...(type === "prompt" ? { text: "fixture answer" } : {}),
          });
          assert.equal(reply.ok, true, reply.detail);
          assert.equal(
            (await act<BrowserResult>({ action: "respondToDialog", ref: observed.ref, accept })).ok,
            false,
          );
          if (type === "confirm")
            assert.equal(await contents.executeJavaScript("window.__dialogResult"), false);
          if (type === "prompt")
            assert.equal(
              await contents.executeJavaScript("window.__dialogResult"),
              "fixture answer",
            );
        } else if (type === "alert" || type === "confirm")
          throw Error("Expected an observable " + type);
        const after = await act<BrowserSnapshot>({ action: "snapshot" });
        const fresh = after.elements.find((item) => item.name === "Background browser ready");
        assert.ok(fresh, "page can be read after " + type);
        assert.equal((await act<BrowserResult>({ action: "click", ref: fresh.ref })).ok, true);
        if (type === "beforeunload") await contents.executeJavaScript("window.onbeforeunload=null");
        results.push({ target, type, outcome: observed ? "answered" : "closed by runtime" });
      }
    }
    return results;
  } finally {
    if (guest && !guest.isDestroyed()) releaseGuest(guest.id);
    win.destroy();
  }
}
