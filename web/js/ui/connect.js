// @ts-check
/**
 * The form for adding or changing a model. It needs the API's URL (and its key, if the API requires one). The models
 * the API lists (GET <url>/models) are offered in a select; where the API lists none, the user types the model's
 * name. Advanced holds the other settings, each as the user enters it: which API receives the requests (Chat
 * Completions, else Responses), the name shown in the menu, the context window, whether the model accepts images, and
 * how its thinking is set (the request field and its levels). Nothing is tested or guessed, and nothing is changed
 * later because of an API response. It is a real form with a password field, so that the browser's password manager
 * offers to save the key; the page stores the key only in its memory. The form is shown as the whole page before any
 * model is connected, and in the Models dialog.
 *
 * @typedef {import("../runtime/connection.js").Connection} Connection
 * @typedef {import("../runtime/connection.js").Preset} Preset
 */
import { COMPACT_AT, DEFAULT_CONTEXT, connectShared, forgetKey, keyOf, listModels, newConnectionId, offerToPasswordManager, offered,
  saveConnection } from "../runtime/connection.js";
import { answerView, el } from "./dom.js";

/** A labelled field. @param {string} label @param {HTMLElement} control @param {HTMLElement | string} [hint] */
const field = (label, control, hint = "") =>
  el("div", { class: "field" }, el("label", { for: control.id }, label), control,
    hint ? (typeof hint === "string" ? el("p", { class: "ui-note" }, hint) : hint) : null);

/** A valid request field name: letters, digits, _ and -, with dots separating nested fields. */
const FIELD_NAME = /^[A-Za-z_][\w-]*(\.[A-Za-z_][\w-]*)*$/;

/** The value of the select option that shows the text input for typing a model name. */
const TYPE_IT = "\u0000type";

/**
 * Builds the form for adding a model, or for changing initial. onDone receives the connection after it is saved.
 * @param {{initial?: Connection | null, onDone: (c: Connection) => void, onCancel?: () => void, onRemove?: () => void,
 *          intro?: boolean}} options
 */
export function connectForm({ initial = null, onDone, onCancel, onRemove, intro = false }) {
  const input = (/** @type {Record<string, string>} */ attributes) => /** @type {HTMLInputElement} */ (el("input", attributes));
  const url = input({ type: "url", name: "username", id: "ui-model-url", required: "", autocomplete: "username",
    placeholder: "https://models.example.org/v1", spellcheck: "false", value: initial?.url ?? "" });
  const had = initial ? keyOf(initial) : ""; // the key this page currently holds for the connection
  const key = input({ type: "password", name: "password", id: "ui-model-key", autocomplete: "current-password",
    placeholder: initial?.keyed && !had ? "Prompted when needed" : "Optional" });
  key.value = had;

  // The model is chosen from the API's list or typed (when the API lists none, or the user chooses "Type a name").
  const select = /** @type {HTMLSelectElement} */ (el("select", { id: "ui-model-pick" }));
  const typed = input({ type: "text", id: "ui-model-typed", spellcheck: "false", autocomplete: "off",
    placeholder: "Model name", value: initial?.model ?? "" });
  const modelLabel = el("label", { for: "ui-model-typed" }, "Model");
  const modelField = el("div", { class: "field" }, modelLabel, select, typed);
  select.hidden = true;
  modelField.hidden = !initial;

  // Advanced settings, each as the user enters it.
  const api = (/** @type {string} */ value, /** @type {string} */ path) => {
    const radio = input({ type: "radio", name: "ui-model-api", value });
    radio.checked = (initial?.api === "responses") === (value === "responses");
    return { radio, row: el("label", { class: "ui-radio" }, radio, el("span", {}, path)) };
  };
  const sessionApi = api("session", "/chat/completions");
  const responsesApi = api("responses", "/responses");
  const name = input({ type: "text", id: "ui-model-label", maxlength: "60", value: initial && initial.name !== initial.model ? initial.name : "",
    placeholder: initial?.model ?? "The model's name" });
  const context = input({ type: "number", id: "ui-model-context", step: "1", value: String(initial?.context ?? DEFAULT_CONTEXT) });
  const contextNote = el("p", { class: "ui-note" });
  const vision = input({ type: "checkbox", id: "ui-model-vision" });
  vision.checked = initial?.vision ?? true;
  const effortField = input({ type: "text", id: "ui-model-effort-field", spellcheck: "false", autocomplete: "off",
    placeholder: "e.g. reasoning_effort", value: initial?.effortSpec?.field ?? "" });
  const levels = input({ type: "text", id: "ui-model-levels", spellcheck: "false", autocomplete: "off",
    placeholder: "e.g. low, medium, high", value: initial?.effortSpec?.values.join(", ") ?? "" });
  const start = input({ type: "text", id: "ui-model-start", spellcheck: "false", autocomplete: "off",
    placeholder: "Default", value: initial?.effortSpec?.default ?? "" });
  const advanced = /** @type {HTMLDetailsElement} */ (el("details", { class: "ui-advanced" }, el("summary", {}, "Advanced"),
    el("fieldset", { class: "ui-api" }, el("legend", {}, "API"), el("div", { class: "ui-radio-row" }, sessionApi.row, responsesApi.row)),
    field("Name in the menu", name),
    field("Context window (tokens)", context, contextNote),
    el("label", { class: "ui-check" }, vision, el("span", {}, "Supports image input")),
    el("div", { class: "ui-two" },
      field("Reasoning field", effortField),
      field("Levels", levels),
      field("Default effort", start)),
    el("p", { class: "ui-note ui-effort-note" }, "Enter the API field and list levels from lowest to highest. Leave both blank to hide the effort menu.")));

  const status = el("div", { class: "ui-connect-status", role: "status" });
  const submit = el("button", { type: "submit", class: "button button-primary" }, initial ? "Save" : "Add");
  const cancel = onCancel ? el("button", { type: "button", class: "button button-quiet" }, "Cancel") : null;
  cancel?.addEventListener("click", () => onCancel?.());
  const remove = onRemove ? el("button", { type: "button", class: "button button-quiet ui-remove" }, "Remove") : null;
  remove?.addEventListener("click", () => onRemove?.());

  /** @param {string} text @param {boolean} [bad] @param {string} [answer] the whole API response, shown collapsed below */
  const say = (text, bad = false, answer = "") => {
    status.replaceChildren(answer ? answerView(text, answer) : text);
    status.classList.toggle("is-bad", bad);
  };

  /**
   * Shows an error directly under a field (opening Advanced if the field is in it); the error is removed when the
   * field's value changes. @param {HTMLInputElement} control @param {string} text
   */
  const refuse = (control, text) => {
    if (advanced.contains(control)) advanced.open = true;
    const problem = el("p", { class: "ui-field-error", role: "alert" }, text);
    control.after(problem);
    control.setAttribute("aria-invalid", "true");
    control.focus();
    control.addEventListener("input", () => {
      problem.remove();
      control.removeAttribute("aria-invalid");
    }, { once: true });
  };

  // The models this installation offers that need the user's own key (on the first page, also the models it shares).
  // Clicking one that needs a key fills in the form with its values from models.json.
  const offerList = el("div", { class: "ui-presets" });
  offerList.hidden = true;
  if (!initial) {
    void offered().then((all) => {
      const list = intro ? all : all.filter((one) => !one.shared);
      if (!list.length) return;
      offerList.hidden = false;
      offerList.replaceChildren(el("p", { class: "ui-presets-label" }, "Available from this server"), ...list.map((one) => {
        const button = el("button", { type: "button", class: "ui-preset" }, el("span", { class: "ui-model-name" }, one.name),
          el("span", { class: "ui-note" }, [one.note, one.shared ? "No key needed." : "Needs your own key."].filter(Boolean).join(" ")));
        button.addEventListener("click", async () => {
          if (one.shared) { // the server holds the key, so connect immediately
            say(`Connecting to ${one.name}…`);
            try {
              onDone(await connectShared(one));
            } catch (error) {
              say(error instanceof Error ? error.message : String(error), true);
            }
            return;
          }
          url.value = one.url;
          typed.value = one.model;
          name.value = one.name;
          if (one.context) context.value = String(one.context);
          contextTouched = Boolean(one.context);
          if (typeof one.vision === "boolean") vision.checked = one.vision;
          (one.api === "responses" ? responsesApi : sessionApi).radio.checked = true;
          effortField.value = one.effort?.field ?? "";
          levels.value = one.effort?.values.join(", ") ?? "";
          start.value = one.effort?.default ?? "";
          for (const other of offerList.querySelectorAll(".ui-preset")) other.classList.toggle("is-current", other === button);
          listedFor = "";
          key.focus();
        });
        return button;
      }));
    }).catch(() => {});
  }

  /** @type {{id: string, context: number | null}[] | null} */
  let models = null; // the API's model list, once the API has returned one
  let listedFor = initial ? `${initial.url}\n${had}` : ""; // the URL and key of the last list request
  /** @type {{at: string, promise: Promise<"listed" | "type" | "same">} | null} */
  let asking = null; // the list request in progress
  // A context window that the user typed (now, or earlier as recorded by contextSet) or that models.json gave is not
  // changed; otherwise the window follows the chosen model.
  let contextTouched = Boolean(initial?.contextSet);

  const address = () => url.value.trim().replace(/\/+$/, "");
  const modelId = () => (select.hidden || select.value === TYPE_IT ? typed.value : select.value).trim();

  /** Shows the model control, which is the list (with "Type a name") or the text input. */
  const showModel = () => {
    const typing = select.hidden || select.value === TYPE_IT;
    typed.hidden = !typing;
    modelLabel.setAttribute("for", select.hidden ? typed.id : select.id);
    if (!typing && typed.value !== select.value) typed.value = select.value;
    name.placeholder = modelId() || "The model's name";
    // the context window that the list gives for the model, unless the user set one
    const listed = models?.find((m) => m.id === modelId())?.context ?? null;
    // when editing with the saved model selected and no list received (yet), the saved window is not changed
    const kept = contextTouched || (initial && !models && modelId() === initial.model);
    if (!kept) context.value = String(listed ?? DEFAULT_CONTEXT);
    contextFrom = kept ? "" : listed ? "From the API. " : "Not reported by the API. ";
    describeContext();
  };
  let contextFrom = "";
  /** Describes how the window is used. It is not sent to the API; the session is compacted at COMPACT_AT of it. */
  const describeContext = () => {
    const tokens = Math.round(Number(context.value));
    contextNote.textContent = `${contextFrom}Compacts at ${COMPACT_AT * 100}%`
      + `${tokens >= 1024 ? ` (${Math.round(tokens * COMPACT_AT).toLocaleString("en")} tokens)` : ""}.`;
  };
  describeContext();
  select.addEventListener("change", () => {
    if (select.value === TYPE_IT) typed.value = ""; // for a name the list does not have, the text input starts empty
    showModel();
    if (select.value === TYPE_IT) typed.focus();
  });
  typed.addEventListener("input", showModel);
  context.addEventListener("input", () => {
    contextTouched = true;
    contextFrom = "";
    describeContext();
  });

  /**
   * Requests the API's model list. A new request is made only for a different URL or key; while a request is in
   * progress, its promise is returned.
   * @returns {Promise<"listed" | "type" | "same">}
   */
  const list = () => {
    const at = `${address()}\n${key.value}`;
    if (!address()) return Promise.resolve("same");
    if (asking?.at === at) return asking.promise;
    if (at === listedFor) return Promise.resolve("same");
    listedFor = at;
    const promise = ask(at);
    asking = { at, promise };
    return promise;
  };

  /** @param {string} at the URL and key of this request @returns {Promise<"listed" | "type" | "same">} */
  const ask = async (at) => {
    say("Loading models…");
    let result;
    try {
      result = await listModels(address(), key.value);
    } catch (error) {
      result = { problem: { message: error instanceof Error ? error.message : String(error), answer: "" } };
    }
    if (asking && asking.at !== at) return asking.promise; // the URL or key changed meanwhile; return the newer result
    asking = null;
    modelField.hidden = false;
    // a name the user typed stays in the text input if the list does not have it; a model chosen from an earlier list
    // does not
    const before = modelId();
    const typing = (select.hidden || select.value === TYPE_IT) && Boolean(before);
    if ("models" in result && result.models.length) {
      models = result.models;
      select.replaceChildren(...models.map((m) => el("option", { value: m.id }, m.id)),
        el("option", { value: TYPE_IT }, "Type a name…"));
      select.value = models.some((m) => m.id === before) ? before : typing ? TYPE_IT : models[0].id;
      select.hidden = false;
      showModel();
      say(models.length === 1 ? "The API lists one model." : `The API lists ${models.length} models.`);
      return "listed";
    }
    models = null;
    select.hidden = true;
    showModel();
    if ("models" in result) {
      say("No models listed. Type the name.");
      return "type";
    }
    // no list: show the error and the API's response unchanged; the user can type the model name, or change the URL
    // or key
    status.replaceChildren(answerView(result.problem.message, result.problem.answer),
      el("span", { class: "ui-note" }, "Type the model name, or check address and key."));
    status.classList.add("is-bad");
    return "type";
  };
  url.addEventListener("change", () => void list());
  key.addEventListener("change", () => void list());

  const form = /** @type {HTMLFormElement} */ (el("form", { class: "ui-connect-form", autocomplete: "on", novalidate: true },
    intro ? el("h1", {}, "Connect a model") : el("h2", {}, initial ? `Edit ${initial.name}` : "Add a model"),
    intro ? el("p", { class: "ui-connect-lead" }, "Connect an API that speaks OpenAI Chat Completions or Responses.") : null,
    offerList,
    field("API address", url, "Usually ends in /v1."),
    field("API key", key),
    modelField, status, advanced,
    el("div", { class: "form-actions" }, remove, cancel, submit)));

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (submit.hasAttribute("aria-busy")) return;
    submit.setAttribute("aria-busy", "true");
    try {
      for (const problem of form.querySelectorAll(".ui-field-error")) problem.remove();
      if (!address()) {
        refuse(url, "Give the API's address.");
        return;
      }
      const before = modelId();
      const outcome = await list();
      // the list just arrived with several models, so the user chooses one (a model already chosen that is in the
      // list stays selected)
      if (outcome === "listed" && models && models.length > 1 && !models.some((m) => m.id === before)) {
        say(`${models.length} models`);
        select.focus();
        return;
      }
      const id = modelId();
      if (!id) {
        if (outcome !== "type") refuse(typed, "Type the model name."); // otherwise the status shows the list result
        return;
      }
      const field = effortField.value.trim();
      const values = [...new Set(levels.value.split(",").map((v) => v.trim()).filter(Boolean))];
      if (field && !FIELD_NAME.test(field)) {
        refuse(effortField, "Use letters, digits, _, and - (use a dot for nested fields).");
        return;
      }
      if (field && !values.length) {
        refuse(levels, "Add levels, or clear the field.");
        return;
      }
      if (!field && values.length) {
        refuse(effortField, "Add the field, or clear the levels.");
        return;
      }
      const first = start.value.trim();
      if (first && !values.includes(first)) {
        refuse(start, values.length ? "A level, or empty." : "Add levels first, or clear this.");
        return;
      }
      const window = Math.round(Number(context.value));
      if (!(window >= 1024)) {
        refuse(context, "At least 1024.");
        return;
      }
      // The key is saved as typed. A key this page had and the user cleared is forgotten; a key this page did not have
      // is still prompted for when needed.
      const cleared = Boolean(initial && had && !key.value);
      if (cleared && initial) forgetKey(initial);
      /** @type {Connection} */
      const connection = { id: initial?.id ?? newConnectionId(), name: name.value.trim() || id, url: address(), model: id,
        key: key.value, keyed: key.value ? true : cleared ? false : Boolean(initial?.keyed),
        vision: vision.checked, context: window, ...(contextTouched ? { contextSet: true } : {}),
        reasoningField: initial?.reasoningField ?? null, extra: initial?.extra ?? {},
        effortSpec: field ? { field, values, ...(first ? { default: first } : {}) } : null, ...(initial?.effortChoice !== undefined ? { effortChoice: initial.effortChoice } : {}),
        ...(responsesApi.radio.checked ? { api: /** @type {const} */ ("responses") } : {}) };
      saveConnection(connection);
      if (key.value) void offerToPasswordManager(connection.url, key.value, connection.name);
      onDone(connection);
    } finally {
      submit.removeAttribute("aria-busy");
    }
  });

  if (initial) {
    showModel();
    // request the API's list so that the user can choose another model, if the page can (it holds the key, or the API
    // needs none)
    if (!initial.keyed || had) {
      listedFor = "";
      void list();
    }
  }
  return { form, focus: () => (initial ? url : url.value ? key : url).focus() };
}

/**
 * Shows the form as the whole page, before any model is connected.
 * @param {HTMLElement} root @param {(c: Connection) => void} onDone
 */
export function connectPage(root, onDone) {
  const { form, focus } = connectForm({ intro: true, onDone: (c) => {
    form.replaceWith(); // removing the form makes the browser treat it as submitted and offer to save the key
    onDone(c);
  } });
  root.className = "app ui-connect-page";
  root.replaceChildren(el("main", { class: "ui-connect-card" }, form));
  focus();
}
