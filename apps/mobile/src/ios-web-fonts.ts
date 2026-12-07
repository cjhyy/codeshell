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
  const badSans = missing("-apple-system") || missing("system-ui") || missing("ui-sans-serif");
  const badMono = missing("ui-monospace");
  if ((!badSans && !badMono) || missing('"PingFang SC", sans-serif')) return;

  function fallback(family) {
    return family.replace(/(^|,\s*)(-apple-system|BlinkMacSystemFont|system-ui|ui-sans-serif|ui-monospace)(?=\s*(?:,|$))/gi,
      (original, prefix, name) => name.toLowerCase() === "ui-monospace"
        ? (badMono ? prefix + 'Menlo, "PingFang SC"' : original)
        : (badSans ? prefix + '"Helvetica Neue", "PingFang SC"' : original));
  }
  function install() {
    // A sandboxed panel can use its linked stylesheets while cssRules is opaque.
    // Read the actual cascade and only override elements with a broken family.
    const repaired = new WeakMap();
    function repair(element) {
      const style = element.style;
      if (!style) return;
      const prior = repaired.get(element);
      if (prior && style.fontFamily === prior.applied) {
        if (prior.original) style.setProperty("font-family", prior.original, prior.priority);
        else style.removeProperty("font-family");
      }
      repaired.delete(element);
      const family = getComputedStyle(element).fontFamily;
      const next = fallback(family);
      if (next === family) return;
      const original = style.fontFamily;
      const priority = style.getPropertyPriority("font-family");
      style.setProperty("font-family", next, "important");
      repaired.set(element, { original, priority, applied: style.fontFamily });
    }
    const pending = new Set();
    let scheduled = false;
    function flush() {
      scheduled = false;
      observer.disconnect();
      try {
        for (const root of pending) {
          if (!root.isConnected) continue;
          let parent = root.parentElement;
          while (parent && !pending.has(parent)) parent = parent.parentElement;
          if (parent) continue;
          repair(root);
          root.querySelectorAll("*").forEach(repair);
        }
      } finally {
        pending.clear();
        observer.observe(document.documentElement, {
          subtree: true, childList: true, attributes: true, attributeFilter: ["class", "style"],
          characterData: true
        });
      }
    }
    function queue(root) {
      if (!root) return;
      pending.add(root);
      if (scheduled) return;
      scheduled = true;
      requestAnimationFrame(flush);
    }
    const observer = new MutationObserver(records => {
      for (const record of records) {
        if (document.head && document.head.contains(record.target)) {
          queue(document.documentElement);
        } else if (record.type === "attributes") {
          queue(record.target);
        } else {
          for (const node of record.addedNodes) {
            if (node.nodeType === 1) queue(node);
          }
        }
      }
    });
    document.addEventListener("load", event => {
      if (event.target && event.target.nodeName === "LINK") queue(document.documentElement);
    }, true);
    window.addEventListener("resize", () => queue(document.documentElement));
    pending.add(document.documentElement);
    flush();
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", install, {once:true});
  else install();
})();
true;`;
