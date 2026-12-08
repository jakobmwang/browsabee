// (This file and netshim.js are inserted inline into an app's page, in a script element. Neither may contain the
// characters that start an HTML comment or a script tag, which would end that element too early or never.)
//
// Finds the parts of JavaScript source that load modules, as a parser finds them: never inside a string, a comment,
// a regular expression or the text of a template literal. Used by the page (run_js code) and, loaded as text before
// netshim.js, by the frames.
//
//   __scan(code) -> {specs, dynamic, meta}
//     specs:   [{start, end, value}]  the string literal of `import … from "x"`, `import "x"`, `export … from "x"`
//     dynamic: [start]                the position of the keyword `import` in a call `import(…)`
//     meta:    [{start, end}]         `import.meta` (as in import.meta.url, import.meta["url"], import.meta.resolve)
//   __rewriteImports(code, call?)     rewrites each `import(` in the code to a call of `__import(` (or of `call`)
//
/* eslint-disable no-var */
/** A string literal's text with its escape sequences decoded (\x2e, \u002e, \u{2e}, \/ …). */
var __unescaped = (raw) => String(raw).replace(/\\(?:x([0-9a-fA-F]{2})|u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|(\r\n|[\s\S]))/g,
  (whole, x, braced, u, other) => (x || braced || u ? String.fromCodePoint(parseInt(x || braced || u, 16))
    : other === "n" ? "\n" : other === "t" ? "\t" : other === "r" ? "\r" : /^[\r\n]/.test(other) ? "" : other));

var __scan = (code) => {
  const unescaped = __unescaped;
  const source = String(code);
  const n = source.length;
  const tokens = []; // significant tokens only: {type: "name" | "punct" | "string" | "other", value, start, end}
  const stack = []; // "{" for a brace, "${" for a template literal's expression
  let i = 0;
  const last = () => tokens[tokens.length - 1];
  const KEYWORDS_BEFORE_EXPRESSION = /^(return|typeof|instanceof|in|of|new|delete|void|throw|case|do|else|yield|await|extends|default)$/;
  const parens = []; // for each open (: whether it is the condition of if, while, for or with
  const regexMayStart = () => {
    const t = last();
    if (!t) return true;
    if (t.type === "name") return KEYWORDS_BEFORE_EXPRESSION.test(t.value);
    if (t.type === "punct") {
      if (t.value === ")") return Boolean(t.condition); // if (x) /re/…: a new statement begins here
      return t.value !== "]" && t.value !== "++" && t.value !== "--";
    }
    return false; // after a string, a number or a template, / is a division
  };
  /** The text of a template literal from i (just after ` or }), up to its end or its next ${. */
  const templateText = () => {
    while (i < n) {
      const c = source[i];
      if (c === "\\") { i += 2; continue; }
      if (c === "`") { i++; return "end"; }
      if (c === "$" && source[i + 1] === "{") { i += 2; stack.push("${"); return "expr"; }
      i++;
    }
    return "end";
  };
  while (i < n) {
    const c = source[i];
    const start = i;
    if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f" || c === "\v" || c === " " || c === "﻿") { i++; continue; }
    if (c === "/" && source[i + 1] === "/") { while (i < n && source[i] !== "\n" && source[i] !== "\r") i++; continue; }
    if (c === "/" && source[i + 1] === "*") { const end = source.indexOf("*/", i + 2); i = end < 0 ? n : end + 2; continue; }
    if (c === "<" && source.startsWith("<" + "!--", i)) { while (i < n && source[i] !== "\n") i++; continue; } // a legacy HTML comment
    if (c === "'" || c === "\"") {
      i++;
      while (i < n && source[i] !== c && source[i] !== "\n") {
        if (source[i] === "\\") i += source[i + 1] === "\r" && source[i + 2] === "\n" ? 3 : 2; // \ before CRLF too
        else i++;
      }
      i++;
      tokens.push({ type: "string", value: unescaped(source.slice(start + 1, i - 1)), start, end: i });
      continue;
    }
    if (c === "`") {
      i++;
      if (templateText() === "end") tokens.push({ type: "other", value: "`", start, end: i });
      else tokens.push({ type: "punct", value: "${", start, end: i });
      continue;
    }
    if (c === "/" && regexMayStart()) {
      i++;
      let inClass = false;
      while (i < n && source[i] !== "\n") {
        const d = source[i];
        if (d === "\\") { i += 2; continue; }
        if (d === "[") inClass = true;
        else if (d === "]") inClass = false;
        else if (d === "/" && !inClass) break;
        i++;
      }
      i++;
      while (i < n && /[\w$]/.test(source[i])) i++; // the regex flags
      tokens.push({ type: "other", value: "regex", start, end: i });
      continue;
    }
    if (/[A-Za-z_$\u0080-￿#]/.test(c)) {
      i++;
      while (i < n && /[\w$\u0080-￿]/.test(source[i])) i++;
      tokens.push({ type: "name", value: source.slice(start, i), start, end: i });
      continue;
    }
    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(source[i + 1] || ""))) {
      i++;
      while (i < n && /[\w.]/.test(source[i])) i++;
      tokens.push({ type: "other", value: "number", start, end: i });
      continue;
    }
    if (c === "{") { stack.push("{"); i++; tokens.push({ type: "punct", value: "{", start, end: i }); continue; }
    if (c === "}") {
      i++;
      if (stack.pop() === "${") { // back to the template's text
        if (templateText() === "end") tokens.push({ type: "other", value: "`", start, end: i });
        else tokens.push({ type: "punct", value: "${", start, end: i });
      } else tokens.push({ type: "punct", value: "}", start, end: i });
      continue;
    }
    if ((c === "+" || c === "-") && source[i + 1] === c) { // ++ and -- (after which / divides)
      i += 2;
      tokens.push({ type: "punct", value: c + c, start, end: i });
      continue;
    }
    if (c === "(") {
      const before = last();
      parens.push(Boolean(before && before.type === "name" && /^(if|while|for|with)$/.test(before.value)
        && !(tokens[tokens.length - 2] && tokens[tokens.length - 2].value === ".")));
    }
    i++;
    const token = { type: "punct", value: c, start, end: i };
    if (c === ")") token.condition = parens.pop() === true;
    tokens.push(token);
  }
  const out = { specs: [], dynamic: [], meta: [] };
  /** The token after the ) that closes the ( at k (or null). */
  const afterCall = (k) => {
    let depth = 0;
    for (let m = k; m < tokens.length; m++) {
      if (tokens[m].type !== "punct") continue;
      if (tokens[m].value === "(") depth++;
      else if (tokens[m].value === ")" && --depth === 0) return tokens[m + 1] || null;
    }
    return null;
  };
  let statement = false; // inside an import or export statement, where `from "x"` names a module
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k];
    if (t.type === "punct" && t.value === ";") statement = false;
    if (t.type !== "name") continue;
    const before = tokens[k - 1];
    if (before && before.type === "punct" && (before.value === "." || before.value === "?.")) continue; // x.import, x.from
    const next = tokens[k + 1];
    if ((t.value === "import" || t.value === "export") && next && !(next.type === "punct" && (next.value === "(" || next.value === "."))) {
      statement = true;
    }
    if (t.value === "import" && next) {
      if (next.type === "punct" && next.value === "(") {
        const following = afterCall(k + 1);
        if (!(following && following.type === "punct" && following.value === "{")) out.dynamic.push(t.start); // import(x) {…}: a method
      } else if (next.type === "string") {
        out.specs.push({ start: next.start, end: next.end, value: next.value });
        statement = false;
      }
      else if (next.type === "punct" && next.value === "." && tokens[k + 2] && tokens[k + 2].value === "meta") {
        out.meta.push({ start: t.start, end: tokens[k + 2].end });
      }
    } else if (t.value === "from" && statement && next && next.type === "string") {
      out.specs.push({ start: next.start, end: next.end, value: next.value });
      statement = false;
    }
  }
  return out;
};

/** Whether code may contain an `import(` call (a comment may come before its parenthesis), so it is worth scanning. */
var __mayImport = (code) => /\bimport\s*(\(|\/[*/])/.test(String(code));

/** Rewrites each `import(` in the code to a call of `__import(` (which loads the URL through the relay) or `call`. */
var __rewriteImports = (code, call = "__import") => {
  const source = String(code);
  if (!__mayImport(source)) return source;
  let out = source;
  for (const at of __scan(source).dynamic.reverse()) out = out.slice(0, at) + call + out.slice(at + "import".length);
  return out;
};

globalThis.__scan = __scan;
globalThis.__rewriteImports = __rewriteImports;
globalThis.__mayImport = __mayImport;
