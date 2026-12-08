// @ts-check
/**
 * Shows a PDF, Word, Excel or PowerPoint file in the panel in the form the agent reads it (digpdf's HTML). The file
 * stays open in the document frame while the view exists (one copy is sent there) and is released when the view closes.
 *
 * digpdf's HTML is parsed with linkedom (the page's own HTML parser would break its policy) and rebuilt from the
 * elements and attributes that digpdf 0.4.0 writes. Nothing in it runs scripts, loads resources, applies its own styles
 * or navigates elsewhere, except a web link that the user clicks, and content hidden on the page (data-hidden, and
 * everything inside it) is left out. A page is built when it comes near the view. A PDF's figures are rendered from
 * their bounding box, and the images a file contains are extracted from it, when they come into view, two at a time. An
 * Excel file with more than one sheet shows one sheet at a time, selected with tabs. A PowerPoint file with more than one
 * slide shows one slide at a time, selected with a bar above the view (previous, next, a list of the slides) or the
 * left and right arrow keys. When the sheet or slide changes, or the view closes, its pending work stops and its
 * images' object URLs are revoked.
 */

import { imageType } from "../core/images.js";
import { answerView, el } from "./dom.js";
import { clearMarks, flash, heading, holds, markText, pin } from "./reveal.js";
import { text } from "./strings.js";
import { words } from "../search/core.js";

/** @typedef {import("../runtime/sandbox.js").DocumentHandle} DocumentHandle */
/**
 * @typedef {{page: number, name: string, hidden: boolean}} Part   an Excel sheet or a PowerPoint slide. page: its page
 *   number; name: a sheet's name (data-name) or a slide's title (its first heading); hidden: whether a slide is hidden
 *   in the slide show
 */
/**
 * @typedef {{controller: AbortController, urls: Set<string>, jobs: WeakMap<Element, Job>, waiting: HTMLImageElement[],
 *            loading: number, images: IntersectionObserver, pages: IntersectionObserver}} Run   the work in progress
 *   for what is currently drawn
 * @typedef {{page: number, box: string} | {sha: string}} Job   a box of a PDF page to render, or an image by its SHA-256
 */

/** The elements digpdf writes. Any other element is unwrapped (its text is kept), or left out with its text (DROPPED). */
const TAGS = new Set(["div", "span", "img", "table", "tbody", "tr", "td", "br", "ul", "ol", "li", "pre", "b", "i", "u", "s",
  "sup", "sub", "a"]);
const DROPPED = new Set(["head", "title", "meta", "link", "base", "style", "script", "template", "noscript", "iframe",
  "frame", "object", "embed", "svg", "math", "form", "input", "button", "select", "textarea", "canvas", "audio", "video"]);
const SHA = /^[0-9a-f]{64}$/;
const RASTER = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp"]);
const AT_ONCE = 2; // images loaded concurrently (the document frame processes one at a time)
const MAX_DEPTH = 64; // the content of elements nested deeper than this is left out
const NEAR_PAGES = 10; // a place at most this many pages away is scrolled to smoothly
const TOP_LINE = 48; // px below the view's top; the page at this line is in view (a card scrolled to the top starts above it)
const MAX_TITLE = 60; // maximum characters of a slide's title in the list of slides
let views = 0; // a counter for the ids of each view's sheet tabs

/** linkedom, loaded the first time a document is shown. @type {Promise<any> | null} */
let linkedom = null;
function parser() {
  linkedom ??= import("../../vendor/linkedom/worker.js");
  linkedom.catch(() => {
    linkedom = null;
  });
  return linkedom;
}

/** A box on digpdf's 0-1000 grid ("x0,y0,x1,y1"), or null if it is not one. @param {string | null} value */
function boxOf(value) {
  const found = /^(\d{1,4}),(\d{1,4}),(\d{1,4}),(\d{1,4})$/.exec(value ?? "");
  if (!found) return null;
  const [x0, y0, x1, y1] = found.slice(1).map(Number);
  return x1 <= 1000 && y1 <= 1000 && x0 < x1 && y0 < y1 ? `${x0},${y0},${x1},${y1}` : null;
}

/** An attribute value as a whole number from 1 to `max`, or 0 if it is not one. @param {string | null} value @param {number} max */
function count(value, max) {
  const n = Number(value);
  return /^\d{1,7}$/.test(value ?? "") && n >= 1 && n <= max ? n : 0;
}

/** A placeholder for a visual or an image that cannot be shown: a notice, with the image's description. @param {string} alt */
function unavailable(alt) {
  return el("div", { class: "ui-doc-unavailable" }, el("span", {}, text.docVisualUnavailable),
    alt ? el("span", { class: "ui-doc-alt" }, alt) : null);
}

/** Whether an element is hidden (data-hidden, hidden); it is left out with all its content. @param {Element} element */
function unseen(element) {
  return element.hasAttribute("hidden") || element.hasAttribute("data-hidden");
}

/** The visible text of a source element (without hidden or dropped elements). @param {Element} element */
function shownText(element) {
  let out = "";
  /** @type {Node[]} */
  const stack = [element];
  while (stack.length) {
    const node = /** @type {Node} */ (stack.pop());
    if (node.nodeType === 3) {
      out += node.nodeValue ?? "";
      continue;
    }
    if (node.nodeType !== 1) continue;
    const child = /** @type {Element} */ (node);
    if (child !== element && (unseen(child) || DROPPED.has(child.localName))) continue;
    if (child.localName === "br") out += "\n";
    if (child.localName === "img") out += ` ${child.getAttribute("alt") ?? ""} `; // an image's description (alt), as search reads it
    const children = [...child.childNodes];
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
    if (child.localName === "div" || child.localName === "li" || child.localName === "td") out += " ";
  }
  return out;
}

/**
 * The pages of digpdf's HTML, in order: each div[data-page] (with a number not used before) that is not inside a
 * hidden element (unseen) or a dropped element (DROPPED). @param {Document} document @returns {Map<number, Element>}
 */
function pagesOf(document) {
  /** @type {Map<number, Element>} */
  const pages = new Map();
  /** @type {Element[]} the document's top-level elements (more than one when the HTML has no <html>) */
  const stack = [...document.childNodes].filter((node) => node.nodeType === 1).reverse().map((node) => /** @type {Element} */ (node));
  while (stack.length) {
    const element = /** @type {Element} */ (stack.pop());
    if (unseen(element) || DROPPED.has(element.localName)) continue;
    if (element.localName === "div" && element.hasAttribute("data-page")) {
      const n = count(element.getAttribute("data-page"), 1_000_000);
      if (n && !pages.has(n)) pages.set(n, element);
      continue; // not searched further: everything inside belongs to this page
    }
    const children = [...element.children];
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
  }
  return pages;
}

/**
 * A slide's title: the text of its first visible level-1 heading (data-head="1") that has text, on one line, truncated
 * to MAX_TITLE characters (ending in …); "" if there is none. @param {Element} page
 */
function slideTitle(page) {
  /** @type {Element[]} */
  const stack = [...page.children].reverse();
  while (stack.length) {
    const element = /** @type {Element} */ (stack.pop());
    if (unseen(element) || DROPPED.has(element.localName)) continue;
    if (element.getAttribute("data-head") === "1") {
      const title = [...shownText(element).replace(/\s+/g, " ").trim()];
      if (title.length) return title.length > MAX_TITLE ? `${title.slice(0, MAX_TITLE - 1).join("").trimEnd()}…` : title.join("");
    }
    const children = [...element.children];
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
  }
  return "";
}

/**
 * A heading's section: the heading and the blocks after it, up to the next heading of the same or a higher level
 * (without running headers and footers). @param {Element} head @returns {Element[]}
 */
function sectionOf(head) {
  const level = (/** @type {Element} */ element) => Number(/** @type {HTMLElement} */ (element).dataset.level) || 1;
  const section = [head];
  for (let next = head.nextElementSibling; next; next = next.nextElementSibling) {
    if (next.matches(".ui-doc-h") && level(next) <= level(head)) break;
    if (!next.matches(".ui-doc-running")) section.push(next);
  }
  return section;
}

/**
 * Whether a slide is hidden in the slide show. digpdf marks each shape of such a slide hidden, with "slide" among the
 * reasons (data-hidden="slide", or joined with + to other reasons). @param {Element} page
 */
function slideHidden(page) {
  return [...page.querySelectorAll("[data-hidden]")].some((element) => (element.getAttribute("data-hidden") ?? "").split("+").includes("slide"));
}

export class DocView {
  /**
   * @param {{open: (bytes: ArrayBuffer, name: string) => DocumentHandle, path: string, bytes: ArrayBuffer, pdf: boolean}} options
   *   open: opens the file in the document frame and returns its handle (Sandbox.openDocument). pdf: whether the file
   *   is a PDF (its figures are rendered from their bounding box).
   */
  constructor({ open, path, bytes, pdf }) {
    this.path = path;
    this.pdf = pdf;
    this.slides = /\.pptx$/i.test(path);
    this.sheets = /\.xlsx$/i.test(path);
    this.handle = open(bytes, path);
    /** The view itself, which scrolls. */
    this.element = el("div", { class: "ui-doc" });
    /** An Excel file's sheets, as tabs above the view (when it has more than one). */
    this.tabs = el("div", { class: "ui-doc-tabs", role: "tablist", "aria-label": text.docSheets, hidden: true });
    this.tabs.addEventListener("keydown", (event) => this.#tabKey(event));
    /** A PowerPoint file's slides, as a bar above the view (when it has more than one): previous, a list of slides, next. */
    this.previous = el("button", { type: "button", class: "icon-button ui-doc-step", "aria-label": text.docSlidePrevious }, "‹");
    this.next = el("button", { type: "button", class: "icon-button ui-doc-step", "aria-label": text.docSlideNext }, "›");
    this.slideAt = el("span", { class: "ui-doc-slide-at", "aria-hidden": "true" });
    this.slidePick = /** @type {HTMLSelectElement} */ (el("select", { class: "ui-doc-slide-pick", "aria-label": text.docSlidePick }));
    const slideBox = el("div", { class: "ui-doc-slide" }, this.slideAt, this.slidePick);
    this.nav = el("div", { class: "ui-doc-nav", role: "group", "aria-label": text.docSlideNav, hidden: true },
      this.previous, slideBox, this.next);
    // Chromium matches :focus-visible on a <select> focused by a click, so the box shows the focus ring only for keyboard
    // focus (is-pointer)
    this.slidePick.addEventListener("pointerdown", () => slideBox.classList.add("is-pointer"));
    this.slidePick.addEventListener("keydown", () => slideBox.classList.remove("is-pointer"));
    this.slidePick.addEventListener("blur", () => slideBox.classList.remove("is-pointer"));
    this.previous.addEventListener("click", () => this.#step(-1));
    this.next.addEventListener("click", () => this.#step(1));
    this.slidePick.addEventListener("change", () => this.#activate(Number(this.slidePick.value)));
    /** The element shown in the panel: the sheet tabs or the slide bar, and the view. */
    this.root = el("div", { class: "ui-doc-frame" }, this.tabs, this.nav, this.element);
    if (this.slides) this.root.addEventListener("keydown", (event) => this.#slideKey(event));
    this.id = `ui-doc-${++views}`;
    /** An Excel file's sheets or a PowerPoint file's slides, in order, once read; with more than one, one at a time is shown. @type {Part[]} */
    this.parts = [];
    /** The sheet or slide shown when one at a time is shown (0 before one is shown). */
    this.active = 0;
    /** The page given to show(); page() returns it until the cards are drawn. */
    this.asked = 0;
    /** The number of places requested so far (reveal); only the latest request is carried out. */
    this.reveals = 0;
    /** Releases the pin that holds a place in the view (reveal, show), so that the view no longer scrolls back to it. @type {(() => void) | null} */
    this.unpin = null;
    /** @type {Run | null} */
    this.run = null;
    /** The file's pages as digpdf wrote them (linkedom elements), by number, once read. @type {Promise<Map<number, Element>> | null} */
    this.sources = null;
    /** The same pages, once they are read. @type {Map<number, Element>} */
    this.pages = new Map();
    /** The page cards, by number. @type {Map<number, HTMLElement>} */
    this.cards = new Map();
    /** The cards whose page is built. @type {WeakSet<HTMLElement>} */
    this.built = new WeakSet();
    /** The pages' visible text, computed when first needed (reveal searches it for a passage). @type {Map<number, string>} */
    this.texts = new Map();
    /** Resolves when the view is drawn (its cards in place). @type {Promise<void>} */
    this.ready = Promise.resolve();
    this.closed = false;
    this.element.addEventListener("click", (event) => {
      const jump = event.target instanceof Element ? event.target.closest(".ui-doc-jump") : null;
      if (jump instanceof HTMLElement) void this.reveal({ page: Number(jump.dataset.toPage) });
    });
  }

  /** Draws the view at a page (the first page if none is given). @param {number} [at] */
  show(at) {
    this.unpin?.();
    const run = this.#begin();
    this.asked = at ?? 0;
    this.element.replaceChildren(el("p", { class: "ui-hint" }, text.docReading));
    this.ready = this.#agent(run, at).then(() => {
      if (this.run === run && at) this.#goTo(at);
    }, (/** @type {unknown} */ error) => {
      if (this.run !== run || run.controller.signal.aborted) return;
      const message = error instanceof Error ? error.message : String(error);
      // digpdf reads a file that it cannot open as an Office file as a PDF. For an Office file, the error message is
      // kept, folded, under a line that says which kind of file could not be read.
      const said = this.pdf ? null : this.slides ? text.docUnreadableSlides : this.sheets ? text.docUnreadableSheets : text.docUnreadable;
      this.element.replaceChildren(said ? el("div", { class: "ui-hint" }, answerView(said, message))
        : el("p", { class: "ui-hint" }, text.docError(this.path, message)));
    });
    return this.ready;
  }

  /**
   * The page in view: the sheet or slide shown, when one at a time is shown; otherwise the page at the top of the view
   * (the last card that starts above a line just below the view's top). Before the cards are drawn, it is the page
   * given to show() (0 if none), so that a view closed while it reads its file is shown again at that page.
   */
  page() {
    if (!this.cards.size) return this.asked;
    if (this.parts.length > 1) return this.active;
    const top = this.element.getBoundingClientRect().top + TOP_LINE;
    let at = 0;
    for (const [n, card] of this.cards) {
      if (card.getBoundingClientRect().top > top) break;
      at = n;
    }
    return at || (this.cards.size ? /** @type {number} */ (this.cards.keys().next().value) : 0);
  }

  /** Closes the view: its pending work stops, its images' object URLs are revoked, and the document frame releases the file. */
  close() {
    if (this.closed) return;
    this.closed = true;
    this.unpin?.();
    this.#end();
    this.handle.close();
    this.element.replaceChildren();
    this.tabs.replaceChildren();
    this.tabs.hidden = true;
    this.slidePick.replaceChildren();
    this.nav.hidden = true;
    this.cards.clear();
  }

  /**
   * Scrolls to a place and flashes it: a page (by its number, data-page, or an Excel sheet by its name) and a passage
   * on it. When the file has the given page, that page is the place, and q is searched for on it only. q is first
   * matched against the page's headings, ignoring case and runs of white space (a heading with the same text, otherwise
   * the only heading that contains it); the place is then the heading's section (the heading and what follows it on
   * the page, up to the next heading of the same or a higher level). Otherwise q is highlighted where it occurs (with
   * `each`, its individual words when the whole passage is not found), and the place is the block that contains the
   * first highlight. Without q, or when q is not found there, the place is the page. Without a page (or with one the
   * file does not have), the pages are searched for q: their headings first, then their text. The place is held in
   * position while the pages and images around it are drawn (pin), until the user scrolls, clicks or types in the view
   * or another place is shown. A place requested while this one waits is shown instead of it.
   * @param {{page?: number, sheet?: string, q?: string, each?: boolean}} where
   * @returns {Promise<{page: number, found: boolean} | null>} the page shown, and whether everything requested (the
   *   page, q) was found; null if nothing was shown (the view closed, or another place was requested meanwhile)
   */
  async reveal({ page, sheet, q = "", each = false }) {
    const turn = ++this.reveals; // a place requested later, while this one waits, takes precedence
    this.unpin?.(); // releases the pin of the place shown last
    await this.ready;
    if (turn !== this.reveals || this.closed || !this.cards.size) return null;
    clearMarks(this.element);
    const query = q.trim();
    const named = sheet && this.sheets ? (this.parts.find((one) => one.name === sheet)?.page ?? 0) : 0;
    const placeFound = (!page || this.pages.has(page)) && (!sheet || named > 0);
    let at = page && this.pages.has(page) ? page : named;
    if (!at && query) at = this.#find(query, each);
    if (!at) return { page: this.page(), found: false };
    const from = this.page();
    if (this.parts.length > 1) this.#activate(at);
    else this.#buildThrough(at);
    const card = this.cards.get(at);
    if (!card) return null;
    const { target, block, flashed, found } = this.#placeIn(card, at, query, each);
    this.unpin = pin(target, block, this.element, { smooth: this.parts.length < 2 && Math.abs(at - from) <= NEAR_PAGES });
    flash(flashed);
    return { page: at, found: placeFound && found };
  }

  /**
   * The first page whose headings, otherwise whose text, contain q (with `each`, as a last resort, the first page that
   * contains one of its words); 0 if none.
   * @param {string} q @param {boolean} each
   */
  #find(q, each) {
    const order = [...this.pages.keys()];
    return order.find((n) => this.#headingOn(n, q)) ?? order.find((n) => this.#holds(n, this.pages, q, false))
      ?? (each ? order.find((n) => this.#holds(n, this.pages, q, true)) : undefined) ?? 0;
  }

  /** Whether one of page n's visible headings (data-head) matches q (see heading). @param {number} n @param {string} q */
  #headingOn(n, q) {
    const source = this.pages.get(n);
    if (!source) return false;
    const heads = [...source.querySelectorAll("[data-head]")].filter((element) => !element.closest("[hidden], [data-hidden]"))
      .map((element) => shownText(element));
    return heading(heads, q) >= 0;
  }

  /**
   * The place on a page's card: the section under the heading that matches q, otherwise the block that contains q's
   * first highlight, otherwise the card. @param {HTMLElement} card @param {number} n @param {string} q @param {boolean} each
   * @returns {{target: Element, block: ScrollLogicalPosition, flashed: Element[], found: boolean}}
   */
  #placeIn(card, n, q, each) {
    const body = card.querySelector(".ui-doc-body");
    if (!body) return { target: card, block: "start", flashed: [card], found: true };
    if (!q) return { target: card, block: "start", flashed: [body], found: true }; // the page, scrolled to with its number
    const heads = [...body.querySelectorAll(".ui-doc-h")];
    const at = heading(heads.map((head) => head.textContent ?? ""), q);
    if (at >= 0) return { target: heads[at], block: "start", flashed: sectionOf(heads[at]), found: true };
    const marks = markText(body, q, { each });
    if (marks.length) {
      const block = marks[0].closest("li, .ui-doc-body > *") ?? marks[0];
      return { target: marks[0], block: "center", flashed: [block], found: true };
    }
    // the page contains q only where nothing can be highlighted (an image's description), so the page is the place
    return { target: card, block: "start", flashed: [body], found: this.#holds(n, this.pages, q, each) };
  }

  /**
   * Shows another sheet or slide when one at a time is shown. The previous one's work stops and its images' object URLs
   * are revoked.
   * @param {number} n
   */
  #activate(n) {
    if ((n === this.active && this.cards.has(n)) || !this.pages.has(n) || this.closed) return;
    this.#mount(this.#begin(), n);
  }

  /**
   * Builds a sheet or slide immediately as the only card in the view, and selects the sheet's tab or updates the slide
   * bar. Focus inside the card being replaced moves to the view. @param {Run} run @param {number} n
   */
  #mount(run, n) {
    this.unpin?.();
    this.active = n;
    const card = this.#card(n);
    this.cards.set(n, card);
    const focused = document.activeElement !== this.element && this.element.contains(document.activeElement);
    this.element.replaceChildren(card);
    if (focused) this.element.focus({ preventScroll: true });
    if (this.run === run) this.#build(card, n);
    this.element.scrollTop = 0;
    if (this.slides) {
      this.#drawSlideAt(n);
      return;
    }
    this.element.setAttribute("aria-labelledby", `${this.id}-${n}`);
    for (const tab of /** @type {NodeListOf<HTMLElement>} */ (this.tabs.querySelectorAll("[role='tab']"))) {
      const on = tab.dataset.page === String(n);
      tab.setAttribute("aria-selected", String(on));
      tab.tabIndex = on ? 0 : -1;
      if (on) tab.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }

  /**
   * Draws the slide bar's list of slides (each with its number and title, or "Slide n" without a title, and whether it
   * is hidden in the slide show). The view becomes focusable, so that after a click on a slide the arrow keys move
   * between slides.
   */
  #drawNav() {
    this.slidePick.replaceChildren(...this.parts.map(({ page, name, hidden }) =>
      el("option", { value: String(page) }, text.docSlideOption(page, name, hidden))));
    this.nav.hidden = false;
    this.element.tabIndex = 0;
  }

  /**
   * Updates the slide bar for slide n: its position ("n of total"), the list's selection, and previous and next
   * disabled at the ends.
   * @param {number} n
   */
  #drawSlideAt(n) {
    const at = this.parts.findIndex((one) => one.page === n);
    this.slideAt.textContent = text.docSlideAt(at + 1, this.parts.length);
    this.slidePick.value = String(n);
    this.previous.setAttribute("aria-disabled", String(at <= 0));
    this.next.setAttribute("aria-disabled", String(at >= this.parts.length - 1));
  }

  /** Shows the slide before or after the current one (nothing before the first or after the last). @param {number} by -1 or 1 */
  #step(by) {
    const at = this.parts.findIndex((one) => one.page === this.active);
    const to = at < 0 ? undefined : this.parts[at + by];
    if (to) this.#activate(to.page);
  }

  /**
   * The left and right arrow keys in the view or its bar move to the previous or next slide, except with a modifier
   * key, in a field or a list, in a table wider than the view (it scrolls horizontally; a click in it focuses it), or
   * when another handler already used the key.
   * @param {KeyboardEvent} event
   */
  #slideKey(event) {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    if (event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey || this.parts.length < 2) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest("input, textarea, select, [contenteditable]")) return;
    const table = target?.closest(".ui-doc-table");
    if (table && table.scrollWidth > table.clientWidth) return;
    event.preventDefault();
    this.#step(event.key === "ArrowRight" ? 1 : -1);
  }

  /** Draws the tabs of a workbook's sheets (each labeled with its name, otherwise its number). */
  #drawTabs() {
    this.tabs.replaceChildren(...this.parts.map(({ page, name }) => {
      const tab = el("button", { type: "button", role: "tab", class: "ui-doc-tab", id: `${this.id}-${page}`,
        "aria-controls": this.id, "aria-selected": "false", tabindex: "-1", "data-page": String(page) }, name || text.docPage(page));
      tab.addEventListener("click", () => this.#activate(page));
      return tab;
    }));
    this.tabs.hidden = false;
    this.element.id = this.id;
    this.element.setAttribute("role", "tabpanel");
  }

  /** The arrow keys move between the sheet tabs, wrapping from the last to the first and back, as in any tab list. @param {KeyboardEvent} event */
  #tabKey(event) {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    const at = this.parts.findIndex((one) => one.page === this.active);
    if (at < 0) return;
    event.preventDefault();
    const next = this.parts[(at + (event.key === "ArrowRight" ? 1 : -1) + this.parts.length) % this.parts.length];
    this.#activate(next.page);
    /** @type {HTMLElement | null} */ (this.tabs.querySelector(`[data-page="${next.page}"]`))?.focus();
  }

  /** Shows page n again where it was (show): at the top of the view, held there (pin). @param {number} n */
  #goTo(n) {
    if (this.parts.length > 1) this.#activate(n);
    else this.#buildThrough(n);
    const card = this.cards.get(n);
    if (card) this.unpin = pin(card, "start", this.element);
  }

  /**
   * Builds the pages from the first through page n and the page after it (their text; their images are still loaded
   * when they come into view), so that the place on page n does not move afterwards. @param {number} n
   */
  #buildThrough(n) {
    for (const [k, card] of this.cards) {
      if (k > n + 1) break;
      this.#build(card, k);
    }
  }

  /** Whether a page's visible text contains a passage (or, with each, one of its words). @param {number} n @param {Map<number, Element>} sources @param {string} q @param {boolean} each */
  #holds(n, sources, q, each) {
    let shown = this.texts.get(n);
    if (shown === undefined) {
      const source = sources.get(n);
      shown = source ? shownText(source) : "";
      this.texts.set(n, shown);
    }
    if (holds(shown, q)) return true;
    if (!each) return false;
    const found = new Set(words(shown));
    return words(q).some((word) => found.has(word));
  }

  /** Ends the previous work and starts new work for what is drawn. @returns {Run} */
  #begin() {
    this.#end();
    /** @type {Run} */
    const run = {
      controller: new AbortController(), urls: new Set(), jobs: new WeakMap(), waiting: [], loading: 0,
      images: new IntersectionObserver((entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          run.images.unobserve(entry.target);
          run.waiting.push(/** @type {HTMLImageElement} */ (entry.target));
        }
        this.#pump(run);
      }, { root: this.element, rootMargin: "300px 0px" }),
      pages: new IntersectionObserver((entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const card = /** @type {HTMLElement} */ (entry.target);
          run.pages.unobserve(card);
          this.#build(card, Number(card.dataset.page));
        }
      }, { root: this.element, rootMargin: "100% 0px" }),
    };
    this.run = run;
    this.cards = new Map();
    return run;
  }

  /** Stops the current work: queued images are dropped, images still loading are not used, object URLs are revoked. */
  #end() {
    const run = this.run;
    if (!run) return;
    this.run = null;
    run.controller.abort();
    run.images.disconnect();
    run.pages.disconnect();
    run.waiting.length = 0;
    for (const url of run.urls) URL.revokeObjectURL(url);
    run.urls.clear();
  }

  /** The file's pages, read once (digpdf's HTML, parsed). @param {Run} run @returns {Promise<Map<number, Element>>} */
  #read(run) {
    this.sources ??= (async () => {
      const [html, { DOMParser }] = await Promise.all([this.handle.html(), parser()]);
      const document = new DOMParser().parseFromString(html, "text/html");
      const pages = pagesOf(document);
      this.pages = pages;
      this.parts = this.sheets ? [...pages].map(([page, source]) => ({ page, name: source.getAttribute("data-name") ?? "", hidden: false }))
        : this.slides ? [...pages].map(([page, source]) => ({ page, name: slideTitle(source), hidden: slideHidden(source) })) : [];
      return pages;
    })();
    this.sources.catch(() => {
      this.sources = null; // read again on the next call
    });
    return untilAborted(this.sources, run.controller.signal);
  }

  /**
   * A page's card: the page (ui-doc-body), under its number for a PDF or Word file (a sheet or slide has no number above
   * it). @param {number} n
   */
  #card(n) {
    return el("section", { class: "ui-doc-page", "data-page": String(n) },
      this.sheets || this.slides ? null : el("h2", { class: "ui-doc-page-head" }, text.docPage(n)), el("div", { class: "ui-doc-body" }));
  }

  /**
   * Draws the view as the agent reads the file: a card for each page, built when it comes near the view. A workbook with
   * more than one sheet or a deck with more than one slide shows one of them (the one requested, otherwise the one shown
   * last, otherwise the first) with its sheet tabs or slide bar.
   * @param {Run} run @param {number} [at]
   */
  async #agent(run, at) {
    const sources = await this.#read(run);
    if (this.run !== run) return;
    if (this.slides && !sources.size) {
      this.element.replaceChildren(el("p", { class: "ui-hint" }, text.docNoSlides));
      return;
    }
    if (this.parts.length > 1) {
      if (this.sheets) this.#drawTabs();
      else this.#drawNav();
      const first = this.parts[0].page;
      this.#mount(run, at && sources.has(at) ? at : this.active && sources.has(this.active) ? this.active : first);
      return;
    }
    const cards = [...sources.keys()].map((n) => {
      const card = this.#card(n);
      this.cards.set(n, card);
      return card;
    });
    this.element.replaceChildren(...cards);
    for (const card of cards) run.pages.observe(card);
  }

  /** Builds a page's content into its card (once). @param {HTMLElement} card @param {number} n */
  #build(card, n) {
    const run = this.run;
    if (!run || this.built.has(card)) return;
    this.built.add(card);
    card.classList.add("is-built");
    run.pages.unobserve(card);
    const source = this.pages.get(n);
    const body = card.querySelector(".ui-doc-body");
    if (source && body) body.replaceChildren(...this.#children(source, run, n, 0));
  }

  /**
   * A source element's children, rebuilt from the allowed elements and attributes.
   * @param {Element} source @param {Run} run @param {number} page @param {number} depth @returns {Node[]}
   */
  #children(source, run, page, depth) {
    if (depth > MAX_DEPTH) return [];
    /** @type {Node[]} */
    const out = [];
    for (const child of source.childNodes) {
      if (child.nodeType === 3) out.push(document.createTextNode(child.nodeValue ?? ""));
      else if (child.nodeType === 1) out.push(...this.#element(/** @type {Element} */ (child), run, page, depth + 1));
    }
    return out;
  }

  /**
   * One source element, rebuilt: an element from the allowed set with only the attributes used here, each validated;
   * nothing for hidden content.
   * @param {Element} source @param {Run} run @param {number} page @param {number} depth @returns {Node[]}
   */
  #element(source, run, page, depth) {
    const tag = source.localName;
    if (unseen(source) || DROPPED.has(tag)) return [];
    const inner = () => this.#children(source, run, page, depth);
    if (!TAGS.has(tag)) return inner(); // unwrapped: its content is kept
    switch (tag) {
      case "div": {
        const head = count(source.getAttribute("data-head"), 6);
        if (head) return [el(`h${Math.min(6, head + 2)}`, { class: "ui-doc-h", "data-level": String(head) }, ...inner())];
        if (source.hasAttribute("data-visual")) return [this.#visual(source, run, page, inner())];
        const running = source.hasAttribute("data-header") || source.hasAttribute("data-footer");
        return [el("div", { class: running ? "ui-doc-running" : "ui-doc-block" }, ...inner())];
      }
      case "span":
        return [el("span", { class: source.hasAttribute("data-field") ? "ui-doc-field" : undefined }, ...inner())];
      case "img":
        return this.#images(source, run, page);
      case "a": {
        const href = source.getAttribute("href") ?? "";
        const to = /^#page=([1-9]\d{0,6})$/.exec(href);
        if (to) return [el("button", { type: "button", class: "ui-doc-jump", "data-to-page": to[1] }, ...inner())];
        let url = null;
        try {
          url = /^https?:\/\//i.test(href) ? new URL(href) : null;
        } catch { /* not a valid URL */ }
        return [url ? el("a", { href: url.href, target: "_blank", rel: "noopener noreferrer" }, ...inner()) : el("span", {}, ...inner())];
      }
      case "table": // focusable in a deck, so that after a click in it, it receives the arrow keys (#slideKey)
        return [el("div", { class: "ui-doc-table", tabindex: this.slides ? "0" : undefined }, el("table", {}, ...inner()))];
      case "tr":
        return [el("tr", { class: source.hasAttribute("data-head") ? "ui-doc-head-row" : undefined }, ...inner())];
      case "td": {
        const span = { colspan: count(source.getAttribute("colspan"), 1000), rowspan: count(source.getAttribute("rowspan"), 65535) };
        return [el("td", { colspan: span.colspan > 1 ? String(span.colspan) : undefined, rowspan: span.rowspan > 1 ? String(span.rowspan) : undefined },
          ...inner())];
      }
      case "ol": {
        const start = /^-?\d{1,9}$/.test(source.getAttribute("start") ?? "") ? source.getAttribute("start") ?? undefined : undefined;
        return [el("ol", { start }, ...inner())];
      }
      case "li": {
        const value = /^-?\d{1,9}$/.test(source.getAttribute("value") ?? "") ? source.getAttribute("value") ?? undefined : undefined;
        return [el("li", { value }, ...inner())];
      }
      default: // tbody, br, ul, pre, b, i, u, s, sup, sub: the same element, without attributes
        return [el(tag, {}, ...inner())];
    }
  }

  /**
   * A region that digpdf marks as a visual (a figure, a chart, a page it could not read). In a PDF, it is rendered from
   * its bounding box when it comes into view, followed by the text digpdf found in it. A visual that cannot be rendered
   * (an Office chart) is shown with a notice that it is unavailable.
   * @param {Element} source @param {Run} run @param {number} page @param {Node[]} inner
   */
  #visual(source, run, page, inner) {
    const box = boxOf(source.getAttribute("data-bbox"));
    const figure = el("figure", { class: "ui-doc-visual" });
    if (this.pdf && box) figure.append(this.#lazy(run, { page, box }, ""));
    else figure.append(unavailable(""));
    if (inner.some((node) => (node.textContent ?? "").trim())) figure.append(el("div", { class: "ui-doc-visual-text" }, ...inner));
    return figure;
  }

  /**
   * An image. In a PDF, it is rendered from its bounding box on the page; in an Office file, each image listed by its
   * SHA-256 is extracted from the file.
   * @param {Element} source @param {Run} run @param {number} page @returns {Node[]}
   */
  #images(source, run, page) {
    const alt = (source.getAttribute("alt") ?? "").trim();
    const box = boxOf(source.getAttribute("data-bbox"));
    if (this.pdf && box) return [this.#lazy(run, { page, box }, alt)];
    const shas = (source.getAttribute("data-sha256") ?? "").split(/\s+/).filter((sha) => SHA.test(sha));
    if (!shas.length) return [unavailable(alt)];
    return shas.map((sha) => this.#lazy(run, { sha }, alt));
  }

  /** An image that is loaded when it comes into view. @param {Run} run @param {Job} job @param {string} alt */
  #lazy(run, job, alt) {
    const img = /** @type {HTMLImageElement} */ (el("img", { class: "ui-doc-img is-loading", alt, draggable: "false" }));
    run.jobs.set(img, job);
    run.images.observe(img);
    return img;
  }

  /** Loads the images in view, AT_ONCE at a time. @param {Run} run */
  #pump(run) {
    while (this.run === run && run.loading < AT_ONCE && run.waiting.length) {
      const img = /** @type {HTMLImageElement} */ (run.waiting.shift());
      const job = run.jobs.get(img);
      if (!job) continue;
      run.loading++;
      void this.#load(run, img, job).finally(() => {
        run.loading--;
        this.#pump(run);
      });
    }
  }

  /** @param {Run} run @param {HTMLImageElement} img @param {Job} job */
  async #load(run, img, job) {
    const { signal } = run.controller;
    /** @type {Blob | null} */
    let blob = null;
    try {
      const bytes = "sha" in job ? await this.handle.held(job.sha, signal) : await this.handle.image(job.page, job.box, signal);
      if (this.run !== run) return; // another sheet or slide is shown, or the view closed: the image is not used
      const type = "sha" in job ? imageType(bytes) : "image/png";
      if (type && RASTER.has(type)) blob = new Blob([bytes], { type });
      else if (type === "image/svg+xml") {
        const svg = await passiveSvg(new TextDecoder().decode(bytes));
        if (this.run !== run) return;
        blob = svg ? new Blob([svg], { type }) : null;
      }
    } catch {
      if (this.run !== run) return;
    }
    if (!blob) {
      img.replaceWith(unavailable(img.alt));
      return;
    }
    const url = URL.createObjectURL(blob);
    run.urls.add(url);
    img.addEventListener("load", () => img.classList.remove("is-loading"), { once: true });
    img.addEventListener("error", () => this.run === run && img.replaceWith(unavailable(img.alt)), { once: true });
    img.src = url;
  }
}

/** A promise that rejects when the signal aborts. @template T @param {Promise<T>} promise @param {AbortSignal} signal @returns {Promise<T>} */
function untilAborted(promise, signal) {
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

// ---------------------------------------------------------------------------------------------------------------
// SVG images, reduced to what renders. An SVG opened on its own (in a separate tab, from the image's context menu) is a
// page of this site, so nothing that runs scripts, loads resources, links or animates is kept.

const SVG_TAGS = new Set(["svg", "g", "defs", "symbol", "use", "title", "desc", "path", "rect", "circle", "ellipse", "line",
  "polyline", "polygon", "text", "tspan", "textPath", "linearGradient", "radialGradient", "stop", "pattern", "clipPath", "mask",
  "marker", "filter", "feBlend", "feColorMatrix", "feComponentTransfer", "feComposite", "feConvolveMatrix",
  "feDiffuseLighting", "feDisplacementMap", "feDistantLight", "feDropShadow", "feFlood", "feFuncA", "feFuncB", "feFuncG",
  "feFuncR", "feGaussianBlur", "feMerge", "feMergeNode", "feMorphology", "feOffset", "fePointLight", "feSpecularLighting",
  "feSpotLight", "feTile", "feTurbulence"]);
const SVG_UNWRAPPED = new Set(["a", "switch"]); // the element is left out, its content kept
const SVG_NS = "http://www.w3.org/2000/svg";
const XLINK_NS = "http://www.w3.org/1999/xlink";
const MAX_SVG_CHARS = 5_000_000;

/**
 * The attributes kept: those that define where and how a shape is drawn (geometry, transforms, paint, text, gradients,
 * patterns, clips, masks, markers, filter primitives), and a link within the image (href, #id). No style, class, event
 * handler or cursor.
 */
const SVG_ATTRIBUTES = new Set([
  "id", "x", "y", "x1", "y1", "x2", "y2", "cx", "cy", "r", "rx", "ry", "fx", "fy", "fr", "width", "height", "d", "points",
  "viewBox", "preserveAspectRatio", "version", "transform", "pathLength", "href", "xlink:href", "xml:space",
  "fill", "fill-opacity", "fill-rule", "stroke", "stroke-width", "stroke-opacity", "stroke-linecap", "stroke-linejoin",
  "stroke-miterlimit", "stroke-dasharray", "stroke-dashoffset", "opacity", "color", "display", "visibility", "overflow",
  "clip-path", "clip-rule", "mask", "filter", "marker-start", "marker-mid", "marker-end", "paint-order", "vector-effect",
  "shape-rendering", "text-rendering", "image-rendering", "color-interpolation", "color-interpolation-filters",
  "isolation", "mix-blend-mode", "transform-origin", "stop-color", "stop-opacity", "flood-color", "flood-opacity",
  "lighting-color", "font-family", "font-size", "font-size-adjust", "font-weight", "font-style", "font-variant",
  "font-stretch", "text-anchor", "text-decoration", "dominant-baseline", "alignment-baseline", "baseline-shift",
  "letter-spacing", "word-spacing", "writing-mode", "direction", "unicode-bidi", "dx", "dy", "rotate", "textLength",
  "lengthAdjust", "startOffset", "method", "spacing", "side", "gradientUnits", "gradientTransform", "spreadMethod",
  "offset", "patternUnits", "patternContentUnits", "patternTransform", "clipPathUnits", "maskUnits", "maskContentUnits",
  "markerUnits", "markerWidth", "markerHeight", "refX", "refY", "orient", "filterUnits", "primitiveUnits", "in", "in2",
  "result", "mode", "operator", "k1", "k2", "k3", "k4", "type", "values", "tableValues", "slope", "intercept",
  "amplitude", "exponent", "stdDeviation", "edgeMode", "scale", "xChannelSelector", "yChannelSelector", "radius",
  "order", "kernelMatrix", "divisor", "bias", "targetX", "targetY", "kernelUnitLength", "preserveAlpha", "surfaceScale",
  "diffuseConstant", "specularConstant", "specularExponent", "azimuth", "elevation", "z", "pointsAtX", "pointsAtY",
  "pointsAtZ", "limitingConeAngle", "baseFrequency", "numOctaves", "seed", "stitchTiles",
]);
/** The functions a kept value may use: colours, transforms, filters and clip shapes (none loads anything), and url(#id). */
const SVG_FUNCTIONS = new Set(["url", "rgb", "rgba", "hsl", "hsla", "hwb", "lab", "lch", "oklab", "oklch", "matrix",
  "translate", "scale", "rotate", "skewx", "skewy", "blur", "brightness", "contrast", "drop-shadow", "grayscale",
  "hue-rotate", "invert", "opacity", "saturate", "sepia", "inset", "circle", "ellipse", "polygon"]);
const LOCAL = /^#[\w.:-]+$/; // a reference to an element within the image

/** @param {string} value */
function escapeXml(value) {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/**
 * Whether an attribute is kept: it is in SVG_ATTRIBUTES; a link points only within the image (#id); any other value
 * has no CSS escapes, comments or angle brackets, calls only SVG_FUNCTIONS, and every url() in it points within the
 * image.
 * @param {string} name @param {string} value
 */
function keptAttribute(name, value) {
  if (!SVG_ATTRIBUTES.has(name)) return false;
  if (name === "href" || name === "xlink:href") return LOCAL.test(value.trim());
  if (/[\\<>]|\/\*/.test(value)) return false;
  for (const call of value.matchAll(/([\w-]*)\s*\(/g)) if (!SVG_FUNCTIONS.has(call[1].toLowerCase())) return false;
  for (const found of value.matchAll(/url\s*\(([^)]*)\)/gi)) {
    const target = found[1].trim().replace(/^(['"])(.*)\1$/, "$2");
    if (!LOCAL.test(target)) return false;
  }
  return !/url\s*\([^)]*$/i.test(value); // rejects an unclosed url(
}

/**
 * An SVG image reduced to what renders: its kept elements (SVG_TAGS) and attributes (keptAttribute), and its text; no
 * script, foreignObject, animation, style sheet, image or external link. null if the source is not an SVG image.
 * @param {string} source @returns {Promise<string | null>}
 */
export async function passiveSvg(source) {
  if (source.length > MAX_SVG_CHARS) return null;
  const { DOMParser } = await parser();
  /** @type {Element | null} */
  let root;
  try {
    root = new DOMParser().parseFromString(source, "image/svg+xml").documentElement;
  } catch {
    return null;
  }
  if (!root || root.localName !== "svg") return null;
  let out = "";
  /** @type {[Node, number, boolean][]} node, depth, end tag */
  const stack = [[root, 0, false]];
  while (stack.length) {
    const [node, depth, end] = /** @type {[Node, number, boolean]} */ (stack.pop());
    const element = /** @type {Element} */ (node);
    if (end) {
      out += `</${element.localName}>`;
      continue;
    }
    if (node.nodeType === 3 || node.nodeType === 4) { // text and CDATA, written as escaped text
      out += escapeXml(node.nodeValue ?? "");
      continue;
    }
    if (node.nodeType !== 1 || depth > MAX_DEPTH) continue;
    if (SVG_UNWRAPPED.has(element.localName) && element !== root) {
      const children = [...node.childNodes];
      for (let i = children.length - 1; i >= 0; i--) stack.push([children[i], depth + 1, false]);
      continue;
    }
    if (!SVG_TAGS.has(element.localName)) continue;
    const kept = [...element.attributes].filter(({ name, value }) => keptAttribute(name, value))
      .map(({ name, value }) => ` ${name}="${escapeXml(value)}"`).join("");
    out += `<${element.localName}${element === root ? ` xmlns="${SVG_NS}" xmlns:xlink="${XLINK_NS}"` : ""}${kept}>`;
    stack.push([node, depth, true]);
    const children = [...node.childNodes];
    for (let i = children.length - 1; i >= 0; i--) stack.push([children[i], depth + 1, false]);
  }
  return out;
}
