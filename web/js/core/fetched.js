// @ts-check
/**
 * The result a fetch_url call stores in the session: a small, versioned JSON object, like the results of run_js and
 * render_html.
 *   {"fetch_url": 1, "status": "ok", "url": "...", "http_status": 200, "type": "text/html", "title": "...",
 *    "text": "...", "chars": 12345, "truncated": false, "hidden": 2, "styles": ["https://.../site.css"],
 *    "styles_missed": ["https://.../print.css"]}
 * "redirect" carries the "location" to which another site redirected the request (not followed; the model may request
 * it); "error" carries the reason. The text is truncated to fit the limit on a tool result, and "chars" gives its
 * original length. "hidden" counts the removed texts that a user would not see; "styles" lists the stylesheets the page
 * links (fetched too, so that the text they hide is detected as hidden), and "styles_missed" those that could not be
 * fetched, so text they would hide may be in "text".
 */

export const RESULT_VERSION = 1;

/**
 * @typedef {{status: "ok" | "redirect" | "error", url?: string, http_status?: number, type?: string,
 *            title?: string, text?: string, chars?: number, truncated?: boolean, hidden?: number,
 *            location?: string, error?: string, styles?: string[], styles_missed?: string[], scripts_ran?: boolean,
 *            from?: number, next?: number, find?: string, matches?: number, note?: string, part?: string}} FetchResult
 *   scripts_ran (with Page scripts on): whether the page's scripts ran before it was read; from, next: the offset where
 *   the returned text starts and the offset to continue reading from (read_url); find, matches: the search words and the
 *   number of passages that contain them
 */

/**
 * The result in stored form, within `limit` characters. The text is truncated first (at a character boundary), and a
 * result that still does not fit becomes an error.
 * @param {FetchResult} result
 * @param {number} [limit]
 * @param {string} [tool] the tool whose result it is (its name is the result's first key)
 * @returns {{content: string, is_error: boolean}}
 */
export function fetchResultText(result, limit = Infinity, tool = "fetch_url") {
  const full = (result.text ?? "").toWellFormed();
  // chars: the length of the whole text, which the page reader may report beyond the part it returned (the passages
  // find returns contain their own markers, so their length is not the text's length)
  const total = result.chars ?? full.length;
  const shaped = (/** @type {string} */ text) => JSON.stringify({ [tool]: RESULT_VERSION, ...result,
    ...(result.title === undefined ? {} : { title: result.title.toWellFormed() }),
    // truncated: the text was truncated, here or earlier, to fit (paging with from and next, and find's passages, do
    // not count as truncation)
    ...(result.text === undefined ? {} : { text, chars: total, truncated: text.length < full.length || result.truncated === true }) });
  let content = shaped(full);
  if (content.length > limit && full) {
    // JSON escapes make the stored text longer than the text. Keep the proportion that fits, and reduce it again if the
    // result still does not fit.
    const room = limit - shaped("").length;
    let keep = Math.floor(full.length * Math.max(0, room) / (content.length - shaped("").length));
    for (;;) {
      content = shaped(full.slice(0, keep - (/[\uD800-\uDBFF]/.test(full[keep - 1] ?? "") ? 1 : 0)).toWellFormed());
      if (content.length <= limit || keep === 0) break;
      keep = Math.max(0, Math.floor(keep * room / (content.length - limit + room)) - 10);
    }
  }
  if (content.length > limit) {
    return { content: JSON.stringify({ [tool]: RESULT_VERSION, status: "error", error: "The result exceeded the output limit." }),
      is_error: true };
  }
  // a site's error response (403, 404, 500) is also a failed read, and the result includes the response text
  return { content, is_error: result.status === "error" || (result.http_status ?? 0) >= 400 };
}

/**
 * A stored fetch_url result, or null if the text is not one.
 * @param {string} content
 * @returns {FetchResult | null}
 */
export function parseFetch(content) {
  if (!content.startsWith("{")) return null;
  try {
    const result = JSON.parse(content);
    const ok = result && (result.fetch_url === RESULT_VERSION || result.read_url === RESULT_VERSION)
      && ["ok", "redirect", "error"].includes(result.status)
      && ["url", "type", "title", "text", "location", "error", "part", "find", "note"].every((key) => result[key] === undefined
        || typeof result[key] === "string")
      && ["http_status", "chars", "hidden", "from", "next", "matches"].every((key) => result[key] === undefined || typeof result[key] === "number")
      && ["styles", "styles_missed"].every((key) => result[key] === undefined
        || (Array.isArray(result[key]) && result[key].every((/** @type {unknown} */ s) => typeof s === "string")));
    return ok ? result : null;
  } catch {
    return null;
  }
}

/**
 * The host of a URL, for a label ("example.org"), or the input itself if it is not a valid URL.
 * @param {string} url
 */
export function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/**
 * A site's HTML with its own URL as its base (unless it specifies one), so its relative URLs resolve to its site, and
 * without its own CSP meta element (the frame's CSP is the one that applies; the page's own would only block the blob:
 * URLs its scripts and styles are loaded from).
 * @param {string} html @param {string} url
 */
export function withBase(html, url) {
  const page = html.replace(/<meta\b[^>]*http-equiv\s*=\s*["']?content-security-policy["']?[^>]*>/gi, "");
  // a base the page specifies itself (often a relative one, such as "/") is made absolute against the page's URL
  const own = /(<base\b[^>]*\bhref\s*=\s*)("[^"]*"|'[^']*'|[^\s>]+)/i.exec(page);
  if (own) {
    let whole;
    try {
      whole = new URL(own[2].replace(/^["']|["']$/g, "").replace(/&amp;/g, "&"), url).href;
    } catch {
      whole = url;
    }
    return page.slice(0, own.index) + own[1] + `"${whole.replace(/"/g, "%22")}"` + page.slice(own.index + own[0].length);
  }
  const base = `<base href="${url.replace(/"/g, "%22")}">`;
  const head = /<head\b[^>]*>/i.exec(page);
  if (head) return page.slice(0, head.index + head[0].length) + base + page.slice(head.index + head[0].length);
  const doctype = /^\s*<!doctype[^>]*>/i.exec(page);
  return doctype ? doctype[0] + base + page.slice(doctype[0].length) : base + page;
}
