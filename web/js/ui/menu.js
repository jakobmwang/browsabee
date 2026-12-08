// @ts-check
/**
 * Pop-up menus, each a button that opens a list of actions. At most one menu on the page is open at a time. A click
 * elsewhere closes it, arrow keys move through its items, Tab leaves it, and the app's Escape handling closes it
 * (closeOpen). Choosing an item closes the menu and returns focus to its button before the action runs, so that a
 * dialog opened by the action returns focus to that button.
 */

import { el } from "./dom.js";

/** @typedef {[label: string, action: (() => void) | [string, () => void][], options?: {checked?: boolean}]} MenuEntry */

/**
 * Builds a menu's list of items. An entry with `checked` is one of a set of choices (a radio item). An entry with a
 * list instead of an action is a submenu, whose items are shown below it when it is chosen.
 * @param {MenuEntry[]} entries
 */
export function menu(entries) {
  const list = el("div", { class: "menu", role: "menu" }, ...entries.flatMap(([label, action, options]) => {
    if (Array.isArray(action)) {
      const head = el("button", { type: "button", role: "menuitem", "aria-haspopup": "menu", "aria-expanded": "false",
        "data-stay": true }, label, el("span", { class: "menu-go" }, "›"));
      const sub = el("div", { class: "menu-sub", role: "menu", "aria-label": label }, ...action.map(([name, run]) => {
        const item = el("button", { type: "button", role: "menuitem" }, name);
        item.addEventListener("click", run);
        return item;
      }));
      sub.hidden = true;
      head.addEventListener("click", () => {
        sub.hidden = !sub.hidden;
        head.setAttribute("aria-expanded", String(!sub.hidden));
      });
      return [head, sub];
    }
    const radio = options && "checked" in options;
    const item = el("button", { type: "button", role: radio ? "menuitemradio" : "menuitem",
      "aria-checked": radio ? String(Boolean(options?.checked)) : undefined }, label);
    item.addEventListener("click", action);
    return [item];
  }));
  list.hidden = true;
  return list;
}

export class Menus {
  /**
   * @param {AbortSignal} signal removes the listener on the document
   * @param {() => void} [onClosed] called after any menu closes
   */
  constructor(signal, onClosed = () => {}) {
    this.onClosed = onClosed;
    /** @type {{close: () => void, button: HTMLElement, list: HTMLElement} | null} */
    this.open = null;
    document.addEventListener("click", (event) => {
      // A click outside the open menu (and its button) closes it, leaving focus where the click put it.
      const open = this.open;
      const target = /** @type {Node} */ (event.target);
      if (open && !open.list.contains(target) && !open.button.contains(target)) open.close();
    }, { signal });
  }

  /** Closes the open menu and returns focus to its button. Returns whether a menu was open. */
  closeOpen() {
    const open = this.open;
    if (!open) return false;
    open.close();
    open.button.focus();
    return true;
  }

  /**
   * @param {HTMLElement} button
   * @param {HTMLElement} list
   */
  wire(button, list) {
    button.setAttribute("aria-haspopup", "menu");
    button.setAttribute("aria-expanded", "false");
    const entry = {
      button,
      list,
      close: () => {
        list.hidden = true;
        button.setAttribute("aria-expanded", "false");
        for (const sub of list.querySelectorAll(".menu-sub")) /** @type {HTMLElement} */ (sub).hidden = true; // close submenus too
        for (const head of list.querySelectorAll("[aria-haspopup]")) head.setAttribute("aria-expanded", "false");
        if (this.open === entry) this.open = null;
        this.onClosed();
      },
    };
    button.addEventListener("click", () => {
      const opening = list.hidden;
      this.open?.close();
      if (opening) {
        list.hidden = false;
        button.setAttribute("aria-expanded", "true");
        this.open = entry;
        /** @type {HTMLElement | null} */ (list.querySelector("button"))?.focus();
      }
    });
    list.addEventListener("click", (event) => {
      // a click on an item marked data-stay (a switch, or a choice that shows its new state) leaves the menu open
      if (event.target instanceof Element && event.target.closest("[data-stay]")) return;
      entry.close();
      button.focus();
    }, { capture: true });
    list.addEventListener("keydown", (event) => {
      const items = /** @type {HTMLElement[]} */ ([...list.querySelectorAll("button")]).filter((b) => !b.closest("[hidden]"));
      const at = items.indexOf(/** @type {HTMLElement} */ (document.activeElement));
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        items[(at + (event.key === "ArrowDown" ? 1 : items.length - 1)) % items.length]?.focus();
      } else if (event.key === "Tab") {
        entry.close();
      }
    });
  }
}
