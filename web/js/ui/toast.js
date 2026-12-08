// @ts-check
/**
 * A short message ("Copied.", "web.html is shown.") that screen readers announce and that is removed after a few
 * seconds. It is shown above the message box, in the middle of the session view (setToastHost), or at the bottom of
 * the screen while there is no message box.
 */

import { el, icon } from "./dom.js";

/** @type {HTMLElement | null} */
let host = null;
/** @type {HTMLElement | null} */
let place = null;

/** Sets where toasts are shown from now on (directly above this element). @param {HTMLElement} element */
export function setToastHost(element) {
  place = element;
  if (host && host.parentElement !== place) host.remove();
}

/**
 * @param {string} message
 * @param {{error?: boolean, action?: {label: string, run: () => void}}} [options] error: an error message (announced
 *   immediately, and shown longer); action: a button beside the message (the toast is shown longer)
 */
export function toast(message, { error = false, action } = {}) {
  if (!host || !host.isConnected) {
    host = el("div", { class: "toasts", role: "status", "aria-live": "polite" });
    (place?.isConnected ? place : document.body).append(host);
  }
  const button = action ? el("button", { type: "button", class: "toast-action" }, action.label) : null;
  const node = el("div", { class: `toast${error ? " toast-error" : ""}`, role: error ? "alert" : undefined },
    error ? icon("close") : null, el("span", {}, message), button);
  button?.addEventListener("click", () => {
    node.remove();
    action?.run();
  });
  host.append(node);
  setTimeout(() => {
    node.classList.add("is-leaving");
    setTimeout(() => node.remove(), 200);
  }, error ? 6000 : action ? 6000 : 2600);
  return node;
}
