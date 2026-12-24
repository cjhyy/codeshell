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

- For the user's browser or sign-in, start with `list_windows`. Use `get_window_state` with the observed `pid`, `window_id` and `browser_tab_search` (title fragment, or empty to list). Reuse the selected match. For an inactive one, follow selection_hint: click its element_token in the background, then verify. A partial read may miss tabs. Open any new tab in the same regular window. If the new tab is an extension's page, writing to the address bar is refused: use ⌘L, type, then Return. Separate profile only on request.
- Without a browser preference, use CodeShell's built-in `browser_navigate`, `browser_observe` and `browser_act` for reading or testing.
- A covered Chrome page can go stale. If its web area is missing, scroll one line down and back at the page centre and read again. Still missing: ask the user to show it.
- Use background `set_value` for replacement. For visible typing or live search, send one background `type_text` with the observed field token, full string and positive `delay_ms`. Verify the page response. Click observed tokens; for links, the link element. Use screenshot coordinates for canvas, video or custom controls.
- For uploads, compare windows before and after opening the chooser. Check the filename and verify the attachment. List view (⌘2) shows file rows but may bring the sheet forward. Leave the chooser to the user if selection is unclear or would interrupt them.
- Submit, send or purchase only when requested.
