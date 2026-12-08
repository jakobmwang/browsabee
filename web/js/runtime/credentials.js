// @ts-check
/**
 * Credentials for the agent's requests, such as an API key, a token or a password that the user adds. Each has a name
 * and the hosts it may be sent to. The model never receives a value. The model writes {{name}} where the value belongs
 * (in a header, the URL or the body), and the page inserts the value after the request leaves the sandbox, and only
 * into a request to one of the credential's hosts. In the response, the page replaces the value with {{name}} again,
 * in case the site echoes it.
 *
 * The names and hosts are stored in this browser (localStorage). The values are stored only in this page's memory
 * (runtime/secrets.js); the user types them into a password field that the browser's password manager can fill.
 *
 * @typedef {{name: string, hosts: string[], note?: string}} Credential
 *   hosts: "api.example.org", or "*.example.com" for every host under example.com
 * @typedef {{name: string, value: string}} Used
 */
import { BREAKS, displayOf, hides, styled } from "../core/readable.js";
import { needSecret, secret, setSecret } from "./secrets.js";

const LIST = "credentials";
const NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,39}$/;
const PLACE = /\{\{\s*([A-Za-z][A-Za-z0-9_.-]{0,39})\s*\}\}/g;
/** In a URL, also matches the percent-encoded form that new URL() and URLSearchParams produce (%7B%7Bname%7D%7D). */
const URL_PLACE = /(?:\{\{|%7B%7B)(?:\s|%20)*([A-Za-z][A-Za-z0-9_.-]{0,39})(?:\s|%20)*(?:\}\}|%7D%7D)/gi;
/** @type {Set<() => void>} */
const listeners = new Set();

/** @returns {Credential[]} */
export function credentials() {
  try {
    const list = JSON.parse(localStorage.getItem(LIST) || "[]");
    return Array.isArray(list) ? list.filter((c) => c && NAME.test(c.name) && Array.isArray(c.hosts)) : [];
  } catch {
    return [];
  }
}

/** Registers a listener that is called when the list changes. @param {() => void} listener */
export function onCredentials(listener) {
  listeners.add(listener);
}

/** @param {Credential[]} list */
function keep(list) {
  try {
    localStorage.setItem(LIST, JSON.stringify(list));
  } catch {
    throw new Error("Could not save: the browser refused storage.");
  }
  for (const listener of listeners) listener();
}

/** The reason a credential name is invalid, or "" when it is valid. @param {string} name */
export function nameProblem(name) {
  if (!name) return "Give it a name.";
  if (!NAME.test(name)) return "A name is a letter, then letters, digits, _ . or - (up to 40).";
  return "";
}

/** The hosts as typed ("api.example.org, *.example.com"), and why they are invalid, or "". @param {string} text */
export function parseHosts(text) {
  const hosts = text.split(/[\s,]+/).map((one) => one.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, ""))
    .filter(Boolean);
  if (!hosts.length) return { hosts, problem: "Name the address it is for (api.example.com)." };
  const bad = hosts.find((host) => !/^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?$/.test(host));
  return { hosts, problem: bad ? `"${bad}" is not an address (as api.example.com or *.example.com).` : "" };
}

/**
 * Saves a new or changed credential. before is its name before the change. An empty value keeps the value this page
 * already has.
 * @param {Credential} credential @param {string} value @param {string} [before]
 */
export function saveCredential(credential, value, before = "") {
  if (value && value.length < MIN_VALUE) throw new Error(`A value has at least ${MIN_VALUE} characters.`);
  const list = credentials().filter((c) => c.name !== credential.name && c.name !== before);
  if (before && before !== credential.name) {
    if (!value) value = secret(`credential:${before}`);
    setSecret(`credential:${before}`, "");
  }
  if (value) setSecret(`credential:${credential.name}`, value);
  keep([...list, credential].sort((a, b) => a.name.localeCompare(b.name)));
}

/** @param {string} name */
export function removeCredential(name) {
  setSecret(`credential:${name}`, "");
  keep(credentials().filter((c) => c.name !== name));
}

/** Whether this page currently holds the credential's value. @param {string} name */
export function hasValue(name) {
  return Boolean(secret(`credential:${name}`));
}

/**
 * Whether a URL matches one of the credential's hosts, by host name and by port (443 unless the entry names a port).
 * @param {Credential} credential @param {URL} url
 */
function covers(credential, url) {
  const host = url.hostname.toLowerCase();
  const port = url.port || "443";
  return credential.hosts.some((entry) => {
    const [name, wanted = "443"] = entry.split(":");
    if (port !== wanted) return false;
    return name.startsWith("*.") ? host === name.slice(2) || host.endsWith(name.slice(1)) : host === name;
  });
}

/** A value encoded for a URL: every character except A-Z a-z 0-9 - . _ ~ is percent-encoded. @param {string} value */
function strict(value) {
  return Array.from(new TextEncoder().encode(value), (byte) => (/[A-Za-z0-9\-._~]/.test(String.fromCharCode(byte))
    ? String.fromCharCode(byte) : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`)).join("");
}

export const MIN_VALUE = 4; // shorter values cannot be distinguished from ordinary text in a response

/** The credential's value. The user is asked for it if this page does not have it. @param {Credential} credential */
async function valueOf(credential) {
  const value = await needSecret({ id: `credential:${credential.name}`, username: credential.name, label: "Value",
    title: `The agent needs the credential "${credential.name}"`,
    lead: `For a request to ${credential.hosts.join(", ")}. It is put into that request only: the agent never sees it. `
      + "This page keeps it until it is closed or reloaded; your browser's password manager can keep it." });
  if (value && value.length < MIN_VALUE) {
    setSecret(`credential:${credential.name}`, "");
    throw new Error(`The credential "${credential.name}" is shorter than ${MIN_VALUE} characters: too short to keep out of `
      + "what the agent sees. It was not sent.");
  }
  return value;
}

/** The authority of a URL (user info, host and port), the part between "://" and the path. @param {string} url */
function authorityOf(url) {
  const match = /^\s*[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(url);
  return match ? match[1] : "";
}

/**
 * The request with each credential it names ({{name}}) replaced by its value. A value may go into the URL's path and
 * query, a header or the body, and only into a request over https to one of the credential's hosts. These checks run
 * before the user is asked for a value. Throws an error, which does not contain the value, when the request names a
 * credential in a place where it may not go.
 * @param {{url: string, method?: string, headers?: Record<string, string>, body?: ArrayBuffer | null}} request
 * @returns {Promise<{request: {url: string, method?: string, headers: Record<string, string>, body: ArrayBuffer | null}, used: Used[]}>}
 */
export async function withCredentials(request) {
  const headers = { ...(request.headers ?? {}) };
  const body = request.body ?? null;
  const list = credentials();
  if (!list.length) return { request: { ...request, headers, body }, used: [] };
  /** @type {Set<string>} */
  const named = new Set();
  const scan = (/** @type {string} */ text, pattern = PLACE) => {
    for (const match of text.matchAll(pattern)) named.add(match[1]);
  };
  scan(request.url, URL_PLACE);
  for (const value of Object.values(headers)) scan(String(value));
  let text = null;
  if (body && body.byteLength && body.byteLength < 16 * 1024 * 1024) {
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(body);
      if (/\{\{|%7B%7B/i.test(text)) scan(text, URL_PLACE); // literal or percent-encoded (URLSearchParams, a form)
      else text = null;
    } catch { /* the body is not UTF-8 text, so it has no placeholders */ }
  }
  const wanted = list.filter((c) => named.has(c.name));
  if (!wanted.length) return { request: { ...request, headers, body }, used: [] };
  const names = wanted.map((c) => `{{${c.name}}}`).join(", ");
  // a credential may not go into the host name, because the host name is sent in DNS lookups and appears in error
  // messages
  if (new RegExp(URL_PLACE.source, "i").test(authorityOf(request.url))) {
    throw new Error(`A credential (${names}) cannot go into an address's host name: only into its path, its query, a `
      + "header or the body. It was not sent.");
  }
  let address;
  try {
    address = new URL(request.url);
  } catch {
    throw new Error(`${JSON.stringify(request.url)} is not a whole web address (https://…).`);
  }
  if (address.protocol !== "https:") throw new Error(`A credential (${names}) is sent only over https. It was not sent.`);
  for (const credential of wanted) {
    if (!covers(credential, address)) {
      throw new Error(`The credential "${credential.name}" is only for ${credential.hosts.join(", ")}; this request goes `
        + `to ${address.host}. It was not sent.`);
    }
  }
  /** @type {Used[]} */
  const used = [];
  for (const credential of wanted) {
    const value = await valueOf(credential);
    if (!value) throw new Error(`The credential "${credential.name}" was not given: the user did not enter it.`);
    used.push({ name: credential.name, value });
  }
  const put = (/** @type {string} */ textIn, /** @type {(value: string, encoded: boolean) => string} */ how, pattern = PLACE) =>
    textIn.replace(pattern, (whole, name) => {
      const one = used.find((u) => u.name === name);
      return one ? how(one.value, /^%/.test(whole)) : whole;
    });
  const url = put(request.url, (value) => strict(value), URL_PLACE);
  for (const [key, value] of Object.entries(headers)) headers[key] = put(String(value), (v) => v);
  const sent = text === null ? body
    : /** @type {ArrayBuffer} */ (new TextEncoder().encode(put(text, (v, encoded) => (encoded ? strict(v) : v), URL_PLACE)).buffer);
  return { request: { ...request, url, headers, body: sent }, used };
}

/**
 * The forms in which a site may echo a value: unchanged, percent-encoded (upper- or lower-case hex, + for a space),
 * JSON-escaped and HTML-escaped. Each form is paired with the {{name}} that replaces it. The list is sorted longest
 * first, so that a value that contains another value is replaced whole.
 * @param {Used[]} used @returns {{form: string, name: string}[]}
 */
function formsOf(used) {
  const forms = [];
  for (const u of used) {
    const html = u.value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    const all = [u.value, strict(u.value), strict(u.value).replace(/%[0-9A-F]{2}/g, (x) => x.toLowerCase()),
      encodeURIComponent(u.value), strict(u.value).replace(/%20/g, "+"), JSON.stringify(u.value).slice(1, -1),
      JSON.stringify(u.value).slice(1, -1).replace(/\//g, "\\/"), html, html.replace(/'/g, "&#39;"), html.replace(/'/g, "&#x27;")];
    for (const form of new Set(all)) if (form.length >= MIN_VALUE) forms.push({ form, name: `{{${u.name}}}` });
  }
  return forms.sort((a, b) => b.form.length - a.form.length);
}

/** The first index of needle in hay at or after from, or -1. @param {Uint8Array} hay @param {Uint8Array} needle @param {number} from */
function find(hay, needle, from) {
  for (let at = hay.indexOf(needle[0], from); at !== -1 && at <= hay.length - needle.length; at = hay.indexOf(needle[0], at + 1)) {
    let k = 1;
    while (k < needle.length && hay[at + k] === needle[k]) k++;
    if (k === needle.length) return at;
  }
  return -1;
}

/**
 * The response with each value used replaced by its {{name}} in the bytes, the headers and the URL, so that the model
 * never receives a value even when a site echoes it. A body with a JSON MIME type that parses as JSON remains valid JSON
 * (scrubbedJson).
 * @template {{url: string, type?: string, headers?: Record<string, string>, bytes?: ArrayBuffer}} T @param {T} answer @param {Used[]} used
 * @returns {T}
 */
export function scrub(answer, used) {
  if (!used.length) return answer;
  const forms = formsOf(used);
  /** @type {any} */
  const out = { ...answer };
  for (const [key, value] of Object.entries(answer)) if (typeof value === "string") out[key] = scrubText(value, used); // url, statusText, type
  if (answer.headers) out.headers = Object.fromEntries(Object.entries(answer.headers).map(([k, v]) => [k, scrubText(String(v), used)]));
  const text = answer.bytes && JSON_TYPE.test(String(answer.type ?? "").split(";")[0].trim().toLowerCase())
    ? decoded(answer.bytes, answer.type ?? "") : null;
  if (text !== null && isJson(text)) { // remains valid JSON (scrubbedJson); re-encoded as UTF-8 when it changed
    const clean = scrubbedJson(text, used);
    if (clean !== text) {
      const utf8 = (/** @type {string} */ type) => [type.split(";")[0].trim(), // the other parameters are kept unchanged
        ...parameters(type).filter(({ name }) => name !== "charset").map(({ written }) => written), "charset=utf-8"].join("; ");
      out.bytes = new TextEncoder().encode(clean).buffer;
      out.type = utf8(String(answer.type));
      if (out.headers?.["content-type"]) out.headers["content-type"] = utf8(out.headers["content-type"]);
    }
  } else if (answer.bytes) {
    let bytes = new Uint8Array(answer.bytes);
    const utf16 = (/** @type {string} */ text, /** @type {boolean} */ little) => {
      const view = new Uint8Array(text.length * 2);
      for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        view[i * 2 + (little ? 0 : 1)] = code & 0xff;
        view[i * 2 + (little ? 1 : 0)] = code >> 8;
      }
      return view;
    };
    const encoder = new TextEncoder();
    // [form, name, byte alignment of a match]; in UTF-16 text, characters start at even byte offsets
    /** @type {[Uint8Array, Uint8Array, number][]} */
    const pairs = forms.flatMap(({ form, name }) => [[encoder.encode(form), encoder.encode(name), 1],
      [utf16(form, true), utf16(name, true), 2], [utf16(form, false), utf16(name, false), 2]]);
    // every match of every form in the original bytes, including overlapping matches, merged where they overlap, so that
    // no value is left partly in place because another value was replaced first
    /** @type {[number, number, Uint8Array][]} */
    const found = [];
    for (const [needle, put, unit] of pairs) {
      for (let at = find(bytes, needle, 0); at !== -1; at = find(bytes, needle, at + 1)) if (at % unit === 0) found.push([at, at + needle.length, put]);
    }
    if (found.length) {
      found.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
      /** @type {[number, number, Uint8Array][]} */
      const places = [];
      for (const [start, end, put] of found) {
        const last = places.at(-1);
        if (last && start < last[1]) {
          if (end - start > last[1] - last[0]) last[2] = put;
          last[1] = Math.max(last[1], end);
        } else {
          places.push([start, end, put]);
        }
      }
      /** @type {Uint8Array[]} */
      const parts = [];
      let start = 0;
      for (const [at, end, put] of places) {
        parts.push(bytes.subarray(start, at), put);
        start = end;
      }
      parts.push(bytes.subarray(start));
      const joined = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
      let offset = 0;
      for (const part of parts) {
        joined.set(part, offset);
        offset += part.length;
      }
      bytes = joined;
    }
    out.bytes = bytes.buffer.byteLength === bytes.length ? bytes.buffer : bytes.slice().buffer;
  }
  return out;
}

/** @param {string} text @returns {string} the text escaped as a regular expression that matches it literally */
const literal = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Where the values used occur in a text: every match of every form of each value, including overlapping matches. A
 * value that contains white space also matches with any run of white space in place of each of its own runs, because a
 * page's text collapses white space. Overlapping matches are merged, and each merged place is named after the longest
 * match in it. The matches are found in the original text, not after a replacement, so that no value is left partly
 * in place because another value was replaced first.
 * @param {string} text @param {Used[]} used
 * @returns {{start: number, end: number, name: string}[]}
 */
/** The patterns for the values used, built once per list. @type {WeakMap<Used[], {pattern: RegExp, name: string}[]>} */
const made = new WeakMap();
function placesOf(text, used) {
  let patterns = made.get(used);
  if (!patterns) {
    const sources = formsOf(used).map(({ form, name }) => ({ source: literal(form), name }));
    for (const u of used) {
      const parts = u.value.trim().split(/\s+/);
      if (parts.length > 1 && u.value.trim().length >= MIN_VALUE) sources.push({ source: parts.map(literal).join("\\s+"), name: `{{${u.name}}}` });
    }
    made.set(used, patterns = sources.map(({ source, name }) => ({ pattern: new RegExp(source, "gi"), name })));
  }
  /** @type {Place[]} */
  const found = [];
  for (const { pattern, name } of patterns) {
    pattern.lastIndex = 0;
    for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
      found.push({ start: match.index, end: match.index + match[0].length, name });
      pattern.lastIndex = match.index + 1;
    }
  }
  return merged(found);
}

/**
 * Places, merged where they overlap. A merged place gets the name of the longest place in it that has a name. A place
 * with the name "" is the remainder of a value whose name is already in an earlier place.
 * @typedef {{start: number, end: number, name: string}} Place
 * @param {Place[]} found @returns {Place[]}
 */
function merged(found) {
  found.sort((a, b) => a.start - b.start || b.end - a.end);
  /** @type {(Place & {longest: number})[]} */
  const places = [];
  for (const { start, end, name } of found) {
    const last = places.at(-1);
    const named = name ? end - start : -1;
    if (last && start < last.end) {
      if (named > last.longest) Object.assign(last, { name, longest: named });
      last.end = Math.max(last.end, end);
    } else {
      places.push({ start, end, name, longest: named });
    }
  }
  return places.map(({ start, end, name }) => ({ start, end, name }));
}

/** @param {string} text @param {{start: number, end: number, name: string}[]} places @returns {string} */
function replaced(text, places) {
  let out = "";
  let at = 0;
  for (const { start, end, name } of places) {
    out += text.slice(at, start) + name;
    at = end;
  }
  return out + text.slice(at);
}

/**
 * Text (an error message, the text read from a page) with the values used replaced by their names.
 * @param {string} message @param {Used[]} used
 */
export function scrubText(message, used) {
  return used.length ? replaced(message, placesOf(message, used)) : message;
}

/** MIME types whose body is JSON (or JSON lines). */
export const JSON_TYPE = /^application\/(json|x-ndjson|[\w.+-]+\+json)$/;

/**
 * A MIME type's parameters, parsed as the MIME Sniffing standard parses them. A quoted value may contain ";", "=" and
 * escaped quotes. When a name occurs twice, the first occurrence counts. Each parameter has its name in lower case, its
 * value, and its original text (written).
 * @param {string} type
 * @returns {{name: string, value: string, written: string}[]}
 */
function parameters(type) {
  /** @type {{name: string, value: string, written: string}[]} */
  const out = [];
  let at = type.indexOf(";");
  while (at !== -1) {
    const start = at + 1 + (/^[ \t\n\r]*/.exec(type.slice(at + 1))?.[0].length ?? 0);
    let end = start;
    while (end < type.length && type[end] !== ";" && type[end] !== "=") end++;
    const name = type.slice(start, end).toLowerCase();
    let value = "";
    let closed = true;
    if (type[end] !== "=") {
      at = end < type.length ? end : -1;
      continue;
    }
    if (type[end + 1] === '"') {
      for (end += 2; end < type.length && type[end] !== '"'; end++) {
        if (type[end] === "\\" && end + 1 < type.length) end++;
        value += type[end];
      }
      closed = end < type.length;
      at = type.indexOf(";", end);
    } else {
      at = type.indexOf(";", end);
      value = type.slice(end + 1, at === -1 ? undefined : at).trim();
      if (!value) continue;
    }
    if (/^[!#$%&'*+.^_`|~0-9a-z-]+$/.test(name) && !out.some((parameter) => parameter.name === name)) {
      // a quoted value without its closing quote is written with one, so that what follows it stays outside the quotes
      const written = closed ? type.slice(start, at === -1 ? undefined : at).trim()
        : `${type.slice(start, type.indexOf("=", start))}="${value.replace(/["\\]/g, "\\$&")}"`;
      out.push({ name, value, written });
    }
  }
  return out;
}

/**
 * Bytes decoded as text, as browsers decode them: in the encoding named by the byte order mark, otherwise in the charset
 * named by the MIME type, or in UTF-8 when the type names no charset or an unknown one.
 * @param {ArrayBuffer} bytes @param {string} type
 */
export function decoded(bytes, type) {
  const [a, b, c] = new Uint8Array(bytes, 0, Math.min(3, bytes.byteLength));
  const mark = a === 0xef && b === 0xbb && c === 0xbf ? "utf-8" : a === 0xfe && b === 0xff ? "utf-16be" : a === 0xff && b === 0xfe ? "utf-16le" : "";
  const label = mark || parameters(type).find(({ name }) => name === "charset")?.value;
  try {
    return new TextDecoder(label || "utf-8").decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
}

/** Whether a text is JSON, either one value or one value on each non-empty line (JSON lines). @param {string} text */
function isJson(text) {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return text.includes("\n") && text.split("\n").every((line) => {
      try {
        return !line.trim() || (JSON.parse(line), true);
      } catch {
        return false;
      }
    });
  }
}

/** A JSON number or literal (true, false, null). */
const TOKEN = /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/y;

/**
 * JSON with the values used replaced by their names, and still valid JSON. Each string is scrubbed in its decoded form
 * (\u00e9, \/, \n, …) and re-encoded where it changed. A number or literal that equals a value is replaced by the
 * value's name as a string ("{{pin}}"). Everything else is left unchanged, including a value inside a longer number.
 * @param {string} json JSON (isJson) @param {Used[]} used
 */
function scrubbedJson(json, used) {
  let out = "";
  let done = 0;
  for (let at = 0; at < json.length;) {
    if (json[at] === '"') {
      let end = at + 1;
      while (json[end] !== '"') end += json[end] === "\\" ? 2 : 1;
      const value = JSON.parse(json.slice(at, end + 1));
      const clean = scrubText(value, used);
      if (clean !== value) {
        out += json.slice(done, at) + JSON.stringify(clean);
        done = end + 1;
      }
      at = end + 1;
      continue;
    }
    TOKEN.lastIndex = at;
    const token = TOKEN.exec(json)?.[0];
    if (!token) {
      at++;
      continue;
    }
    const one = used.find((u) => u.value === token);
    if (one) {
      out += json.slice(done, at) + JSON.stringify(`{{${one.name}}}`);
      done = at + token.length;
    }
    at += token.length;
  }
  return done ? out + json.slice(done) : json;
}

/**
 * A JSON body with the values used replaced by their names. Valid JSON (or JSON lines) remains valid JSON
 * (scrubbedJson). Other text is scrubbed as plain text first, then in the decoded form of each string in it; a string
 * that does not end on its line is left unchanged.
 * @param {string} json @param {Used[]} used
 */
export function scrubJson(json, used) {
  if (!used.length) return json;
  if (isJson(json)) return scrubbedJson(json, used);
  const raw = scrubText(json, used);
  let out = "";
  let done = 0;
  for (let at = raw.indexOf('"'); at !== -1; at = raw.indexOf('"', at + 1)) {
    const start = at;
    for (at++; at < raw.length && raw[at] !== '"' && raw[at] !== "\n"; at += raw[at] === "\\" ? 2 : 1);
    if (raw[at] !== '"') continue;
    let value;
    try {
      value = JSON.parse(raw.slice(start, at + 1));
    } catch {
      continue;
    }
    const clean = scrubText(value, used);
    if (clean !== value) {
      out += raw.slice(done, start) + JSON.stringify(clean);
      done = at + 1;
    }
  }
  return done ? out + raw.slice(done) : raw;
}

/** Elements whose text is not part of the page's visible text. */
const UNSHOWN = new Set(["head", "title", "script", "style", "noscript", "noembed", "template", "textarea"]);
const MAX_FRAMES = 5; // nested frames (srcdoc) are scrubbed as HTML up to this depth; deeper ones are scrubbed as text
/** Elements with no end tag. */
const VOID = new Set(["area", "base", "basefont", "bgsound", "br", "col", "embed", "frame", "hr", "img", "input", "keygen",
  "link", "meta", "param", "source", "track", "wbr"]);
/** Elements whose text linkedom stores with character references undecoded; serialized() writes it unescaped. */
const RAW = new Set(["style", "script", "xmp"]);
/** @type {Record<string, string>} */
const ESCAPES = { "&": "&amp;", "\u00a0": "&nbsp;", '"': "&quot;", "<": "&lt;", ">": "&gt;" };

/** linkedom, loaded the first time a page is scrubbed. The browser's DOMParser is not used here because this page's CSP
 *  would report each inline style and event handler in the parsed HTML.
 *  @type {Promise<{DOMParser: new () => DOMParser}> | null} */
let linkedom = null;

/**
 * A page's HTML with the values used replaced by their names, parsed with linkedom (the parser that run_js and the page
 * reader use; no script runs and nothing loads). Values are replaced in the raw HTML; in each attribute, with a frame's
 * srcdoc handled as HTML; in the visible text, which continues across inline tags and comments but not across blocks
 * or hidden parts (the name goes into the first text node the value covers, the other text nodes are emptied, and the
 * tags are kept); and in each hidden part (hidden elements, templates, scripts, styles, the title), handled the same
 * way. When nothing is found beyond the literal matches in the raw HTML, the result is the raw HTML with only those
 * replaced.
 * @param {string} html @param {Used[]} used
 */
export async function scrubHtml(html, used) {
  if (!used.length) return html;
  linkedom ??= import("../../vendor/linkedom/worker.js");
  linkedom.catch(() => {
    linkedom = null;
  });
  const { DOMParser } = await linkedom;
  return scrubbedHtml(DOMParser, html, used, 0);
}

/** @param {new () => DOMParser} Parser @param {string} html @param {Used[]} used @param {number} depth the number of frames this HTML is nested in */
function scrubbedHtml(Parser, html, used, depth) {
  const raw = scrubText(html, used);
  const document = new Parser().parseFromString(raw, "text/html");
  let changed = false;
  /** @typedef {{pieces: [Text, number][], text: string}} Run a text, and its text nodes with the offset of each in it */
  /** @type {Run[]} the visible text, then the text of each hidden part (hidden, visibility hidden, a template, …), each
   *  collected like the visible text (continuing across inline tags, not across blocks) and without the hidden parts
   *  in it */
  const runs = [{ pieces: [], text: "" }];
  /** @type {[Node, Run, boolean, Run][]} a node, the run it belongs to, whether this entry marks the end of a block
   *  (a block ends a line), and the run that an element made visible again (visible inside visibility hidden)
   *  belongs to */
  const stack = [[document, runs[0], false, runs[0]]];
  while (stack.length) {
    const [node, run, end, seen] = /** @type {[Node, Run, boolean, Run]} */ (stack.pop());
    if (end) {
      run.text += "\n";
      continue;
    }
    if (node.nodeType === 3) {
      const text = /** @type {Text} */ (node);
      if (/** @type {Element} */ (text.parentNode)?.localName === "textarea") text.data = decodedText(text.data);
      run.pieces.push([text, run.text.length]);
      run.text += text.data;
      continue;
    }
    let inner = run;
    let back = seen;
    if (node.nodeType === 1) {
      const element = /** @type {Element} */ (node);
      for (const attribute of element.attributes) {
        const value = attribute.localName === "srcdoc" && depth < MAX_FRAMES ? scrubbedHtml(Parser, attribute.value, used, depth + 1)
          : scrubText(attribute.value, used);
        if (value !== attribute.value) {
          attribute.value = value;
          changed = true;
        }
      }
      const visibility = styled(element, "visibility");
      if (UNSHOWN.has(element.localName) || hides(element)) {
        runs.push(back = inner = { pieces: [], text: "" });
      } else {
        if (visibility === "hidden" || visibility === "collapse") runs.push(inner = { pieces: [], text: "" });
        else if (visibility === "visible" || visibility === "initial") inner = seen;
        if (!joins(element)) {
          inner.text += "\n";
          stack.push([element, inner, true, back]);
        }
      }
    } else if (node.nodeType !== 9 && node.nodeType !== 11) {
      continue; // comments and the doctype
    }
    for (let child = node.lastChild; child; child = child.previousSibling) stack.push([child, inner, false, back]);
  }
  // in each place, the covered part of the first text node is replaced by the name; the covered parts of the others are
  // removed
  /** @type {Map<Text, {from: number, to: number, put: string}[]>} */
  const edits = new Map();
  for (const { pieces, text: whole } of runs) {
    for (const { start, end, name } of placesOf(whole, used)) {
      let low = 0;
      let high = pieces.length - 1;
      while (low < high) {
        const middle = (low + high + 1) >> 1;
        if (pieces[middle][1] <= start) low = middle;
        else high = middle - 1;
      }
      let first = true;
      for (let p = Math.max(0, low); p < pieces.length && pieces[p][1] < end; p++) {
        const [text, at] = pieces[p];
        const from = Math.max(start, at) - at;
        const to = Math.min(end, at + text.data.length) - at;
        if (to <= from) continue;
        if (!edits.has(text)) edits.set(text, []);
        edits.get(text)?.push({ from, to, put: first ? name : "" });
        first = false;
      }
    }
  }
  for (const [text, list] of edits) {
    let data = text.data;
    for (const { from, to, put } of list.sort((a, b) => b.from - a.from)) data = data.slice(0, from) + put + data.slice(to);
    text.data = data;
    changed = true;
  }
  return changed ? serialized(document) : raw;
}

/**
 * Whether an element's text continues the surrounding text. Its own style determines this when it sets display
 * (inline…, contents); otherwise its tag determines it (an unknown or custom element is inline).
 * @param {Element} element
 */
function joins(element) {
  const display = displayOf(element);
  return display ? ["contents", "ruby", "math"].includes(display) // display: ruby and display: math are inline
    || display.split(" ").some((part) => part === "inline" || part.startsWith("inline-")) : !BREAKS.has(element.localName);
}

/**
 * A textarea's text as the browser parses it. linkedom keeps its character references undecoded; the browser decodes
 * them. The decoding uses a textarea element of this page (it takes text only, so nothing is parsed as markup, no
 * script runs and nothing loads).
 * @param {string} text
 */
function decodedText(text) {
  const area = globalThis.document.createElement("textarea");
  area.innerHTML = text;
  return area.textContent ?? "";
}

/**
 * A document serialized as the HTML serialization algorithm writes it. linkedom's own serializer leaves "&" unescaped in
 * attribute values, so the HTML would parse differently. The doctype is written as linkedom writes it (with its public
 * and system id). A textarea's text was decoded (see decodedText), so it is written with character references.
 * @param {Document} document
 */
function serialized(document) {
  /** @type {string[]} */
  const out = [];
  /** @type {(Node | string)[]} nodes to write, and end tags */
  const stack = [];
  if (document.doctype) out.push(String(document.doctype));
  const children = (/** @type {Node} */ node) => {
    for (let child = node.lastChild; child; child = child.previousSibling) stack.push(child);
  };
  const escape = (/** @type {string} */ text, /** @type {RegExp} */ pattern) => text.replace(pattern, (c) => ESCAPES[c]);
  children(document);
  while (stack.length) {
    const node = /** @type {Node | string} */ (stack.pop());
    if (typeof node === "string") {
      out.push(node);
    } else if (node.nodeType === 1) {
      const element = /** @type {Element} */ (node);
      const name = element.localName;
      out.push(`<${name}${[...element.attributes].map((a) => ` ${a.name}="${escape(a.value, /[&\u00a0"<>]/g)}"`).join("")}>`);
      if (VOID.has(name)) continue;
      stack.push(`</${name}>`);
      children(element);
    } else if (node.nodeType === 3) {
      const text = /** @type {Text} */ (node);
      out.push(RAW.has(/** @type {Element} */ (text.parentNode)?.localName) ? text.data : escape(text.data, /[&\u00a0<>]/g));
    } else if (node.nodeType === 8) {
      out.push(`<!--${/** @type {Comment} */ (node).data}-->`);
    }
  }
  return out.join("");
}
