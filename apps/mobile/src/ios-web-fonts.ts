// Some iOS WebKit versions render different Han characters as the same missing
// glyph with system-ui and ui-monospace, even when PingFang is installed.
// This runs inside each WebView document, including sandboxed panel frames.
// Keep it self-contained: it has no app bridge or access to native state.
export const iosWebFonts = String.raw`
(() => {
  const ctx = document.createElement("canvas").getContext("2d");
  if (!ctx) return;
  function glyph(font, char) {
    ctx.clearRect(0, 0, 64, 48);
    ctx.font = "24px " + font;
    ctx.fillText(char, 1, 32);
    return ctx.getImageData(0, 0, 64, 48).data;
  }
  function missing(font) {
    const a = glyph(font, "电"), b = glyph(font, "云");
    return a.every((n, i) => n === b[i]);
  }
  const badSans = missing("-apple-system") || missing("system-ui");
  const badMono = missing("ui-monospace");
  if ((!badSans && !badMono) || missing('"PingFang SC", sans-serif')) return;

  function fallback(family) {
    return family.replace(/(^|,\s*)(-apple-system|BlinkMacSystemFont|system-ui|ui-monospace)(?=\s*(?:,|$))/gi,
      (original, prefix, name) => name.toLowerCase() === "ui-monospace"
        ? (badMono ? prefix + 'Menlo, "PingFang SC"' : original)
        : (badSans ? prefix + '"Helvetica Neue", "PingFang SC"' : original));
  }
  function fix(style, family) {
    const next = fallback(family);
    if (next !== family)
      style.setProperty("font-family", next, style.getPropertyPriority("font-family"));
  }
  function rules(list) {
    for (const rule of list) {
      if (rule.style && rule.style.fontFamily) fix(rule.style, rule.style.fontFamily);
      if (rule.cssRules) rules(rule.cssRules);
    }
  }
  function sheet(owner) {
    // Third-party stylesheets may be opaque to the document.
    try { if (owner && owner.sheet) rules(owner.sheet.cssRules); } catch {}
  }
  function install() {
    document.querySelectorAll('style,link[rel~="stylesheet"]').forEach(sheet);
    if (document.body) fix(document.body.style, getComputedStyle(document.body).fontFamily);
    if (!document.head) return;
    new MutationObserver(records => {
      for (const record of records) {
        if (record.target.nodeName === "STYLE") sheet(record.target);
        for (const node of record.addedNodes) if (node.nodeName === "STYLE") sheet(node);
      }
    }).observe(document.head, {childList:true, subtree:true, characterData:true});
  }
  document.addEventListener("load", event => {
    if (event.target && event.target.nodeName === "LINK") sheet(event.target);
  }, true);
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", install, {once:true});
  else install();
})();
true;`;
