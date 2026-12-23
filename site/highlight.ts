export type HighlightLang = "ts" | "java" | "json" | "sh";

const TOKEN_PATTERNS: Record<HighlightLang, RegExp> = {
  json: /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d+)?/g,
  ts: /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\b(import|export|from|const|let|var|await|async|return|new|function|if|else|type|interface|true|false|null|undefined)\b|-?\d+(?:\.\d+)?/g,
  java: /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\])*")|(@[A-Za-z_]\w*)|\b(public|private|final|class|return|new|boolean|void|static|true|false|null|import|package)\b|-?\d+(?:\.\d+)?/g,
  sh: /(#[^\n]*)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|\b(docker|run|curl|cd|npx|node|export|git)\b/g,
};

function appendSpan(target: HTMLElement, text: string, cls: string): void {
  const span = document.createElement("span");
  span.className = cls;
  span.textContent = text;
  target.append(span);
}

/**
 * Renders syntax-highlighted code into a <pre> element using safe DOM nodes.
 */
export function renderHighlightedCode(
  target: HTMLElement,
  code: string,
  lang: HighlightLang
): void {
  target.textContent = "";
  const pattern = new RegExp(TOKEN_PATTERNS[lang].source, "g");
  let lastIndex = 0;

  for (const match of code.matchAll(pattern)) {
    const start = match.index ?? 0;
    if (start > lastIndex) {
      target.append(document.createTextNode(code.slice(lastIndex, start)));
    }
    const raw = match[0];

    if (lang === "json") {
      if (match[1] !== undefined && match[2] !== undefined) {
        appendSpan(target, match[1], "tok-key");
        target.append(document.createTextNode(match[2]));
      } else if (match[1] !== undefined) {
        appendSpan(target, match[1], "tok-str");
      } else if (match[3] !== undefined) {
        appendSpan(target, match[3], "tok-bool");
      } else {
        appendSpan(target, raw, "tok-num");
      }
    } else if (lang === "ts") {
      if (match[1] !== undefined) {
        appendSpan(target, raw, "tok-com");
      } else if (match[2] !== undefined) {
        appendSpan(target, raw, "tok-str");
      } else if (match[3] !== undefined) {
        const isBool = raw === "true" || raw === "false" || raw === "null" || raw === "undefined";
        appendSpan(target, raw, isBool ? "tok-bool" : "tok-kw");
      } else {
        appendSpan(target, raw, "tok-num");
      }
    } else if (lang === "java") {
      if (match[1] !== undefined) {
        appendSpan(target, raw, "tok-com");
      } else if (match[2] !== undefined) {
        appendSpan(target, raw, "tok-str");
      } else if (match[3] !== undefined || match[4] !== undefined) {
        const isBool = raw === "true" || raw === "false" || raw === "null";
        appendSpan(target, raw, isBool ? "tok-bool" : "tok-kw");
      } else {
        appendSpan(target, raw, "tok-num");
      }
    } else {
      if (match[1] !== undefined) {
        appendSpan(target, raw, "tok-com");
      } else if (match[2] !== undefined) {
        appendSpan(target, raw, "tok-str");
      } else {
        appendSpan(target, raw, "tok-kw");
      }
    }

    lastIndex = start + raw.length;
  }

  if (lastIndex < code.length) {
    target.append(document.createTextNode(code.slice(lastIndex)));
  }
}
