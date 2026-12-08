// @ts-check
/**
 * Converts digpdf's HTML (of a PDF, Word, Excel or PowerPoint file) to text for search, page by page. Headings become
 * "#" lines, tables become "| a | b |" rows, and each list item becomes a line (an ordered list item starts with its
 * number, from the start and value attributes; a bullet appears only where digpdf writes it in the text). Each block
 * becomes a paragraph, and a line break within a block is preserved. The text includes the text of every element (a
 * form field's typed value is its text) and a visible image's description (alt). It excludes the head, all other
 * attributes, data-text (text not visible on the page, such as hidden text, comments and speaker notes), and every
 * element marked hidden or data-hidden with all its contents (including a page inside one), as the panel excludes them
 * (ui/doc-view.js). Uses no browser or Node API, because both the page and the server use it.
 *
 * @typedef {{page: number, name: string, text: string}} DocPage   name: an Excel sheet's name (data-name), else ""
 */

const TAG = /<!--[\s\S]*?(?:-->|$)|<(\/?)([a-zA-Z][a-zA-Z0-9]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
/** Void elements, which have no content and no end tag. */
const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
const ATTRIBUTE = /([^\s=/]+)(?:\s*=\s*("[^"]*"|'[^']*'|[^\s"'>]+))?/g;
const ENTITIES = /** @type {Record<string, string>} */ ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " });

/** @param {string} text */
function decoded(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name) => {
    if (name[0] !== "#") return ENTITIES[name] ?? whole;
    const n = name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : Number(name.slice(1));
    return Number.isInteger(n) && n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : "�";
  });
}

/** @param {string} raw @returns {Map<string, string>} */
function attributes(raw) {
  const found = new Map();
  for (const [, name, value] of raw.matchAll(ATTRIBUTE)) {
    found.set(name.toLowerCase(), value === undefined ? "" : decoded(value.replace(/^["']|["']$/g, "")));
  }
  return found;
}

/** The pages of digpdf's HTML as text; pages without text are left out. @param {string} html @returns {DocPage[]} */
export function digpdfPages(html) {
  /** @type {DocPage[]} */
  const pages = [];
  /** @type {DocPage | null} */
  let page = null;
  let out = "";
  /** @type {string[] | null} the cells of the table row being read */
  let cells = null;
  let cell = "";
  let headRow = false;
  let rows = 0; // rows of the table being read
  let skip = ""; // the open head, style or script element, whose content is not text
  let hidden = ""; // an invisible element (hidden, data-hidden); it and all its contents, a page included, are not text
  let depth = 0; // the number of open elements with hidden's name, itself included
  /** @type {string[]} the open elements that determine how text is read (block, li, td, table, tr, ul, ol) */
  const open = [];
  /** @type {number[]} the next number of each open list (NaN for an unordered list) */
  const numbers = [];
  const BLOCKS = new Set(["div", "p", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "pre"]);
  const kindOf = (/** @type {string} */ name) => (BLOCKS.has(name) ? "block" : name === "th" ? "td" : name);
  const push = (/** @type {string} */ name) => open.push(kindOf(name));
  const pop = (/** @type {string} */ name) => {
    const at = open.lastIndexOf(kindOf(name));
    if (at >= 0) open.length = at;
  };

  const write = (/** @type {string} */ text) => {
    if (cells) cell += text;
    else if (page) out += text;
  };
  const end = (/** @type {string} */ breaks) => {
    if (cells || !page) return;
    out = out.replace(/[ \t]+$/, "");
    if (out && !out.endsWith(breaks)) out = out.replace(/\n*$/, breaks);
  };
  const close = () => {
    if (!page) return;
    const text = out.split("\n").map((line) => line.replace(/[ \t]+/g, " ").trim()).join("\n").replace(/\n{3,}/g, "\n\n").trim();
    if (text) pages.push({ ...page, text });
    page = null;
    out = "";
  };

  let at = 0;
  for (const match of html.matchAll(TAG)) {
    const between = html.slice(at, match.index);
    at = /** @type {number} */ (match.index) + match[0].length;
    if (!skip && !hidden && between) {
      // in a block or a list item, a line break is text (digpdf uses pre-wrap); between the parts of a table or a list,
      // no text is written
      const inside = open.at(-1);
      const text = decoded(between);
      if (inside === "block" || inside === "li") write(text);
      else if (inside === "td" || inside === undefined) write(text.replace(/\s+/g, " "));
    }
    const [, closing, rawName, rawAttributes] = match;
    if (!rawName) continue; // a comment
    const name = rawName.toLowerCase();
    if (skip) {
      if (closing && name === skip) skip = "";
      continue;
    }
    if (hidden) {
      if (!closing && (name === "style" || name === "script")) skip = name; // their content is not parsed as tags
      else if (name === hidden) depth += closing ? -1 : 1;
      if (depth === 0) hidden = "";
      continue;
    }
    if (!closing && (name === "head" || name === "style" || name === "script")) {
      skip = name;
      continue;
    }
    const attrs = closing ? new Map() : attributes(rawAttributes);
    if (attrs.has("hidden") || attrs.has("data-hidden")) {
      if (!VOID.has(name)) {
        hidden = name;
        depth = 1;
      }
      continue;
    }
    if (!closing && name === "div" && attrs.has("data-page")) {
      close();
      page = { page: Number(attrs.get("data-page")) || pages.length + 1, name: attrs.get("data-name") ?? "", text: "" };
      continue;
    }
    switch (name) {
      case "div": case "p": case "h1": case "h2": case "h3": case "h4": case "h5": case "h6": case "blockquote": case "pre":
        end("\n\n");
        if (closing) pop(name);
        else {
          push(name);
          const level = /^h[1-6]$/.test(name) ? Number(name[1]) : Number(attrs.get("data-head"));
          if (Number.isInteger(level) && level > 0) write(`${"#".repeat(Math.min(level, 6))} `);
        }
        break;
      case "ul": case "ol":
        end("\n\n");
        if (closing) {
          pop(name);
          numbers.pop();
        } else {
          push(name);
          const start = Number(attrs.get("start"));
          numbers.push(name === "ul" ? NaN : Number.isInteger(start) ? start : 1);
        }
        break;
      case "li":
        end("\n");
        if (closing) pop(name);
        else {
          push(name);
          const value = Number(attrs.get("value"));
          if (numbers.length && !Number.isNaN(numbers[numbers.length - 1])) {
            const n = attrs.has("value") && Number.isInteger(value) ? value : numbers[numbers.length - 1];
            numbers[numbers.length - 1] = n + 1;
            write(`${n}. `);
          }
        }
        break;
      case "br":
        write(cells ? " " : "\n");
        break;
      case "table":
        end("\n\n");
        rows = 0;
        if (closing) pop(name);
        else push(name);
        break;
      case "tr":
        if (closing) pop(name);
        else push(name);
        if (!closing) {
          cells = [];
          headRow = attrs.has("data-head");
        } else if (cells) {
          const row = cells;
          cells = null;
          if (row.length) {
            end("\n");
            write(`| ${row.join(" | ")} |\n`);
            if (rows === 0 && headRow) write(`|${" --- |".repeat(row.length)}\n`);
            rows++;
          }
        }
        break;
      case "td": case "th":
        if (closing) pop(name);
        else push(name);
        if (!closing) cell = "";
        else if (cells) cells.push(cell.replace(/\s+/g, " ").trim().replace(/\|/g, "\\|"));
        break;
      case "sup": case "sub":
        if (!closing) write(" "); // 14 with note 3 is "14 3", not "143"
        break;
      case "img":
        if (attrs.get("alt")?.trim()) {
          end("\n\n");
          write(attrs.get("alt") ?? "");
          end("\n\n");
        }
        break;
      default:
        break;
    }
  }
  if (!skip && !hidden) write(decoded(html.slice(at)));
  close();
  return pages;
}

/**
 * A page's title for search, made of the file path and the page (an Excel sheet by its name, a PowerPoint slide by
 * its number).
 * @param {string} path @param {DocPage} page
 */
export function pageTitle(path, page) {
  if (/\.xlsx$/i.test(path)) return `${path}, sheet ${page.name || page.page}`;
  return `${path}, ${/\.pptx$/i.test(path) ? "slide" : "page"} ${page.page}`;
}

/** Whether digpdf reads a file with this path (by its extension). @param {string} path */
export function isDigpdfFile(path) {
  return /\.(pdf|docx|xlsx|pptx)$/i.test(path);
}

/**
 * The SHA-256 hashes of the images that digpdf's HTML references (an <img>'s data-sha256 holds one or more, separated
 * by spaces), each once, in lowercase. @param {string} html @returns {string[]}
 */
export function imageHashes(html) {
  const found = new Set();
  for (const match of html.matchAll(TAG)) {
    if (match[1] || match[2]?.toLowerCase() !== "img") continue;
    for (const hash of (attributes(match[3]).get("data-sha256") ?? "").toLowerCase().split(/\s+/)) {
      if (/^[0-9a-f]{64}$/.test(hash)) found.add(hash);
    }
  }
  return [...found];
}

/** Each hash's shortest prefix, of at least 8 digits, that no other hash in the list shares. @param {string[]} hashes @returns {Map<string, string>} */
export function shortHashes(hashes) {
  const sorted = [...new Set(hashes)].sort();
  const common = (/** @type {string} */ a, /** @type {string} */ b) => {
    let n = 0;
    while (n < a.length && a[n] === b[n]) n++;
    return n;
  };
  return new Map(sorted.map((hash, i) => {
    const shared = Math.max(i > 0 ? common(hash, sorted[i - 1]) : 0, i < sorted.length - 1 ? common(hash, sorted[i + 1]) : 0);
    return [hash, hash.slice(0, Math.max(8, shared + 1))];
  }));
}

/**
 * digpdf's HTML as text for read_file. Returns digpdfPages' text of each page, with a marker where a figure is
 * ([figure: page N, bbox x0,y0,x1,y1]) and one for each image in the file ([image: sha256=<prefix> alt="…"], with the
 * prefix from shortHashes). The markers are inserted into the HTML as images' alt text before digpdfPages reads it, so
 * content that digpdfPages excludes (hidden, data-hidden) is excluded together with its markers.
 * @param {string} html
 * @returns {{pages: DocPage[], parts: {page: number, name: string}[]}} parts: every page, slide or sheet, with or without text
 */
export function documentPages(html) {
  const short = shortHashes(imageHashes(html));
  const attribute = (/** @type {string} */ text) => text.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  /** @type {Map<number, string>} */
  const parts = new Map();
  let page = 0;
  const marked = html.replace(TAG, (tag, closing, rawName, rawAttributes) => {
    if (!rawName || closing) return tag;
    const name = rawName.toLowerCase();
    if (name !== "div" && name !== "img") return tag;
    const attrs = attributes(rawAttributes);
    if (name === "div" && attrs.has("data-page")) {
      page = Number(attrs.get("data-page")) || page + 1;
      if (!parts.has(page)) parts.set(page, attrs.get("data-name") ?? "");
      return tag;
    }
    if (name === "div" && attrs.has("data-visual")) {
      const box = attrs.get("data-bbox");
      return `${tag}<img alt="${attribute(`[figure: page ${page}${box ? `, bbox ${box}` : ""}]`)}">`;
    }
    if (name !== "img") return tag;
    const hashes = (attrs.get("data-sha256") ?? "").toLowerCase().split(/\s+/).filter((hash) => short.has(hash));
    if (!hashes.length) return tag;
    const alt = attrs.get("alt")?.trim();
    const marks = hashes.map((hash, i) => `[image: sha256=${short.get(hash)}${i === 0 && alt ? ` alt="${alt}"` : ""}]`).join(" ");
    return `<img${attrs.has("hidden") || attrs.has("data-hidden") ? " hidden" : ""} alt="${attribute(marks)}">`;
  });
  return { pages: digpdfPages(marked), parts: [...parts].map(([n, sheet]) => ({ page: n, name: sheet })) };
}

/** A marker written by documentPages, for a figure or an image (an image marker's alt text extends to the `"]` that ends it). */
const MARKER = /\[figure: page \d+(?:, bbox [^\]\n]*)?\]|\[image: sha256=[0-9a-f]{8,64}(?: alt="(?:[^"\n]|"(?!\]))*")?\]/g;
/** The number of characters of a long line that an excerpt shows. */
const EXCERPT_LINE = 500;

/**
 * The pages that contain the search words (read_file's find). Returns the pages that contain all of them, else those
 * that contain any, sorted by the number of words they contain, then by the number of lines that contain any, then
 * by page order. For each page, the excerpt has the lines that contain the most of the words, with two lines of
 * context on each side (a long line shortened around its first match), "…" where lines are omitted, and the page's
 * markers that are not already in the excerpt.
 * @param {DocPage[]} pages @param {RegExp[]} terms each word as a pattern (without g)
 * @returns {{page: DocPage, text: string}[]}
 */
export function findInPages(pages, terms) {
  const score = (/** @type {string} */ text) => terms.filter((term) => term.test(text)).length;
  const found = pages.map((page) => {
    const lines = page.text.split("\n");
    const scores = lines.map(score);
    return { page, lines, scores, words: score(page.text), matching: scores.filter(Boolean).length };
  }).filter((one) => one.words > 0);
  const every = found.filter((one) => one.words === terms.length);
  const chosen = (every.length ? every : found).sort((a, b) => b.words - a.words || b.matching - a.matching || a.page.page - b.page.page);
  return chosen.map(({ page, lines, scores }) => {
    const best = Math.max(...scores);
    const hits = new Set(scores.flatMap((n, i) => (n === best ? [i] : [])));
    /** @type {Set<number>} */
    const shown = new Set();
    for (const i of hits) for (let k = Math.max(0, i - 2); k <= Math.min(lines.length - 1, i + 2); k++) shown.add(k);
    const out = [];
    let last = -1;
    for (const k of [...shown].sort((a, b) => a - b)) {
      if (last >= 0 && k > last + 1) out.push("…");
      out.push(clipped(lines[k], hits.has(k) ? terms : []));
      last = k;
    }
    const excerpt = out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
    const markers = [...new Set([...page.text.matchAll(MARKER)].map((match) => match[0]))].filter((marker) => !excerpt.includes(marker));
    return { page, text: markers.length ? `${excerpt}\n\n${markers.join(" ")}` : excerpt };
  });
}

/** A line as shown in an excerpt; a long line is shortened around the earliest match of the words, if any. @param {string} line @param {RegExp[]} terms */
function clipped(line, terms) {
  if (line.length <= EXCERPT_LINE) return line;
  const places = terms.map((term) => line.search(term)).filter((at) => at >= 0);
  const start = places.length ? Math.max(0, Math.min(Math.min(...places) - EXCERPT_LINE / 2, line.length - EXCERPT_LINE)) : 0;
  return `${start > 0 ? "…" : ""}${line.slice(start, start + EXCERPT_LINE)}${start + EXCERPT_LINE < line.length ? "…" : ""}`.toWellFormed();
}
