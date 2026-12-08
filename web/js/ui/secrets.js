// @ts-check
/**
 * The dialogs in which the user enters secrets. One prompts for a key or a credential value that the page does not have
 * (a password field that the browser's password manager can fill and offers to save). The other lists the credentials
 * and lets the user add, change and remove them. The values are held only in this page's memory (runtime/secrets.js).
 *
 * @typedef {import("../runtime/secrets.js").Ask} Ask
 * @typedef {import("../runtime/credentials.js").Credential} Credential
 */
import { offerToPasswordManager } from "../runtime/connection.js";
import { credentials, hasValue, nameProblem, parseHosts, removeCredential, saveCredential } from "../runtime/credentials.js";
import { askDialog } from "./dialogs.js";
import { el } from "./dom.js";

let fields = 0;
/** A labelled field. @param {string} label @param {HTMLInputElement} input @param {string} [hint] */
function field(label, input, hint = "") {
  input.id ||= `ui-secret-${++fields}`;
  return el("div", { class: "field" }, el("label", { for: input.id }, label), input, hint ? el("p", { class: "ui-note" }, hint) : null);
}

/** Opens a modal dialog; closing it removes it from the DOM. @param {string} className @param {HTMLElement} content */
function openDialog(className, content) {
  const dialog = /** @type {HTMLDialogElement} */ (el("dialog", { class: `dialog ${className}` }, content));
  const back = /** @type {HTMLElement | null} */ (document.activeElement);
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) dialog.close(); // a click on the backdrop cancels
  });
  dialog.addEventListener("close", () => {
    dialog.remove();
    if (back?.isConnected) back.focus();
  });
  document.body.append(dialog);
  dialog.showModal();
  return dialog;
}

/**
 * Asks the user for a secret. Resolves to the typed value, or null if the user cancels.
 * @param {Ask} ask @returns {Promise<string | null>}
 */
export function askSecretDialog(ask) {
  return new Promise((resolve) => {
    const user = /** @type {HTMLInputElement} */ (el("input", { type: "text", name: "username", autocomplete: "username",
      readonly: true, spellcheck: "false" }));
    user.value = ask.username;
    const value = /** @type {HTMLInputElement} */ (el("input", { type: "password", name: "password",
      autocomplete: "current-password", required: true }));
    const cancel = el("button", { type: "button", class: "button button-quiet" }, "Cancel");
    const use = el("button", { type: "submit", class: "button button-primary" }, "Use");
    const form = /** @type {HTMLFormElement} */ (el("form", { class: "dialog-form ui-connect-form", autocomplete: "on" },
      el("h2", {}, ask.title), el("p", { class: "ui-connect-lead" }, ask.lead),
      field(ask.id.startsWith("model:") ? "API address" : "Name", user), field(ask.label, value),
      el("div", { class: "form-actions" }, cancel, use)));
    let given = /** @type {string | null} */ (null);
    const dialog = openDialog("ui-secret-dialog", form);
    dialog.addEventListener("close", () => resolve(given));
    cancel.addEventListener("click", () => dialog.close());
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (!value.value) return;
      given = value.value;
      void offerToPasswordManager(ask.username, given, ask.title);
      form.replaceWith(); // removing the form makes the browser treat it as submitted and offer to save the value
      dialog.close();
    });
    value.focus();
  });
}

/**
 * The credentials dialog. It lists each credential with its name, its hosts and whether this page holds its value,
 * and lets the user add, change and remove credentials.
 * @param {() => void} [onClose]
 */
export function credentialsDialog(onClose) {
  const body = el("div", { class: "dialog-form ui-credentials" });
  const dialog = openDialog("ui-credentials-dialog", body);
  if (onClose) dialog.addEventListener("close", onClose);

  const showList = () => {
    const list = credentials();
    const add = el("button", { type: "button", class: "button button-primary" }, "Add a credential");
    add.addEventListener("click", () => showForm(null));
    const close = el("button", { type: "button", class: "button button-quiet" }, "Close");
    close.addEventListener("click", () => dialog.close());
    body.replaceChildren(
      el("h2", {}, "Credentials"),
      el("p", { class: "ui-connect-lead" }, "The agent writes {{name}}. The value is added only for the listed addresses."),
      list.length ? el("ul", { class: "ui-credential-list" }, ...list.map((credential) => {
        const edit = el("button", { type: "button", class: "button button-small button-quiet" }, "Edit");
        edit.addEventListener("click", () => showForm(credential));
        const remove = el("button", { type: "button", class: "button button-small button-quiet button-danger-text" }, "Remove");
        remove.addEventListener("click", () => askDialog(document.body, { title: `Remove {{${credential.name}}}?`,
          confirm: "Remove", danger: true, body: "It is deleted from this browser.",
          onConfirm: async () => {
            removeCredential(credential.name);
            showList();
          } }));
        return el("li", { class: "ui-credential" },
          el("div", { class: "ui-credential-text" }, el("span", { class: "ui-model-name" }, `{{${credential.name}}}`),
            el("span", { class: "ui-note" }, `For ${credential.hosts.join(", ")} · `
              + (hasValue(credential.name) ? "entered" : "asked for when it is needed"))),
          edit, remove);
      })) : el("p", { class: "ui-note" }, "None yet."),
      el("div", { class: "form-actions" }, close, add));
    add.focus();
  };

  /** @param {Credential | null} initial */
  const showForm = (initial) => {
    const name = /** @type {HTMLInputElement} */ (el("input", { type: "text", name: "username", autocomplete: "username",
      spellcheck: "false", maxlength: "40", placeholder: "my_api" }));
    const hosts = /** @type {HTMLInputElement} */ (el("input", { type: "text", spellcheck: "false",
      placeholder: "api.example.org" }));
    const value = /** @type {HTMLInputElement} */ (el("input", { type: "password", name: "password",
      autocomplete: "current-password", placeholder: initial ? "Unchanged (type to change it)" : "" }));
    name.value = initial?.name ?? "";
    hosts.value = initial?.hosts.join(", ") ?? "";
    const problem = el("p", { class: "form-error", role: "alert" });
    problem.hidden = true;
    const back = el("button", { type: "button", class: "button button-quiet" }, "Cancel");
    back.addEventListener("click", showList);
    const save = el("button", { type: "submit", class: "button button-primary" }, "Save");
    const form = /** @type {HTMLFormElement} */ (el("form", { class: "ui-connect-form", autocomplete: "on" },
      el("h2", {}, initial ? `Credential: ${initial.name}` : "Add a credential"),
      field("Name", name, "The agent writes it as {{name}}."),
      field("For the addresses", hosts, "api.example.org or *.example.org"),
      field("Value", value, "Optional. Sent only over https."),
      problem, el("div", { class: "form-actions" }, back, save)));
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const wrong = nameProblem(name.value.trim());
      const parsed = parseHosts(hosts.value);
      const clash = !initial || initial.name !== name.value.trim()
        ? credentials().some((c) => c.name === name.value.trim()) : false;
      problem.textContent = wrong || parsed.problem || (clash ? `${name.value.trim()} already exists.` : "");
      problem.hidden = !problem.textContent;
      if (problem.textContent) return;
      try {
        saveCredential({ name: name.value.trim(), hosts: parsed.hosts }, value.value, initial?.name);
      } catch (error) {
        problem.textContent = error instanceof Error ? error.message : String(error);
        problem.hidden = false;
        return;
      }
      if (value.value) void offerToPasswordManager(name.value.trim(), value.value, `Credential ${name.value.trim()}`);
      showList();
    });
    body.replaceChildren(form);
    (initial ? value : name).focus();
  };

  showList();
}
