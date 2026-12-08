// @ts-check
/**
 * The search code shared by the page and the server: how a text is passed to the embedding model (its task prefix),
 * the maximum length of a piece, and how results are ranked (vector similarity and BM25 on words, merged by rank; in
 * the page, an entry found by its vector alone counts only above a floor, see rank).
 * Uses no browser or Node API, because both import it.
 *
 * @typedef {{text: string, title?: string, vector?: Float32Array | number[] | null}} Entry   a searchable piece of a
 *   text; the words of its title (a file's name) count as its words; an entry without a vector is found by its words only
 * @typedef {{index: number, score: number, also?: number[]}} Ranked   an entry's index in the given list, and its score;
 *   also: other entries of the same message or file that were ranked (joinRanked), best first
 */

/** The model whose vectors are compared. Vectors from another model (or another model file of it) are never mixed in. */
export const MODEL = "embeddinggemma-2-Q8_0";
/** The model's context size in tokens, about one page of dense text (most such pages measured 700-2,000 tokens). */
export const CONTEXT_TOKENS = 2048;
/** The maximum tokens of a piece of text with its prefix: the context size minus the start and end tokens. */
export const PIECE_TOKENS = CONTEXT_TOKENS - 8;
/**
 * A message's or file's fingerprint as indexed: the content fingerprint plus the piece size used for splitting, so that
 * a change of either causes it to be reindexed. @param {string} sum
 */
export function indexedSum(sum) {
  return `${sum}/${PIECE_TOKENS}`;
}
/** The format version of a session document's entries (a PDF, Word, Excel or PowerPoint file). Version 2 stores each
 * piece's page and sheet; version 3 excludes content the document hides (hidden, data-hidden), including pages in it. */
export const DOCUMENT_FORMAT = 3;
/**
 * A session document's fingerprint as indexed: indexedSum plus DOCUMENT_FORMAT, so that a document indexed in another
 * format version is reindexed. @param {string} sum
 */
export function documentSum(sum) {
  return `${indexedSum(sum)}/d${DOCUMENT_FORMAT}`;
}
/** A title is truncated to this many characters, so the prefix leaves room for the text. */
export const TITLE_CHARS = 200;
/** The separators at which a text that does not fit is split, from coarse to fine (paragraphs, lines, sentences, words). */
const SEPARATORS = ["\n\n", "\n", ". ", " "];

/** A query in the format the model expects (from its model card, "task: search result | query: {query}"). @param {string} text */
export function asQuery(text) {
  return `task: search result | query: ${text.trim()}`;
}

/** A searchable text in the model's format ("title: {title} | text: {content}", "title: none" without a title). @param {string} text @param {string} [title] */
export function asDocument(text, title = "") {
  return `title: ${title.trim().slice(0, TITLE_CHARS) || "none"} | text: ${text.trim()}`;
}

/**
 * Whether a piece fits the model with its prefix (asDocument), using the model's own token count (count). A token is
 * at least one byte of UTF-8, so a piece with few enough bytes fits without counting.
 * @param {(text: string) => Promise<number>} count @param {string} [title] @returns {(text: string) => Promise<boolean>}
 */
export function fitsPiece(count, title = "") {
  return async (text) => {
    const whole = asDocument(text, title);
    return new TextEncoder().encode(whole).length + 1 <= PIECE_TOKENS || (await count(whole)) <= PIECE_TOKENS;
  };
}

/**
 * Splits a text into pieces that each fit (fits). Returns the whole text if it fits. Otherwise the text is split at
 * paragraphs, a paragraph that does not fit at lines, then at sentences, then at words, and consecutive parts are
 * joined again in order as long as they fit (the longest run that fits is found with few checks). A word that does not
 * fit alone is split in halves. The pieces consist of the text's own characters, trimmed; empty pieces are omitted.
 * @param {string} text @param {(text: string) => Promise<boolean>} fits @param {string[]} [separators]
 * @returns {Promise<string[]>}
 */
export async function splitText(text, fits, separators = SEPARATORS) {
  if (!text.trim()) return [];
  if (await fits(text)) return [text.trim()];
  const at = separators.findIndex((separator) => text.includes(separator));
  const rest = at < 0 ? [] : separators.slice(at + 1);
  /** @type {string[]} */
  let parts;
  if (at >= 0) {
    const separator = separators[at];
    parts = text.split(separator).map((part, i, all) => (i < all.length - 1 ? part + separator : part));
  } else {
    const chars = [...text]; // by code points, not UTF-16 code units
    if (chars.length < 2) return [text.trim()];
    const half = Math.floor(chars.length / 2);
    parts = [chars.slice(0, half).join(""), chars.slice(half).join("")];
  }
  /** @type {string[]} */
  const pieces = [];
  for (let i = 0; i < parts.length;) {
    const run = (/** @type {number} */ n) => parts.slice(i, i + n).join("");
    if (!(await fits(parts[i]))) {
      pieces.push(...await splitText(parts[i], fits, rest));
      i++;
      continue;
    }
    // find the largest number of parts from i on that fit together; lo parts fit, hi parts do not (or extend past the end)
    let lo = 1;
    let hi = parts.length - i + 1;
    let step = 1;
    while (lo + step < hi && await fits(run(lo + step))) {
      lo += step;
      step *= 2;
    }
    hi = Math.min(hi, lo + step);
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (await fits(run(mid))) lo = mid;
      else hi = mid;
    }
    const piece = run(lo).trim();
    if (piece) pieces.push(piece);
    i += lo;
  }
  return pieces;
}

/** A short fingerprint of a text, to detect changes (not for security). @param {string} text */
export function fingerprint(text) {
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x5bd1e995) ^ (b >>> 15);
  }
  return `${text.length.toString(36)}-${(a >>> 0).toString(36)}-${(b >>> 0).toString(36)}`;
}

/** Elements whose text runs to their end tag (RCDATA and RAWTEXT in the HTML standard): a "<" in them starts no tag. */
const TEXT_ONLY = new Set(["title", "textarea", "xmp", "iframe", "noembed", "noframes"]);

/** Whether `html` at `at` holds `word`, in any case, followed by whitespace, "/" or ">". @param {string} html @param {number} at @param {string} word */
function wordAt(html, at, word) {
  return html.slice(at, at + word.length).toLowerCase() === word && /^[\t\n\f\r />]/.test(html[at + word.length] ?? "");
}

/**
 * The end of a tag whose name ends at `at`: the index after its ">", or the text's length. Attribute values in quotes
 * may hold ">", as the HTML standard tokenizes them.
 * @param {string} html @param {number} at
 */
function tagEnd(html, at) {
  let i = at;
  for (;;) {
    while (i < html.length && /[\t\n\f\r /]/.test(html[i])) i++;
    if (i >= html.length) return html.length;
    if (html[i] === ">") return i + 1;
    i++; // the attribute name's first character, which may be "="
    while (i < html.length && !/[\t\n\f\r />=]/.test(html[i])) i++;
    while (i < html.length && /[\t\n\f\r ]/.test(html[i])) i++;
    if (html[i] !== "=") continue;
    i++;
    while (i < html.length && /[\t\n\f\r ]/.test(html[i])) i++;
    if (html[i] === "\"" || html[i] === "'") {
      const close = html.indexOf(html[i], i + 1);
      i = close < 0 ? html.length : close + 1;
    } else while (i < html.length && !/[\t\n\f\r >]/.test(html[i])) i++;
  }
}

/**
 * Where a script's text ends: the index of its "</script", or the text's length. As in the HTML standard, a
 * "</script" inside "<!-- <script> ... -->" (the escaped and double-escaped script states) does not end it.
 * @param {string} html @param {number} at the index after the script's start tag
 */
function scriptEnd(html, at) {
  let state = 0; // 0: script text; 1: escaped, after "<!--"; 2: double-escaped, after "<script" inside an escaped part
  let dashes = 0; // the "-" just read in states 1 and 2; "-->" returns to state 0
  for (let i = at; i < html.length; i++) {
    const c = html[i];
    if (c === "<") {
      if (html[i + 1] === "/" && wordAt(html, i + 2, "script")) {
        if (state !== 2) return i;
        state = 1; // "</script" ends the double-escaped part only
        i += 7;
      } else if (state === 0 && html.startsWith("<!--", i)) {
        state = 1;
        i += 3;
        dashes = 2; // "<!-->" ends the escaped part at once
        continue;
      } else if (state === 1 && wordAt(html, i + 1, "script")) {
        state = 2;
        i += 6;
      }
      dashes = 0;
    } else if (state !== 0 && c === "-") dashes++;
    else {
      if (state !== 0 && c === ">" && dashes >= 2) state = 0;
      dashes = 0;
    }
  }
  return html.length;
}

/**
 * HTML without its script and style elements, found as the HTML standard tokenizes them. linkedom ends a script at
 * its first "</script", so the rest of a script such as `<!-- "<script></script>code" -->` would be read as text.
 * Comments, attribute values and the text of title, textarea, xmp, iframe, noembed and noframes start no element;
 * everything after <plaintext> is text. noscript and template are left to the caller (their content is markup).
 * @param {string} html
 */
export function withoutScripts(html) {
  let out = "";
  let from = 0; // the start of the text not yet copied to out
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt < 0) break;
    i = lt;
    const next = html[i + 1] ?? "";
    if (html.startsWith("<!--", i)) { // a comment: "<!-->" and "<!--->" end at once, otherwise "-->" or "--!>"
      if (html.startsWith("<!-->", i) || html.startsWith("<!--->", i)) {
        i = html.indexOf(">", i + 4) + 1;
        continue;
      }
      const end = /--!?>/g;
      end.lastIndex = i + 4;
      i = end.exec(html) ? end.lastIndex : html.length;
    } else if (next === "!" || next === "?" || (next === "/" && !/[a-z]/i.test(html[i + 2] ?? ""))) {
      // a doctype, a bogus comment, or "</" without a name: up to the next ">"
      const close = html.indexOf(">", i + 2);
      i = close < 0 ? html.length : close + 1;
    } else if (next === "/") { // an end tag
      let name = i + 2;
      while (name < html.length && !/[\t\n\f\r />]/.test(html[name])) name++;
      i = tagEnd(html, name);
    } else if (/[a-z]/i.test(next)) { // a start tag
      let nameEnd = i + 1;
      while (nameEnd < html.length && !/[\t\n\f\r />]/.test(html[nameEnd])) nameEnd++;
      const name = html.slice(i + 1, nameEnd).toLowerCase();
      const end = tagEnd(html, nameEnd);
      if (name === "script" || name === "style") {
        const close = name === "script" ? scriptEnd(html, end) : rawEnd(html, end, name);
        out += html.slice(from, i);
        i = from = close < html.length ? tagEnd(html, close + 2 + name.length) : html.length;
      } else if (TEXT_ONLY.has(name)) i = rawEnd(html, end, name);
      else if (name === "plaintext") break;
      else i = end;
    } else i++;
  }
  return out + html.slice(from);
}

/** Where an element's text that runs to its end tag ends: the index of "</name", or the text's length. @param {string} html @param {number} at @param {string} name */
function rawEnd(html, at, name) {
  const end = new RegExp(`</${name}[\\t\\n\\f\\r />]`, "gi");
  end.lastIndex = at;
  return end.exec(html)?.index ?? html.length;
}

/** A short fingerprint of bytes (a file), computed the same way as fingerprint (not for security). @param {ArrayBuffer} bytes */
export function fingerprintBytes(bytes) {
  const view = new Uint8Array(bytes);
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (let i = 0; i < view.length; i++) {
    const c = view[i];
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x5bd1e995) ^ (b >>> 15);
  }
  return `${view.length.toString(36)}-${(a >>> 0).toString(36)}-${(b >>> 0).toString(36)}`;
}

/** @param {ArrayLike<number>} a @param {ArrayLike<number>} b normalized vectors, so their dot product is their cosine */
export function cosine(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
}

/** The words of a text for keyword search, as runs of letters and digits in lower case. @param {string} text */
export function words(text) {
  return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

/**
 * The number of a query's distinct words that an entry must contain to count as found by its words: half of them, at
 * least one. A question's short words ("in", "has") alone do not produce a hit; matching by meaning is left to the
 * vectors.
 * @param {number} terms the number of the query's distinct words
 */
export function wordsNeeded(terms) {
  return Math.max(1, Math.ceil(terms / 2));
}

/**
 * The entries that contain at least half of the query's words (wordsNeeded), best first (BM25).
 * @param {string} query @param {Entry[]} entries @returns {Ranked[]}
 */
export function keywordRank(query, entries) {
  const terms = [...new Set(words(query))];
  if (!terms.length || !entries.length) return [];
  const needed = wordsNeeded(terms.length);
  const docs = entries.map((entry) => {
    const counts = new Map();
    const list = words(`${entry.title ?? ""} ${entry.text}`);
    for (const word of list) counts.set(word, (counts.get(word) ?? 0) + 1);
    return { counts, length: list.length };
  });
  const average = docs.reduce((sum, doc) => sum + doc.length, 0) / docs.length || 1;
  const idf = new Map(terms.map((term) => {
    const n = docs.filter((doc) => doc.counts.has(term)).length;
    return [term, Math.log(1 + (docs.length - n + 0.5) / (n + 0.5))];
  }));
  const k1 = 1.2;
  const b = 0.75;
  /** @type {Ranked[]} */
  const ranked = [];
  docs.forEach((doc, index) => {
    let score = 0;
    let held = 0;
    for (const term of terms) {
      const f = doc.counts.get(term) ?? 0;
      if (f) {
        held++;
        score += (idf.get(term) ?? 0) * (f * (k1 + 1)) / (f + k1 * (1 - b + b * doc.length / average));
      }
    }
    if (held >= needed && score > 0) ranked.push({ index, score });
  });
  return ranked.sort((x, y) => y.score - x.score);
}

/**
 * The entries closest to the query's vector, best first.
 * @param {ArrayLike<number>} vector @param {Entry[]} entries @returns {Ranked[]}
 */
export function vectorRank(vector, entries) {
  /** @type {Ranked[]} */
  const ranked = [];
  entries.forEach((entry, index) => {
    if (entry.vector) ranked.push({ index, score: cosine(vector, entry.vector) });
  });
  return ranked.sort((x, y) => y.score - x.score);
}

/**
 * Merges rankings by position, not by score (reciprocal rank fusion), counting the source of each entry once. keyOf
 * returns the source (a file, a message), and each ranking gives the source the position of its best entry.
 * @param {Ranked[][]} rankings best first @param {(index: number) => string} keyOf @param {number} keep keys taken per ranking
 * @returns {Ranked[]} one per key, with its best entry and the merged score
 */
export function joinRanked(rankings, keyOf, keep) {
  /** @type {Map<string, Ranked>} */
  const joined = new Map();
  for (const ranking of rankings) {
    const seen = new Set();
    let place = 0;
    for (const { index } of ranking) {
      const key = keyOf(index);
      if (seen.has(key)) continue;
      seen.add(key);
      const at = joined.get(key) ?? { index, score: 0, also: [] };
      if (at.index !== index && !at.also?.includes(index)) at.also?.push(index);
      at.score += 1 / (60 + place + 1);
      joined.set(key, at);
      if (++place >= keep) break;
    }
  }
  return [...joined.values()].sort((x, y) => y.score - x.score);
}

/**
 * The minimum similarity (cosine) of an entry found by its vector alone. An entry that contains too few of the query's
 * words (keywordRank) is found by meaning only at this similarity or above, and only within SEMANTIC_SHARE of the
 * best. Measured with MODEL, texts on other subjects scored 0.60-0.67 for any query (short questions highest), and
 * texts that state the query's content in other words scored 0.67-0.88. A floor of 0.70 excludes the first group with
 * a margin and keeps most of the second.
 */
export const SEMANTIC_FLOOR = 0.7;
/** An entry found by its vector alone has at least this fraction of the best entry's similarity. */
export const SEMANTIC_SHARE = 0.85;

/**
 * The best entries for a query, ranked by their words and, when there is a query vector, by their vectors, merged by
 * position. keyOf returns the source an entry belongs to (a file, a message); each source counts once, so one long
 * file cannot fill the list. A source found by its words is represented by the entry that contains the words (the
 * snippet and page come from that entry). A source found by its vector alone is included only if its similarity is
 * at least SEMANTIC_FLOOR and at least SEMANTIC_SHARE of the best.
 * @param {string} query @param {ArrayLike<number> | null} vector @param {Entry[]} entries @param {number} limit
 * @param {(entry: Entry, index: number) => string} [keyOf]
 * @returns {Ranked[]}
 */
export function rank(query, vector, entries, limit, keyOf = (_, index) => String(index)) {
  const key = (/** @type {number} */ index) => keyOf(entries[index], index);
  const byWords = keywordRank(query, entries);
  /** @type {Map<string, number>} each message's or file's best entry by its words */
  const worded = new Map();
  for (const { index } of byWords) if (!worded.has(key(index))) worded.set(key(index), index);
  let byMeaning = vector ? vectorRank(vector, entries) : [];
  if (byMeaning.length) {
    const least = Math.max(SEMANTIC_FLOOR, SEMANTIC_SHARE * byMeaning[0].score);
    byMeaning = byMeaning.filter(({ index, score }) => worded.has(key(index)) || score >= least);
  }
  return joinRanked([byMeaning, byWords], key, Math.max(limit * 4, 50)).slice(0, limit).map((ranked) => {
    const best = worded.get(key(ranked.index));
    if (best === undefined || best === ranked.index) return ranked;
    return { ...ranked, index: best, also: [ranked.index, ...(ranked.also ?? []).filter((other) => other !== best)] };
  });
}

/** An excerpt of a text around the earliest occurrence of the query's words, for a result. @param {string} text @param {string} query */
export function snippet(text, query, size = 240) {
  const lower = text.toLowerCase();
  const at = words(query).map((word) => lower.indexOf(word)).filter((i) => i >= 0).sort((x, y) => x - y)[0] ?? 0;
  const start = Math.max(0, at - Math.floor(size / 3));
  const piece = text.slice(start, start + size).replace(/\s+/g, " ").trim();
  return (start > 0 ? "…" : "") + piece + (start + size < text.length ? "…" : "");
}
