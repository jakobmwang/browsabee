// @ts-check
/**
 * Builds a DOM element without HTML strings. Text is always inserted as text, never parsed as markup.
 *
 * @param {string} tag
 * @param {Record<string, string | boolean | undefined>} [attributes]
 * @param {...(Node | string | null | undefined | false)} children
 * @returns {HTMLElement}
 */
export function el(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (value === undefined || value === false) continue;
    node.setAttribute(name, value === true ? "" : value);
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child);
  }
  return node;
}

/** The key for which keyRows created each row. @type {WeakMap<Element, string>} */
const rowKeys = new WeakMap();

/**
 * Updates a list's rows by key, in place. A row whose key is still in `keys` stays in the list (a row removed and
 * inserted again would lose a click in progress on it, its focus and the open state of elements in it); a row is
 * created for each new key and inserted at its position; a row whose key is no longer in `keys` is removed. If focus
 * was in a removed row, it moves to the control with the same class in the row nearest that position, else `away` is
 * called.
 * @param {HTMLElement} list
 * @param {string[]} keys the keys of the rows to show, in order
 * @param {(key: string) => HTMLElement} make
 * @param {{update?: (row: HTMLElement, key: string) => void, away?: () => void}} [options] update: updates each row in
 *   `keys` (existing or new) in place
 */
export function keyRows(list, keys, make, { update, away } = {}) {
  const wanted = new Set(keys);
  const active = document.activeElement;
  /** @type {{at: number, className: string} | null} */
  let lost = null;
  /** @type {Map<string, HTMLElement>} */
  const rows = new Map();
  for (const child of [...list.children]) {
    const key = rowKeys.get(child);
    if (key !== undefined && wanted.has(key) && !rows.has(key)) {
      rows.set(key, /** @type {HTMLElement} */ (child));
      continue;
    }
    if (active && child.contains(active)) lost = { at: [...list.children].indexOf(child), className: active.getAttribute("class") ?? "" };
    child.remove();
  }
  let cursor = list.firstElementChild;
  for (const key of keys) {
    let row = rows.get(key);
    if (!row) {
      row = make(key);
      rowKeys.set(row, key);
    }
    update?.(row, key);
    if (row === cursor) cursor = cursor.nextElementSibling;
    else {
      list.insertBefore(row, cursor);
      // moving a node removes focus from it; restore focus in a moved row
      if (active instanceof HTMLElement && row.contains(active) && document.activeElement !== active) {
        active.focus({ preventScroll: true });
      }
    }
  }
  if (!lost || (document.activeElement && document.activeElement !== document.body)) return;
  const now = [...list.children];
  const near = [...now.slice(lost.at), ...now.slice(0, lost.at).reverse()];
  const like = near.map((row) => [...row.querySelectorAll("[class]")]
    .find((node) => node.getAttribute("class") === lost.className && node instanceof HTMLElement)).find(Boolean);
  if (like instanceof HTMLElement) like.focus();
  else away?.();
}

/**
 * Tracks presses on an element: the primary pointer button, or Enter or Space on a button inside it. A node removed
 * between the press and the release receives no click, so a view defers its re-renders while `pressed` is true.
 * onRelease runs after the click that the release produces (Space clicks on release, Enter on press). unpress ends the
 * press without calling onRelease (when the view now shows something else, such as another session); every click from
 * that press until its release is then dropped, so that it cannot act on the new content. A key held down clicks once
 * (its repeats do not).
 * @param {HTMLElement} element @param {() => void} onRelease
 * @returns {{readonly pressed: boolean, unpress: () => void}}
 */
export function watchPress(element, onRelease) {
  let pressed = false;
  let dropped = false; // set by unpress; clicks from this press are stopped
  /** @type {number | string | null} the source of the press: a pointer id or a key ("Enter", " ") */
  let by = null;
  const moved = (/** @type {PointerEvent} */ event) => {
    if (event.pointerId === by && !(event.buttons & 1)) end(); // released outside the window; no pointerup arrived
  };
  const end = () => {
    removeEventListener("pointermove", moved, true);
    by = null;
    if (dropped) setTimeout(() => { dropped = false; }); // after the click that the release produces (in the same task)
    if (!pressed) return;
    pressed = false;
    setTimeout(onRelease);
  };
  const unpress = () => {
    if (pressed) dropped = true;
    pressed = false;
  };
  const start = (/** @type {number | string} */ what) => {
    pressed = true;
    dropped = false;
    by = what;
  };
  element.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || by !== null) return;
    start(event.pointerId);
    addEventListener("pointermove", moved, true);
  });
  element.addEventListener("keydown", (event) => {
    if ((event.key !== "Enter" && event.key !== " ") || !(event.target instanceof Element) || !event.target.closest("button")) return;
    if (event.repeat) event.preventDefault(); // no click for a repeat
    else if (by === null) start(event.key);
  }, true);
  element.addEventListener("click", (event) => {
    if (!dropped) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
  for (const kind of ["pointerup", "pointercancel"]) {
    addEventListener(kind, (event) => {
      if (/** @type {PointerEvent} */ (event).pointerId === by) end();
    }, true);
  }
  addEventListener("keyup", (event) => {
    if (event.key === by) end();
  }, true);
  addEventListener("blur", () => by !== null && end()); // the window's own blur (an element's blur does not bubble here)
  return { get pressed() { return pressed; }, unpress };
}

/**
 * Copies text to the clipboard with navigator.clipboard in a secure context, else with execCommand("copy") (a page
 * served over plain HTTP on the internal network has no navigator.clipboard).
 * @param {string} value @returns {Promise<void>}
 */
export async function copyText(value) {
  if (globalThis.navigator?.clipboard?.writeText && globalThis.isSecureContext) {
    await navigator.clipboard.writeText(value);
    return;
  }
  const area = /** @type {HTMLTextAreaElement} */ (el("textarea", { readonly: true, "aria-hidden": "true" }));
  area.value = value;
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.append(area);
  area.select();
  const ok = document.execCommand("copy");
  area.replaceWith();
  if (!ok) throw new Error("The browser did not copy.");
}

/** @param {Record<string, string | boolean>} attributes */
export function input(attributes) {
  return /** @type {HTMLInputElement} */ (el("input", { type: "text", ...attributes }));
}

/**
 * A labelled form field.
 * @param {string} label
 * @param {HTMLInputElement} control
 * @param {...(Node | null)} extra a hint below it
 */
export function field(label, control, ...extra) {
  return el("div", { class: "field" }, el("label", { for: control.id }, label), control, ...extra);
}

/** One or two letters for an avatar. @param {string} name */
export function initials(name) {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const letters = words.length > 1 ? words[0][0] + words[words.length - 1][0] : (words[0] || "?")[0];
  return letters.toUpperCase();
}

const ICONS = {
  plus: "M12 5v14M5 12h14",
  send: "M12 19V5M5 12l7-7 7 7",
  stop: "M7 7h10v10H7z",
  more: "M5 12h.01M12 12h.01M19 12h.01",
  close: "M6 6l12 12M18 6L6 18",
  back: "M19 12H5M12 19l-7-7 7-7",
  down: "M12 5v14M19 12l-7 7-7-7",
  download: "M12 4v11M7 10l5 5 5-5M5 20h14",
  settings: "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z",
  copy: "M9 9h10v10H9zM5 15V5h10",
  edit: "M4 20h4L19 9l-4-4L4 16v4zM14 6l4 4",
  retry: "M20 12a8 8 0 1 1-2.3-5.7M20 4v5h-5",
  check: "M5 12l5 5L20 7",
  search: "M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM21 21l-4.35-4.35",
  sidebar: "M4 5h16v14H4zM9 5v14",
  attach: "M20 11.5l-7.8 7.8a5 5 0 0 1-7.1-7.1l8.5-8.5a3.3 3.3 0 0 1 4.7 4.7l-8.5 8.5a1.7 1.7 0 0 1-2.4-2.4L15 6.9",
  file: "M6 3h8l4 4v14H6zM14 3v4h4",
  trash: "M4 7h16M10 3h4M6 7l1 13h10l1-13M10 11v6M14 11v6",
  globe: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM3 12h18M12 3c2.5 2.5 3.5 5.5 3.5 9s-1 6.5-3.5 9M12 3c-2.5 2.5-3.5 5.5-3.5 9s1 6.5 3.5 9",
  code: "M18 16l4-4-4-4M6 8l-4 4 4 4M14.5 4l-5 16",
  maximize: "M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7",
  minimize: "M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7",
  play: "M7 4.5v15L19.5 12z",
  book: "M2 4h6a4 4 0 0 1 4 4v12a3 3 0 0 0-3-3H2zM22 4h-6a4 4 0 0 0-4 4v12a3 3 0 0 1 3-3h7z",
};

/**
 * A small line icon, decorative only (aria-hidden). The element it is placed in states its action in words
 * (aria-label or text).
 * @param {keyof typeof ICONS} name
 */
export function icon(name) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", `icon icon-${name}`);
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", ICONS[name]);
  svg.append(path);
  return svg;
}

/**
 * An error message on one line, and below it the whole response (an API's error, unchanged) in a collapsed details
 * element. Used everywhere a response is shown (the session, the model form).
 * @param {string} message @param {string} answer
 */
export function answerView(message, answer) {
  return el("div", { class: "ui-answer" }, el("span", {}, message),
    answer && !message.includes(answer) ? el("details", {}, el("summary", {}, "Whole answer"), el("pre", {}, answer)) : null);
}
