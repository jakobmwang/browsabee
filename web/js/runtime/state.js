// @ts-check
/**
 * The session state sent to the model. The instructions (the system prompt) are the same text in every session and at
 * every step. What can change (the date, the session's permissions and sites, the credentials, the files the user
 * adds, changes or deletes) is sent in short messages (note items: "[Environment] Web access: Always."), at the start
 * of a session, after a compaction or a clear (/clear), and when the user changes something. Changes the agent made itself
 * (a file it wrote) are not reported back to it.
 *
 * The state last sent is stored on the session (SessionMeta.told), so that a reload does not send it again.
 *
 * @typedef {{date: string, allSites: boolean, scripts: boolean, others: boolean, sites: string[], credentials: string[],
 *            files: Record<string, number>}} Told
 *   date: the current date in the browser's time zone ("Friday, 4 December 2026"); allSites, scripts, others: the
 *   session's permissions (rules.js); files: each file's path and when it was last changed
 */

import { credentialSites } from "./net.js";
import { credentials } from "./credentials.js";
import { rulesOf } from "./rules.js";

/** The session's notes file, sent again after a compaction (runtime/tools.js defines the same name). */
const NOTES = "NOTES.md";
const NOTES_CHARS = 12_000;

/**
 * The session's current state.
 * @param {import("./store.js").Store} store @param {string} session @returns {Told}
 */
export function stateOf(store, session) {
  const rules = rulesOf(session);
  return {
    date: new Date().toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric" }),
    allSites: rules.allSites,
    scripts: rules.scripts,
    others: rules.others,
    sites: [...new Set([...rules.sites, ...credentialSites()])].sort(),
    credentials: credentials().map((c) => `{{${c.name}}} for ${c.hosts.join(", ")}`).sort(),
    files: Object.fromEntries(store.list(session).map((file) => [file.path, file.modified])),
  };
}

/**
 * The text of the note sent to the model. It has every field when before is null (a new session, or after a
 * compaction or a clear), otherwise the fields that changed since `before`; text is "" when nothing changed. Each
 * field is one line ("Web access: Always."). A list that changed is sent whole (the allowed sites, the files), so that
 * removals are visible as well as additions. label is the same change in a few words for the user ("Web access:
 * Always", "Allowed example.org"), shown in the session. restored: the files the user restored since the last note
 * (each that still exists gets a line, its last restore, so the agent reads it again instead of writing its older text
 * over it).
 * @param {Told | null} before @param {Told} now
 * @param {import("./store.js").Store} store @param {string} session
 * @param {import("./store.js").Restored[]} [restored]
 * @returns {{text: string, label: string}}
 */
export function told(before, now, store, session, restored = []) {
  const lines = [];
  const all = !before;
  const label = before ? changes(before, now) : [`Settings${count(Object.keys(now.files).length, "file")}`];
  const changed = (/** @type {keyof Told} */ key) => all || flat(before[key]) !== flat(now[key]);
  if (changed("date")) lines.push(`Date: ${now.date}.`);
  if (changed("scripts")) lines.push(`Page scripts: ${now.scripts ? "On" : "Off"}.`);
  if (changed("allSites")) lines.push(`Web access: ${now.allSites ? "Always" : "Ask first"}.`);
  if (!now.allSites && (changed("allSites") || changed("sites"))) {
    const added = before && !before.allSites ? now.sites.filter((site) => !before.sites.includes(site)) : [];
    lines.push(`Allowed sites: ${now.sites.length ? now.sites.join(", ") : "none"}.${added.length ? ` The user allowed ${added.join(", ")}.` : ""}`);
  }
  if (all ? now.credentials.length : changed("credentials")) {
    lines.push(now.credentials.length ? `Credentials:\n${now.credentials.map((c) => `- ${c}`).join("\n")}\nUse \`{{name}}\` in `
      + "place of the credential value in a request to a listed host. The value is filled in after the request leaves the sandbox, so you never see it."
      : "Credentials: none.");
  }
  if (changed("others")) lines.push(`Read other sessions: ${now.others ? "Always" : "Ask first"}.`);
  const files = store.list(session);
  if (changed("files")) {
    lines.push(`Files: ${files.length ? files.slice(0, 200).map((f) => `${f.path} (${size(f.size)}${f.note ? `; ${f.note}` : ""})`).join(", ")
      + (files.length > 200 ? `, and ${files.length - 200} more (fs.readdir() lists them)` : "") : "none"}.`);
  }
  // the last restore of each file that still exists
  for (const one of new Map(restored.filter((each) => each.path in now.files).map((each) => [each.path, each])).values()) {
    lines.push(one.trash ? `Restored ${one.path} from /trash.` : `Restored ${one.path} to an earlier version (${one.when}). Read it again before editing.`);
  }
  const notes = store.get(NOTES, session);
  if (all ? notes : changed("files") && before.files[NOTES] !== now.files[NOTES]) {
    const text = notes ? new TextDecoder().decode(notes.bytes).trim() : "";
    const cut = text.length > NOTES_CHARS ? `${text.slice(0, NOTES_CHARS)}\n[… ${text.length - NOTES_CHARS} more characters: shorten the notes]` : text;
    lines.push(notes ? `Session notes (NOTES.md):\n${cut || "(empty)"}` : "Session notes: none.");
  }
  return { text: lines.join("\n"), label: label.join(" · ") || "Settings" };
}

/** What the user changed, in a few words each. @param {Told} before @param {Told} now */
function changes(before, now) {
  const out = [];
  const gone = (/** @type {string[]} */ a, /** @type {string[]} */ b) => a.filter((x) => !b.includes(x));
  if (before.date !== now.date) out.push(now.date);
  if (before.scripts !== now.scripts) out.push(`Page scripts: ${now.scripts ? "On" : "Off"}`);
  if (before.allSites !== now.allSites) out.push(`Web access: ${now.allSites ? "Always" : "Ask first"}`);
  else if (!now.allSites) {
    const added = gone(now.sites, before.sites);
    const removed = gone(before.sites, now.sites);
    if (added.length) out.push(`Allowed ${names(added)}`);
    if (removed.length) out.push(`Removed ${names(removed)}`);
  }
  const named = (/** @type {string[]} */ list) => list.map((c) => c.split(" ")[0]);
  const credAdded = gone(named(now.credentials), named(before.credentials));
  const credRemoved = gone(named(before.credentials), named(now.credentials));
  const cred = (/** @type {string} */ verb, /** @type {string[]} */ list) => (list.length > 2 ? `${verb} ${list.length} credentials`
    : `${verb} ${list.length === 1 ? "credential" : "credentials"} ${list.join(", ")}`);
  if (credAdded.length) out.push(cred("Added", credAdded));
  if (credRemoved.length) out.push(cred("Removed", credRemoved));
  if (!credAdded.length && !credRemoved.length && flat(before.credentials) !== flat(now.credentials)) out.push("Changed credentials");
  if (before.others !== now.others) out.push(`Read other sessions: ${now.others ? "Always" : "Ask first"}`);
  const was = Object.keys(before.files);
  const is = Object.keys(now.files);
  const added = gone(is, was);
  const removed = gone(was, is);
  const edited = is.filter((path) => was.includes(path) && before.files[path] !== now.files[path]);
  if (added.length) out.push(`Added ${names(added, "file")}`);
  if (edited.length) out.push(`Changed ${names(edited, "file")}`);
  if (removed.length) out.push(`Deleted ${names(removed, "file")}`);
  return out;
}

/** Up to two names, else the count. @param {string[]} list @param {string} [what] */
function names(list, what = "site") {
  return list.length <= 2 ? list.join(", ") : `${list.length} ${what}s`;
}

/** " · 3 files", or "" for none. @param {number} n @param {string} what */
function count(n, what) {
  return n ? ` · ${n} ${what}${n === 1 ? "" : "s"}` : "";
}

/** A value as a string to compare, with an object's keys sorted (the files are in no particular order). @param {unknown} value */
function flat(value) {
  return value && typeof value === "object" && !Array.isArray(value)
    ? JSON.stringify(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
    : JSON.stringify(value);
}

/** @param {number} n */
function size(n) {
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MiB`;
  if (n >= 1024) return `${Math.ceil(n / 1024)} KiB`;
  return n === 1 ? "1 byte" : `${n} bytes`;
}
