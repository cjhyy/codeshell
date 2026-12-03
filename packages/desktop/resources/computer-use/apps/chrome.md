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

- For the user's browser or sign-in, start with `list_windows`. Use `get_window_state` with the observed `pid`, `window_id` and `browser_tab_search` (title fragment, or empty to list). Reuse the selected match. For an inactive match, follow the inventory’s selection_hint: select its observed tab-menu entry in that window, then verify the page. A partial read may miss tabs. Open any new tab in the same regular window. Use a separate profile only on request.
- Without a browser preference, use CodeShell's built-in `browser_navigate`, `browser_observe` and `browser_act` for reading or testing.
- A covered Chrome page can go stale. If its web area is missing, inspect a screenshot, scroll one line down and back at the page centre and read again. If still missing, ask the user to bring it into view.
- Use background `set_value` for replacement. For visible typing or live search, send one background `type_text` with the observed field token, full string and positive `delay_ms`. Verify the field and page response. Click observed tokens. Use screenshot coordinates for canvas, video or custom controls.
- For uploads, compare windows before and after opening the chooser. Read the sheet, check the filename and verify the attachment. List view (⌘2) exposes file rows but may bring the sheet forward. Leave the chooser for the user if selection is unclear or switching would interrupt them.
- Submit, send or purchase only when requested.
