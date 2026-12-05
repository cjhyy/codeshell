import React from "react";
import { createLowlight } from "lowlight";
import bash from "highlight.js/lib/languages/bash";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import go from "highlight.js/lib/languages/go";
import json from "highlight.js/lib/languages/json";
import markdown from "highlight.js/lib/languages/markdown";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import sql from "highlight.js/lib/languages/sql";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";

const syntax = createLowlight({
  bash,
  css,
  diff,
  go,
  json,
  markdown,
  python,
  rust,
  sql,
  typescript,
  xml,
  yaml,
});
syntax.registerAlias({ typescript: ["js", "jsx", "javascript", "tsx"], bash: ["shell"] });
type Token = ReturnType<typeof syntax.highlight>["children"][number];

function renderTokens(tokens: Token[]): React.ReactNode[] {
  return tokens.map((token, i) => {
    if (token.type === "text") return token.value;
    if (token.type !== "element" || token.tagName !== "span") return null;
    const classes = token.properties.className;
    return (
      <span key={i} className={Array.isArray(classes) ? classes.join(" ") : undefined}>
        {renderTokens(token.children)}
      </span>
    );
  });
}

export default function HighlightCode({ language, text }: { language: string; text: string }) {
  const tokens = React.useMemo(() => {
    if (!syntax.registered(language)) return text;
    return renderTokens(syntax.highlight(language, text).children);
  }, [language, text]);
  return <code className={`language-${language}`}>{tokens}</code>;
}
