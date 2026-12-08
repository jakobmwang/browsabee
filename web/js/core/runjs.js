// @ts-check
/**
 * The result a run_js call stores in the session: one tool_result whose text is a small, versioned JSON object, which
 * the model reads and the session can render again after a reload. It always fits the server's limit on a tool
 * result. An SVG that does not fit is left out entirely (never truncated in the middle), then the longest texts are
 * truncated until the result fits, and a note lists what was truncated.
 *
 *   {"run_js": 1, "status": "ok" | "error", "seconds": 0.42, "error": "...", "note": "...",
 *    "value": "...", "console": "...", "svg": "<svg ...>",
 *    "files": {"read": ["a.csv"], "written": ["b.html"], "web": ["GET https://example.org/data.json 200"]}}
 *
 * `files` lists what the call did with the session's files, by path; the user sees it on the call's card, and the
 * model reads it.
 */

const RESULT_VERSION = 1;
const MAX_LISTED_FILES = 100; // per kind, in a result (the remaining entries are counted)
const FILE_KINDS = /** @type {const} */ (["read", "written", "web"]);
const SVG_NS = "http://www.w3.org/2000/svg";

/**
 * @typedef {{read: string[], written: string[], web: string[], pending: Set<Promise<unknown>>}} FileActivity
 *   the files one call read and wrote, by path, and its web requests ("GET https://… 200"); pending: write requests
 *   that have not completed yet (never stored)
 * @typedef {{read?: string[], written?: string[], web?: string[], more?: number}} StoredFiles
 * @typedef {{run_js: number, status: "ok" | "error", seconds: number, error?: string, note?: string,
 *            value?: string, console?: string, svg?: string, files?: StoredFiles}} RunJsResult
 */

/** @returns {FileActivity} */
export function emptyActivity() {
  return { read: [], written: [], web: [], pending: new Set() };
}

/** @param {FileActivity} files */
export function hasActivity(files) {
  return FILE_KINDS.reduce((sum, kind) => sum + files[kind].length, 0) > 0;
}

/**
 * A call's file activity in stored form: each list truncated to MAX_LISTED_FILES (`more` counts the remaining entries).
 * @param {FileActivity} files
 * @returns {StoredFiles | undefined}
 */
export function storedFiles(files) {
  if (!hasActivity(files)) return undefined;
  /** @type {StoredFiles} */
  const out = {};
  let more = 0;
  for (const kind of FILE_KINDS) {
    if (!files[kind].length) continue;
    out[kind] = files[kind].slice(0, MAX_LISTED_FILES);
    more += Math.max(0, files[kind].length - MAX_LISTED_FILES);
  }
  if (more) out.more = more;
  return out;
}

/**
 * @param {import("../runtime/sandbox.js").RunOutcome} outcome
 * @param {number} limit the maximum number of characters in the result
 * @returns {{content: string, is_error: boolean}}
 */
export function resultText(outcome, limit) {
  // Text from the code may contain a lone surrogate, which JSON keeps but an encoder throws on; it is made well-formed
  // here.
  const clean = (/** @type {string | undefined} */ text) => (text === undefined ? undefined : text.toWellFormed());
  /** @type {Record<"error" | "value" | "console", string | undefined>} */
  const texts = { error: clean(outcome.error || undefined), value: clean(outcome.value), console: clean(outcome.console || undefined) };
  /** @type {string[]} */
  const notes = [];
  if (outcome.svgChars) notes.push(tooLarge(outcome.svgChars));
  const late = outcome.files?.pending?.size ?? 0;
  if (late) {
    notes.push(`${late} file ${late === 1 ? "write was" : "writes were"} still pending when the call ended. Check the files `
      + "before using them.");
  }
  let svg = outcome.svg ? withNamespace(clean(outcome.svg) ?? "") : undefined;
  let files = outcome.files ? storedFiles(outcome.files) : undefined;

  /** The result with every text truncated to its first `cap` characters, and notes on what was truncated. */
  const build = (/** @type {number} */ cap) => {
    const cut = (/** @type {"error" | "value" | "console"} */ key) => {
      const text = texts[key];
      if (text === undefined || text.length <= cap) return text;
      return `${text.slice(0, cap).toWellFormed()}\n[... ${text.length - cap} more characters cut]`;
    };
    const long = /** @type {const} */ (["error", "value", "console"]).filter((key) => (texts[key]?.length ?? 0) > cap);
    const said = [...notes, ...long.map((key) => `The ${key} was too long and was cut.`)];
    /** @type {RunJsResult} */
    const result = { run_js: RESULT_VERSION, status: outcome.status, seconds: outcome.seconds };
    if (texts.error !== undefined) result.error = cut("error");
    if (said.length) result.note = said.join(" ");
    if (texts.value !== undefined) result.value = cut("value");
    if (texts.console !== undefined) result.console = cut("console");
    if (svg) result.svg = svg;
    if (files) result.files = files;
    return JSON.stringify(result);
  };

  const whole = Math.max(texts.error?.length ?? 0, texts.value?.length ?? 0, texts.console?.length ?? 0);
  let content = build(whole);
  if (svg && content.length > limit) { // a chart is kept complete or left out
    notes.push(tooLarge(svg.length));
    svg = undefined;
    content = build(whole);
  }
  if (files?.read && content.length > limit) { // the list of files read is dropped first, because reads changed nothing
    files = { ...files, more: (files.more ?? 0) + files.read.length };
    delete files.read;
    content = build(whole);
  }
  if (content.length > limit) {
    // Finds the largest cap at which the result fits; shorter texts stay complete, longer ones are truncated to the
    // same length.
    let fits = 0;
    let fails = whole;
    while (fails - fits > 1) {
      const cap = Math.floor((fits + fails) / 2);
      if (build(cap).length <= limit) fits = cap;
      else fails = cap;
    }
    content = build(fits);
    if (content.length > limit) { // only with a limit too small even for the truncation markers
      content = JSON.stringify({ run_js: RESULT_VERSION, status: outcome.status, seconds: outcome.seconds,
        note: "The result exceeded the output limit.", ...(files ? { files } : {}) });
      // The file activity is kept in preference to everything else (its lists are capped at MAX_LISTED_FILES, so it
      // fits any realistic limit).
      if (content.length > limit) {
        content = JSON.stringify({ run_js: RESULT_VERSION, status: outcome.status, seconds: outcome.seconds,
          note: "The result exceeded the output limit." });
      }
    }
  }
  return { content, is_error: outcome.status !== "ok" };
}

/** Whether stored files have the shape this module writes. @param {any} files */
function validFiles(files) {
  const paths = (/** @type {unknown} */ list) => list === undefined
    || (Array.isArray(list) && list.every((full) => typeof full === "string"));
  return Boolean(files) && typeof files === "object" && FILE_KINDS.every((kind) => paths(files[kind]))
    && (files.more === undefined || Number.isInteger(files.more));
}

/** @param {number} chars */
function tooLarge(chars) {
  return `The returned SVG (${chars} characters) was too large to keep: draw fewer elements, or return numbers.`;
}

/** An SVG that an <img> can display, which requires its namespace. @param {string} svg */
export function withNamespace(svg) {
  return /^<svg\b(?![^>]*\sxmlns=)/.test(svg) ? svg.replace(/^<svg\b/, `<svg xmlns="${SVG_NS}"`) : svg;
}

/**
 * A stored run_js result, or null if the text is not one (an error message from the server, or a result from another
 * version).
 * @param {string} content
 * @returns {RunJsResult | null}
 */
export function parseResult(content) {
  if (!content.startsWith("{")) return null;
  try {
    const result = JSON.parse(content);
    const ok = result && result.run_js === RESULT_VERSION && (result.status === "ok" || result.status === "error")
      && typeof result.seconds === "number"
      && ["error", "note", "value", "console", "svg"].every((key) => result[key] === undefined || typeof result[key] === "string");
    if (!ok) return null;
    if (result.files !== undefined && !validFiles(result.files)) delete result.files;
    return result;
  } catch {
    return null;
  }
}
