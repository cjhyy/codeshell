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

- If the window has no web area, take a screenshot and scroll down one line and back up at the page centre (`x`, `y`, `by: "line"`, `amount: 1`). Read the window again. Chrome suspends fully covered pages and their screenshots go stale. If the web area is still missing, ask the user to bring it into view.
- Use background `set_value` to replace a field. For visible typing or a search that updates on each key, use one background `type_text` call with the field’s observed `element_token`, the whole string and a positive `delay_ms`. Read the value and the page response before continuing. A control may accept the entire string in one accessibility operation. Click controls by their `element_token`. Reserve screenshot coordinates for canvas, video and custom-drawn content.
- For uploads, compare the browser process’s windows before and after opening the chooser. Read the new sheet and check the requested filename. On macOS, list view (⌘2) exposes selectable file rows. Changing views can bring the sheet forward. If that would interrupt the user or the selection is unclear, leave the chooser open for them. Verify the attachment on the page.
- Only submit a form, send a message or make a purchase when the user asks for that step.
- Use the user’s browser when requested or when their sign-in is needed. For reading or testing a page without a browser preference, use CodeShell’s built-in `browser_navigate`, `browser_observe` and `browser_act`.
