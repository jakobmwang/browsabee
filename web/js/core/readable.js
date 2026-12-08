// @ts-check
/**
 * Converts a fetched web page into text a model can read: the title, headings (with their anchor as {#id} where they
 * have one), paragraphs, lists, tables (rows of cells joined by " | ") and links as [text](URL), taken from the page's
 * main content. Content a human reader would skip is left out: scripts, styles, navigation, the page's own header and
 * footer, forms, embedded content, and elements hidden by the hidden attribute or an inline display:none or
 * visibility:hidden, together with all their descendants. (aria-hidden hides content from screen readers only; news
 * sites put their headlines in such elements, which are visible on the page. A <header> or <footer> inside an article
 * or section belongs to that article, for example as its headline.) The result is extracted text, not what a browser
 * would render; a stylesheet can still hide or reorder content in ways this code cannot detect.
 *
 * This runs inside the code frame, in its own worker with linkedom's DOM and nothing else (no files, SQL or PDFs), so
 * a hostile page is parsed where nothing can run or load; the Node tests run it against linkedom too. It imports
 * nothing, so the frame can load it from text. Unlike browsers, linkedom does not add the <html> and <body> elements
 * that a page omits; the page's top-level nodes are read in order, with the document as the root.
 */

const SKIP = new Set(["script", "style", "noscript", "noembed", "template", "nav", "header", "footer", "aside", "form", "iframe",
  "object", "embed", "canvas", "audio", "video", "dialog", "svg", "math", "button", "select", "textarea", "head",
  "title", "link", "meta", "base", "img", "picture", "map"]);
const BLOCKS = new Set(["p", "div", "section", "article", "main", "blockquote", "figure", "figcaption", "address",
  "details", "summary", "dl", "dt", "dd", "hr", "body", "html", "center", "fieldset", "legend", "caption", "li"]);
/** Elements whose text is joined to the adjacent text without a space (a <b> in the middle of a word). */
export const INLINE = new Set(["b", "i", "em", "strong", "span", "code", "small", "sub", "sup", "u", "mark", "abbr", "cite",
  "q", "s", "time", "var", "kbd", "samp", "bdi", "bdo", "data", "font", "label"]);
const LISTS = new Set(["ul", "ol"]);
/** Elements that the browser's default stylesheet displays as blocks or table parts (and <br>); their text is not
 *  joined with the adjacent text. Any other element, including unknown and custom elements, is inline. */
export const BREAKS = new Set([...BLOCKS, ...LISTS, "h1", "h2", "h3", "h4", "h5", "h6", "br", "pre", "table", "caption",
  "thead", "tbody", "tfoot", "tr", "td", "th", "nav", "header", "footer", "aside", "form", "dialog", "hgroup", "search",
  "menu", "dir", "listing", "plaintext", "xmp", "optgroup", "option"]);
/** Elements that content-visibility applies to under the browser's default stylesheet, as in Chromium: blocks, table
 *  cells and elements with their own box (form controls, frames, media); not tables, table rows and captions, and not
 *  inline elements. */
const CONTAINED = new Set([...[...BREAKS].filter((name) => !["br", "table", "caption", "thead", "tbody", "tfoot", "tr"].includes(name)),
  "button", "select", "textarea", "meter", "progress", "marquee", "iframe", "object", "video", "audio", "canvas", "svg", "math"]);
/** Elements that the browser's default stylesheet hides (display: none) and that no other rule in this file excludes. */
const UNDISPLAYED = new Set(["datalist", "noframes", "rp"]);
/** display values content-visibility does not apply to, as in Chromium (besides inline, table, ruby and math ones). */
const UNCONTAINED = new Set(["contents", "inline-table", "table-row-group", "table-header-group", "table-footer-group",
  "table-row", "table-caption", "ruby-base", "ruby-text", "ruby-base-container", "ruby-text-container"]);
const MAX_ADDRESS = 2_048;
const MAX_DEPTH = 256; // nodes deeper than this are not read (this also prevents a stack overflow)

/**
 * Parses a page with `Parser` (linkedom's DOMParser, in the frame and in the tests) and returns it as text. `scripts`
 * is whether the page has scripts a browser would run (executableScripts).
 * @param {{new (): {parseFromString: (html: string, type: string) => Document}}} Parser
 * @param {string} html the page
 * @param {string} url the page's URL, against which relative links are resolved
 * @returns {{title: string, text: string, scripts: boolean}}
 */
export function readPage(Parser, html, url) {
  const parse = (/** @type {string} */ page) => new Parser().parseFromString(page, "text/html");
  const document = parse(html);
  return { ...readable(document, url), scripts: executableScripts(document, parse) };
}

/** The script types a browser runs as classic scripts: the JavaScript MIME types listed in the HTML standard. */
const CLASSIC = new Set(["application/ecmascript", "application/javascript", "application/x-ecmascript",
  "application/x-javascript", "text/ecmascript", "text/javascript", "text/javascript1.0", "text/javascript1.1",
  "text/javascript1.2", "text/javascript1.3", "text/javascript1.4", "text/javascript1.5", "text/jscript", "text/livescript",
  "text/x-ecmascript", "text/x-javascript"]);
/** The event handler attributes Chromium runs on every element (the on* properties of HTMLElement, SVGElement, MathMLElement). */
const HANDLERS = new Set(("abort animationcancel animationend animationiteration animationstart auxclick beforecopy beforecut "
  + "beforeinput beforematch beforepaste beforetoggle beforexrselect blur cancel canplay canplaythrough change click close "
  + "command contentvisibilityautostatechange contextlost contextmenu contextrestored copy cuechange cut dblclick drag "
  + "dragend dragenter dragleave dragover dragstart drop durationchange emptied ended error focus formdata fullscreenchange "
  + "fullscreenerror gotpointercapture input invalid keydown keypress keyup load loadeddata loadedmetadata loadstart "
  + "lostpointercapture mousedown mouseenter mouseleave mousemove mouseout mouseover mouseup mousewheel paste pause play "
  + "playing pointercancel pointerdown pointerenter pointerleave pointermove pointerout pointerover pointerrawupdate "
  + "pointerup progress ratechange reset resize scroll scrollend scrollsnapchange scrollsnapchanging search "
  + "securitypolicyviolation seeked seeking select selectionchange selectstart slotchange stalled submit suspend timeupdate "
  + "toggle transitioncancel transitionend transitionrun transitionstart volumechange waiting webkitanimationend "
  + "webkitanimationiteration webkitanimationstart webkitfullscreenchange webkitfullscreenerror webkittransitionend wheel")
  .split(" ").map((name) => `on${name}`));
const WINDOW = ("afterprint beforeprint beforeunload gamepadconnected gamepaddisconnected hashchange languagechange message "
  + "messageerror offline online pagehide pageshow popstate rejectionhandled storage unhandledrejection unload").split(" ")
  .map((name) => `on${name}`);
const MEDIA = ["onencrypted", "onwaitingforkey"];
const ANIMATION = ["onbegin", "onend", "onrepeat"];
/** Event handler attributes that only some elements have, by element name. @type {Map<string, string[]>} */
const OWN_HANDLERS = new Map(Object.entries({ body: WINDOW, frameset: WINDOW, audio: MEDIA, video: [...MEDIA,
  "onenterpictureinpicture", "onleavepictureinpicture"], animate: ANIMATION, animatemotion: ANIMATION,
  animatetransform: ANIMATION, set: ANIMATION }));
const SVG = "http://www.w3.org/2000/svg";
/**
 * The HTML elements whose javascript: URL runs when activated (not an image's src, which does not run).
 * @type {Map<string, string>}
 */
const ADDRESSES = new Map(Object.entries({ a: "href", area: "href", form: "action", button: "formaction", input: "formaction" }));
/** MathML elements whose content is parsed as HTML again (the parser's text integration points; annotation-xml
 *  depending on its encoding). */
const MATHML_TEXT = new Set(["mi", "mo", "mn", "ms", "mtext"]);
const MAX_FRAMES = 5; // maximum depth of nested frames (srcdoc) that are inspected

/** @param {string} text @returns {string} lowercased in ASCII only (as HTML compares names and types) */
const lower = (text) => text.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
/** @param {string} text */
const trim = (text) => text.replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, "");

/**
 * Whether an element is MathML (the page reader's parser assigns it the HTML namespace), that is, inside <math> with no
 * element in between whose content is parsed as HTML again.
 * @param {Element} element
 */
function inMathML(element) {
  for (let node = element.parentElement; node; node = node.parentElement) {
    const tag = lower(node.localName);
    if (node.namespaceURI === SVG || MATHML_TEXT.has(tag)) return false;
    if (tag === "annotation-xml" && ["text/html", "application/xhtml+xml"].includes(lower(node.getAttribute("encoding") ?? ""))) return false;
    if (tag === "math") return true;
  }
  return false;
}

/**
 * Whether a <script> runs, by Chromium's rules. A script runs if it is an HTML or SVG script (not MathML) with no type
 * or an empty type, a JavaScript MIME type (surrounding spaces allowed, no parameters), or exactly "module". An HTML
 * classic script with nomodule does not run. The language attribute counts only in HTML.
 * @param {Element} script
 */
function scriptRuns(script) {
  const svg = script.namespaceURI === SVG;
  if (!svg && inMathML(script)) return false;
  const type = script.getAttribute("type");
  const language = svg ? null : script.getAttribute("language");
  const classic = svg || !script.hasAttribute("nomodule");
  if (type === "" || (type === null && !language)) return classic;
  const kind = type ?? `text/${language}`;
  if (lower(kind) === "module") return true;
  return classic && CLASSIC.has(lower(trim(kind)));
}

/**
 * Whether a value is a javascript: URL as the URL parser reads it, ignoring leading and trailing control characters
 * and spaces and any tabs and line breaks inside it.
 * @param {string} value
 */
function javascriptAddress(value) {
  return /^javascript:/i.test(value.replace(/^[\u0000- ]+|[\u0000- ]+$/g, "").replace(/[\t\n\r]/g, ""));
}

/**
 * Whether a form control is disabled, by its own disabled attribute or by a disabled ancestor fieldset (unless the
 * control is inside that fieldset's first legend).
 * @param {Element} element
 */
function disabled(element) {
  if (element.hasAttribute("disabled")) return true;
  for (let node = element.parentElement; node; node = node.parentElement) {
    if (lower(node.localName) !== "fieldset" || !node.hasAttribute("disabled")) continue;
    const legend = [...node.children].find((child) => lower(child.localName) === "legend");
    if (!legend?.contains(element)) return true;
  }
  return false;
}

/**
 * The form a control submits: the form its form attribute names (null if no form has that id), otherwise the closest
 * ancestor form.
 * @param {Element} element
 */
function formOf(element) {
  const id = element.getAttribute("form");
  if (id === null) return element.closest("form");
  const named = element.ownerDocument.getElementById(id);
  return named && lower(named.localName) === "form" ? named : null;
}

/**
 * The URL an element navigates to when activated, for the elements where a javascript: URL would run: a link's href
 * (in SVG, href before xlink:href), an image map area's href, a form's action, or the formaction of an enabled submit
 * button that has a form.
 * @param {Element} element @param {string} tag
 * @returns {string | null}
 */
function addressOf(element, tag) {
  if (element.namespaceURI === SVG) return tag === "a" ? element.getAttribute("href") ?? element.getAttribute("xlink:href") : null;
  const name = ADDRESSES.get(tag);
  if (!name) return null;
  if (tag === "area" && !element.closest("map")) return null;
  if (tag === "button" || tag === "input") {
    const type = lower(element.getAttribute("type") ?? "");
    const submits = tag === "button" ? type !== "button" && type !== "reset" : type === "submit" || type === "image";
    if (!submits || disabled(element) || !formOf(element)) return null;
  }
  return element.getAttribute(name);
}

/**
 * Whether a frame runs its own scripts: its srcdoc page has scripts (inspected up to MAX_FRAMES deep), or otherwise its
 * src is a javascript: URL. A frame whose sandbox does not allow scripts runs none, and a javascript: src counts only
 * if the sandbox also allows the same origin (the URL runs only in the page's own origin).
 * @param {Element} frame @param {string} tag @param {(page: string) => Document} parse @param {number} depth
 */
function frameRuns(frame, tag, parse, depth) {
  const sandbox = tag === "iframe" ? frame.getAttribute("sandbox") : null;
  const allows = sandbox === null ? null : lower(sandbox).split(/[\t\n\f\r ]+/);
  if (allows && !allows.includes("allow-scripts")) return false;
  const srcdoc = tag === "iframe" ? frame.getAttribute("srcdoc") : null;
  if (srcdoc !== null) return depth < MAX_FRAMES && executableScripts(parse(srcdoc), parse, depth + 1);
  return (!allows || allows.includes("allow-same-origin")) && javascriptAddress(frame.getAttribute("src") ?? "");
}

/**
 * Whether a parsed page has scripts a browser (Chromium) would run: a <script> that runs (not data such as
 * application/ld+json, importmap or speculationrules), an event handler attribute (onclick=…), a javascript: URL in a
 * link, a form or a frame, or a frame's srcdoc page with any of these.
 * @param {Document} document @param {(page: string) => Document} parse for a frame's srcdoc @param {number} [depth]
 * @returns {boolean}
 */
export function executableScripts(document, parse, depth = 0) {
  // where scripts run, a browser parses the content of a <noscript> as text only
  const inert = document.querySelector("noscript") ? (/** @type {Element} */ node) => node.closest("noscript") !== null : () => false;
  for (const script of document.querySelectorAll("script")) {
    if (!inert(script) && scriptRuns(script)) return true;
  }
  for (const element of document.querySelectorAll("*")) {
    if (inert(element)) continue;
    const tag = lower(element.localName);
    for (const attribute of element.attributes) {
      const name = lower(attribute.name);
      if (HANDLERS.has(name) || OWN_HANDLERS.get(tag)?.includes(name)) return true;
    }
    const address = addressOf(element, tag);
    if (address !== null && javascriptAddress(address)) return true;
    if ((tag === "iframe" || tag === "frame") && element.namespaceURI !== SVG && frameRuns(element, tag, parse, depth)) return true;
  }
  return false;
}

/**
 * @param {Document} document the parsed page
 * @param {string} url the page's URL, against which relative links are resolved
 * @returns {{title: string, text: string}}
 */
export function readable(document, url) {
  const title = squeeze(titleOf(document)?.textContent ?? ""); // truncated where used, after any credential is removed
  // Reads <main> if it contains text, otherwise the only <article>, otherwise the whole page.
  const main = document.querySelector("main");
  const articles = document.querySelectorAll("article");
  for (const root of [main, articles.length === 1 ? articles[0] : null]) {
    if (root && visible(root)) {
      const text = textOf(root, url);
      if (text) return { title, text };
    }
  }
  return { title, text: textOf(document, url) };
}

/**
 * @param {ParentNode} root
 * @param {string} url
 */
function textOf(root, url) {
  /** @type {string[]} */
  const lines = [];
  let line = "";
  const flush = () => {
    const said = squeeze(line);
    if (said) lines.push(said);
    line = "";
  };
  const gap = () => {
    flush();
    if (lines.length && lines[lines.length - 1] !== "") lines.push("");
  };

  /**
   * The text of an element as one run, with links as [text](URL).
   * @param {Element} element @param {number} depth @param {boolean} [lists] whether to include nested lists
   * @returns {string}
   */
  const words = (element, depth, lists = true) => {
    if (depth > MAX_DEPTH) return "";
    let out = "";
    for (const child of element.childNodes) {
      if (child.nodeType === 3 && !invisible(element)) out += child.nodeValue ?? "";
      if (child.nodeType !== 1 || skipped(/** @type {Element} */ (child))) continue;
      const inner = /** @type {Element} */ (child);
      if (!lists && LISTS.has(inner.localName)) continue;
      if (inner.localName === "a") out += link(inner, depth + 1);
      else if (INLINE.has(inner.localName)) out += words(inner, depth + 1); // a <b> inside a word adds no space
      else out += ` ${words(inner, depth + 1)} `;
    }
    return out;
  };

  /** @param {Element} anchor @param {number} depth */
  const link = (anchor, depth) => {
    const label = squeeze(words(anchor, depth));
    const address = absolute(anchor.getAttribute("href"), url);
    return label && address ? `[${label}](${address})` : label;
  };

  /**
   * Preformatted text unchanged, including line breaks, without its hidden content.
   * @param {Element} element @param {number} depth
   * @returns {string}
   */
  const raw = (element, depth) => {
    if (depth > MAX_DEPTH) return "";
    let out = "";
    for (const child of element.childNodes) {
      if (child.nodeType === 3) out += invisible(element) ? "" : child.nodeValue ?? "";
      else if (child.nodeType === 1 && !skipped(/** @type {Element} */ (child))) {
        const inner = /** @type {Element} */ (child);
        out += inner.localName === "br" ? "\n" : raw(inner, depth + 1);
      }
    }
    return out;
  };

  /** @param {Element} list @param {number} depth */
  const items = (list, depth) => {
    if (depth > MAX_DEPTH) return;
    let n = 0;
    for (const item of list.children) {
      if (item.localName !== "li" || skipped(item)) continue;
      n += 1;
      flush();
      const said = squeeze(words(item, depth + 1, false)); // the item's own text; its nested lists are added after it
      if (said) lines.push(`${"  ".repeat(Math.min(depth, 20))}${list.localName === "ol" ? `${n}.` : "-"} ${said}`);
      for (const sub of item.children) if (LISTS.has(sub.localName) && !skipped(sub)) items(sub, depth + 1);
    }
  };

  /** @param {Element} table @param {number} depth */
  const rows = (table, depth) => {
    for (const row of table.querySelectorAll("tr")) {
      if (row.closest("table") !== table || !visible(row, table)) continue;
      const cells = [...row.children].filter((cell) => (cell.localName === "td" || cell.localName === "th") && !skipped(cell));
      const said = cells.map((cell) => squeeze(words(cell, depth + 1)));
      if (said.some(Boolean)) lines.push(said.join(" | "));
    }
  };

  /** @param {ParentNode} node @param {number} depth */
  const walk = (node, depth) => {
    if (depth > MAX_DEPTH) return;
    for (const child of node.childNodes) {
      if (child.nodeType === 3) {
        if (!invisible(/** @type {Node} */ (node))) line += child.nodeValue ?? "";
        continue;
      }
      if (child.nodeType !== 1) continue;
      const element = /** @type {Element} */ (child);
      const name = element.localName;
      if (skipped(element)) continue;
      if (/^h[1-6]$/.test(name)) {
        gap();
        const said = squeeze(words(element, depth + 1));
        // the heading's anchor ({#id}), so that a link can point to it, taken from the heading's id, an id inside it, or
        // its own "#" link
        const own = element.getAttribute("id") || element.querySelector("[id]")?.getAttribute("id")
          || /^#(.+)$/.exec(element.querySelector('a[href^="#"]')?.getAttribute("href") ?? "")?.[1] || "";
        const place = /^[\w.:%-]{1,100}$/.test(own) ? ` {#${own}}` : "";
        if (said) lines.push(`${"#".repeat(Number(name[1]))} ${said}${place}`);
        gap();
      } else if (name === "a") {
        const marker = element.hasAttribute("href") ? "" : element.getAttribute("name") || element.getAttribute("id") || "";
        // an anchor a link can point to (old pages mark sections this way), written as {#name}
        if (marker && /^[\w.:%-]{1,100}$/.test(marker) && !squeeze(element.textContent ?? "")) line += ` {#${marker}} `;
        else line += link(element, depth + 1);
      } else if (name === "br") {
        flush();
      } else if (LISTS.has(name)) {
        gap();
        items(element, 0);
        gap();
      } else if (name === "table") {
        gap();
        rows(element, depth + 1);
        gap();
      } else if (name === "pre") {
        gap();
        lines.push(raw(element, depth + 1).replace(/\s+$/, "")); // one entry, regardless of the number of lines
        gap();
      } else if (BLOCKS.has(name)) {
        gap();
        walk(element, depth + 1);
        gap();
      } else {
        walk(element, depth + 1); // inline elements such as <span>, <b> and <em> continue the current line
      }
    }
  };

  walk(root, 0);
  flush();
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * The page's title: the first <title> that belongs to the document itself, not one inside an SVG, a skipped element
 * or any hidden element (a hidden head or root included).
 * @param {Document} document
 * @returns {Element | undefined}
 */
function titleOf(document) {
  return [...document.querySelectorAll("title")].find((title) => {
    if (hides(title)) return false;
    for (let node = title.parentNode; node && node.nodeType === 1; node = node.parentNode) {
      const element = /** @type {Element} */ (node);
      const frame = element.localName === "head" || element.localName === "html"; // where a title belongs
      if (frame ? hides(element) : skipped(element)) return false;
    }
    return true;
  });
}

/**
 * Whether neither the element nor any ancestor below `top` (by default, any ancestor) is skipped.
 * @param {Element} element
 * @param {ParentNode | null} [top]
 */
function visible(element, top = null) {
  for (let node = /** @type {Node | null} */ (element); node && node !== top && node.nodeType === 1; node = node.parentNode) {
    if (skipped(/** @type {Element} */ (node))) return false;
  }
  return true;
}

/** Whether an element is left out: content a human reader would skip, or hidden content. @param {Element} element */
function skipped(element) {
  if ((element.localName === "header" || element.localName === "footer") && within(element, SECTIONS)) return hides(element);
  return SKIP.has(element.localName) || hides(element);
}

/** Elements whose <header> and <footer> descendants belong to them, not to the page (HTML's sectioning content). */
const SECTIONS = new Set(["article", "section", "main", "aside"]);

/** Whether any of an element's ancestors has one of these names. @param {Element} element @param {Set<string>} names */
function within(element, names) {
  for (let node = element.parentNode; node && node.nodeType === 1; node = node.parentNode) {
    if (names.has(/** @type {Element} */ (node).localName)) return true;
  }
  return false;
}

/**
 * Whether an element hides itself and all its descendants (no descendant can be shown again). That is the case for
 * display: none in its own style attribute; where its style sets no display (not even inherit or revert), for the
 * hidden attribute or a tag the browser does not display (UNDISPLAYED); and for content-visibility: hidden (also the
 * one hidden=until-found implies) on an element that is not inline. visibility works differently, see invisible.
 * @param {Element} element
 */
export function hides(element) {
  const declared = styled(element, "display");
  const display = displayOf(element, declared);
  if (display === "none") return true;
  const until = (element.getAttribute("hidden") ?? "").toLowerCase() === "until-found";
  if (!declared && ((element.hasAttribute("hidden") && !until) || UNDISPLAYED.has(element.localName))) return true;
  const content = styled(element, "content-visibility") || (until ? "hidden" : "");
  return content === "hidden" && (display ? contained(display) : CONTAINED.has(element.localName));
}

/** Whether content-visibility applies to an element with this display, as in Chromium. @param {string} display */
function contained(display) {
  const parts = display.split(" ");
  return !UNCONTAINED.has(display) && !parts.includes("table")
    && !((parts.includes("ruby") || parts.includes("math")) && !parts.includes("block"))
    && !(parts.includes("inline") && parts.every((part) => part === "inline" || part === "flow" || part === "list-item"));
}

/**
 * An element's display from its own style attribute, or "" where that leaves the tag's default display (inherit is
 * treated the same way).
 * @param {Element} element @param {string} [display] the display from its style attribute, if already known
 */
export function displayOf(element, display = styled(element, "display")) {
  return display === "initial" || display === "unset" ? "inline" : GLOBAL.has(display) ? "" : display;
}

/**
 * Cache of whether visibility hides an element's text, filled as elements are checked; a descendant's own visibility
 * can make its text visible again.
 * @type {WeakMap<Element, boolean>}
 */
const unseen = new WeakMap();
/**
 * Whether the text in an element is hidden by visibility (hidden or collapse). Children inherit visibility unless their
 * own style sets it again (visible).
 * @param {Node | null} node the element (for a document, the result is false)
 */
export function invisible(node) {
  /** @type {Element[]} */
  const chain = [];
  let hidden = false;
  for (let at = node; at && at.nodeType === 1; at = at.parentNode) {
    const element = /** @type {Element} */ (at);
    const known = unseen.get(element);
    if (known !== undefined) {
      hidden = known;
      break;
    }
    chain.push(element);
    const said = styled(element, "visibility");
    if (said === "initial" || (said && !GLOBAL.has(said))) {
      hidden = said === "hidden" || said === "collapse";
      break;
    }
  }
  for (const element of chain) unseen.set(element, hidden);
  return hidden;
}

/** The single-keyword CSS display values. A multi-keyword value ("inline flex", "list-item block") consists of an
 *  outside keyword, an inside keyword and list-item, each at most once, in any order (list-item only with flow or
 *  flow-root). */
const DISPLAYS = new Set(["block", "inline", "flow", "flow-root", "table", "flex", "grid", "ruby", "math",
  "list-item", "table-row-group", "table-header-group", "table-footer-group", "table-row", "table-cell", "table-column-group",
  "table-column", "table-caption", "ruby-base", "ruby-text", "ruby-base-container", "ruby-text-container", "contents", "none",
  "inline-block", "inline-table", "inline-flex", "inline-grid", "-webkit-box", "-webkit-inline-box"]);
const OUTSIDE = new Set(["block", "inline"]);
const INSIDE = new Set(["flow", "flow-root", "table", "flex", "grid", "ruby", "math"]);
/** @param {string} value */
function displayed(value) {
  if (DISPLAYS.has(value)) return true;
  const parts = value.split(" ");
  const outside = parts.filter((part) => OUTSIDE.has(part)).length;
  const inside = parts.filter((part) => INSIDE.has(part));
  const item = parts.filter((part) => part === "list-item").length;
  return parts.length <= 3 && outside + inside.length + item === parts.length && outside <= 1 && inside.length <= 1 && item <= 1
    && (item ? inside.every((part) => part === "flow" || part === "flow-root") : outside === 1 && inside.length === 1);
}
/** @type {Record<string, (value: string) => boolean>} the validity check for each property's value */
const VALID = {
  display: displayed,
  visibility: (value) => value === "visible" || value === "hidden" || value === "collapse",
  "content-visibility": (value) => value === "visible" || value === "hidden" || value === "auto",
};
/** CSS-wide keywords, valid for every property (and for all, which sets every property to one of them). */
const GLOBAL = new Set(["inherit", "initial", "unset", "revert", "revert-layer"]);

/** CSS text with its escapes replaced by the characters they represent (\6f and \o become o). @param {string} text */
function unescaped(text) {
  return text.replace(/\\(?:([0-9a-f]{1,6})[ \t\n\r\f]?|([^\n0-9a-f]))/gi, (_, hex, char) => {
    if (char !== undefined) return char;
    const code = parseInt(hex, 16);
    return code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? "\ufffd" : String.fromCodePoint(code);
  });
}

/**
 * A style attribute's declarations, split at each ; outside strings and brackets. A comment outside a string is read
 * as a space. @param {string} style
 */
function declarations(style) {
  /** @type {string[]} */
  const out = [];
  let current = "";
  let quote = "";
  let depth = 0;
  for (let at = 0; at < style.length; at++) {
    const c = style[at];
    if (c === "\\") {
      current += style.slice(at, at + 2);
      at++;
      continue;
    }
    if (quote) {
      if (c === quote) quote = "";
    } else if (c === "/" && style[at + 1] === "*") {
      const end = style.indexOf("*/", at + 2);
      at = end === -1 ? style.length : end + 1;
      current += " ";
      continue;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "(" || c === "[" || c === "{") depth++;
    else if ((c === ")" || c === "]" || c === "}") && depth) depth--;
    else if (c === ";" && !depth) {
      out.push(current);
      current = "";
      continue;
    }
    current += c;
  }
  out.push(current);
  return out;
}

/**
 * A property's value as set by an element's own style attribute, in lower case. Returns "" where the style does not
 * set it, and a CSS-wide keyword such as initial unchanged. An !important declaration takes precedence over one
 * without; otherwise the last declaration applies. A declaration whose value is not valid for the property is ignored,
 * as browsers do. all sets every property.
 * @param {Element} element @param {"display" | "visibility" | "content-visibility"} property
 */
export function styled(element, property) {
  const style = element.getAttribute("style");
  if (!style) return "";
  let value = "";
  let important = false;
  for (const declaration of declarations(style)) {
    const [, name, said, bang] = /^\s*([^:]+?)\s*:([\s\S]*?)(!\s*important)?\s*$/i.exec(declaration) ?? [];
    const named = name === undefined ? "" : unescaped(name).toLowerCase();
    if ((named !== property && named !== "all") || (important && !bang)) continue;
    const given = unescaped(said).trim().toLowerCase().replace(/\s+/g, " ");
    if (!GLOBAL.has(given) && (named === "all" || !VALID[property](given))) continue;
    value = given;
    important = Boolean(bang);
  }
  return value;
}

/**
 * A link's URL made absolute, if it is an http(s) URL of at most MAX_ADDRESS characters. A link to a location on this
 * page is returned as its fragment only (#id, at most 101 characters).
 * @param {string | null} href
 * @param {string} base
 */
function absolute(href, base) {
  if (!href) return "";
  try {
    const target = new URL(href, base);
    if (target.protocol !== "http:" && target.protocol !== "https:") return "";
    const here = new URL(base);
    // a link to a location on this page is kept as its fragment only (#id), so an index or a table of contents still
    // shows where its entries point
    if (target.hash && target.href.split("#")[0] === here.href.split("#")[0]) return target.hash.length <= 101 ? target.hash : "";
    return target.href.length <= MAX_ADDRESS ? target.href : "";
  } catch {
    return "";
  }
}

/** @param {string} words */
function squeeze(words) {
  return words.replace(/\s+/g, " ").trim();
}
