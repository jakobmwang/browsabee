// @ts-check
/**
 * The transcript of a session: the saved messages and the reply being written.
 * Saved messages are drawn once and kept, keyed by id. The live reply is redrawn at most once per animation frame, and
 * less often when a long reply makes drawing slow. The view follows the newest text only while the user is at the
 * bottom; scrolling up stops it, and a "Jump to latest" button appears. Folded parts (reasoning, tool calls) that the
 * user opened stay open while the reply is redrawn and after it is saved. Reasoning streamed live is labeled with its
 * duration ("Thought for 3 s"); reasoning loaded from history is labeled "Thought".
 *
 * A tool call is a card that shows the call's state in this browser: being written, waiting, running, done (with its
 * duration), failed or stopped. Its code and output are folded. A chart the call returned is shown below the fold as an
 * image (an SVG in an <img> runs no script and loads nothing), both live and after a reload. The card lists what the
 * call did with the session's files (read or wrote a file), each file as a button that opens it; a file the call wrote
 * also gets a line with Run or Show. Consecutive calls with no text between them, in one step or in consecutive steps,
 * are folded into one group (see layout).
 *
 * A press in the transcript (on a fold, a link or a button) is never lost to a redraw. A node removed between pointer
 * down and pointer up receives no click, so while the main button is down in the transcript, nothing in it is redrawn;
 * the changes made meanwhile are drawn after the click.
 */

import { hostOf, parseFetch } from "../core/fetched.js";
import { parseResult } from "../core/runjs.js";
import { copyText, el, icon, watchPress } from "./dom.js";
import { renderMarkdown } from "./markdown-view.js";
import { clearMarks, flash, markText, pin, pinned, unpin } from "./reveal.js";
import { text } from "./strings.js";

/**
 * @typedef {import("../core/session.js").SessionState} SessionState
 * @typedef {import("../core/session.js").Message} Message
 * @typedef {import("../core/session.js").AssistantMessage} AssistantMessage
 * @typedef {import("../core/session.js").ToolView} ToolView
 * @typedef {import("../core/session.js").UserMessage} UserMessage
 * @typedef {import("../core/session.js").CompactionMessage} CompactionMessage
 * @typedef {import("../core/session.js").NoteMessage} NoteMessage
 * @typedef {import("../core/session.js").ClearMessage} ClearMessage
 */

const AT_BOTTOM_PX = 48;

/**
 * Actions the user can take from the transcript: open one of the session's files, edit the last message, and regenerate
 * the last answer.
 * @typedef {{openFile?: (file: {path: string}) => void, editMessage?: (id: string) => void, retry?: () => void,
 *            runs?: () => boolean, system?: () => {prompt: string, tools: string[]}}} Actions
 *   runs: whether the session's HTML files run (scripts on) or are shown as pages. system: the system prompt and the
 *   tools (each "name: description") sent to the model at every step, shown first in the transcript.
 * @typedef {{actions: Actions | null}} View
 */

export class TranscriptView {
  /**
   * @param {HTMLElement} scroller the element that scrolls (the transcript's container)
   * @param {Actions} [actions]
   */
  constructor(scroller, actions) {
    this.scroller = scroller;
    this.element = el("div", { class: "transcript" });
    /** @type {View} */
    this.view = { actions: actions ?? null };
    /** Drawn messages by id, each with the key it was drawn from (keyOf, or the pieces' sigs). @type {Map<string, {node: HTMLElement, key: string}>} */
    this.saved = new Map();
    /** @type {HTMLElement | null} */
    this.liveNode = null;
    this.liveKey = "";
    this.liveIndex = 0;
    this.frame = 0;
    /** @type {ReturnType<typeof setTimeout> | 0} */
    this.timer = 0;
    this.lastDraw = 0;
    this.drawCost = 0;
    this.stick = true;
    /** Keys of the folded parts the user has opened (see foldKey). @type {Set<string>} */
    this.opened = new Set();
    /** The parts already drawn, set only while a redraw runs (see Found). @type {Found | null} */
    this.found = null;
    /** The sig of the Piece each drawn part was drawn from; a part whose sig is unchanged is kept. @type {WeakMap<Element, string>} */
    this.sigs = new WeakMap();
    /** The fold slots in each group of calls, by the group's slot. A fold that is open when it joins a group opens the group. @type {Map<string, Set<string>>} */
    this.groups = new Map();
    /** Seconds of reasoning streamed live, by the reply's index in the transcript. @type {Map<number, number>} */
    this.thought = new Map();
    /** Numbers for the content that the parts are drawn from (see Stamps). */
    this.stamps = new Stamps();
    /** The redraw deferred until the press ends. @type {{state: SessionState | null, change: "live" | "all" | "refresh"} | null} */
    this.held = null;
    this.press = watchPress(this.element, () => this.#release());
    /** Status lines at the end of the transcript for work in progress (images being prepared, a compaction), by their text. @type {Map<string, HTMLElement>} */
    this.loading = new Map();
    this.thinkingSince = 0;
    this.jump = el("button", { type: "button", class: "jump" }, icon("down"), el("span", {}, text.jumpToLatest));
    this.jump.hidden = true;
    // The relative time under each answer is updated every minute (not while the page is hidden) and immediately when
    // the page becomes visible again. Only the text changes; nothing is redrawn.
    const times = () => {
      if (!document.hidden) ageTimes(this.element);
    };
    setInterval(times, 60_000);
    document.addEventListener("visibilitychange", times);
    this.jump.addEventListener("click", () => this.stickToBottom());
    // The position of the fold summary the user clicked, so that the fold opens downward from there.
    /** @type {{node: Element, top: number} | null} */
    this.clicked = null;
    this.element.addEventListener("click", (event) => {
      const summary = event.target instanceof Element ? event.target.closest("summary") : null;
      this.clicked = summary ? { node: summary, top: summary.getBoundingClientRect().top } : null;
    }, true);
    this.element.addEventListener("toggle", (event) => {
      const details = /** @type {HTMLDetailsElement} */ (event.target);
      const key = details.dataset.fold;
      if (key && details.open) this.opened.add(key);
      else if (key) this.opened.delete(key);
      // When the user opens a fold, the view stops following the newest text immediately, and the clicked summary
      // keeps its position on screen, so the fold opens downward. When the user closes one, the view follows again
      // only if it is at the bottom. A fold opened by a redraw (a group that an open card joined) leaves the scroll
      // position unchanged.
      const clicked = this.clicked && details.contains(this.clicked.node) ? this.clicked : null;
      if (!clicked) return;
      this.clicked = null;
      scroller.scrollTop += clicked.node.getBoundingClientRect().top - clicked.top;
      if (details.open) this.stick = false;
      else this.stick = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < AT_BOTTOM_PX;
      this.#showJump();
    }, true); // toggle does not bubble, so listen in the capture phase
    // A chart has its height only after it loads, so the view follows the newest text again on each load.
    this.element.addEventListener("load", () => this.#follow(), true);
    let lastTop = scroller.scrollTop;
    scroller.addEventListener("scroll", () => {
      if (pinned(scroller)) { // while a revealed message is pinned (reveal), the view does not follow the newest text
        lastTop = scroller.scrollTop;
        return;
      }
      const gap = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
      // any upward scroll stops following the newest text; scrolling back to the bottom resumes it
      if (scroller.scrollTop < lastTop - 1) this.stick = false;
      else if (gap < AT_BOTTOM_PX) this.stick = true;
      lastTop = scroller.scrollTop;
      this.#showJump();
    }, { passive: true });
  }

  /**
   * @param {SessionState | null} state
   * @param {"all" | "live"} change
   */
  update(state, change) {
    if (this.press.pressed) {
      this.#hold(state, change);
      return;
    }
    if (change === "live" && state?.run) {
      if (state.run.saved) return; // a replay of what is already on screen
      this.#scheduleLive(state);
      return;
    }
    this.#drawAll(state);
  }

  /**
   * Redraws the agent's steps after a change that their content does not reflect (whether the session's HTML files
   * run, which decides between Run and Show). Their nodes are kept, with the open and focus state inside them.
   * @param {SessionState | null} state
   */
  refresh(state) {
    if (this.press.pressed) {
      this.#hold(state, "refresh");
      return;
    }
    this.sigs = new WeakMap();
    for (const kept of this.saved.values()) if (kept.node.classList.contains("message-assistant")) kept.key = "";
    this.liveKey = "";
    this.#drawAll(state);
  }

  /**
   * Defers a redraw requested while a press is on the transcript until the press ends, keeping the largest change
   * requested (refresh, then all, then live).
   * @param {SessionState | null} state @param {"live" | "all" | "refresh"} change
   */
  #hold(state, change) {
    const rank = { live: 0, all: 1, refresh: 2 };
    this.held = { state, change: this.held && rank[this.held.change] > rank[change] ? this.held.change : change };
  }

  /** Runs the deferred redraw once the press has ended. */
  #release() {
    const held = this.held;
    if (!held || this.press.pressed) return;
    this.held = null;
    if (held.change === "refresh") this.refresh(held.state);
    else this.update(held.state, held.change);
  }

  /**
   * Shows one status line at the end of the transcript for each task in progress ("Preparing images…"). A line is
   * removed when its task ends and the task's result is drawn. Only these lines change; the messages are not redrawn.
   * @param {string[]} list
   */
  setLoading(list) {
    for (const [words, node] of this.loading) {
      if (list.includes(words)) continue;
      node.remove();
      this.loading.delete(words);
    }
    for (const words of list) {
      if (this.loading.has(words)) continue;
      const node = el("div", { class: "ui-told ui-told-loading", role: "status" },
        el("span", { class: "dots", "aria-hidden": "true" }), el("span", {}, words));
      this.loading.set(words, node);
      this.element.append(node);
    }
    this.#follow();
  }

  /** Clears the view when another session is opened, so that no drawn nodes, open folds or reasoning times carry over. */
  forget() {
    unpin(this.scroller);
    this.press.unpress(); // a press in the previous session must not defer drawing the new one
    this.held = null;
    cancelAnimationFrame(this.frame);
    clearTimeout(this.timer);
    this.frame = this.timer = 0;
    this.element.replaceChildren();
    this.loading.clear();
    this.saved.clear();
    this.opened.clear();
    this.groups.clear();
    this.thought.clear();
    this.stamps = new Stamps();
    this.thinkingSince = 0;
    this.liveNode = null;
    this.liveKey = "";
    this.systemNode = null;
    this.systemKey = "";
  }

  /**
   * Scrolls a message to the middle of the view, keeps it there while the content changes size (pin), and flashes it.
   * A passage of its text is highlighted where it occurs (with `each`, its individual words when the whole passage is
   * not found). The view stops following the newest text; a scroll, click or key press by the user releases the pin.
   * @param {string} id the message's id @param {string} [q] @param {{each?: boolean}} [options]
   * @returns {boolean} whether the message is drawn
   */
  reveal(id, q = "", { each = false } = {}) {
    const node = this.saved.get(id)?.node;
    if (!node?.isConnected) return false;
    clearMarks(this.element);
    this.stick = false;
    const areas = [...node.querySelectorAll(".bubble, [data-slot='prose']")];
    /** @type {HTMLElement[]} */
    let marks = [];
    if (q.trim()) {
      for (const area of areas) if (!marks.length) marks = markText(area, q);
      if (!marks.length && each) marks = areas.flatMap((area) => markText(area, q, { each: true }));
    }
    const area = marks[0]?.closest(".bubble, [data-slot='prose']") ?? areas[0] ?? node;
    pin(marks[0] ?? area, "center", this.scroller, { smooth: true });
    flash(area);
    this.#showJump();
    return true;
  }

  /** Follows the newest text from now on (after sending, or on "Jump to latest"). */
  stickToBottom() {
    unpin(this.scroller);
    this.stick = true;
    this.jump.hidden = true;
    this.#follow();
  }

  /**
   * Runs one redraw. A part may move from one step's node to another's (into a group of an earlier step, or out of
   * one); the element that had focus gets it back afterwards.
   * @param {() => void} draw
   */
  #drawing(draw) {
    const active = document.activeElement;
    const focused = active instanceof HTMLElement && this.element.contains(active) ? active : null;
    this.found = new Found(this.element);
    try {
      draw();
    } finally {
      this.found = null;
    }
    if (focused?.isConnected && document.activeElement !== focused) focused.focus({ preventScroll: true });
  }

  /** @param {SessionState | null} state */
  #drawAll(state) {
    this.#drawing(() => this.#all(state));
  }

  /** @param {SessionState | null} state */
  #all(state) {
    cancelAnimationFrame(this.frame);
    clearTimeout(this.timer);
    this.frame = this.timer = 0;
    if (!state) {
      this.element.replaceChildren();
      this.loading.clear();
      this.saved.clear();
      this.liveNode = null;
      return;
    }
    const live = state.run && !state.run.saved ? state.run.live : null;
    // the reply's index comes after the saved messages and after those that could not be saved, so its fold keys
    // differ from theirs
    const liveAt = state.messages.length + state.unsaved.length;
    if (this.liveNode && (!live || this.liveIndex !== liveAt)) {
      // The reply that was being written has been saved. Its node is kept, with the open and focus state inside it.
      const now = state.messages[this.liveIndex];
      if (now?.kind === "assistant" && now.id && !this.saved.has(now.id)) this.saved.set(now.id, { node: this.liveNode, key: this.liveKey });
      this.liveNode.removeAttribute("aria-busy");
      this.liveNode = null;
      this.liveKey = "";
    }
    /** @type {Entry[]} */
    const saved = state.messages.map((message, index) => ({ message, index }));
    /** @type {Entry[]} */
    const unsaved = state.unsaved.map((message, index) => ({ message, index: state.messages.length + index }));
    if (live) {
      this.liveNode ??= el("article", { class: "message message-assistant", "aria-busy": "true" });
      this.liveIndex = liveAt;
      this.#time(live);
      (unsaved.length ? unsaved : saved).push({ message: live, index: this.liveIndex, live: true });
    } else {
      this.thinkingSince = 0; // no reply in progress; a stopped reply must not leave its reasoning timer running
    }
    const keep = new Map();
    const nodes = this.#lay(saved, keep, false);
    if (unsaved.length) {
      // Turns that could not be saved (the session was changed elsewhere) are shown after the saved messages, marked,
      // until the session is loaded again.
      nodes.push(el("p", { class: "unsaved-label" }, text.notSaved), ...this.#lay(unsaved, keep, true));
    }
    this.saved = keep;
    // First in every session, folded: the system prompt and the tools sent to the model at every step.
    const system = state.messages.length ? this.view.actions?.system?.() : null;
    if (system) {
      const key = `${this.stamps.of("system", system.prompt)}:${this.stamps.of("tools", system.tools.join("\n\n"))}`;
      if (this.systemKey !== key) {
        this.systemKey = key;
        this.systemNode = el("article", { class: "ui-told ui-system", "data-slot": "system" },
          el("details", { "data-fold": "system", open: this.opened.has("system") },
            el("summary", { title: "System prompt and tools" },
              el("span", {}, `System prompt · ${system.tools.length} tools`)),
            el("pre", { class: "ui-told-more" }, `${system.prompt}\n\nTools:\n${system.tools.join("\n\n")}`)));
      }
      nodes.unshift(/** @type {HTMLElement} */ (this.systemNode));
    }
    nodes.push(...this.loading.values()); // last, below the reply
    let cursor = this.element.firstChild;
    for (const node of nodes) {
      if (node === cursor) cursor = cursor.nextSibling;
      else this.element.insertBefore(node, cursor);
    }
    while (cursor) {
      const next = cursor.nextSibling;
      cursor.remove();
      cursor = next;
    }
    this.#follow();
  }

  /**
   * The nodes for one part of the transcript (the saved messages, or those that could not be saved). Each message's
   * node is reused when unchanged. An agent's step whose parts are all in a group of an earlier step has no node.
   * @param {Entry[]} entries @param {Map<string, {node: HTMLElement, key: string}>} keep @param {boolean} unsaved
   * @returns {HTMLElement[]}
   */
  #lay(entries, keep, unsaved) {
    const laid = layout(entries, this.view, this.thought, this.stamps);
    /** @type {HTMLElement[]} */
    const nodes = [];
    for (const entry of entries) {
      const { message } = entry;
      if (message.kind !== "assistant") {
        const key = keyOf(message, entry.index, this.stamps);
        const cached = message.id ? this.saved.get(message.id) : undefined;
        const node = cached && cached.key === key ? cached.node : messageNode(message, this.opened, this.view);
        node.classList.toggle("is-unsaved", unsaved); // unmarks a message shown as not saved that was saved after all
        if (message.id) keep.set(message.id, { node, key });
        nodes.push(node);
        continue;
      }
      const pieces = /** @type {Piece[]} */ (laid.get(entry));
      const node = this.#article(entry, pieces, keep);
      if (!entry.live) node.classList.toggle("is-unsaved", unsaved);
      if (pieces.length) nodes.push(node);
    }
    return nodes;
  }

  /**
   * A step's node, updated where its pieces changed.
   * @param {Entry} entry @param {Piece[]} pieces @param {Map<string, {node: HTMLElement, key: string}>} keep
   */
  #article(entry, pieces, keep) {
    const key = pieces.map((piece) => `${piece.slot}=${piece.sig}`).join("|");
    let node;
    let was;
    if (entry.live) {
      node = /** @type {HTMLElement} */ (this.liveNode);
      was = this.liveKey;
      this.liveKey = key;
    } else {
      const cached = entry.message.id ? this.saved.get(entry.message.id) : undefined;
      node = cached?.node ?? el("article", { class: "message message-assistant" });
      was = cached?.key;
      if (entry.message.id) keep.set(entry.message.id, { node, key });
    }
    if (key !== was) {
      const pool = new Pool(node, /** @type {Found} */ (this.found));
      const title = /** @type {Piece} */ ({ kind: "title", entry, slot: "title", sig: "" });
      place(node, [title, ...pieces].flatMap((piece) => this.#make(piece, pool)), pool, this.sigs);
    }
    return node;
  }

  /**
   * A piece's nodes: the existing node if it was drawn from the same sig, otherwise newly drawn nodes.
   * @param {Piece} piece @param {Pool} pool
   * @returns {HTMLElement[]}
   */
  #make(piece, pool) {
    const old = pool.get(piece.slot);
    if (old && this.sigs.get(old) === piece.sig) return [/** @type {HTMLElement} */ (old)];
    if (piece.kind === "group") {
      const items = /** @type {Piece[]} */ (piece.items);
      // when a fold the user opened joins the group, the group opens, so that the fold stays visible
      const before = this.groups.get(piece.slot);
      if (items.some((item) => !before?.has(item.slot) && this.opened.has(item.slot))) {
        this.opened.add(piece.slot);
        if (old instanceof HTMLDetailsElement) old.open = true;
      }
      this.groups.set(piece.slot, new Set(items.map((item) => item.slot)));
      const node = groupNode(piece, this.opened);
      members.set(node, items.flatMap((item) => this.#make(item, pool)));
      this.sigs.set(node, piece.sig);
      return [node];
    }
    const made = pieceNodes(piece, this.opened, this.thought, this.view);
    if (made.length === 1) this.sigs.set(made[0], piece.sig);
    return made;
  }

  /** @param {SessionState} state */
  #scheduleLive(state) {
    if (this.frame || this.timer) return;
    // Long replies take longer to draw, so the next draw waits until three times the last draw's duration has passed
    // since that draw (250 ms at most, so that one slow draw does not hold back updates of the reply for long).
    const wait = Math.min(250, Math.max(0, this.lastDraw + 3 * this.drawCost - performance.now()));
    const draw = () => {
      this.frame = 0;
      if (this.press.pressed) this.#hold(state, "live");
      else if (state.run && this.liveNode) {
        this.#drawLive(state);
        this.#follow();
      }
    };
    if (wait > 16) {
      this.timer = setTimeout(() => {
        this.timer = 0;
        this.frame = requestAnimationFrame(draw);
      }, wait);
    } else {
      this.frame = requestAnimationFrame(draw);
    }
  }

  /**
   * Draws the reply being written and the agent's steps before it, back to the last message that is not the agent's,
   * because a group of calls may continue from those steps into the reply.
   * @param {SessionState} state
   */
  #drawLive(state) {
    this.#drawing(() => this.#live(state));
  }

  /** @param {SessionState} state */
  #live(state) {
    const live = state.run?.live;
    if (!live || !this.liveNode) return;
    this.#time(live);
    const started = performance.now();
    const list = state.unsaved.length ? state.unsaved : state.messages;
    const base = state.unsaved.length ? state.messages.length : 0;
    let from = list.length;
    while (from > 0 && list[from - 1].kind === "assistant") from--;
    /** @type {Entry[]} */
    const entries = list.slice(from).map((message, index) => ({ message, index: base + from + index }));
    entries.push({ message: live, index: this.liveIndex, live: true });
    const laid = layout(entries, this.view, this.thought, this.stamps);
    for (const entry of entries) {
      const pieces = /** @type {Piece[]} */ (laid.get(entry));
      if (!entry.live && !this.saved.has(entry.message.id)) {
        this.#all(state);
        return;
      }
      const node = this.#article(entry, pieces, this.saved);
      if (Boolean(pieces.length) === node.isConnected) continue;
      if (!entry.live) { // a saved step whose node must be added or removed: the whole transcript is redrawn
        this.#all(state);
        return;
      }
      if (pieces.length) this.element.insertBefore(node, this.loading.values().next().value ?? null); // above the status lines
      else node.remove();
    }
    this.lastDraw = performance.now();
    this.drawCost = this.lastDraw - started;
  }

  /**
   * Times the reasoning while it streams, from its first text to the first text or tool call of the reply, or to the
   * end of the reply.
   * @param {AssistantMessage} live
   */
  #time(live) {
    if (this.thought.has(this.liveIndex) || !live.thinking) return;
    const over = Boolean(live.text || live.tools.length || live.status !== "writing");
    const now = performance.now();
    if (!this.thinkingSince) {
      if (!over) this.thinkingSince = now; // first seen after it had ended: not timed ("Thought")
      return;
    }
    if (over) {
      this.thought.set(this.liveIndex, Math.max(1, Math.round((now - this.thinkingSince) / 1000)));
      this.thinkingSince = 0;
    }
  }

  #follow() {
    if (this.stick && !pinned(this.scroller)) this.scroller.scrollTop = this.scroller.scrollHeight;
    this.#showJump();
  }

  /** Shows "Jump to latest" while the view does not follow the newest text and the end of the transcript is not in view. */
  #showJump() {
    const gap = this.scroller.scrollHeight - this.scroller.scrollTop - this.scroller.clientHeight;
    this.jump.hidden = this.stick || gap < AT_BOTTOM_PX;
  }
}

/** The call nodes of a group, by the group's newly drawn node; place() puts them into the group's body. @type {WeakMap<Element, HTMLElement[]>} */
const members = new WeakMap();
/**
 * The value a drawn control acts on (the text a Copy button copies), by node. When place() keeps the existing node in
 * place of a newly drawn one, it moves the value to the existing node.
 * @type {WeakMap<Element, string>}
 */
const subjects = new WeakMap();

/** Selects the parts in a step's node: its direct children, and the children of a group's body among them. */
const PARTS = ":scope > [data-slot], :scope > .ui-group > .ui-group-body > [data-slot]";

/**
 * The parts already drawn (folds and what is shown below them), by slot, for the duration of one redraw: those in any
 * step's node (collected the first time a part is not found in its own step's node), and those removed from a step's
 * node during the redraw. Only slots that contain their step's index ("tool:3:call_1", "thinking:3", "group:3:call_1",
 * "chart:3:call_1") are unique in the transcript.
 */
class Found {
  /** @param {Element} transcript */
  constructor(transcript) {
    this.transcript = transcript;
    /** @type {Map<string, Element> | null} */
    this.placed = null;
    /** @type {Map<string, Element>} */
    this.loose = new Map();
  }

  /** @param {string} slot @returns {Element | undefined} */
  get(slot) {
    if (!slot.includes(":")) return undefined;
    if (!this.placed) {
      this.placed = new Map();
      for (const step of this.transcript.querySelectorAll(":scope > article")) {
        for (const part of step.querySelectorAll(PARTS)) this.placed.set(/** @type {HTMLElement} */ (part).dataset.slot || "", part);
      }
    }
    return this.loose.get(slot) ?? this.placed.get(slot);
  }

  /**
   * Records a part removed from a step's node (and the calls in it, if it is a group), so that another step's node can
   * reuse it.
   * @param {Element} part
   */
  lost(part) {
    for (const one of [part, ...part.querySelectorAll(":scope > .ui-group-body > [data-slot]")]) {
      const slot = /** @type {HTMLElement} */ (one).dataset.slot ?? "";
      if (slot.includes(":")) this.loose.set(slot, one);
    }
  }
}

/** The parts already drawn for one step's node: its own, otherwise those found elsewhere in the transcript (see Found). */
class Pool {
  /** @param {Element} host @param {Found} found */
  constructor(host, found) {
    this.found = found;
    /** @type {Map<string, Element>} */
    this.own = new Map();
    for (const part of host.querySelectorAll(PARTS)) this.own.set(/** @type {HTMLElement} */ (part).dataset.slot || "", part);
  }

  /** @param {string} slot @returns {Element | undefined} */
  get(slot) {
    let part = this.own.get(slot);
    if (!part) {
      part = this.found.get(slot);
      if (part) this.own.set(slot, part);
    }
    return part;
  }
}

/**
 * Updates `host`'s children to match the newly drawn `parts`. Existing elements (found by data-slot in `pool`, also
 * inside a group or in another step's node) are kept and only their contents change, so that a click on a folded part,
 * focus and the open state survive while a reply streams and while calls move into a group.
 * @param {Element} host @param {HTMLElement[]} parts @param {Pool} pool
 * @param {WeakMap<Element, string>} sigs
 */
function place(host, parts, pool, sigs) {
  const wanted = parts.map((part) => {
    const slot = part.dataset.slot || "";
    const old = slot ? pool.get(slot) : undefined;
    const group = members.get(part);
    if (old === part) return part;
    if (!old || old.tagName !== part.tagName || Boolean(group) !== old.classList.contains("ui-group")) {
      if (group) place(/** @type {Element} */ (part.querySelector(":scope > .ui-group-body")), group, pool, sigs);
      return part;
    }
    const sig = sigs.get(part);
    if (sig === undefined) sigs.delete(old);
    else sigs.set(old, sig);
    if (old.tagName === "DETAILS") {
      // the summary and body are updated; the <details> element (its open state, a click in progress) is kept
      const summary = old.querySelector(":scope > summary");
      const fresh = part.querySelector(":scope > summary");
      if (summary && fresh && summary.textContent !== fresh.textContent) summary.textContent = fresh.textContent;
      if (part.className !== old.className) old.className = part.className;
      if (group) {
        place(/** @type {Element} */ (old.querySelector(":scope > .ui-group-body")), group, pool, sigs);
        return old;
      }
      const body = [...old.children].filter((child) => child.tagName !== "SUMMARY");
      const freshBody = [...part.children].filter((child) => child.tagName !== "SUMMARY");
      const same = body.length === freshBody.length
        && body.every((child, i) => child.className === freshBody[i].className && child.textContent === freshBody[i].textContent);
      if (!same) { // left untouched when unchanged, so that a text selection in an open fold survives
        for (const child of body) child.remove();
        old.append(...freshBody);
      }
      return old;
    }
    if (old.outerHTML !== part.outerHTML) return part;
    const subject = subjects.get(part);
    if (subject !== undefined) subjects.set(old, subject);
    return old;
  });
  let cursor = host.firstChild;
  for (const node of wanted) {
    if (node === cursor) {
      cursor = cursor.nextSibling;
    } else {
      host.insertBefore(node, cursor);
    }
  }
  while (cursor) {
    const next = cursor.nextSibling;
    cursor.remove();
    if (cursor instanceof Element) pool.found.lost(cursor); // another step's node may reuse it
    cursor = next;
  }
}

/**
 * The key that decides whether a drawn message (not the agent's; see Piece) is still current.
 * @param {UserMessage | CompactionMessage | ClearMessage | NoteMessage} message @param {number} index @param {Stamps} stamps
 */
function keyOf(message, index, stamps) {
  if (message.kind === "clear") return `k${message.id}`;
  if (message.kind === "user") {
    return `u${stamps.of(`${index}:text`, message.text)}:${stamps.of(`${index}:files`, message.files)}:${stamps.of(`${index}:images`, message.images)}`;
  }
  return message.kind === "compaction" ? `c${message.id}:${stamps.of(`${index}:summary`, message.summary)}` : `n${message.id}:${stamps.of(`${index}:text`, message.text)}`;
}

/**
 * A number for the content at each place in the transcript. The number changes whenever the text (or object) at that
 * place changes, not only when its length changes, so a part replaced by another of the same length is redrawn.
 */
class Stamps {
  constructor() {
    /** @type {Map<string, {value: unknown, n: number}>} */
    this.seen = new Map();
    this.count = 0;
  }

  /** @param {string} place @param {unknown} value text, or an object compared as JSON (the form the session saves) */
  of(place, value) {
    const was = this.seen.get(place);
    if (was && (was.value === value
      || (value && typeof value === "object" && was.value && JSON.stringify(was.value) === JSON.stringify(value)))) {
      was.value = value; // equal: store the object given now, so that later calls with it match by reference
      return was.n;
    }
    this.seen.set(place, { value, n: ++this.count });
    return this.count;
  }
}

/**
 * The key that decides whether a call's card is still current. A result produced in this tab and the stored result
 * count as different (another tab may have stored its own), so the stored one is redrawn.
 * @param {ToolView} t
 */
function toolKey(t) {
  const result = t.result ? `${/** @type {any} */ (t).unsaved ? "here" : "saved"}${t.result.isError ? ":failed" : ""}` : "";
  return `${t.id}:${t.result?.images?.length ?? 0}:${t.preview.length}:${Math.floor((t.received ?? 0) / 1024)}:${t.input ? 1 : 0}:${result}:${t.phase ?? ""}:${!t.input && t.started ? Math.floor((Date.now() - t.started) / 1000) : ""}`;
}

/**
 * A message that is not the agent's.
 * @param {UserMessage | CompactionMessage | ClearMessage | NoteMessage} message
 * @param {Set<string>} opened
 * @param {View} view
 */
function messageNode(message, opened, view) {
  if (message.kind === "note") { // an [Environment] note sent to the model: a short label, and the full text when opened
    const fold = `note:${message.id}`;
    return el("article", { class: "ui-told" },
      el("details", { "data-fold": fold, open: opened.has(fold) },
        el("summary", { title: "Sent to the agent" }, el("span", {}, message.label || "Settings")),
        el("pre", { class: "ui-told-more" }, `[Environment] ${message.text}`)));
  }
  if (message.kind === "clear") return el("article", { class: "ui-compaction ui-cleared" }, el("span", {}, "Context cleared"));
  if (message.kind === "compaction") {
    const before = message.tokensBefore ? ` · ${Math.round(message.tokensBefore / 1000)}k tokens summarized` : "";
    return el("article", { class: "ui-compaction" },
      el("details", {},
        el("summary", {}, `${message.auto ? "Context compacted by itself" : "Context compacted"}${before}`),
        el("p", { class: "ui-note" }, "The model reads this summary in place of the above."),
        el("div", { class: "prose" }, renderMarkdown(message.summary))));
  }
  return el("article", { class: "message message-user" },
    el("h2", { class: "visually-hidden" }, text.you),
    message.images.length ? el("div", { class: "ui-user-images" }, ...message.images.map((image) => thumbnail(image))) : null,
    message.text.trim() ? el("div", { class: "bubble" }, message.text) : null,
    message.files.length ? el("ul", { class: "message-files", "aria-label": text.attachedFiles },
      ...message.files.map((file) => {
        const chip = el("span", { class: "file-chip" }, icon("file"),
          el("span", { class: "file-chip-name" }, file.path), el("span", { class: "file-chip-size" }, text.size(file.size)));
        const open = view.actions?.openFile;
        if (!open) return el("li", { class: "ui-chip-item" }, chip);
        const button = el("button", { type: "button", class: "ui-chip-open", title: `Show ${file.path}` }, chip);
        button.addEventListener("click", () => open({ path: file.path }));
        return el("li", { class: "ui-chip-item" }, button);
      }))
      : null,
    view.actions?.editMessage ? editButton(message.id, view.actions.editMessage) : null);
}

/**
 * The key that identifies a folded part across redraws: a tool call by the reply's index in the transcript and the
 * call's id, reasoning by the reply's index (the same while it streams and after it is saved).
 * @param {"thinking" | "tool"} kind
 * @param {string | number} what
 */
function foldKey(kind, what) {
  return `${kind}:${what}`;
}

/**
 * A message in the transcript with its index there; live marks the reply being written.
 * @typedef {{message: Message, index: number, live?: boolean}} Entry
 * One part of an agent's step as drawn: its reasoning, its text, a call (with what is shown below its card), the
 * answer's buttons, the dots shown before any content arrives, or "Stopped"; or a group of calls. slot identifies its
 * node within the step's node. sig identifies the content it is drawn from; when the sig is unchanged, the existing
 * node is kept. joins tells whether it can join a group with the calls before and after it.
 * @typedef {{kind: "title" | "thinking" | "prose" | "tool" | "actions" | "writing" | "stopped" | "group", entry: Entry,
 *            slot: string, sig: string, joins?: boolean, tool?: ToolView, items?: Piece[]}} Piece
 */

/**
 * Each message's pieces. Consecutive calls with no text between them (in one step or in consecutive steps) form one
 * group, drawn in the node of the step where the group starts. A call with something shown below its card (an image, a
 * chart, Run or Show) is not grouped, and a group of one call is drawn as that call. A step's reasoning joins the group
 * with its first call, so the reasoning of a step that is still thinking is shown after the group until its first call
 * arrives.
 * @param {Entry[]} entries
 * @param {View} view
 * @param {Map<number, number>} thought
 * @param {Stamps} stamps
 * @returns {Map<Entry, Piece[]>}
 */
function layout(entries, view, thought, stamps) {
  /** @type {Map<Entry, Piece[]>} */
  const laid = new Map();
  /** @type {{host: Entry, items: Piece[], calls: number} | null} */
  let run = null;
  const close = () => {
    if (!run) return;
    const first = run.items.find((item) => item.kind === "tool");
    if (run.calls < 2 || !first?.tool) {
      for (const item of run.items) laid.get(item.entry)?.push(item);
    } else {
      const slot = `group:${first.entry.index}:${first.tool.id}`;
      laid.get(run.host)?.push({ kind: "group", entry: run.host, slot, items: run.items,
        sig: `${run.items.map((item) => `${item.slot}=${item.sig}`).join(",")}` });
    }
    run = null;
  };
  for (const entry of entries) {
    laid.set(entry, []);
    if (entry.message.kind !== "assistant") {
      close();
      continue;
    }
    for (const piece of piecesOf(entry, view, thought, stamps)) {
      if (!piece.joins) {
        close();
        laid.get(entry)?.push(piece);
        continue;
      }
      run ??= { host: entry, items: [], calls: 0 };
      run.items.push(piece);
      if (piece.kind === "tool") run.calls++;
    }
  }
  close();
  return laid;
}

/**
 * @param {Entry} entry an agent's step
 * @param {View} view
 * @param {Map<number, number>} thought
 * @param {Stamps} stamps
 * @returns {Piece[]}
 */
function piecesOf(entry, view, thought, stamps) {
  const message = /** @type {AssistantMessage} */ (entry.message);
  const { index } = entry;
  const writing = message.status === "writing";
  /** @type {Piece[]} */
  const pieces = [];
  if (message.thinking) {
    const still = writing && !message.text && !message.tools.length;
    pieces.push({ kind: "thinking", entry, slot: foldKey("thinking", index),
      joins: !message.text && message.tools.length > 0 && alone(message.tools[0], view),
      sig: `${stamps.of(`${index}:thinking`, message.thinking)}:${still}:${thought.get(index) ?? ""}` });
  }
  const prose = stamps.of(`${index}:text`, message.text);
  if (message.text) pieces.push({ kind: "prose", entry, slot: "prose", sig: `${message.id}:${prose}` });
  message.tools.forEach((tool, at) => {
    const drawn = ["input", "preview", "result"].map((part) => stamps.of(`${index}:${at}:${part}`,
      part === "result" ? tool.result?.content : tool[part]));
    pieces.push({ kind: "tool", entry, tool, slot: foldKey("tool", `${index}:${tool.id}`), joins: alone(tool, view),
      sig: `${toolKey(tool)}:${drawn.join(":")}:${writing}` });
  });
  // The answer can be copied. A step with tool calls is not an answer; its text only says what comes next.
  if (message.text && !writing && !message.tools.length) {
    pieces.push({ kind: "actions", entry, slot: "actions", sig: `${prose}:${Boolean(view.actions?.retry)}:${message.at ?? ""}` });
  }
  if (writing && !message.text && !message.thinking && !message.tools.length) pieces.push({ kind: "writing", entry, slot: "writing", sig: "" });
  if (message.status === "cancelled") pieces.push({ kind: "stopped", entry, slot: "stopped", sig: "" });
  return pieces;
}

/**
 * Whether a call is shown only as its card, with nothing below it (no image, chart, Run or Show).
 * @param {ToolView} tool @param {View} view
 */
function alone(tool, view) {
  if (tool.result?.images?.length) return false;
  if (tool.name === "write_file" && tool.result && !tool.result.isError && typeof tool.input?.path === "string"
    && tool.input.path && view.actions?.openFile) return false;
  return !chartOf(tool);
}

/**
 * A piece's nodes (for a group, see groupNode).
 * @param {Piece} piece
 * @param {Set<string>} opened
 * @param {Map<number, number>} thought seconds of reasoning streamed live, by index
 * @param {View} view
 * @returns {HTMLElement[]}
 */
function pieceNodes(piece, opened, thought, view) {
  const message = /** @type {AssistantMessage} */ (piece.entry.message);
  const { index } = piece.entry;
  const writing = message.status === "writing";
  switch (piece.kind) {
    case "title":
      return [el("h2", { class: "visually-hidden", "data-slot": "title" }, text.assistant)];
    case "thinking": {
      const still = writing && !message.text && !message.tools.length;
      const seconds = thought.get(index);
      const label = still ? text.thinkingNow : seconds ? text.thoughtFor(seconds) : text.thought;
      return [el("details", { class: `thinking${still ? " is-live" : ""}`, "data-fold": piece.slot, "data-slot": piece.slot,
        open: opened.has(piece.slot) },
        el("summary", {}, label),
        el("div", { class: "thinking-text" }, message.thinking))];
    }
    case "prose":
      return [el("div", { class: "prose", "data-slot": "prose" }, renderMarkdown(message.text))];
    case "tool":
      return toolParts(/** @type {ToolView} */ (piece.tool), index, writing, opened, view);
    case "actions":
      return [copyButton(message.text, view.actions?.retry, message.at)];
    case "writing":
      return [el("p", { class: "writing", "data-slot": "writing" }, el("span", { class: "dots", "aria-hidden": "true" }),
        el("span", { class: "visually-hidden" }, text.writing))];
    case "stopped":
      return [el("p", { class: "stopped", "data-slot": "stopped" }, text.stopped)];
    default:
      return [];
  }
}

/**
 * A folded group of calls. Its summary shows the number of calls, the label of the last running call (in preference to
 * the calls waiting after it) or else of the last call, and how many failed or stopped. Its calls are put into its body
 * (see place).
 * @param {Piece} piece
 * @param {Set<string>} opened
 */
function groupNode(piece, opened) {
  const said = /** @type {Piece[]} */ (piece.items).flatMap((item) => (item.tool
    ? [toolSummary(item.tool, item.entry.message.kind === "assistant" && item.entry.message.status === "writing")] : []));
  const running = said.findLastIndex((one) => one.state === "is-running");
  const head = said[running >= 0 ? running : said.length - 1];
  const count = (/** @type {string} */ state) => {
    const n = said.filter((one) => one.state === state).length;
    return n > 1 || (n === 1 && head.state !== state) ? n : 0; // not counted when the only such call is the headline
  };
  return el("details", { class: `tool ui-group ${head.state}`, "data-fold": piece.slot, "data-slot": piece.slot,
    open: opened.has(piece.slot) },
    el("summary", {}, text.toolGroup(said.length, head.label, count("is-failed"), count("is-stopped"))),
    el("div", { class: "ui-group-body" }));
}

/**
 * The answer's action row: Copy, which copies the whole answer as its Markdown source (a check mark shows once the
 * clipboard has it), Try again (both as icons), and how long ago the answer was written (the full date and time on
 * hover; omitted for an answer saved without its time).
 * @param {string} source @param {(() => void) | undefined} retry @param {number | undefined} at ms since 1970
 */
function copyButton(source, retry, at) {
  const button = el("button", { type: "button", class: "answer-copy", "aria-label": text.copyAnswer, title: text.copy }, icon("copy"));
  button.addEventListener("click", () => {
    copyText(subjects.get(actions) ?? source).then(() => {
      button.replaceChildren(icon("check"));
      button.setAttribute("aria-label", text.copied);
      setTimeout(() => {
        button.replaceChildren(icon("copy"));
        button.setAttribute("aria-label", text.copyAnswer);
      }, 1500);
    }, () => {});
  });
  // Try again requests another answer to the same message (shown on the last answer only, see layout.css).
  const again = retry ? el("button", { type: "button", class: "answer-copy ui-retry", "aria-label": "Try again", title: "Try again" },
    icon("retry")) : null;
  again?.addEventListener("click", () => retry?.());
  const when = at === undefined ? null : el("time", { class: "ui-msg-time", datetime: new Date(at).toISOString(),
    title: text.dateTime(at), "data-at": String(at) }, text.relativeTime(at, Date.now()));
  const actions = el("div", { class: "answer-actions", "data-slot": "actions" }, button, again, when);
  subjects.set(actions, source);
  return actions;
}

/** Updates the relative times of the answers under a node (only those whose text changes). @param {Element} root */
function ageTimes(root) {
  const now = Date.now();
  for (const time of /** @type {NodeListOf<HTMLElement>} */ (root.querySelectorAll("time.ui-msg-time"))) {
    const said = text.relativeTime(Number(time.dataset.at), now);
    if (time.textContent !== said) time.textContent = said;
  }
}

/**
 * The Edit button, which edits a message and sends it again (shown on the last message only, see layout.css).
 * @param {string} id @param {(id: string) => void} onEdit
 */
function editButton(id, onEdit) {
  const button = el("button", { type: "button", class: "answer-copy ui-edit", "aria-label": "Edit", title: "Edit" }, icon("edit"));
  button.addEventListener("click", () => onEdit(id));
  return el("div", { class: "ui-edit-row" }, button);
}

/**
 * A tool call's card, below it the chart the call returned (if any), and, for a file the call wrote, a line that opens
 * the file.
 * @param {ToolView} tool
 * @param {number} index the reply's index in the transcript (a call id may recur in a later reply)
 * @param {boolean} writing whether the reply that contains the call is still being written
 * @param {Set<string>} opened
 * @param {View} view
 * @returns {HTMLElement[]}
 */
function toolParts(tool, index, writing, opened, view) {
  if (tool.name === "fetch_url" || tool.name === "read_url") return fetchParts(tool, index, writing, opened);
  const parts = cardParts(tool, index, writing, opened, view);
  for (const image of tool.result?.images ?? []) {
    parts.push(el("figure", { class: "ui-seen", "data-slot": `seen:${index}:${tool.id}:${image.id}` }, thumbnail(image),
      el("figcaption", {}, `Image: ${image.label}`)));
  }
  const path = typeof tool.input?.path === "string" ? tool.input.path : "";
  const openFile = view.actions?.openFile;
  if (path && openFile && tool.result && !tool.result.isError && tool.name === "write_file") {
    const runs = view.actions?.runs?.() ?? true;
    const button = el("button", { type: "button", class: "button button-small" }, /\.(html?|svg)$/i.test(path) && runs ? "Run" : "Show");
    button.addEventListener("click", () => openFile({ path }));
    parts.push(el("div", { class: "report-line", "data-slot": `file:${index}:${tool.id}` }, el("span", {}, path), button));
  }
  return parts;
}

/**
 * What a run_js call did with the session's files, one line each; each file is a button that opens it.
 * @param {import("../core/runjs.js").StoredFiles} files
 * @param {View} view
 */
function filesSection(files, view) {
  const openFile = view.actions?.openFile;
  /** @type {HTMLElement[]} */
  const rows = [];
  for (const request of files.web ?? []) rows.push(el("li", {}, request)); // "GET https://… 200"
  for (const [kind, said] of /** @type {const} */ ([["written", text.wroteFile], ["read", text.readFile]])) {
    for (const path of files[kind] ?? []) {
      if (!openFile) {
        rows.push(el("li", {}, said(path)));
        continue;
      }
      const button = el("button", { type: "button", class: "link-button" }, said(path));
      button.addEventListener("click", () => openFile({ path }));
      rows.push(el("li", {}, button));
    }
  }
  if (files.more) rows.push(el("li", {}, text.moreFiles(files.more)));
  return el("div", { class: "tool-section" }, el("div", { class: "tool-label" }, text.toolFiles),
    el("ul", { class: "tool-files" }, ...rows));
}

/**
 * Parsed results, by result object, so that each result is parsed once however often its card or a group's headline
 * is drawn.
 * @type {WeakMap<object, any>}
 */
const readResults = new WeakMap();

/**
 * A fetch_url or read_url call's stored result.
 * @param {ToolView} tool @returns {import("../core/fetched.js").FetchResult | null}
 */
function fetchOf(tool) {
  if (!tool.result) return null;
  if (!readResults.has(tool.result)) readResults.set(tool.result, parseFetch(tool.result.content));
  return readResults.get(tool.result);
}

/**
 * Any other call's stored result.
 * @param {ToolView} tool @returns {import("../core/runjs.js").RunJsResult | null}
 */
function runOf(tool) {
  if (!tool.result) return null;
  if (!readResults.has(tool.result)) readResults.set(tool.result, parseResult(tool.result.content));
  return readResults.get(tool.result);
}

/** The chart a call returned, as an image URL ("" if none), by result object. @type {WeakMap<object, string>} */
const charts = new WeakMap();

/** @param {ToolView} tool @returns {string} */
function chartOf(tool) {
  if (!tool.result || tool.name === "fetch_url" || tool.name === "read_url") return "";
  let src = charts.get(tool.result);
  if (src !== undefined) return src;
  const svg = runOf(tool)?.svg;
  src = "";
  if (svg && /^<svg\b/.test(svg)) {
    try {
      src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg.toWellFormed())}`;
    } catch { /* a chart that cannot be encoded must not stop the rest of the session from being drawn */ }
  }
  charts.set(tool.result, src);
  return src;
}

/**
 * A call's label and state class, used on its card and as a group's headline.
 * @param {ToolView} tool
 * @param {boolean} writing whether the reply that contains the call is still being written
 * @returns {{label: string, state: string}}
 */
function toolSummary(tool, writing) {
  if (tool.name === "fetch_url" || tool.name === "read_url") {
    const stored = fetchOf(tool);
    const url = typeof tool.input?.url === "string" ? tool.input.url : "";
    const host = url ? hostOf(url) : "";
    const failed = stored ? stored.status === "error" : Boolean(tool.result?.isError);
    const label = stored?.status === "ok" ? text.fetched(hostOf(stored.url ?? url), stored.http_status)
      : stored?.status === "redirect" ? text.fetchRedirected(host)
        : tool.result ? (failed ? text.fetchFailed(stored?.url ? hostOf(stored.url) : host, stored?.http_status) : text.fetched(host, undefined))
          : tool.phase === "running" ? text.fetching(host)
            : tool.phase === "queued" ? text.fetchQueued
              : tool.phase === "stopped" ? text.toolStopped
                : writing ? text.fetchWriting : text.fetchNotRun;
    const state = tool.result ? (failed ? "is-failed" : "is-done") : tool.phase === "running" ? "is-running"
      : tool.phase === "queued" ? "is-waiting"
        : tool.phase === "stopped" || !writing ? "is-stopped" : "is-waiting";
    return { label, state };
  }
  const name = text.toolNames[tool.name] ?? tool.name;
  const stored = runOf(tool);
  const failed = stored ? stored.status === "error" : Boolean(tool.result?.isError);
  // A run_js result is stored as JSON (core/runjs.js parseResult). Any other result, such as a plain-text error from
  // core/loop.js or runtime/tools.js, counts as failed when it is marked as an error.
  // A call on one file is labeled with what it did with the file ("Wrote snake.html", "Tested snake.html: problems
  // found"); open_page names a file or a URL as its source.
  const path = typeof tool.input?.path === "string" ? tool.input.path : typeof tool.input?.source === "string" ? tool.input.source : "";
  const app = tool.name === "run_app" || tool.name === "open_page" || tool.name === "show_file";
  const verb = /** @type {Record<string, [string, string]>} */ ({ write_file: ["Wrote", "Could not write"],
    edit_file: ["Edited", "Could not edit"], read_file: ["Read", "Could not read"],
    run_app: ["Tested", "Tested"], open_page: ["Opened", "Could not open"], show_file: ["Opened", "Could not open"],
    view_image: ["Looked at", "Could not look at"],
    show_page: ["Showed", "Could not show"] })[tool.name];
  if (tool.name === "view_image" && path) {
    const page = tool.input?.page;
    const box = tool.input?.box;
    const where = `${path}${page ? `, page ${page}` : ""}${box ? " (zoomed in)" : ""}`;
    if (tool.result) return { label: `${tool.result.isError ? "Could not look at" : "Looked at"} ${where}`, state: tool.result.isError ? "is-failed" : "is-done" };
    if (tool.phase === "running") return { label: `Looking at ${where}…`, state: "is-running" };
  }
  // run_app without a test script only opens the app; with one, the label says whether it passed or found problems.
  const tested = app && typeof tool.input?.script === "string" && tool.input.script.trim();
  let checks = -1; // the number of asserts the test made (-1 when unknown)
  let opened = false; // whether open_page or show_file opened the page (from its report), even if its test found problems
  try {
    const report = tool.result ? JSON.parse(tool.result.content) : null;
    checks = report ? Number(report.asserts ?? -1) : -1;
    opened = Boolean(report?.open_page || report?.show_file);
  } catch { /* not a run_app report */ }
  const verdict = failed ? "problems found" : checks > 0 ? `${checks} ${checks === 1 ? "check" : "checks"} passed` : "ran, checked nothing";
  const ran = verb && path ? (app
    ? ((tool.name === "open_page" || tool.name === "show_file") && failed && !opened ? text.openPageFailed(path)
      : tested ? `Tested ${path}: ${verdict}` : failed ? `Opened ${path}: problems found` : `Opened ${path}`)
    : failed ? `${verb[1]} ${path}` : `${verb[0]} ${path}`)
    : stored ? (failed ? text.toolFailed(name) : text.toolRan(name, stored.seconds))
      : failed ? text.toolFailed(name) : text.toolRan(name, undefined);
  const [label, state] = tool.result ? [ran, failed ? "is-failed" : "is-done"]
    : tool.phase === "running" ? [verb && path ? `${tested ? "Testing" : app ? "Opening" : "Working on"} ${path}…` : text.toolRunning(name), "is-running"]
      : tool.phase === "queued" ? [text.toolQueued(name), "is-waiting"]
        : tool.phase === "stopped" ? [text.toolStopped, "is-stopped"]
          : writing ? [writingLabel(tool, name), "is-waiting"] : [text.toolNotRun(name), "is-stopped"];
  return { label, state };
}

/**
 * A fetch_url or read_url call's card, with the full URL it fetched (every URL the model fetches is shown), and what
 * the model received, where the site redirected to, or why the request failed.
 * @param {ToolView} tool
 * @param {number} index
 * @param {boolean} writing
 * @param {Set<string>} opened
 * @returns {HTMLElement[]}
 */
function fetchParts(tool, index, writing, opened) {
  const stored = fetchOf(tool);
  const url = typeof tool.input?.url === "string" ? tool.input.url : "";
  const failed = stored ? stored.status === "error" : Boolean(tool.result?.isError);
  const { label, state } = toolSummary(tool, writing);
  const from = stored?.status === "ok" && stored.url && stored.url !== url ? stored.url : "";
  const fold = foldKey("tool", `${index}:${tool.id}`);
  const card = el("details", { class: `tool ${state}`, "data-fold": fold, "data-slot": fold, open: opened.has(fold) },
    el("summary", {}, label),
    section(text.fetchAddress, url || partialCode(tool.preview), "tool-code"),
    from ? section(text.fetchFrom, from, "") : null,
    // what the model received: the page, or the body of an error response from the site
    stored && (stored.status === "ok" || stored.text) ? section(text.fetchGot, stored.text || text.fetchNothing, "") : null,
    stored?.styles?.length ? section(text.fetchStyles, stored.styles.join("\n"), "tool-code") : null,
    stored?.styles_missed?.length ? section(text.fetchStylesMissed, stored.styles_missed.join("\n"), "tool-code") : null,
    stored?.status === "redirect" ? section(text.fetchSentOn, stored.location ?? "", "") : null,
    stored?.error ? section(text.toolError, stored.error, "tool-error-text") : null,
    !stored && tool.result ? section(failed ? text.toolError : text.toolValue, tool.result.content, failed ? "tool-error-text" : "") : null);
  return [card];
}

/**
 * The card itself, and below it the chart the call returned (if any).
 * @param {ToolView} tool
 * @param {number} index
 * @param {boolean} writing
 * @param {Set<string>} opened
 * @param {View} view
 * @returns {HTMLElement[]}
 */
function cardParts(tool, index, writing, opened, view) {
  const stored = runOf(tool);
  const failed = stored ? stored.status === "error" : Boolean(tool.result?.isError);
  const { label, state } = toolSummary(tool, writing);
  if (tool.name === "view_image" && (typeof tool.input?.path === "string" && tool.input.path)
    && (tool.result || tool.phase === "running")) return toolCard(tool, index, opened, label, state);
  // The call's input in readable form: code and file contents verbatim, everything else as JSON.
  const given = tool.input ?? null;
  const code = typeof given?.code === "string" ? given.code
    : typeof given?.content === "string" ? `${given.path}\n\n${given.content}`
      : typeof given?.old_text === "string" ? `${given.path}\n\n- ${given.old_text}\n\n+ ${given.new_text}`
        : typeof given?.script === "string" ? `${given.path ?? given.source}\n\n${given.script}`
          : given ? JSON.stringify(given, null, 2) : partialCode(tool.preview);
  /** @type {[string, string | undefined][]} */
  const sections = stored
    ? [[text.toolError, stored.error], [text.toolNote, stored.note], [text.toolConsole, stored.console], [text.toolValue, stored.value]]
    : [[failed ? text.toolError : text.toolValue, tool.result?.content]];
  const fold = foldKey("tool", `${index}:${tool.id}`);
  const card = el("details", { class: `tool ${state}`, "data-fold": fold, "data-slot": fold, open: opened.has(fold) },
    el("summary", {}, label),
    code ? section(text.toolCode, code, "tool-code") : null,
    stored?.files ? filesSection(stored.files, view) : null,
    ...sections.map(([title, body]) => (body ? section(title, body, title === text.toolError ? "tool-error-text" : "") : null)));
  const src = chartOf(tool);
  return src ? [card, el("img", { class: "tool-chart", "data-slot": `chart:${index}:${tool.id}`, alt: text.chartAlt, src, draggable: "false" })] : [card];
}

/**
 * The label of a call the model is still writing, with how much of it has arrived: "Writing platformer.html… 14 KiB".
 * @param {ToolView} tool @param {string} name
 */
function writingLabel(tool, name) {
  const path = /"path"\s*:\s*"([^"]*)"/.exec(tool.preview)?.[1];
  const what = path && tool.name !== "run_app" && tool.name !== "open_page" && tool.name !== "show_file" && tool.name !== "read_file" ? path : name;
  const seconds = tool.started ? ` · ${Math.floor((Date.now() - tool.started) / 1000)} s` : "";
  return tool.received ? `Writing ${what}… ${text.size(tool.received)}${seconds}` : `${text.toolWriting(what)}${seconds}`;
}

/**
 * @param {string} title
 * @param {string} body
 * @param {string} kind
 */
function section(title, body, kind) {
  return el("div", { class: `tool-section ${kind}`.trim() }, el("div", { class: "tool-label" }, title), el("pre", {}, body));
}

/**
 * The code of a call whose arguments are still arriving (`{"code": "con…`), decoded up to the last complete character
 * received, so that it reads as code while it is written. Any other preview is returned unchanged.
 * @param {string} preview
 */
export function partialCode(preview) {
  const start = /^\s*\{\s*"code"\s*:\s*"/.exec(preview);
  if (!start) return preview;
  let out = "";
  for (let i = start[0].length; i < preview.length; i++) {
    const char = preview[i];
    if (char === "\"") break;
    if (char !== "\\") {
      out += char;
      continue;
    }
    const next = preview[++i];
    if (next === undefined) break;
    if (next === "u") {
      const hex = preview.slice(i + 1, i + 5);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) break;
      out += String.fromCharCode(parseInt(hex, 16));
      i += 4;
    } else {
      out += /** @type {Record<string, string>} */ ({ n: "\n", t: "\t", r: "\r", b: "\b", f: "\f" })[next] ?? next;
    }
  }
  return out;
}

/**
 * A view_image call's card with its own label, for a call that is running or has finished.
 * @param {ToolView} tool @param {number} index @param {Set<string>} opened @param {string} label @param {string} state
 * @returns {HTMLElement[]}
 */
function toolCard(tool, index, opened, label, state) {
  const fold = foldKey("tool", `${index}:${tool.id}`);
  const given = tool.input ? JSON.stringify(tool.input, null, 2) : "";
  return [el("details", { class: `tool ${state}`, "data-fold": fold, "data-slot": fold, open: opened.has(fold) },
    el("summary", {}, label),
    given ? section(text.toolCode, given, "tool-code") : null,
    tool.result ? section(tool.result.isError ? text.toolError : text.toolValue, tool.result.content,
      tool.result.isError ? "tool-error-text" : "") : null)];
}

/**
 * A thumbnail of an image the model receives; a click shows the image at full size.
 * @param {import("../core/protocol.js").ImageRef} image
 */
function thumbnail(image) {
  const src = `data:${image.mime};base64,${image.data}`;
  const button = el("button", { type: "button", class: "ui-thumb", title: `${image.label} (${image.width}×${image.height})` },
    el("img", { src, alt: image.label, loading: "lazy", draggable: "false" }));
  button.addEventListener("click", () => {
    const close = el("button", { type: "button", class: "button button-small", autofocus: true }, "Close");
    const dialog = /** @type {HTMLDialogElement} */ (el("dialog", { class: "ui-lightbox", "aria-label": image.label },
      el("div", { class: "ui-lightbox-bar" }, el("span", {}, image.label), close),
      el("img", { src, alt: image.label, draggable: "false" })));
    close.addEventListener("click", () => dialog.close());
    dialog.addEventListener("click", (event) => {
      if (event.target === dialog) dialog.close();
    });
    dialog.addEventListener("close", () => dialog.parentNode?.removeChild(dialog));
    document.body.append(dialog);
    dialog.showModal();
  });
  return button;
}
