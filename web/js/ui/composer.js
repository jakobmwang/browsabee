// @ts-check
/**
 * The message input. Enter sends, Shift+Enter starts a new line, and Enter while an input method is composing
 * (Japanese, Chinese, …) is left to the input method. While a reply is being written and the box is empty, Send
 * becomes Stop (Escape anywhere on the page also stops; see app.js). The text stays in the box as a draft until the app
 * has accepted the message; the app then clears it (sent).
 *
 * The box has the text on top and a bar below it: the paperclip on the left; on the right the controls the page adds
 * (addControl: the permissions and model buttons), Stop and Send.
 *
 * Files are attached with the paperclip, by pasting files (but not text that comes with an image of itself, as copied
 * spreadsheet cells do), or by dropping them on the session (app.js). Each file shows as a chip below the box while it
 * is read; Send waits until every chip is ready or removed (a chip that blocks sending flashes when the user tries to
 * send).
 *
 * A slash command ("/clear") goes to the app (onCommand), not to the model, either when it is sent alone on one line or
 * when it is chosen in the list that appears above the box while the first word is typed ("/" and one word, nothing
 * after it). Text with more lines, or with words after a bare command (/clear, /new), is sent as a message. In the list, the arrow keys move the selection, Tab completes, Enter or a click runs the command, and
 * Escape closes the list (and nothing else).
 *
 * @typedef {{key: string, name: string, size: number, state: "uploading" | "ready" | "failed", error?: string}} Chip
 * @typedef {{name: string, alias?: string, description: string, arg?: boolean, bare?: boolean}} Command   a slash
 *   command. name and alias are without "/" (either may be typed); arg: whether words may follow it (Tab then adds a
 *   space after it); bare: it is a command only with nothing after it
 * @typedef {"sent" | "queued" | "kept" | "empty"} Sent
 *   the result of a send: sent; queued (added to the session's queue); kept (left in the box and not sent, because a
 *   file is not ready, or the page rejected it and showed why); empty (nothing to send)
 */

import { el, icon } from "./dom.js";
import { flash } from "./reveal.js";
import { text } from "./strings.js";

export class ComposerView {
  /**
   * @param {{onSend: (text: string, options: {queue: boolean}) => Promise<Exclude<Sent, "empty">>, onStop: () => void,
   *          onDraft: (text: string) => void, onFiles: (files: File[]) => void, onRemoveChip: (key: string) => void,
   *          onSendNow: () => void, commands: () => Command[], onCommand: (name: string, arg: string) => void,
   *          maxChars: number, signal: AbortSignal}} options
   *   signal: removes the listener on the visual viewport when the app closes. onSend: with queue, the message goes
   *   into the session's queue even when the session is idle (Send now). onSendNow: Ctrl+Enter (the app sends what is
   *   written and the queue immediately). commands: the slash commands currently available. onCommand: runs a command
   *   (the app clears the text once it accepts the command).
   */
  constructor({ onSend, onStop, onDraft, onFiles, onRemoveChip, onSendNow, commands, onCommand, maxChars, signal }) {
    this.onSend = onSend;
    this.commands = commands;
    this.onCommand = onCommand;
    /** The commands the list shows (none when it is closed), and the index of the selected one. @type {Command[]} */
    this.offered = [];
    this.chosen = 0;
    this.dismissed = false; // true after Escape closed the list; it stays closed until the text changes
    this.onSendNow = onSendNow;
    this.onStop = onStop;
    this.onDraft = onDraft;
    this.onFiles = onFiles;
    this.onRemoveChip = onRemoveChip;
    /** @type {Chip[]} */
    this.chips = [];
    this.pending = false; // true while the draft's saved files are matched with the session's files; Send waits
    this.running = false;
    this.stopping = false;
    /** The send in progress (Enter, Send, Send now), which resolves to its result. @type {Promise<Sent> | null} */
    this.sending = null;
    this.sends = 0;
    /** @type {"send" | "stop" | ""} the icon currently on the button */
    this.icon = "";
    this.input = /** @type {HTMLTextAreaElement} */ (el("textarea", {
      id: "message", rows: "1", placeholder: text.messagePlaceholder, "aria-label": text.messageLabel,
      maxlength: String(maxChars), autocomplete: "off", spellcheck: "true",
    }));
    this.button = /** @type {HTMLButtonElement} */ (el("button", { type: "submit", class: "send" }));
    // While the agent runs and a message is being written (Send then queues it), a separate Stop button is shown beside
    // Send.
    this.stopButton = /** @type {HTMLButtonElement} */ (el("button", { type: "button", class: "composer-stop",
      "aria-label": text.stop, title: text.stop }, icon("stop")));
    this.stopButton.hidden = true;
    this.stopButton.addEventListener("click", () => this.onStop());
    this.picker = /** @type {HTMLInputElement} */ (el("input", { type: "file", multiple: true, hidden: true,
      tabindex: "-1", "aria-hidden": "true" }));
    this.attach = /** @type {HTMLButtonElement} */ (el("button", { type: "button", class: "attach",
      "aria-label": text.attachFiles, title: text.attachFiles }, icon("attach")));
    this.chipList = el("ul", { class: "composer-chips", "aria-label": text.attachedFiles });
    this.chipList.hidden = true;
    this.controls = el("div", { class: "composer-controls" });
    this.list = el("div", { class: "composer-commands", id: "composer-commands", role: "listbox", hidden: true });
    // a press in the list does not take focus from the box
    this.list.addEventListener("mousedown", (event) => event.preventDefault());
    this.list.addEventListener("click", (event) => {
      const option = event.target instanceof Element ? event.target.closest("[role='option']") : null;
      const command = this.offered.find((one) => option?.id === `composer-command-${one.name}`);
      if (command) this.#run(command);
    });
    this.input.addEventListener("blur", () => this.#drawCommands());
    this.input.addEventListener("focus", () => this.#drawCommands());
    this.element = el("form", { class: "composer", "aria-label": text.messageLabel }, this.list,
      el("div", { class: "composer-box" }, this.input,
        el("div", { class: "composer-bar" }, this.attach, this.controls, this.stopButton, this.button)),
      this.chipList, this.picker);
    this.attach.addEventListener("click", () => this.picker.click());
    this.picker.addEventListener("change", () => {
      const files = [...(this.picker.files ?? [])];
      this.picker.value = ""; // so that the same file can be chosen again
      if (files.length) this.onFiles(files);
    });
    // Pasted files without text are attached; text is pasted as text, even when the clipboard also has an image of it.
    this.input.addEventListener("paste", (event) => {
      const data = event.clipboardData;
      if (!data || !data.files.length || data.getData("text/plain")) return;
      event.preventDefault();
      this.onFiles([...data.files]);
    });
    this.input.addEventListener("input", () => {
      this.#grow();
      this.onDraft(this.input.value);
      this.dismissed = false;
      this.#drawCommands();
      this.#drawButton();
    });
    this.input.addEventListener("keydown", (event) => {
      if (this.offered.length && !event.isComposing && this.#inList(event)) return;
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.isComposing) {
        event.preventDefault(); // send now: the app adds what is written to the queue and sends the queue immediately
        this.onSendNow();
        return;
      }
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
        event.preventDefault();
        if (this.running && !this.input.value.trim()) return; // Enter in an empty box never stops the agent; Stop does
        this.element.requestSubmit(); // while a reply is being written, the app adds the message to the queue
      }
    });
    // An on-screen keyboard shrinks the visual viewport, so the box is resized to fit the remaining space.
    window.visualViewport?.addEventListener("resize", () => this.#grow(), { signal });
    this.element.addEventListener("submit", (event) => {
      event.preventDefault();
      if (this.running && !this.input.value.trim()) this.onStop();
      else void this.#send();
    });
    this.#drawButton();
  }

  /** @param {string} value */
  setText(value) {
    this.input.value = value;
    this.dismissed = false;
    this.#grow();
    this.#drawCommands();
    this.#drawButton();
  }

  /**
   * Handles a key in the box while the list is open, and returns whether the list used it (the arrow keys, Tab, Enter,
   * Escape). Escape only closes the list; it does not also stop the agent or close other open elements (the app's
   * Escape handler sees it as handled).
   * @param {KeyboardEvent} event
   */
  #inList(event) {
    const plain = !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const n = this.offered.length;
      this.chosen = (this.chosen + (event.key === "ArrowDown" ? 1 : n - 1)) % n;
    } else if (event.key === "Tab" && plain) {
      const command = this.offered[this.chosen];
      this.input.value = `/${command.name}${command.arg ? " " : ""}`;
      this.input.dispatchEvent(new Event("input")); // updates the draft and the list
    } else if (event.key === "Enter" && plain) {
      this.#run(this.offered[this.chosen]);
    } else if (event.key === "Escape") {
      this.dismissed = true;
      event.stopPropagation();
    } else return false;
    event.preventDefault();
    this.#drawCommands();
    return true;
  }

  /** Runs a command chosen in the list, without words after it. @param {Command} command */
  #run(command) {
    this.onCommand(command.name, "");
  }

  /**
   * The command in the message, if the message is one: its name, and the text after it. A command is one line ("." does
   * not match a line break), and a bare command has nothing after it.
   * @param {string} message
   */
  #commandOf(message) {
    const found = /^\/(\S+)(.*)$/.exec(message.trim());
    const name = found?.[1].toLowerCase();
    const command = name ? this.commands().find((one) => one.name === name || one.alias === name) : undefined;
    const arg = found?.[2].trim() ?? "";
    return command && !(command.bare && arg) ? { name: command.name, arg } : null;
  }

  /**
   * Draws the list above the box: the commands whose name (or alias) starts with the text after "/", while the text is
   * "/" and one word only, the box has focus, and Escape has not closed the list.
   */
  #drawCommands() {
    const value = this.input.value;
    const typed = /^\/\S*$/.test(value) && document.activeElement === this.input && !this.input.disabled && !this.dismissed
      ? value.slice(1).toLowerCase() : null;
    const offered = typed === null ? [] : this.commands().filter((one) => one.name.startsWith(typed) || one.alias?.startsWith(typed));
    const was = this.offered[this.chosen]?.name;
    this.offered = offered;
    this.chosen = Math.max(0, offered.findIndex((one) => one.name === was));
    this.list.hidden = !offered.length;
    if (!offered.length) {
      this.input.removeAttribute("aria-activedescendant");
      this.input.removeAttribute("aria-controls");
      this.list.replaceChildren();
      return;
    }
    this.list.replaceChildren(...offered.map((one, i) => el("div", { role: "option", id: `composer-command-${one.name}`,
      class: "composer-command", "aria-selected": String(i === this.chosen) },
    el("span", { class: "composer-command-name" }, `/${one.name}`,
      one.alias ? el("span", { class: "composer-command-alias" }, `/${one.alias}`) : null),
    el("span", { class: "composer-command-description" }, one.description))));
    this.input.setAttribute("aria-controls", this.list.id);
    this.input.setAttribute("aria-activedescendant", `composer-command-${offered[this.chosen].name}`);
  }

  focus() {
    this.input.focus({ preventScroll: true });
  }

  /**
   * @param {{running: boolean, stopping: boolean, disabled: boolean}} state
   */
  update({ running, stopping, disabled }) {
    this.running = running;
    this.stopping = stopping;
    this.input.disabled = disabled;
    this.attach.disabled = disabled;
    if (disabled && this.offered.length) this.#drawCommands();
    this.#drawButton();
  }

  /** Adds a control to the bar, left of Stop and Send (the permissions and model buttons). @param {HTMLElement} control */
  addControl(control) {
    this.controls.append(control);
  }

  /** Shows the files attached so far. @param {Chip[]} chips */
  setChips(chips) {
    this.chips = chips;
    this.chipList.hidden = !chips.length;
    this.chipList.replaceChildren(...chips.map((chip) => {
      const remove = el("button", { type: "button", class: "chip-remove", "aria-label": text.removeFile(chip.name),
        title: text.removeFile(chip.name) }, icon("close"));
      remove.addEventListener("click", () => this.onRemoveChip(chip.key));
      const status = chip.state === "uploading" ? text.uploading : chip.state === "failed" ? chip.error || text.uploadFailed
        : text.size(chip.size);
      return el("li", { class: `file-chip is-${chip.state}`, "data-key": chip.key }, icon("file"),
        el("span", { class: "file-chip-name" }, chip.name),
        el("span", { class: "file-chip-size", role: chip.state === "failed" ? "alert" : undefined }, status), remove);
    }));
    this.#drawButton();
  }

  /**
   * Sends what is written, as Enter does. With queue, the message goes into the session's queue even when the session
   * is idle (Send now).
   * @param {{queue?: boolean}} [options] @returns {Promise<Sent>}
   */
  submit({ queue = false } = {}) {
    return this.#send(queue);
  }

  /** Whether anything is written or attached. */
  hasDraft() {
    return Boolean(this.input.value.trim()) || this.chips.length > 0;
  }

  /** @param {boolean} [queue] @returns {Promise<Sent>} */
  #send(queue = false) {
    const message = this.input.value;
    const command = this.#commandOf(message);
    if (command) { // handled by the app immediately: not queued, and the attached files stay
      this.onCommand(command.name, command.arg);
      return Promise.resolve(/** @type {Sent} */ ("kept"));
    }
    if (this.sending) return this.sending; // the same text is already being sent
    // files may be sent without text; a file that is not ready blocks the send, with or without text
    if (!message.trim() && !this.chips.length) return Promise.resolve(/** @type {Sent} */ ("empty"));
    if (this.#waiting()) {
      for (const chip of this.chipList.querySelectorAll(".file-chip:not(.is-ready)")) flash(chip);
      return Promise.resolve(/** @type {Sent} */ ("kept"));
    }
    const mine = ++this.sends;
    const sending = (async () => {
      try {
        return await this.onSend(message, { queue });
      } finally {
        if (mine === this.sends) { // skipped for a send from a session the user left meanwhile (reset)
          this.sending = null;
          this.#drawButton();
        }
      }
    })();
    this.sending = sending;
    this.#drawButton();
    return sending;
  }

  /**
   * Called when the app has accepted the message: clears the box, unless the user has started writing something else
   * meanwhile.
   * @param {string} message
   */
  sent(message) {
    if (this.input.value === message) this.setText("");
  }

  /** Called when another session is opened; a send in progress belongs to the previous session. */
  reset() {
    this.sends++;
    this.sending = null;
    this.#drawButton();
  }

  /** Sets whether the draft's saved files are being matched with the session's files. @param {boolean} pending */
  setPending(pending) {
    this.pending = pending;
    this.#drawButton();
  }

  /** Whether a ready file is attached (files may be sent without text). */
  #ready() {
    return this.chips.some((chip) => chip.state === "ready");
  }

  /** Whether a file is still uploading, has failed and is not yet removed, or is still being matched; Send waits then. */
  #waiting() {
    return this.pending || this.chips.some((chip) => chip.state !== "ready");
  }

  #drawButton() {
    const stop = this.running && !this.input.value.trim();
    const waiting = !stop && this.#waiting();
    const label = stop ? (this.stopping ? text.stopping : text.stop) : waiting ? text.sendWaits
      : this.running ? "Add to queue" : text.send;
    const kind = stop ? "stop" : "send";
    if (this.icon !== kind) { // replaced only when it changes, so that a click on it is not lost to a redraw
      this.icon = kind;
      this.button.replaceChildren(icon(kind));
    }
    this.button.setAttribute("aria-label", label);
    this.button.title = label;
    this.button.classList.toggle("is-stop", stop);
    this.button.disabled = stop ? this.stopping
      : Boolean(this.sending) || waiting || (!this.input.value.trim() && !this.#ready()) || this.input.disabled;
    this.button.classList.toggle("is-queue", this.running && !stop);
    this.stopButton.hidden = !(this.running && !stop);
    this.stopButton.disabled = this.stopping;
  }

  /** Grows with the text up to eight lines, and never beyond 40% of the visual viewport (an open keyboard reduces it). */
  #grow() {
    // The height is set through the CSSOM (not a style attribute), which the page's Content-Security-Policy allows.
    const line = parseFloat(getComputedStyle(this.input).lineHeight) || 24;
    const visible = window.visualViewport?.height ?? window.innerHeight;
    const cap = Math.max(line * 2, Math.min(line * 8 + 12, visible * 0.4));
    this.input.style.height = "auto";
    this.input.style.height = `${Math.min(this.input.scrollHeight, cap)}px`;
    this.input.style.overflowY = this.input.scrollHeight > cap ? "auto" : "hidden";
  }
}
