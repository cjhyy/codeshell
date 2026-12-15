import { messageFileLinks } from "@cjhyy/code-shell-core/session-v2";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfm } from "micromark-extension-gfm";
import { gfmFromMarkdown } from "mdast-util-gfm";
import type { Root, RootContent } from "mdast";

export function parsePhoneMarkdown(text: string, allowFiles = false) {
  const files = new Set<string>();
  if (allowFiles) {
    let offset = 0;
    const parts: string[] = [];
    for (const { index, target, length, label } of messageFileLinks(text)) {
      files.add(target);
      // CommonMark needs angle brackets around destinations containing spaces.
      parts.push(text.slice(offset, index), "[" + label + "](<" + target + ">)");
      offset = index + length;
    }
    text = parts.join("") + text.slice(offset);
  }
  const root = fromMarkdown(text, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
  const definitions = new Map<string, string>();
  const visit = (nodes: (RootContent | Root)[]) => {
    for (const node of nodes) {
      if (node.type === "definition") {
        if (!definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
      } else if ("children" in node) {
        visit(node.children as RootContent[]);
      }
    }
  };
  visit(root.children);
  return { root, definitions, files };
}

/** Remote Markdown may suggest a link. Only an explicit tap opens an ordinary web URL. */
export function phoneMarkdownLink(value: string | undefined): string | undefined {
  if (!value || !/^https?:\/\//i.test(value) || /[\\\u0000-\u0020\u007f]/u.test(value)) return;
  try {
    const url = new URL(value);
    if (!url.username && !url.password && (url.protocol === "https:" || url.protocol === "http:"))
      return url.href;
  } catch {
    return;
  }
}
