---
id: chrome
bundleIds:
  [
    com.google.Chrome,
    com.google.Chrome.beta,
    com.google.Chrome.canary,
    com.google.chrome.for.testing,
    org.chromium.Chromium,
    com.microsoft.edgemac,
  ]
names: [Google Chrome, Chrome, Google Chrome for Testing, Chromium, Microsoft Edge]
stage:
  perch: title-bar
  keepClear: [text]
---

## Chromium browsers (Chrome, Edge)

- For the user's Chrome, list_windows first. Read get_window_state with pid, window_id and browser_tab_search (title fragment or empty). Reuse the matching tab. Follow selection_hint for inactive tabs and verify. Partial results can miss tabs. Keep new tabs in that window. Use separate profiles only on request.
- For URL navigation, including extension new tabs, use ⌘L, type, then Return in the verified background window. Check address bar focus before typing. Follow recovery_hint on refusal. Never guess among duplicate titles.
- By default use CodeShell's `browser_navigate`, `browser_observe` and `browser_act` for reading or testing.
- A covered Chrome page can go stale. If its web area is missing, take a screenshot, scroll one line down and back at the page centre and read again. If still missing, ask the user to show it.
- Use background `set_value` for replacement. For visible typing or live search, use one `type_text` with the field token, full string and positive `delay_ms`. Verify the page response. Click observed tokens; for links, the link element. Use screenshot coordinates for canvas, video or custom controls.
- Uploads: Read the new sheet, check the filename and verify the attachment. List view (⌘2) may raise the sheet. Defer to the user if unclear or disruptive.
- Submit, send or purchase only when requested.
