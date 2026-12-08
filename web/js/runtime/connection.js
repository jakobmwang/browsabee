// @ts-check
/**
 * The models the user connected. Each is the URL of an OpenAI-compatible API, the model there, and the model's
 * capabilities, stored in this browser (localStorage) and nowhere else. The API key is not stored there. The user
 * types it into a password field (the browser's password manager can store it and fill it in), this page holds it in
 * memory (runtime/secrets.js), and the user is asked for it again after a reload when a call needs it. The server
 * stores none of this; its model relay forwards each call to the URL the page names (runtime/model.js).
 *
 * The user's settings (the form in ui/connect.js) define the model; nothing is tested or guessed. They are the model's
 * name, from the API's list (/models) or typed; its context window, from that list where the API gives it, else as
 * typed (DEFAULT_CONTEXT unless changed); whether it accepts images; which API takes its requests (Chat Completions,
 * or Responses when api is "responses"); and how its thinking is set, by the request field named and the levels given
 * for it. When the API rejects a request, the error is shown as the API wrote it, and nothing is changed because of it.
 *
 * @typedef {{id: string, name: string, url: string, model: string, keyed?: boolean, key?: string, vision: boolean,
 *            context: number, contextSet?: boolean, reasoningField: string | null, extra: object, preset?: string,
 *            effortSpec?: EffortSpec | null, effortChoice?: string, api?: "responses"}} Connection
 *   contextSet: the context window comes from the user (typed) or from models.json, not from the API's list or
 *   DEFAULT_CONTEXT (false means a shared model whose window is still to be looked up in the API's list);
 *   keyed: the API requires a key (the user is asked for it when this page does not have it); key: present only as
 *   input to saveConnection, never stored; preset: a model the installation shares with all users (the server holds
 *   its URL and key);
 *   effortSpec: how its thinking is set (null when it is not set; then there is no effort menu); effortChoice: the
 *   level chosen in the menu ("" means Default, which sends nothing); api: "responses" when its requests go to the
 *   API's Responses API (core/responses.js), else Chat Completions
 * @typedef {{field: string, values: string[], default?: string}} EffortSpec
 *   field: the request field, with a dotted name for a nested field ("reasoning.effort" sends {reasoning: {effort}});
 *   values: the levels, least thinking first (the first is used for titles and summaries); default: the level the
 *   menu starts at (without it, the menu starts at Default, which sends nothing)
 * @typedef {{field: string, values: string[], choices: string[], value: string}} Effort
 *   the menu's options (choices, with Default "" first unless the spec has a default) and the chosen value
 * @typedef {{id: string, name: string, url: string, model: string, context?: number, vision?: boolean, note?: string,
 *            effort?: EffortSpec, api?: "responses", default: boolean, shared: boolean}} Preset
 *   a model the installation offers (server/presets.mjs)
 */

import { apiError } from "../core/openai.js";
import { needSecret, secret, setSecret } from "./secrets.js";

const LIST = "models";
const ACTIVE = "model";

/** @returns {Connection[]} */
export function connections() {
  try {
    const list = JSON.parse(localStorage.getItem(LIST) || "[]");
    if (!Array.isArray(list)) return [];
    const kept = list.filter((c) => c && typeof c.url === "string" && typeof c.model === "string");
    // Fields that an earlier version's tests stored (including the effort they chose) are removed; the menu starts at
    // its default.
    const OLD = ["effort", "thinks", "effortTest", "found", "tools"];
    if (kept.some((c) => OLD.some((k) => k in c))) {
      for (const c of kept) for (const k of OLD) delete c[k];
      localStorage.setItem(LIST, JSON.stringify(kept));
    }
    // A key that an earlier version stored here is moved to this page's memory and removed from localStorage.
    if (kept.some((c) => typeof c.key === "string")) {
      for (const c of kept) {
        if (typeof c.key !== "string") continue;
        if (c.key) setSecret(`model:${c.id}`, c.key);
        c.keyed = Boolean(c.key) || Boolean(c.keyed);
        delete c.key;
      }
      localStorage.setItem(LIST, JSON.stringify(kept));
    }
    return kept;
  } catch {
    return [];
  }
}

/** The connection's key if this page currently holds it, else "". @param {Connection} c */
export function keyOf(c) {
  return c.preset ? "" : secret(`model:${c.id}`);
}

/**
 * The connection's key. The user is asked for it if this page does not have it. Returns "" if the API needs no key or
 * the user does not enter one. A key the API rejected is cleared (forgetKey), so that the user is asked for it again.
 * @param {Connection} c
 */
export function modelKey(c) {
  if (c.preset || !c.keyed) return Promise.resolve("");
  let host = c.url;
  try {
    host = new URL(c.url).host;
  } catch { /* not a valid URL; the whole URL is shown */ }
  return needSecret({ id: `model:${c.id}`, username: c.url, label: "API key", title: `The key for ${c.name}`,
    lead: `The API at ${host} wants its key. This page keeps it until it is closed or reloaded (it is not stored in `
      + "the browser's storage); your browser's password manager can keep it and fill it in." });
}

/** @param {Connection} c */
export function forgetKey(c) {
  setSecret(`model:${c.id}`, "");
}

/** The connection in use, or null. */
export function activeConnection() {
  const all = connections();
  let id = "";
  try {
    id = localStorage.getItem(ACTIVE) || "";
  } catch { /* none */ }
  return all.find((c) => c.id === id) ?? all[0] ?? null;
}

/**
 * Saves a new or changed connection and makes it the active one. Its key, if given, is stored only in this page's
 * memory.
 * @param {Connection} connection
 */
export function saveConnection(connection) {
  const { key, ...kept } = connection;
  if (key) setSecret(`model:${connection.id}`, key);
  kept.keyed = Boolean(key) || Boolean(connection.keyed);
  const all = connections().filter((c) => c.id !== connection.id);
  all.push(kept);
  try {
    localStorage.setItem(LIST, JSON.stringify(all));
    localStorage.setItem(ACTIVE, connection.id);
  } catch {
    throw new Error("Could not save: the browser refused storage.");
  }
}

/** @param {string} id */
export function useConnection(id) {
  try {
    localStorage.setItem(ACTIVE, id);
  } catch { /* for this page only */ }
}

/** @param {string} id */
export function removeConnection(id) {
  setSecret(`model:${id}`, "");
  try {
    localStorage.setItem(LIST, JSON.stringify(connections().filter((c) => c.id !== id)));
    if (localStorage.getItem(ACTIVE) === id) localStorage.removeItem(ACTIVE);
  } catch { /* storage unavailable, so nothing is stored */ }
}

/**
 * Offers a secret to the browser's password manager when the browser supports PasswordCredential (the browser also
 * offers to save the form it was typed into). @param {string} id the id it is stored under @param {string} password
 * @param {string} name
 */
export async function offerToPasswordManager(id, password, name) {
  try {
    const Credential = /** @type {any} */ (globalThis).PasswordCredential;
    if (!Credential || !globalThis.isSecureContext || !password) return;
    await navigator.credentials.store(new Credential({ id, password, name }));
  } catch { /* the browser rejected it; the password manager can still save the form's own fields */ }
}

/**
 * Requests an API's model list from the model relay. @param {string} url @param {string} key
 * @param {string} [preset] a shared model's id (the server then supplies url and key)
 */
async function call(url, key, preset = "") {
  const response = await fetch(new URL("../../api/model/models", import.meta.url), {
    method: "POST",
    headers: { "content-type": "application/json", ...(preset ? { "x-model-preset": preset }
      : { "x-model-url": url, ...(key ? { authorization: `Bearer ${key}` } : {}) }) },
    body: "{}",
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch { /* not JSON, for example an HTML error page */ }
  // relay is true when the relay produced the error (x-relay-error), not the API
  return { status: response.status, statusText: response.statusText, json, text, relay: Boolean(response.headers.get("x-relay-error")) };
}

/**
 * The models an API lists (GET <url>/models), each with its context window where the list gives it. When there is no
 * list, the response received instead, unchanged (core/openai.js apiError). reached is false when no response was
 * received.
 * @param {string} url @param {string} key @param {string} [preset]
 * @returns {Promise<{models: {id: string, context: number | null}[]} | {problem: {message: string, answer: string, reached?: false}}>}
 */
export async function listModels(url, key, preset = "") {
  let got;
  try {
    got = await call(url, key, preset);
  } catch (error) {
    return { problem: { message: `Could not reach the server (${error instanceof Error ? error.message : error}).`, answer: "", reached: false } };
  }
  const { status, statusText, json, text, relay } = got;
  const data = Array.isArray(json?.data) ? json.data : Array.isArray(json?.models) ? json.models : null;
  if (status >= 400 || !data) {
    const { message, answer } = apiError({ status, statusText, body: text, fromApi: !relay });
    return { problem: { message: status < 400 ? `${message.replace(/[.:]?$/, "")} (not a list of models).` : message, answer } };
  }
  return { models: data.map((/** @type {any} */ m) => ({
    id: String(m.id ?? m.name ?? m.model ?? ""),
    context: Number(m.max_model_len ?? m.context_length ?? m.context_window ?? m.max_context_length ?? m.context_size) || null,
  })).filter((/** @type {{id: string}} */ m) => m.id) };
}

/** The menu label for a level ("" is Default, which sends nothing). @param {string} value */
export function effortName(value) {
  return value || "Default";
}

/**
 * The request body fields that set the thinking level: the named field with the level as its value (true, false and
 * numbers as JSON values, anything else as a string); an empty object for Default.
 * @param {{field: string, value: string} | null | undefined} effort
 */
export function effortBody(effort) {
  if (!effort?.field || !effort.value) return {};
  const raw = effort.value;
  const value = raw === "true" ? true : raw === "false" ? false : /^-?\d+(\.\d+)?$/.test(raw) ? Number(raw) : raw;
  /** @type {Record<string, any>} */
  const body = {};
  const names = effort.field.split(".");
  let at = body;
  for (const name of names.slice(0, -1)) at = at[name] = {};
  at[names[names.length - 1]] = value;
  return body;
}

/** A connection's effort menu options and the chosen value; null if its thinking is not set. @param {Connection} c @returns {Effort | null} */
export function effortOf(c) {
  const spec = c.effortSpec;
  if (!spec?.field || !spec.values?.length) return null;
  const start = spec.default && spec.values.includes(spec.default) ? spec.default : "";
  const choices = start ? spec.values : ["", ...spec.values];
  const chosen = c.effortChoice;
  return { field: spec.field, values: spec.values, choices, value: typeof chosen === "string" && choices.includes(chosen) ? chosen : start };
}

/** Saves the effort chosen for a connection (the menu beside the model). @param {string} id @param {string} value */
export function chooseEffort(id, value) {
  const all = connections();
  const one = all.find((c) => c.id === id);
  if (!one) return;
  one.effortChoice = value;
  try {
    localStorage.setItem(LIST, JSON.stringify(all));
  } catch { /* for this page only */ }
}

/**
 * Changes a connection's stored fields and nothing else (the active connection stays active).
 * @param {string} id @param {Partial<Connection>} changes
 */
export function updateConnection(id, changes) {
  const all = connections();
  const one = all.find((c) => c.id === id);
  if (!one) return;
  Object.assign(one, changes);
  try {
    localStorage.setItem(LIST, JSON.stringify(all));
  } catch { /* for this page only */ }
}

/**
 * Updates the connected shared models to what models.json contains now (it may have changed since a model was
 * connected): name, model, context window and vision where models.json gives them, effort and API. When the model
 * changed and models.json gives no context window, the window comes from the API's list, else DEFAULT_CONTEXT (as in
 * connectShared).
 * @param {Preset[]} list @returns {Promise<Connection[]>} the connections that changed
 */
export async function refreshShared(list) {
  const changed = [];
  const lookups = [];
  for (const c of connections()) {
    if (!c.preset) continue;
    const one = list.find((p) => p.id === c.preset);
    const model = one?.model || c.model;
    // a changed model is used immediately; its context window is set once the API returns its list (the lookup runs
    // again after a reload)
    if (one && !one.context && (model !== c.model || c.contextSet === false)) {
      lookups.push(listModels(one.url, "", one.id).then((listed) => {
        if ("problem" in listed && listed.problem.reached === false) return; // no response (a reload); retried at the next load
        const saved = connections().find((x) => x.id === c.id);
        if (saved?.model !== model || saved.contextSet !== false) return; // changed or resolved meanwhile (another tab)
        const context = ("models" in listed ? listed.models.find((m) => m.id === model)?.context : null) ?? DEFAULT_CONTEXT;
        updateConnection(c.id, { context, contextSet: undefined });
        changed.push({ ...saved, context });
      }));
    }
    const now = { effortSpec: one?.effort ?? null, api: one?.api,
      ...(one ? { name: one.name, vision: one.vision ?? true, model } : {}),
      ...(one?.context ? { context: one.context, contextSet: true } : model !== c.model ? { contextSet: false } : {}) };
    const before = Object.fromEntries(Object.keys(now).map((k) => [k, k === "effortSpec" ? c.effortSpec ?? null : c[k]]));
    if (JSON.stringify(now) === JSON.stringify(before)) continue;
    updateConnection(c.id, now);
    changed.push({ ...c, ...now });
  }
  await Promise.all(lookups);
  return changed;
}

/** The context window for a model whose API's list does not give one, unless the user types another value. */
export const DEFAULT_CONTEXT = 128_000;

/** The fraction of the context window that may be filled before the session is compacted automatically (the window
 *  size is not sent to the model). */
export const COMPACT_AT = 0.75;

/** A random id (not crypto.randomUUID, which requires https). */
export function newConnectionId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The models this installation offers (none if it offers none or is unreachable). @returns {Promise<Preset[]>} */
export async function offered() {
  try {
    const response = await fetch(new URL("../../api/presets", import.meta.url));
    const list = response.ok ? await response.json() : [];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

/**
 * Connects a model that the installation shares with all users, as models.json defines it. Its context window comes
 * from the API's list where models.json does not give one (else DEFAULT_CONTEXT). The connection is saved without a
 * key (the server holds the key) and made active.
 * @param {Preset} preset @returns {Promise<Connection>}
 */
export async function connectShared(preset) {
  const listed = await listModels(preset.url, "", preset.id);
  // the model that models.json names, used as named even if the API does not list it; else the first model the API
  // lists
  if ("problem" in listed && !preset.model) throw new Error(listed.problem.message);
  const models = "models" in listed ? listed.models : [];
  const chosen = models.find((m) => m.id === preset.model) ?? (preset.model ? { id: preset.model, context: null } : models[0]);
  if (!chosen) throw new Error(`${preset.name} lists no models.`);
  /** @type {Connection} */
  const connection = { id: `shared:${preset.id}`, name: preset.name, url: preset.url, model: chosen.id, keyed: false,
    preset: preset.id, vision: preset.vision ?? true, context: preset.context ?? chosen.context ?? DEFAULT_CONTEXT,
    reasoningField: null, extra: {}, effortSpec: preset.effort ?? null, ...(preset.api ? { api: preset.api } : {}) };
  saveConnection(connection);
  return connection;
}
