// The models an installation offers to all users (the optional models.json in the config folder, set up by the operator):
// each model's URL, its capabilities, and, for a model all users may use without their own key, its key. The key stays
// on the server. The page references the model by its id (X-Model-Preset), and the model relay adds the key to the
// request. Every other model, and every key a user has, is stored in their own browser. The file is read on each
// request, so a change needs no restart.
//
//   [{"id": "shared", "name": "Shared model", "url": "https://models.example.org/v1", "model": "model-name",
//     "key": "...", "default": true,
//     "effort": {"field": "reasoning_effort", "values": ["low", "medium", "high"], "default": "medium"}}]
//
// effort (optional): how the model's reasoning effort is set, for the menu next to the model, in the same form as a user
// sets it in a model's form (Advanced). field is the request field (with dots for a nested field, such as
// reasoning.effort); values are its levels, lowest effort first (true, false and numbers are sent as such); default is
// the starting level (without it, the menu starts at Default and nothing is sent). Without effort there is no menu and
// nothing is sent.
// api (optional): "responses" sends the model's requests to <url>/responses (OpenAI's Responses API), otherwise they
// go to <url>/chat/completions.

import { readFileSync } from "node:fs";
import { configPath } from "./config.mjs";

/** @returns {{id: string, name: string, url: string, model: string, key: string, context?: number, vision?: boolean,
 *             note?: string, effort?: {field: string, values: string[], default?: string}, api?: "responses",
 *             default: boolean}[]} */
export function presets() {
  let list;
  try {
    list = JSON.parse(readFileSync(configPath("models.json"), "utf8"));
  } catch {
    return []; // no file: users connect models themselves
  }
  if (!Array.isArray(list)) return [];
  return list.filter((m) => m && typeof m.url === "string" && /^https?:\/\//.test(m.url)).slice(0, 50).map((m, i) => ({
    id: String(m.id ?? `model-${i + 1}`).slice(0, 60),
    name: String(m.name ?? m.model ?? m.url).slice(0, 80),
    url: m.url.replace(/\/+$/, ""),
    model: typeof m.model === "string" ? m.model : "",
    key: typeof m.key === "string" ? m.key : "",
    ...(Number(m.context) > 0 ? { context: Number(m.context) } : {}),
    ...(typeof m.vision === "boolean" ? { vision: m.vision } : {}),
    ...(typeof m.note === "string" ? { note: m.note.slice(0, 300) } : {}),
    ...(effortOf(m.effort) ? { effort: effortOf(m.effort) } : {}),
    ...(m.api === "responses" ? { api: "responses" } : {}),
    default: m.default === true,
  }));
}

/** The presets as the page may see them: everything except the keys (shared: true when the server has the key). */
export function publicPresets() {
  return presets().map(({ key, ...rest }) => ({ ...rest, shared: Boolean(key) }));
}

/** A model's effort setting from models.json, or null if the page cannot use it. @param {any} effort */
function effortOf(effort) {
  if (!effort || typeof effort.field !== "string" || !/^[A-Za-z_][\w-]*(\.[A-Za-z_][\w-]*)*$/.test(effort.field)) return null;
  const values = Array.isArray(effort.values) ? [...new Set(effort.values.filter((v) => ["string", "number", "boolean"].includes(typeof v))
    .map((v) => String(v).trim()).filter((v) => v && v.length <= 40))].slice(0, 20) : [];
  if (!values.length) return null;
  const start = effort.default === undefined ? "" : String(effort.default);
  return { field: effort.field, values, ...(values.includes(start) ? { default: start } : {}) };
}
