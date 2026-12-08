// @ts-check
/**
 * The left rail. Its top row has New (a new session) and a search of the sessions (their messages and files,
 * search/sessions.js); when the search is open, its field fills the row and New shows only its icon. Below is every
 * session stored in this browser, grouped by date (each can be renamed or deleted; its title, start and last change
 * show on hover). While a search is active, the hits replace the list, grouped by session (the session with the best
 * hit first), each with its location (a message, or a file and its page) and the query's words highlighted; clicking a
 * hit opens that location. Sessions are plain links (#id), so a middle click opens one in a new tab like any link.
 */

import { groupByDate } from "../core/history.js";
import { words } from "../search/core.js";
import { el, icon } from "./dom.js";
import { MARK } from "./reveal.js";
import { menu } from "./menu.js";
import { text } from "./strings.js";

/** @typedef {import("./menu.js").Menus} Menus */
/** @typedef {import("./theme.js").Theme} Theme */

/** @typedef {import("../core/protocol.js").Session} Session */
/** @typedef {import("../search/sessions.js").Hit} Hit */

const SEARCH_WAIT_MS = 250; // delay after the last key press before the search runs
const MAX_HITS = 50;

const PERIOD_NAMES = { today: text.periodToday, yesterday: text.periodYesterday, week: text.periodWeek, older: text.periodOlder };

export class RailView {
  /**
   * @param {{onOpen: (sessionId: string | null) => void, onRename: (sessionId: string, title: string) => Promise<boolean>,
   *          onDelete: (session: Session) => void, onExport: (session: Session, kind: "session" | "context") => void,
   *          onSearch: (query: string, limit: number) => Promise<Hit[]>, onHit: (hit: Hit, query: string) => void,
   *          menus: Menus}} options
   *   onHit: called when a hit is clicked, to open its location
   */
  constructor({ onOpen, onRename, onDelete, onExport, onSearch, onHit, menus }) {
    this.onOpen = onOpen;
    this.onSearch = onSearch;
    this.onHit = onHit;
    /** @type {Hit[] | null} the hits of the search shown (null when no search was requested or one is in progress) */
    this.hits = null;
    /** The error message of the search shown ("" if it did not fail). */
    this.searchError = "";
    /** The search model's state (SharedModels), which tells what a search in progress waits for. @type {import("../search/embedder.js").ModelState} */
    this.modelState = { phase: "idle" };
    /** The line shown while a search is in progress. */
    this.pending = el("p", { class: "rail-empty" });
    /** Whether files are being indexed (SessionIndex); while they are, a search's hits may be incomplete. */
    this.indexing = false;
    /** The line that shows indexing progress. Its text changes in place, so focus and scroll position are kept. */
    this.indexingLine = el("p", { class: "rail-empty" }, text.searchIndexing(null));
    /**
     * A live region for screen readers. It announces that indexing started while a search is shown, and is emptied when
     * indexing stops. It stays in the page while the list is redrawn, because a live region that is replaced is not
     * announced reliably.
     */
    this.indexingStatus = el("p", { class: "visually-hidden", role: "status", "aria-live": "polite" });
    this.asked = 0; // the number of the latest search; results of older searches are dropped
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    this.searchTimer = undefined;
    this.onRename = onRename;
    this.onDelete = onDelete;
    this.onExport = onExport;
    /** @type {Session[]} */
    this.sessions = [];
    /** @type {string | null} */
    this.current = null;
    this.renaming = "";
    this.menus = menus;
    this.stale = false; // true when the list changed while a menu or a rename was open; redrawn once they close

    const newSession = el("a", { href: "#", class: "rail-new", title: text.newSession, "aria-label": text.newSession },
      icon("plus"), el("span", { class: "rail-new-label" }, text.newSession));
    this.newSession = newSession;
    newSession.addEventListener("click", (event) => {
      if (isPlainClick(event)) {
        event.preventDefault();
        this.onOpen(null);
      }
    });
    this.list = el("nav", { class: "rail-sessions", "aria-label": text.sessions });
    this.query = /** @type {HTMLInputElement} */ (el("input", { type: "search", class: "search", placeholder: text.searchSessions,
      "aria-label": text.searchSessions, autocomplete: "off", spellcheck: "false" }));
    this.query.addEventListener("input", () => this.#searchSoon());
    this.clear = el("button", { type: "button", class: "rail-search-clear", "aria-label": text.clearSearch, title: text.clearSearch }, icon("close"));
    this.clear.addEventListener("click", () => this.#clearSearch());
    this.searchButton = el("button", { type: "button", class: "rail-search-open", "aria-label": text.searchSessions,
      title: text.searchSessions, "aria-expanded": "false" }, icon("search"));
    this.searchButton.addEventListener("click", () => this.#openSearch(true));
    this.field = el("div", { class: "rail-search-field", hidden: true }, icon("search"), this.query, this.clear);
    this.search = el("div", { class: "rail-search" }, this.searchButton, this.field);
    // Escape in the open search (the field or its ×) is handled only by the search; it does not also close the rail.
    this.search.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || this.field.hidden) return;
      event.preventDefault();
      event.stopPropagation();
      this.#clearSearch();
    });
    // When focus leaves the search (the field and its ×) while the field is empty, the row shows New and the search
    // icon again.
    this.search.addEventListener("focusout", (event) => {
      const to = event.relatedTarget instanceof Node ? event.relatedTarget : null;
      if (!this.field.hidden && !this.query.value && !(to && this.search.contains(to))) this.#openSearch(false, false);
    });
    this.row = el("div", { class: "rail-row" }, newSession, this.search);
    this.element = el("div", { class: "rail-inner" },
      el("div", { class: "rail-top" }, brand(), this.row),
      this.list, this.indexingStatus);
  }

  /**
   * Opens the search (the field fills the row, New shows only its icon, the field gets focus) or closes it (focus
   * returns to the search icon, unless it moved elsewhere). @param {boolean} open @param {boolean} [refocus]
   */
  #openSearch(open, refocus = true) {
    this.row.classList.toggle("is-searching", open);
    this.searchButton.setAttribute("aria-expanded", String(open));
    this.searchButton.hidden = open;
    this.field.hidden = !open;
    if (open) this.query.focus();
    else if (refocus) this.searchButton.focus();
  }

  /** Called when a menu closes; redraws now if the list changed while it was open. */
  menuClosed() {
    if (this.stale && !this.renaming) {
      queueMicrotask(() => !this.menus.open && !this.renaming && !document.querySelector("dialog[open]") && this.#draw());
    }
  }

  /**
   * @param {Session[]} sessions
   * @param {string | null} current
   * @param {Set<string>} [working] the sessions whose agent is currently running (marked in the list)
   */
  update(sessions, current, working = new Set()) {
    this.sessions = sessions;
    this.current = current;
    this.working = working;
    // Redrawing would discard a rename being typed, a menu in use, or the button a dialog returns focus to, so the
    // redraw waits until they close.
    if (this.renaming || this.menus.open || document.querySelector("dialog[open]")) this.stale = true;
    else this.#draw();
  }

  #draw() {
    this.stale = false;
    // Focus in the list stays on the same item (for example when a title arrives while the user moves through the list).
    const active = document.activeElement;
    const focused = active && this.list.contains(active) ? active.closest(".rail-item")?.querySelector(".rail-link") : null;
    const kind = active?.classList.contains("rail-more") ? ".rail-more" : ".rail-link";
    const href = focused?.getAttribute("href");
    this.#drawList();
    if (href) {
      const again = /** @type {HTMLElement | null} */ (this.list.querySelector(`a[href="${href}"]`)?.closest(".rail-item")
        ?.querySelector(kind) ?? null);
      again?.focus();
    }
  }

  /**
   * × or Escape: if the field has text, it is emptied (no search remains pending, and the sessions are shown again) and
   * keeps focus; if it is empty, the search closes.
   */
  #clearSearch() {
    if (!this.query.value) {
      this.#openSearch(false);
      return;
    }
    this.query.value = "";
    this.#searchSoon();
    this.query.focus();
  }

  /** Updates the search model's state; a search in progress shows what it waits for. @param {import("../search/embedder.js").ModelState} state */
  setModelState(state) {
    this.modelState = state;
    this.pending.textContent = this.#pendingText();
  }

  #pendingText() {
    const { phase, got = 0, size = 0 } = this.modelState;
    if (phase === "download") return text.searchDownloading(size ? Math.floor((100 * got) / size) : 0);
    if (phase === "start") return text.searchStarting;
    return text.searching;
  }

  /**
   * Called when files start or stop being indexed, or the indexing progress changes; the hits shown include a line about
   * it. When indexing stops, that line is removed immediately and the search shown runs again (the current hits stay
   * until the new ones arrive).
   * @param {boolean} on @param {import("../search/sessions.js").Progress | null} [progress]
   */
  setIndexing(on, progress = null) {
    const ended = this.indexing && !on;
    const started = !this.indexing && on;
    this.indexing = on;
    if (on) this.indexingLine.textContent = text.searchIndexing(progress);
    if (ended && this.indexingLine.isConnected) {
      this.indexingLine.remove();
      if (!this.list.childElementCount) { // no hits were listed with the line: the repeated search is in progress
        this.pending.textContent = this.#pendingText();
        this.list.replaceChildren(this.pending);
      }
    }
    this.#announce();
    if (!this.query.value.trim() || this.searchError) return;
    if (ended) this.#searchSoon({ again: true });
    else if (started && this.hits) this.#draw();
  }

  /**
   * Runs the search after the last key press; an empty field shows the sessions again.
   * @param {{again?: boolean}} [options] again: the same search is repeated; what is shown stays until its results arrive
   */
  #searchSoon({ again = false } = {}) {
    clearTimeout(this.searchTimer);
    const asked = ++this.asked;
    const query = this.query.value.trim();
    if (!again) this.hits = null;
    this.searchError = "";
    if (!query) {
      this.#draw();
      return;
    }
    if (!again) {
      this.pending.textContent = this.#pendingText();
      this.list.replaceChildren(this.pending);
    }
    this.searchTimer = setTimeout(async () => {
      let hits = /** @type {Hit[]} */ ([]);
      let failed = "";
      try {
        hits = await this.onSearch(query, MAX_HITS);
      } catch (error) {
        failed = error instanceof Error ? error.message : String(error);
      }
      if (asked !== this.asked) return;
      this.hits = failed ? null : hits;
      this.searchError = failed;
      this.#draw();
    }, SEARCH_WAIT_MS);
  }

  /** Sets the screen reader status while indexing runs and a search is shown, and empties it otherwise. */
  #announce() {
    const said = this.indexing && this.query.value.trim() && !this.searchError ? text.searchIndexing(null) : "";
    if (this.indexingStatus.textContent !== said) this.indexingStatus.textContent = said;
  }

  #drawList() {
    this.#announce();
    const query = this.query.value.trim();
    if (query) {
      if (this.searchError) {
        const retry = el("button", { type: "button", class: "button button-small" }, text.retry);
        retry.addEventListener("click", () => {
          this.query.focus(); // the search this button starts removes the button
          this.#searchSoon();
        });
        this.list.replaceChildren(el("div", { class: "rail-empty rail-failed", role: "alert" }, el("p", {}, this.searchError), retry));
      } else if (this.hits?.length) {
        this.list.replaceChildren(...this.#hitGroups(this.hits, query), ...(this.indexing ? [this.indexingLine] : []));
      } else if (this.hits) {
        this.list.replaceChildren(this.indexing ? this.indexingLine : el("p", { class: "rail-empty" }, text.noHits));
      }
      return;
    }
    if (!this.sessions.length) {
      this.list.replaceChildren(el("p", { class: "rail-empty" }, text.noSessions));
      return;
    }
    const groups = groupByDate(this.sessions, new Date());
    this.list.replaceChildren(...groups.map(({ period, sessions }) => {
      const id = `period-${period}`;
      return el("section", { class: "rail-group", "aria-labelledby": id },
        el("h2", { id, class: "rail-period" }, PERIOD_NAMES[period]),
        el("ul", {}, ...sessions.map((session) => this.#item(session))));
    }));
  }

  /**
   * The hits grouped by session: the sessions in the order of their best hit (the hits arrive best first), each with its
   * title and its number of hits. @param {Hit[]} hits @param {string} query
   */
  #hitGroups(hits, query) {
    /** @type {Map<string, Hit[]>} */
    const sessions = new Map();
    for (const hit of hits) sessions.set(hit.session, [...(sessions.get(hit.session) ?? []), hit]);
    const terms = new Set(words(query));
    return [...sessions].map(([id, mine], i) => {
      const head = `rail-hits-${i}`;
      return el("section", { class: `rail-hit-group${id === this.current ? " is-current" : ""}`, "aria-labelledby": head },
        el("h2", { id: head, class: "rail-hit-session" }, el("span", { class: "rail-hit-title" }, mine[0].sessionTitle || text.untitled),
          el("span", { class: "rail-hit-count" }, text.searchHitsCount(mine.length))),
        el("ul", { class: "rail-hits" }, ...mine.map((hit) => this.#hit(hit, query, terms))));
    });
  }

  /** @param {Hit} hit @param {string} query @param {Set<string>} terms the query's words */
  #hit(hit, query, terms) {
    const link = el("a", { href: `#${hit.session}`, class: "rail-hit" }, whereOf(hit), el("span", { class: "rail-hit-text" }, ...marked(hit.snippet, terms)));
    link.addEventListener("click", (event) => {
      if (isPlainClick(event)) {
        event.preventDefault();
        this.onHit(hit, query);
      }
    });
    return el("li", { class: "rail-item" }, link);
  }

  /** @param {Session} session */
  #item(session) {
    const title = session.title || text.untitled;
    if (this.renaming === session.id) return el("li", { class: "rail-item is-renaming" }, this.#renameForm(session, title));
    const link = el("a", { href: `#${session.id}`, class: "rail-link", title: aboutSession(session, title),
      "aria-current": session.id === this.current ? "page" : undefined }, title);
    link.addEventListener("click", (event) => {
      if (isPlainClick(event)) {
        event.preventDefault();
        this.onOpen(session.id);
      }
    });
    const button = el("button", { type: "button", class: "rail-more", "aria-label": `${text.sessionActions}: ${title}` }, icon("more"));
    const actions = menu([
      [text.rename, () => {
        this.renaming = session.id;
        this.#draw();
      }],
      [text.export, [[text.exportSession, () => this.onExport(session, "session")], [text.exportContext, () => this.onExport(session, "context")]]],
      [text.delete, () => this.onDelete(session)],
    ]);
    this.menus.wire(button, actions);
    const busy = this.working?.has(session.id);
    return el("li", { class: `rail-item menu-anchor${session.id === this.current ? " is-current" : ""}${busy ? " is-working" : ""}`,
      title: busy ? "The agent is working" : undefined }, link, button, actions);
  }

  /**
   * @param {Session} session
   * @param {string} title
   */
  #renameForm(session, title) {
    const input = /** @type {HTMLInputElement} */ (el("input", { type: "text", value: title, maxlength: "200", "aria-label": text.renameLabel }));
    const form = el("form", { class: "rail-rename" }, input);
    let done = false;
    /** @param {boolean} save @param {boolean} refocus (false when the user moved focus elsewhere, on blur) */
    const finish = async (save, refocus = true) => {
      if (done) return;
      done = true;
      const value = input.value.trim();
      this.renaming = "";
      this.#draw(); // shows the old title until the new one is saved (the app redraws with the saved title)
      if (refocus) this.#focusItem(session.id);
      if (save && value && value !== title) await this.onRename(session.id, value);
    };
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      void finish(true);
    });
    input.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        void finish(false);
      }
    });
    // When focus leaves (for example on a click on another session), finish a moment later, so that the click lands on
    // the list before it is redrawn.
    input.addEventListener("blur", () => setTimeout(() => void finish(true, false), 150));
    queueMicrotask(() => {
      input.focus();
      input.select();
    });
    return form;
  }

  /** @param {string} sessionId */
  #focusItem(sessionId) {
    const link = /** @type {HTMLElement | null} */ (this.list.querySelector(`a[href="${`#${sessionId}`}"]`));
    link?.focus();
  }
}

/**
 * A session's title, when it started and, if later, when it last changed, one per line, in the browser's time zone.
 * @param {Session} session @param {string} title
 */
function aboutSession(session, title) {
  const lines = [title];
  if (Number.isFinite(session.created_at)) lines.push(text.sessionStarted(text.dateTime(session.created_at * 1000)));
  if (Number.isFinite(session.updated_at) && Number.isFinite(session.created_at) && session.updated_at > session.created_at) {
    lines.push(text.sessionUpdated(text.dateTime(session.updated_at * 1000)));
  }
  return lines.join("\n");
}

/**
 * The location of a hit: a message, or a file (and a page, slide or sheet of a document).
 * @param {Hit} hit
 */
function whereOf(hit) {
  if (!hit.source.startsWith("file:")) return el("span", { class: "rail-hit-where" }, el("span", { class: "rail-hit-badge" }, text.inMessage));
  const path = hit.source.slice(5);
  const place = /\.xlsx$/i.test(path) ? hit.sheet ?? (hit.page ? text.docPage(hit.page) : "")
    : hit.page ? (/\.pptx$/i.test(path) ? text.docSlide(hit.page) : text.docPage(hit.page)) : "";
  return el("span", { class: "rail-hit-where" }, el("span", { class: "rail-hit-badge rail-hit-file", title: path }, path),
    place ? el("span", { class: "rail-hit-badge" }, place) : null);
}

/**
 * A text with the given words highlighted where they occur as whole words, as text nodes and <mark> elements (nothing
 * is parsed as HTML).
 * @param {string} value @param {Set<string>} terms lower case
 * @returns {Node[]}
 */
function marked(value, terms) {
  /** @type {Node[]} */
  const out = [];
  let at = 0;
  for (const found of value.matchAll(/[\p{L}\p{N}]+/gu)) {
    if (!terms.has(found[0].toLowerCase())) continue;
    const from = /** @type {number} */ (found.index);
    if (from > at) out.push(document.createTextNode(value.slice(at, from)));
    out.push(el("mark", { class: MARK }, found[0]));
    at = from + found[0].length;
  }
  if (at < value.length) out.push(document.createTextNode(value.slice(at)));
  return out;
}

/** @param {MouseEvent} event a click that should stay in this tab (the main button, no modifier key) */
function isPlainClick(event) {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

/**
 * The corner above New: the logo and the name, each as configured in site.json (server/serve.mjs sets them on <html> as
 * data-name, data-logo, data-show-name and data-show-logo); nothing when both are turned off.
 */
function brand() {
  const site = document.documentElement.dataset;
  const name = site.showName !== "0" && text.appName ? text.appName : "";
  const logo = site.showLogo !== "0" && site.logo ? el("img", { src: site.logo, alt: name ? "" : text.appName, draggable: "false" }) : null;
  return logo || name ? el("div", { class: "brand" }, logo, name ? el("span", {}, name) : null) : null;
}
