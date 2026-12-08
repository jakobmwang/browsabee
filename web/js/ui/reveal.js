// @ts-check
/**
 * Finding and showing a passage in the session view or the panel. The passage is marked (<mark> elements around text
 * nodes; no markup is ever written as text), scrolled into view and flashed. Matching ignores case and runs of white
 * space.
 */

import { words } from "../search/core.js";

export const MARK = "ui-hit-mark";
const MAX_MARKS = 50; // the most marks made for one query's separate words

/**
 * The text nodes under an element and the offset at which each starts in their joined text.
 * @param {Element} root @returns {{nodes: Text[], starts: number[], text: string}}
 */
function textsOf(root) {
  const nodes = [];
  const starts = [];
  let text = "";
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const parent = node.parentElement;
    if (parent?.closest(".visually-hidden, [hidden], script, style")) continue;
    nodes.push(/** @type {Text} */ (node));
    starts.push(text.length);
    text += /** @type {Text} */ (node).data;
  }
  return { nodes, starts, text };
}

/**
 * A text in lower case with each run of white space replaced by one space, and the original index of each character.
 * @param {string} text @returns {{folded: string, at: number[]}}
 */
function fold(text) {
  let folded = "";
  const at = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (/\s/.test(c)) {
      if (folded.endsWith(" ")) continue;
      folded += " ";
    } else {
      const lower = c.toLowerCase();
      folded += lower.length === 1 ? lower : c;
    }
    at.push(i);
  }
  return { folded, at };
}

/** Removes the marks under an element, leaving their text in place. @param {Element} root */
export function clearMarks(root) {
  for (const mark of [...root.querySelectorAll(`mark.${MARK}`)]) {
    const parent = mark.parentNode;
    mark.replaceWith(...mark.childNodes);
    parent?.normalize();
  }
}

/**
 * Marks characters [from, to) of an element's joined text by wrapping each text node's part of the range in a <mark>.
 * @param {Element} root @param {number} from @param {number} to @returns {HTMLElement[]}
 */
export function markRange(root, from, to) {
  return markRanges(root, [[from, to]]);
}

/** @param {Element} root @param {[number, number][]} ranges in order, not overlapping @returns {HTMLElement[]} */
function markRanges(root, ranges) {
  const { nodes, starts } = textsOf(root);
  /** @type {{node: Text, from: number, to: number}[]} */
  const parts = [];
  for (const [from, to] of ranges) {
    for (let i = 0; i < nodes.length; i++) {
      const start = starts[i];
      const end = start + nodes[i].data.length;
      if (end <= from || start >= to) continue;
      parts.push({ node: nodes[i], from: Math.max(from, start) - start, to: Math.min(to, end) - start });
    }
  }
  /** @type {HTMLElement[]} */
  const marks = [];
  // last part first, so that splitting a node does not shift the offsets of the parts before it
  for (const { node, from, to } of parts.reverse()) {
    if (to < node.data.length) node.splitText(to);
    const middle = from > 0 ? node.splitText(from) : node;
    const mark = document.createElement("mark");
    mark.className = MARK;
    middle.replaceWith(mark);
    mark.append(middle);
    marks.unshift(mark);
  }
  return marks;
}

/**
 * The position of a phrase in an element's text, as [from, to) in its joined text, or null.
 * @param {Element} root @param {string} phrase @returns {[number, number] | null}
 */
export function findText(root, phrase) {
  const needle = fold(phrase.trim()).folded;
  if (!needle) return null;
  const { folded, at } = fold(textsOf(root).text);
  const i = folded.indexOf(needle);
  return i < 0 ? null : [at[i], at[i + needle.length - 1] + 1];
}

/**
 * Whether a text contains a phrase, ignoring case and runs of white space.
 * @param {string} text @param {string} phrase
 */
export function holds(text, phrase) {
  const needle = fold(phrase.trim()).folded;
  return Boolean(needle) && fold(text).folded.includes(needle);
}

/**
 * The index of the heading that a phrase names, ignoring case and runs of white space. This is the first heading with
 * the same text, else the only heading that contains the phrase as whole words; -1 if none matches (or more than one
 * contains it).
 * @param {string[]} heads the headings' texts @param {string} phrase @returns {number}
 */
export function heading(heads, phrase) {
  const needle = fold(phrase.trim()).folded;
  if (!needle) return -1;
  const folded = heads.map((head) => fold(head.trim()).folded);
  const same = folded.indexOf(needle);
  if (same >= 0) return same;
  const letter = /[\p{L}\p{N}]/u;
  const holding = folded.flatMap((head, i) => {
    for (let at = head.indexOf(needle); at >= 0; at = head.indexOf(needle, at + 1)) {
      if (!letter.test(head[at - 1] ?? "") && !letter.test(head[at + needle.length] ?? "")) return [i];
    }
    return [];
  });
  return holding.length === 1 ? holding[0] : -1;
}

/**
 * Marks the first occurrence of a phrase in an element. If there is none and `each` is set, marks each of its words
 * where it occurs as a whole word.
 * @param {Element} root @param {string} phrase @param {{each?: boolean}} [options]
 * @returns {HTMLElement[]} the marks, in the text's order
 */
export function markText(root, phrase, { each = false } = {}) {
  const found = findText(root, phrase);
  if (found) return markRange(root, ...found);
  if (!each) return [];
  const terms = [...new Set(words(phrase))];
  if (!terms.length) return [];
  const { folded, at } = fold(textsOf(root).text);
  /** @type {[number, number][]} */
  const ranges = [];
  const letter = /[\p{L}\p{N}]/u;
  for (const term of terms) {
    for (let i = folded.indexOf(term); i >= 0 && ranges.length < MAX_MARKS; i = folded.indexOf(term, i + term.length)) {
      if (letter.test(folded[i - 1] ?? "") || letter.test(folded[i + term.length] ?? "")) continue; // a part of a longer word
      ranges.push([at[i], at[i + term.length - 1] + 1]);
    }
  }
  ranges.sort((a, b) => a[0] - b[0]);
  const apart = ranges.filter((range, i) => i === 0 || range[0] >= ranges[i - 1][1]);
  return markRanges(root, apart);
}

/**
 * The scroll behavior for a place the user asked for: smooth, unless the user prefers reduced motion.
 * @returns {ScrollBehavior}
 */
export function motion() {
  return matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
}

/** The current pin of each scroller (at most one per scroller). @type {WeakMap<Element, () => void>} */
const pins = new WeakMap();

/**
 * Scrolls an element to the start or the middle of a scroller and keeps it there while the scroller's content changes
 * size (pages rendered, images loaded, the panel resized), until the user scrolls, clicks or types in the scroller,
 * another element is pinned in it, or the returned function is called. The scroll is smooth when `smooth` is set, the
 * user does not prefer reduced motion and the browser supports scrollend; otherwise it is instant.
 * @param {Element} target @param {ScrollLogicalPosition} block @param {HTMLElement} scroller
 * @param {{smooth?: boolean}} [options] @returns {() => void} unpin
 */
export function pin(target, block, scroller, { smooth = false } = {}) {
  unpin(scroller);
  const place = () => {
    if (target.isConnected) target.scrollIntoView({ block, inline: "nearest", behavior: "instant" });
  };
  const from = scroller.scrollTop;
  place();
  let moving = false; // true during a smooth scroll to the target; size changes meanwhile are corrected when it ends
  if (smooth && motion() === "smooth" && "onscrollend" in window) {
    const to = scroller.scrollTop;
    if (Math.abs(to - from) >= 1) {
      scroller.scrollTop = from;
      moving = true;
      scroller.scrollTo({ top: to, behavior: "smooth" });
    }
  }
  const sizes = new ResizeObserver(() => {
    if (!moving) place();
  });
  sizes.observe(scroller);
  for (const child of scroller.children) sizes.observe(child);
  const arrived = () => {
    if (!moving) return;
    moving = false;
    place();
  };
  const kinds = /** @type {const} */ (["wheel", "touchstart", "pointerdown", "keydown"]);
  const end = () => {
    if (pins.get(scroller) !== end) return;
    pins.delete(scroller);
    sizes.disconnect();
    scroller.removeEventListener("scrollend", arrived);
    for (const kind of kinds) scroller.removeEventListener(kind, end);
  };
  scroller.addEventListener("scrollend", arrived);
  for (const kind of kinds) scroller.addEventListener(kind, end, { passive: true });
  pins.set(scroller, end);
  return end;
}

/** Whether a scroller has a pin. @param {Element} scroller */
export function pinned(scroller) {
  return pins.has(scroller);
}

/**
 * The nearest ancestor of `element` that scrolls (overflow-y auto or scroll), else the document's scrolling element.
 * @param {Element} element @returns {Element}
 */
export function scrollerOf(element) {
  for (let at = element.parentElement; at; at = at.parentElement) {
    const { overflowY } = getComputedStyle(at);
    if (overflowY === "auto" || overflowY === "scroll") return at;
  }
  return document.scrollingElement ?? document.documentElement;
}

/** Ends a scroller's pin; the scroll position stays as it is. @param {Element} scroller */
export function unpin(scroller) {
  pins.get(scroller)?.();
}

/** The running flash on each element; a newer flash of the element replaces it. @type {WeakMap<Element, object>} */
const flashes = new WeakMap();

/**
 * Runs a class's animation on an element from its start (a running flash on it ends first). The classes are removed
 * when this animation ends or is cancelled, unless a newer flash of the element has started in the meantime.
 * @param {HTMLElement} element @param {string[]} classes added @param {string[]} all removed first, and at the end
 * @param {string} name the animation name
 * @param {string | null} pseudo the pseudo-element it runs on ("::after"), or null
 */
function replay(element, classes, all, name, pseudo) {
  const token = {};
  flashes.set(element, token);
  element.classList.remove(...all);
  void element.offsetWidth; // makes the animation restart on a second flash
  element.classList.add(...classes);
  const end = () => {
    if (flashes.get(element) !== token) return;
    flashes.delete(element);
    element.classList.remove(...all);
  };
  const running = element.getAnimations({ subtree: true }).find((animation) => animation instanceof CSSAnimation
    && animation.animationName === name && animation.effect instanceof KeyframeEffect && animation.effect.target === element
    && animation.effect.pseudoElement === pseudo);
  if (running) running.finished.then(end, end);
  else end(); // no animation runs (the element is not displayed now), so there is nothing to flash
}

/**
 * Flashes elements once with a light colour over each that fades out (.is-flash, drawn by its ::after), so that no
 * background inside the elements hides it. Consecutive elements (a section, which is a heading and the elements after
 * it) flash as one band (.is-flash-section covers the margins between them). The classes are removed when the fade
 * ends.
 * @param {Element | Element[]} elements
 */
export function flash(elements) {
  const list = /** @type {HTMLElement[]} */ (Array.isArray(elements) ? elements : [elements]);
  const classes = list.length > 1 ? ["is-flash", "is-flash-section"] : ["is-flash"];
  for (const element of list) replay(element, classes, ["is-flash", "is-flash-section"], "flash-fade", "::after");
}

/** Flashes marked text (an inline <mark>) with a stronger colour that fades to the mark's colour. @param {Element} mark */
export function flashText(mark) {
  replay(/** @type {HTMLElement} */ (mark), ["is-flash-text"], ["is-flash-text"], "flash-text", null);
}
