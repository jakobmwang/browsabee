// @ts-check
/**
 * The main page, laid out as in ChatGPT and Claude: the session list on the left (titles written by the model), the
 * current session in the middle (the transcript, the composer, the agent loop and the model adapter), and on the right
 * the session's files and the app it runs. All data is stored in this browser (runtime/store.js) and nowhere else.
 *
 * Each session has its own running reply, its own files and its own app panel. The user can open another session while
 * the agent keeps working, and return to it later. The session list marks the sessions whose agent is running.
 */

import { addMessage, applyEvent, endStep, failStep, messagesOf, pendingCalls, showToolPhase, startStep, stopTools } from "../core/session.js";
import { CHARS_PER_TOKEN, estimate, tokensText } from "../core/context.js";
import { runTools, runTurn } from "../core/loop.js";
import { buildRequest } from "../core/openai.js";
import { toResponses } from "../core/responses.js";
import { focusLimit, summarize } from "../runtime/compact.js";
import { COMPACT_AT, activeConnection, chooseEffort, connectShared, connections, effortBody, effortName, effortOf, keyOf, modelKey,
  offered, refreshShared, removeConnection, useConnection } from "../runtime/connection.js";
import { credentials, onCredentials } from "../runtime/credentials.js";
import { onAsk } from "../runtime/secrets.js";
import { Refused, credentialSites, onRefused, relayed } from "../runtime/net.js";
import { DEFAULT_RULES, allowSite, askAgain, ignoreSite, isSite, mayAdd, onRules, rulesOf, setRules, siteAllowed, siteOf,
  sitesIn } from "../runtime/rules.js";
import { cleanReport, removedText } from "../core/report.js";
import { withBase } from "../core/fetched.js";
import { sha256 } from "../core/sha256.js";
import { runModelStep } from "../runtime/model.js";
import { Sandbox } from "../runtime/sandbox.js";
import { stateOf, told } from "../runtime/state.js";
import { Store, isText } from "../runtime/store.js";
import { NOTES, TEST_STORAGE, browserTools, offeredTools, size, systemPrompt } from "../runtime/tools.js";
import { makeImage } from "../runtime/vision.js";
import { sheetNames } from "../runtime/xlsx.js";
import { ComposerView } from "./composer.js";
import { DocView } from "./doc-view.js";
import { connectForm, connectPage } from "./connect.js";
import { askDialog } from "./dialogs.js";
import { chooseTheme, savedTheme } from "./theme.js";
import { setToastHost, toast } from "./toast.js";
import { askSecretDialog, credentialsDialog } from "./secrets.js";
import { answerView, el, icon, keyRows, watchPress } from "./dom.js";
import { renderMarkdown } from "./markdown-view.js";
import { Menus, menu } from "./menu.js";
import { RailView } from "./rail.js";
import { clearMarks, flash, flashText, markRange, markText, pin, scrollerOf } from "./reveal.js";
import { SessionIndex } from "../search/sessions.js";
import { SharedModels } from "../search/shared.js";
import { text } from "./strings.js";
import { TranscriptView } from "./transcript.js";

const MODEL_ID = "model";
const REINDEX_MS = 1_000; // delay after a session's messages or files change before its search entries are rebuilt
const TEST_MS = 45_000; // time a test script may run in the app before the app is stopped (a bot playing a level needs it)
const LOAD_MS = 3_000; // an app that never reports its load event is tested anyway this long after its page is written
const PREPARE_MS = 60_000; // time allowed for the resources an app's page references by URL (scripts, modules, styles)
const RENDER_MS = 8_000; // a site's page (read_url with scripts on) is read at most this long after it is written
const QUIET_MS = 800; // … or once it has made no network request for this long
const RENDER_START_MS = 30_000; // … and abandoned if it is not written (its referenced resources loaded) within this long
const CHANGE_PROMPT = "Write one short plain-English changelog line (4 to 10 words, past tense, no quotes, no trailing period) describing what changed in this file. Example: Added dark mode toggle and fixed table alignment.";
const TITLE_PROMPT = "Write a concise, specific title (2–6 words) for this session in the language of the first user message. Name the concrete subject (e.g. \"Snake game with high score\"), never generic labels (\"Help request\", \"New session\", \"Question\"). Reply with the title only, without quotes or trailing punctuation.";
/** The error stored for a turn that was running when the page closed; Continue resumes the turn. */
const INTERRUPTED = Object.freeze({ kind: "interrupted", code: "interrupted", retryable: true,
  message: "Interrupted by a reload." });
/** Abort reasons for #interrupt: Send now, or a permission that the running model request does not include. */
const SEND_NOW = Symbol("send now");
const GRANTED = Symbol("granted");
const MAX_IMAGES = 8; // maximum number of images sent to the model with one message
const NARROW = "(max-width: 760px)";
const COVERS = "(max-width: 959px)"; // below this width, the files and the app cover the session when they are open
const MAX_ATTACH = 50 * 1024 * 1024; // size limit for one attached file
const HINT = "No app open";
const DOCUMENT = /\.(pdf|docx|xlsx|pptx)$/i; // shown as digpdf reads them (DocView)
const SOURCE = /\.(html?|svg|md)$/i; // shown as a preview, with its source text one click away (#drawAppBar)
/** A page whose <base> href is a site URL (as frames/app.html tests it) is a site's page, not an app of the session. */
const SITE_BASE = /<base\b[^>]*\bhref\s*=\s*["']?https?:\/\//i;

/** Whether the user closed the side panel last (it stays closed until the user opens it or something new is shown). */
function sideClosed() {
  try {
    return localStorage.getItem("side") === "closed";
  } catch {
    return false;
  }
}

/** @param {boolean} open */
function rememberSide(open) {
  try {
    if (open) localStorage.removeItem("side");
    else localStorage.setItem("side", "closed");
  } catch { /* not remembered */ }
}

/** Stores a session's composer draft so that a reload restores it. @param {string | null} id @param {string} draft */
function keepDraft(id, draft) {
  try {
    if (!id) return;
    if (draft.trim()) localStorage.setItem(`draft.${id}`, draft.slice(0, 100_000));
    else localStorage.removeItem(`draft.${id}`);
  } catch { /* not stored */ }
}

/** @param {string} id */
function savedDraft(id) {
  try {
    return localStorage.getItem(`draft.${id}`) ?? "";
  } catch {
    return "";
  }
}

/** Places a popover under the button that opened it, within the window. @param {HTMLElement} panel @param {HTMLElement} button */
function below(panel, button) {
  const at = button.getBoundingClientRect();
  const width = panel.offsetWidth;
  panel.style.setProperty("top", `${Math.round(at.bottom + 6)}px`);
  panel.style.setProperty("left", `${Math.round(Math.max(8, Math.min(at.right - width, window.innerWidth - width - 8)))}px`);
  panel.style.setProperty("right", "auto");
}

/** Places a popover above its button, right-aligned with it (the model menu, beside Send). @param {HTMLElement} panel @param {HTMLElement} button */
function above(panel, button) {
  const at = button.getBoundingClientRect();
  const width = panel.offsetWidth;
  panel.style.setProperty("top", "auto");
  panel.style.setProperty("bottom", `${Math.round(window.innerHeight - at.top + 6)}px`);
  panel.style.setProperty("left", `${Math.round(Math.max(8, Math.min(at.right - width, window.innerWidth - width - 8)))}px`);
  panel.style.setProperty("right", "auto");
}

/** Approximate token count of images (one token per 28 x 28 pixels). @param {{width: number, height: number}[]} images */
function imageTokens(images) {
  return images.reduce((sum, image) => sum + (image.width * image.height) / 784, 0);
}

/** An element with one style property set (the page's CSP allows no style attributes). @param {HTMLElement} node @param {string} name @param {string} value */
function sized(node, name, value) {
  node.style.setProperty(name, value);
  return node;
}

/**
 * A file name as the file list shows it: its stem, and its extension (".pdf") when the last part of its path has one of
 * at most 12 characters; a name such as ".env" or "notes." has none.
 * @param {string} name @returns {[string, string]}
 */
function nameParts(name) {
  const base = name.slice(name.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1 || base.length - dot - 1 > 12) return [name, ""];
  const cut = name.length - (base.length - dot);
  return [name.slice(0, cut), name.slice(cut)];
}

/** Sets an element's text only when it differs (the element stays, so a click on it is not lost). @param {Element} node @param {string} words */
function setText(node, words) {
  if (node.textContent !== words) node.textContent = words;
}

/** The URL an app runs at: /frames/app/<its path in the session>, so its relative URLs resolve against its folder. @param {string} path */
function appAddress(path) {
  return `/frames/app/${path.split("/").map(encodeURIComponent).join("/")}`;
}

/** Whether two URL paths are equal regardless of percent-encoding. @param {string} a @param {string} b */
function samePath(a, b) {
  const plain = (/** @type {string} */ text) => {
    try {
      return decodeURIComponent(text);
    } catch {
      return text;
    }
  };
  return plain(a) === plain(b);
}

/**
 * @typedef {"image" | "media" | "style" | "script"} AssetKind   the kind of element that names a file in an app's HTML
 * @typedef {{allow: Map<string, Set<AssetKind>>, locked: boolean}} AppAccess   the session files an app frame may load:
 *   those its HTML names (by path, with the kinds of the elements that name them), only until its page is written
 *   (locked), so that its scripts never read a session file
 */
const BLOCKED_LOCAL = "Blocked local file access: apps can only load static HTML assets (images, media, CSS, JS), not read session files at runtime.";
/** The file types each kind may load: their MIME types, and their extensions. @type {Record<AssetKind, {mime: RegExp, extension: RegExp}>} */
const ASSET_TYPES = {
  image: { mime: /^image\//, extension: /^(png|jpe?g|gif|webp|bmp|svg|ico|avif)$/ },
  media: { mime: /^(audio|video)\/|^text\/vtt$/, extension: /^(mp3|wav|ogg|m4a|flac|mp4|webm|mov|vtt)$/ },
  style: { mime: /^text\/css$/, extension: /^css$/ },
  script: { mime: /^(text|application)\/javascript$/, extension: /^m?js$/ },
};

/**
 * Whether a file fits one of the kinds: both its extension (if its name has one) and its MIME type (if it has one
 * other than application/octet-stream) are of that kind. A file with neither fits no kind.
 * @param {Set<AssetKind>} kinds @param {string} type @param {string} path
 */
function fitsAsset(kinds, type, path) {
  const mime = type.split(";")[0].trim().toLowerCase();
  const typed = mime !== "" && mime !== "application/octet-stream";
  const extension = /\.([^./]+)$/.exec(path)?.[1].toLowerCase();
  if (!typed && !extension) return false;
  return [...kinds].some((kind) => (!extension || ASSET_TYPES[kind].extension.test(extension))
    && (!typed || ASSET_TYPES[kind].mime.test(mime)));
}

/**
 * The URLs an app's HTML (or SVG) names in the elements that load an image, media, a stylesheet or a script, with the
 * kind of each, resolved as the app frame resolves them (its first <base href>, as frames/netshim.js __rewritePage):
 * the parent's own reading of the HTML, never shown. Content inside <noscript> is not loaded where scripts run, and
 * <template> content is not in the document, so neither is included. Parsed with linkedom: the browser's DOMParser on
 * this page would report a CSP violation for each inline style and handler.
 * @param {string} html @param {boolean} svg @param {URL} address the app's address (appAddress)
 * @returns {Promise<[URL, AssetKind][]>}
 */
async function namedAssets(html, svg, address) {
  const { DOMParser } = /** @type {{DOMParser: new () => DOMParser}} */ (/** @type {unknown} */ (await import("../../vendor/linkedom/worker.js")));
  const page = new DOMParser().parseFromString(html, svg ? "image/svg+xml" : "text/html");
  // an attribute by its name in any case, the first if repeated (as browsers read HTML; linkedom keeps the case)
  const attr = (/** @type {Element} */ element, /** @type {string} */ name) =>
    [...element.attributes].find((one) => one.name.toLowerCase() === name)?.value ?? null;
  let base = address.href;
  const own = [...page.querySelectorAll("base")].find((one) => attr(one, "href") !== null);
  if (own) {
    try {
      base = new URL(attr(own, "href") ?? "", base).href;
    } catch { /* not a URL; the app's address stays the base */ }
  }
  /** @type {[URL, AssetKind][]} */
  const found = [];
  const add = (/** @type {string | null} */ value, /** @type {AssetKind} */ kind) => {
    if (!value) return;
    try {
      found.push([new URL(value, base), kind]);
    } catch { /* not a URL */ }
  };
  const each = (/** @type {string} */ selector) => [...page.querySelectorAll(selector)].filter((element) => !element.closest("noscript"));
  for (const element of each("img")) add(attr(element, "src"), "image");
  for (const element of each("input")) if (attr(element, "type")?.toLowerCase() === "image") add(attr(element, "src"), "image");
  for (const element of each("video")) add(attr(element, "poster"), "image");
  for (const element of each("img, picture source")) {
    for (const offer of (attr(element, "srcset") ?? "").split(/,\s+(?=\S)/)) add(offer.trim().split(/\s+/)[0], "image");
  }
  for (const element of each("image")) {
    add(attr(element, "href"), "image");
    add(attr(element, "xlink:href"), "image");
  }
  for (const element of each("audio, video, source, track")) add(attr(element, "src"), "media");
  for (const element of each("script")) add(attr(element, "src"), "script");
  for (const element of each("link")) {
    const rel = (attr(element, "rel") ?? "").toLowerCase().split(/\s+/);
    if (rel.includes("stylesheet")) add(attr(element, "href"), "style");
    if (rel.includes("icon")) add(attr(element, "href"), "image");
    if (rel.includes("modulepreload")) add(attr(element, "href"), "script");
  }
  return found;
}

/**
 * The input a model receives at a step, as text, in the order it receives it: the system prompt, the tools (name and
 * description of each, then its parameters), then each message or item under the API's own name for it (Chat
 * Completions: user, assistant, tool <call id>; Responses: user, assistant, reasoning, function_call <call id>,
 * function_call_output <call id>) with its content. Text and thinking sent back to the model appear as they are, a call
 * as its name and arguments, an image as [image], encrypted thinking as [encrypted].
 * @param {any} request the request as built by core/openai.js buildRequest @param {boolean} responses
 * @param {string | null | undefined} field the field that thinking is sent back in (Chat Completions)
 */
function contextText(request, responses, field) {
  const partText = (/** @type {any} */ content) => (typeof content === "string" ? content
    : (content ?? []).map((/** @type {any} */ p) => (typeof p.text === "string" ? p.text : "[image]")).join("\n"));
  /** @param {string} name @param {unknown[]} lines */
  const block = (name, lines) => [`${name}:`, ...lines].filter((line) => typeof line === "string" && line).join("\n");
  /** @param {any[]} tools */
  const toolsText = (tools) => block("tools", tools.map((tool) => {
    const f = tool.function ?? tool;
    const required = f.parameters?.required ?? [];
    return [`${f.name}: ${f.description}`, ...Object.entries(f.parameters?.properties ?? {}).map(([name, p]) =>
      `  ${name} (${/** @type {any} */ (p).type ?? "any"}${required.includes(name) ? ", required" : ""}): ${/** @type {any} */ (p).description ?? ""}`)].join("\n");
  }));
  if (responses) {
    const r = /** @type {any} */ (toResponses(request));
    return [...(r.instructions ? [block("instructions", [r.instructions])] : []), toolsText(r.tools ?? []),
      ...r.input.map((/** @type {any} */ item) => (item.type === "reasoning"
        ? block("reasoning", [...(item.summary ?? []).map((/** @type {any} */ s) => s.text), item.encrypted_content ? "[encrypted]" : ""])
        : item.type === "function_call" ? block(`function_call ${item.call_id}`, [`${item.name} ${item.arguments}`])
        : item.type === "function_call_output" ? block(`function_call_output ${item.call_id}`, [item.output])
        : block(item.role, [partText(item.content)])))].join("\n\n");
  }
  const [system, ...rest] = request.messages[0]?.role === "system" ? request.messages : [null, ...request.messages];
  const message = (/** @type {any} */ m) => block(`${m.role}${m.tool_call_id ? ` ${m.tool_call_id}` : ""}`, [field && m[field],
    partText(m.content), ...(m.tool_calls ?? []).map((/** @type {any} */ t) => `${t.function.name} ${t.function.arguments}`)]);
  return [...(system ? [message(system)] : []), toolsText(request.tools ?? []), ...rest.map(message)].join("\n\n");
}

/** Saves a file to the user's computer as a download. @param {string} name @param {Blob} blob */
function save(name, blob) {
  const url = URL.createObjectURL(blob);
  const link = el("a", { href: url, download: name });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** A model in one line: its model name, host, API, context size and capabilities. @param {import("../runtime/connection.js").Connection} c */
function modelNote(c) {
  let host = c.url;
  try {
    host = new URL(c.url).host;
  } catch { /* not a URL; the url is used unchanged */ }
  return [c.model, c.preset ? "" : host, c.api === "responses" ? "Responses API" : "",
    `${Math.round(c.context / 1000)}k`, c.vision ? "sees images" : "",
    c.keyed && !keyOf(c) ? "API key prompted when needed" : ""].filter(Boolean).join(" · ");
}

/**
 * The part of a text file a turn changed (#describeChanges): its changed lines between the lines that stayed the same at
 * its start and its end, as a unified diff with up to 3 lines of context, at most about 6,000 characters.
 * @param {string} path @param {string} before @param {string} after
 */
function changeExcerpt(path, before, after) {
  const a = before.split("\n");
  const b = after.split("\n");
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const removed = a.slice(start, a.length - end);
  const added = b.slice(start, b.length - end);
  const lines = (/** @type {string[]} */ list, /** @type {string} */ sign, /** @type {number} */ max) => {
    let out = "";
    for (const line of list) {
      const next = `${sign}${line}\n`;
      if (out.length + next.length > max) return `${out}${sign}…\n`;
      out += next;
    }
    return out;
  };
  const from = Math.max(0, start - 3);
  return (`--- ${path}\n+++ ${path}\n@@ -${from + 1},${start - from + removed.length} +${from + 1},${start - from + added.length} @@\n`
    + lines(a.slice(from, start), " ", 600) + lines(removed, "-", 2400) + lines(added, "+", 2400)
    + lines(a.slice(a.length - end, a.length - end + 3), " ", 600)).slice(0, 6000);
}

/** The first words of a message, used as a session's title until the model writes one. @param {string} message */
function firstWords(message) {
  return message.trim().split(/\s+/).slice(0, 8).join(" ").slice(0, 80) || "New session";
}

/** Starts the page: the sessions with the last connected model, or first the form to connect one. @param {HTMLElement} root */
export async function start(root) {
  onAsk(askSecretDialog); // the user is asked for a key or credential this page does not have
  // if another tab with an older version of this page holds the database, that tab closes it when asked (below)
  const store = await Store.open(() => root.replaceChildren(el("p", { class: "ui-connecting" }, "Close other tabs running this app to continue.")));
  const go = (/** @type {import("../runtime/connection.js").Connection} */ connection) => {
    new App(root, store, connection);
  };
  const active = activeConnection();
  if (active) return go(active);
  // No model yet: connect at once to the model the installation shares with everyone (its default), else show the form.
  const shared = (await offered()).filter((one) => one.shared);
  const first = shared.find((one) => one.default) ?? (shared.length === 1 ? shared[0] : null);
  if (first) {
    root.replaceChildren(el("p", { class: "ui-connecting" }, `Connecting to ${first.name}…`));
    try {
      return go(await connectShared(first));
    } catch { /* not reachable now; the form shows what is available */ }
  }
  connectPage(root, go);
}

/**
 * The model configuration the page uses for a connection. The short side calls (titles, summaries) use the first of
 * the model's effort levels (the levels are ordered least thinking first), then the user's extra request fields (extra).
 * @param {import("../runtime/connection.js").Connection} c
 */
function configOf(c) {
  const effort = effortOf(c);
  const least = effort ? { field: effort.field, value: effort.values[0] } : null;
  return { model: c.model, reasoning_field: c.reasoningField, vision: c.vision, context_window: c.context,
    effort, side_extra: { ...effortBody(least), ...c.extra } };
}

/** A stable number for each object passed in (an outcome), to identify the object a drawn row was drawn from. @type {WeakMap<object, number>} */
const stamps = new WeakMap();
let stamped = 0;
/** @param {object} value @returns {number} */
function stampOf(value) {
  let n = stamps.get(value);
  if (n === undefined) stamps.set(value, (n = ++stamped));
  return n;
}

let ids = 0;
const newId = () => `${Date.now().toString(36)}${(ids++).toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/**
 * @typedef {{key: string, name: string, size: number, state: "uploading" | "ready" | "failed", path?: string}} Chip
 * @typedef {{host: HTMLElement, frame: HTMLIFrameElement | null, shown: string | null, errors: string[], code?: boolean,
 *            testing?: boolean, resting?: boolean, tested?: boolean, webLog?: string[] | null,
 *            shownAt?: number, doc?: DocView | null, docAt?: number, image?: string,
 *            stopTest?: () => void, blocked: Map<string, {n: number}>, blockedAllowed?: boolean,
 *            blockedOpen?: boolean, shows: number, place?: Place & {path: string}, version?: ShownVersion | null}} Panel
 *   shows: counts the items shown in the panel (#setShown), the pages started (#showPage) and the files opened (#openFile,
 *   #place), so that a page that waited for its style sheet is not shown over an item
 *   requested after it. blocked: the sites whose loads by the app were
 *   refused, keyed by siteOf, with a count (the bar under the app bar, #drawBlocked); blockedAllowed: some of them are
 *   allowed now (Reload applies this); blockedOpen: the bar's list is open. All three are reset for each new item shown
 *   (#setShown).
 *   testing: the agent is testing in the panel (the app frame gets no clicks from the user); stopTest: ends that test at
 *   once and removes its app (when Page scripts is turned Off); resting: its app was stopped, or its document or image
 *   released, when the user left the session or closed the preview (shown again on return); shownAt: the modification
 *   time of the version of the file shown; doc: the document shown (PDF, Word, Excel, PowerPoint); docAt: the page the
 *   document was at, stored while it rests; image: the URL of the image shown (a blob: URL); place: a file and a place
 *   in it that the agent showed while another session was shown (#showFor), shown when the user opens this session;
 *   version: an earlier version of a file, or a file in /trash, shown read-only in place of the file (#showVersion)
 * @typedef {{fileId: string, path: string, id: number | null, modified: number, bytes: ArrayBuffer, type: string,
 *            size: number, external?: boolean, deletedAt?: number}} ShownVersion
 *   id: the version (Store Version id), or null for a file in /trash as it was deleted (deletedAt). The panel's
 *   controls act on these bytes (Reload, Source, Download), and a change to the file does not replace them.
 * @typedef {{page?: number, sheet?: string, line?: number, endLine?: number, q?: string, each?: boolean}} Place   a place
 *   in a file: a page (or an Excel sheet by name), lines (of a text file), or a passage or heading (q); with `each`
 *   (from a search hit), q's individual words where q is not found as a whole
 * @typedef {{uid: string, id: string | null, state: import("../core/session.js").SessionState,
 *            controller: AbortController | null, chips: Chip[], draft: string, panel: Panel,
 *            tools: Map<string, import("../core/loop.js").ToolRunner> | null,
 *            scroll?: number, side?: boolean, queue: Queued[], sendAll?: boolean, asks: Map<string, Ask>,
 *            asksFold?: {open: boolean} | null, asksOthers?: boolean,
 *            asksScripts?: boolean, ratio?: number, sent?: number,
 *            progress?: import("../core/protocol.js").Item[], compacting?: boolean,
 *            preparing?: {controller: AbortController, item: import("../core/protocol.js").UserItem,
 *              shown?: import("../core/session.js").Message} | null,
 *            editing?: {id: string, files: import("../core/protocol.js").AttachedFile[]}, starting?: object | null,
 *            rules?: import("../runtime/rules.js").Rules, choice?: {model: string, effort?: string},
 *            finished?: Promise<void>, goOn?: boolean, resume?: boolean, turn?: boolean, request?: boolean,
 *            saving?: boolean, granting: Set<string>, rulesAt: number, toldAt: number, grantedAt: number,
 *            stops: number, allowedAt: number, joining: number, heldEnd?: "done" | "free", drafted: number,
 *            tmpOpen?: boolean, trashOpen?: boolean, turnInfo?: import("../runtime/tools.js").Turn | null,
 *            historyAt?: {fileId: string, path: string} | null}} Session
 *   One session as this page holds it: what it shows, its running reply (controller), the files attached to the message
 *   being written, and its app panel. id is null for a new session until its first message or file.
 *   uid: this page's identifier for the session object (the id is assigned with the first message); ratio: the model's
 *   tokens per estimated token (core/context.js), from its last step; sent: the estimated token count of the last
 *   request sent; progress: the items of the running turn; choice: the model (and effort) chosen in a session not yet
 *   created (a created session stores its choice in the store)
 *   What holds a session (#reserved; a message sent meanwhile waits in its queue): starting, a turn being prepared (its
 *   message built, its images prepared: preparing, which holds the message for Edit) until it starts; controller, a
 *   turn (turn) or a compaction the user requested (compacting); saving, a turn that ended, until it is saved and
 *   #handoff has decided on the pending work.
 *   request: the turn's model request is running (not its tools, not a compaction). Pending work that waits for the
 *   session to be free: sendAll (Send now), goOn and resume (a granted permission the agent must be told about, see
 *   #granted).
 *   rulesAt: how many times its rules changed in this page; toldAt: rulesAt when #note last ran before a step;
 *   grantedAt: rulesAt after the last Allow; granting: the asks whose Allow is being saved.
 *   stops: how many times Stop was pressed; allowedAt: the highest value of stops at the click of an Allow that was
 *   saved. A Stop after the last saved Allow cancels the restart that Allow would start (#granted).
 *   joining: number of Send now calls adding the draft to the queue. While above 0, #handoff does not send the queue;
 *   heldEnd records the handoff it skipped, and #sendNowAll runs it.
 *   drafted: counts changes to the draft's text, so a send clears the draft only if it was not changed meanwhile (#send).
 *   asks: the sites the agent was refused, keyed by siteOf, which the user may allow or ignore (above the message box);
 *   asksFold: three or more sites are asked about, in a fold (open or closed) that stays until no site is asked about;
 *   asksOthers: the agent was refused the other sessions, which the user may allow (in the same place); asksScripts: the
 *   agent was refused tools that need Page scripts: On (open_page, read_url with render), which the user may allow (in the
 *   same place); goOn: the user allowed one of these while the agent worked, after #note ran for its last step; the
 *   agent resumes when its turn is done (a running model request that was prepared before the Allow stops at once,
 *   #interrupt)
 *   side: the user opened (true) or closed (false) the panel in this session; on a wide screen, the agent showing a file
 *   or page also sets it to true (#agentShows)
 *   tmpOpen: the folder /tmp in the file list is open; it closes when the session has no working file left (#drawFiles);
 *   trashOpen: the same for /trash. turnInfo: the turn running (#turn), for the files it changes (runtime/tools.js Turn)
 * @typedef {{tool: string, path?: string, n: number}} Ask
 *   a site the agent was refused (net.js From): the tool that requested it first, the app file for an app test, and the
 *   number of requests
 * @typedef {{session: Session, pending: number, requests: number, failed: number, last: number, signal: AbortSignal}} Rendering
 *   a site's page being read (#render): its requests in progress, made and failed, and when the last one ended
 * @typedef {{id: string, text: string, files: import("../core/protocol.js").AttachedFile[]}} Queued
 *   a message written while the agent worked: sent when the turn is done, or all queued messages at once with Send now
 *   (sendAll)
 */

class App {
  /**
   * @param {HTMLElement} root @param {Store} store
   * @param {import("../runtime/connection.js").Connection} connection the model connected
   */
  constructor(root, store, connection) {
    this.store = store;
    this.fallback = connection; // the model connected when the page opened; used where no other model is found
    /** The model and effort chosen last in this tab (initially the browser's choice when the tab opened); a new
     *  session in this tab starts with them. @type {{model: string, effort: string}} */
    this.lastChoice = this.#choiceOf(activeConnection() ?? connection);
    this.sandbox = new Sandbox(new URL("../..", import.meta.url).href.replace(/\/$/, ""));
    // Search uses the embedding models, which one tab runs for all tabs (search/shared.js).
    this.models = new SharedModels(new URL("../..", import.meta.url).href.replace(/\/$/, ""));
    /** @type {Promise<SessionIndex | null>} */
    this.index = SessionIndex.open(store, { models: this.models,
      read: (bytes, name) => this.sandbox.documentHtml(bytes, name) }).catch(() => null);
    /** @type {Map<string, ReturnType<typeof setTimeout>>} */
    this.reindexing = new Map();
    void this.index.then((index) => index?.updateAll());
    /** The sessions this page has opened, by id. @type {Map<string, Session>} */
    this.open = new Map();
    /** The network code for apps (frames/scan.js, frames/netshim.js) as text, posted to each app frame. @type {Promise<string>} */
    this.netText = Promise.all(["scan.js", "netshim.js"].map((name) => fetch(new URL(`../../frames/${name}`, import.meta.url))
      .then((r) => r.text()))).then((texts) => texts.join("\n")).catch(() => "");

    this.scroller = el("div", { class: "scroller" });
    this.transcript = new TranscriptView(this.scroller, {
      openFile: (file) => this.#openFile(file.path),
      editMessage: (id) => this.#editMessage(this.session, id),
      retry: () => void this.#retry(this.session),
      runs: () => this.#rules(this.session).scripts,
      system: () => ({ prompt: systemPrompt(), tools: offeredTools(this.config).map((tool) => {
        const fn = /** @type {any} */ (tool).function;
        const args = Object.entries(fn.parameters.properties).map(([name, p]) => `  ${name}: ${/** @type {any} */ (p).description}`);
        return `${fn.name}: ${fn.description}\n${args.join("\n")}`;
      }) }) });
    // When Page scripts changes for the session shown (in this tab or another), its files' Run or Show buttons are redrawn.
    onRules((id, now, before) => {
      if (now.scripts !== before.scripts && id === this.session?.id) this.transcript.refresh(this.session.state);
    });
    // While the model writes in the session shown, the card of a tool call being written shows the elapsed seconds.
    setInterval(() => {
      if (this.session.controller && this.session.state.run) this.transcript.update(this.session.state, "live");
    }, 1000);
    this.empty = el("div", { class: "empty" }, el("h2", { class: "empty-title" }, text.emptyTitle));
    this.scroller.append(this.transcript.element, this.empty);
    this.notices = el("div", { class: "notices" });
    this.queueView = el("ul", { class: "ui-queue", "aria-label": "Messages waiting to be sent" });
    // The agent's permission requests (#drawAsks): the sites, in a fold when there are three or more, then the other
    // sessions and scripts.
    this.asksSites = el("ul", { class: "ui-asks-list" });
    this.asksOther = el("ul", { class: "ui-asks-list" });
    this.asksSummary = el("span", { class: "ui-asks-summary" });
    this.asksToggle = el("button", { type: "button", class: "ui-asks-toggle", "aria-expanded": "false",
      "aria-controls": "ui-asks-body" }, this.asksSummary);
    this.asksToggle.addEventListener("click", () => {
      const fold = this.session.asksFold;
      if (!fold) return;
      fold.open = !fold.open;
      this.#drawAsks();
    });
    const ignoreAll = el("button", { type: "button", class: "button button-small button-quiet" }, "Ignore all");
    ignoreAll.addEventListener("click", () => {
      const sites = this.#shownAsks();
      if (sites.length) this.#ignoreSites(this.session, sites);
    });
    this.asksAllowAll = el("button", { type: "button", class: "button button-small" });
    this.asksAllowAll.addEventListener("click", () => {
      const sites = this.#shownAsks();
      if (sites.length) this.#allowSites(this.session, sites);
    });
    const permissions = el("button", { type: "button", class: "button button-small button-quiet" }, "Permissions…");
    permissions.addEventListener("click", () => this.permissionsPanel.showPopover());
    this.asksHead = el("div", { class: "ui-asks-head" }, this.asksToggle, ignoreAll);
    this.asksFoot = el("div", { class: "ui-asks-foot" }, this.asksAllowAll, permissions);
    this.asksBody = el("div", { class: "ui-asks-body", id: "ui-asks-body" }, this.asksSites, this.asksFoot);
    this.asksView = el("div", { class: "ui-asks", role: "group", "aria-label": "Requests" }, this.asksHead, this.asksBody, this.asksOther);
    /** A redraw of the asks was deferred because of a press on them; it runs after the click. */
    this.asksHeld = false;
    this.asksPress = watchPress(this.asksView, () => {
      if (this.asksHeld) this.#drawAsks();
    });
    // A refusal (net.js) of an agent request goes to the asks above the message box, unless the user ignored the site;
    // a refusal of an app's own load goes to the bar under the app bar. One from an app frame no longer shown is dropped.
    onRefused((id, host, from, declined) => {
      const session = [...this.open.values(), this.session].find((one) => one.id === id);
      if (!session || (from.tool === "app" && from.frame !== session.panel.frame)) return;
      const site = siteOf(host);
      if (from.by === "agent") {
        if (declined) return;
        const ask = session.asks.get(site);
        if (ask) ask.n++;
        else session.asks.set(site, { tool: from.tool, path: from.path, n: 1 });
        if (session === this.session) this.#drawAsks();
      } else if (from.tool === "app") {
        const seen = session.panel.blocked.get(site);
        if (seen) seen.n++;
        else if (session.panel.blocked.size < 50) session.panel.blocked.set(site, { n: 1 });
        if (session === this.session) this.#drawBlocked();
      }
    });

    this.composer = new ComposerView({
      maxChars: 100_000,
      signal: new AbortController().signal,
      onSend: (message, options) => this.#send(message, options),
      onStop: () => this.#stop(),
      onSendNow: () => void this.#sendNowAll(),
      commands: () => this.#commands(),
      onCommand: (name, arg) => void this.#command(name, arg),
      onDraft: (draft) => {
        this.session.drafted++;
        this.session.draft = draft;
        keepDraft(this.session.id, draft);
      },
      onFiles: (files) => void this.#attach(files),
      onRemoveChip: (key) => {
        const chip = this.session.chips.find((one) => one.key === key);
        this.session.chips = this.session.chips.filter((one) => one.key !== key);
        this.composer.setChips(this.session.chips);
        if (chip?.path && this.session.id) void this.#removeFile(this.session, chip.path); // (a file still being read is removed once read)
      },
    });

    // one open menu at a time, in the session list or the file list; each list is redrawn once its menu closed
    this.menus = new Menus(new AbortController().signal, () => {
      this.rail.menuClosed();
      this.#filesFree();
    });
    this.rail = new RailView({
      menus: this.menus,
      onOpen: (id) => {
        if (id) location.hash = id;
        else if (location.hash) location.hash = "";
        else void this.#openSession(null);
        if (window.matchMedia(NARROW).matches) this.shell.classList.remove("rail-open");
      },
      onSearch: async (query, limit) => { // a search model failure is shown (with Retry), not hits from word matching alone
        const found = await (await this.index)?.search(query, { limit });
        if (found?.error) throw new Error(found.error);
        return found?.hits ?? [];
      },
      onHit: (hit, query) => {
        if (window.matchMedia(NARROW).matches) this.shell.classList.remove("rail-open");
        void this.#go({ session: hit.session, source: hit.source, page: hit.page, sheet: hit.sheet, q: query, each: true });
      },
      onRename: async (id, title) => {
        await this.store.rename(id, title);
        return true;
      },
      onExport: (session, kind) => void this.#export(session, kind),
      onDelete: (session) => askDialog(document.body, { title: `Delete "${session.title}"?`, confirm: "Delete", danger: true,
        body: "Its files are deleted too.",
        onConfirm: async () => {
          const held = this.open.get(session.id);
          keepDraft(session.id, "");
          held?.controller?.abort();
          if (held) {
            this.#dropPreparing(held);
            this.#rest(held);
          }
          held?.panel.host.remove();
          this.open.delete(session.id);
          await this.store.deleteSession(session.id);
          void this.index.then((index) => index?.drop(session.id));
          if (session.id === this.session.id) location.hash = "";
        },
        afterClose: () => this.rail.menuClosed() }),
    });
    this.rail.setModelState(this.models.state);
    this.models.onState((state) => this.rail.setModelState(state));
    void this.index.then((index) => {
      if (!index) return;
      this.rail.setIndexing(index.indexing, index.progress);
      index.onIndexing((on, progress) => this.rail.setIndexing(on, progress));
    });
    this.title = el("h1", { class: "session-title" });
    const railToggle = el("button", { type: "button", class: "rail-toggle", "aria-label": "Show or hide the sessions",
      "aria-expanded": String(!window.matchMedia(NARROW).matches) },
      icon("sidebar"));
    railToggle.addEventListener("click", () => {
      const narrow = window.matchMedia(NARROW).matches;
      const on = this.shell.classList.toggle(narrow ? "rail-open" : "rail-collapsed");
      railToggle.setAttribute("aria-expanded", String(narrow ? on : !on));
      if (!narrow) {
        try {
          localStorage.setItem("rail-collapsed", on ? "1" : "");
        } catch { /* not remembered */ }
      }
    });
    this.sideToggle = el("button", { type: "button", class: "files-toggle", "aria-expanded": "false",
      title: "Files" }, icon("file"), el("span", { class: "files-label" }, "Files"),
      el("span", { class: "files-count" }));
    this.sideToggle.addEventListener("click", () => this.#openFiles(!this.shell.classList.contains("files-open")));
    // The connected model: its name beside Send; a click opens the list of models, to switch to, edit or add one.
    this.modelPanel = el("div", { class: "ui-context-panel ui-model-panel", id: "ui-models", popover: "auto" });
    this.modelLabel = el("span");
    this.modelEffort = el("span", { class: "ui-model-effort" }); // the effort level, if the model has levels
    this.modelButton = el("button", { type: "button", class: "ui-model", popovertarget: "ui-models" },
      this.modelLabel, this.modelEffort, el("span", { class: "ui-caret", "aria-hidden": "true" }, "▾"));
    this.modelPanel.addEventListener("toggle", (event) => {
      if (/** @type {ToggleEvent} */ (event).newState === "open") {
        this.#fillModels();
        above(this.modelPanel, this.modelButton);
      }
    });
    this.#drawModel();
    // when this tab is visible again, reload the shown session from the store (another tab may have changed its model)
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState !== "visible" || !this.session.id) return;
      void this.store.refresh(this.session.id).then(() => this.#drawModel());
    });
    // update the installation's models from the current models.json (it may have changed since they were connected)
    void offered().then(async (list) => {
      if ((await refreshShared(list)).length) this.#changedModel();
    });
    // Changes to a session's rules made in another tab of this page (runtime/rules.js)
    this.rulesChannel = typeof BroadcastChannel === "function" ? new BroadcastChannel("rules") : null;
    /** The sites dialog that is open, so that it can be redrawn. @type {{session: Session, draw: () => void} | null} */
    this.sitesShown = null;
    /** Per session, its rules are read and changed one at a time (#rulesTurn). @type {Map<string, Promise<unknown>>} */
    this.rulesTurns = new Map();
    /** Toasts whose action is for the session shown; removed when another session is shown. @type {Set<HTMLElement>} */
    this.sessionToasts = new Set();
    if (this.rulesChannel) this.rulesChannel.onmessage = ({ data }) => void this.#rulesElsewhere(data ?? {});
    // The permissions of the session's agent: a button beside the model, for this session only.
    this.permissionsPanel = el("div", { class: "ui-context-panel ui-permissions-panel", id: "ui-permissions", popover: "auto" });
    // one icon per permission for its current state, blue when on (On, Always); the button's title and label state it
    this.permissionIcons = { scripts: icon("play"), allSites: icon("globe"), others: icon("book") };
    this.permissionsButton = el("button", { type: "button", class: "ui-model ui-permissions", popovertarget: "ui-permissions" },
      el("span", { class: "ui-permission-icons" }, ...Object.values(this.permissionIcons)),
      el("span", { class: "ui-caret", "aria-hidden": "true" }, "▾"));
    this.permissionsPanel.addEventListener("beforetoggle", (event) => {
      if (/** @type {ToggleEvent} */ (event).newState === "open") this.#fillPermissions();
    });
    // it opens upward from the button: no taller than the room above the button (it scrolls if it needs more); placed
    // again when the window or the visual viewport changes size while it is open (these listeners are added once)
    const placePermissions = () => {
      above(this.permissionsPanel, this.permissionsButton);
      const room = this.permissionsButton.getBoundingClientRect().top - 6 - 8;
      this.permissionsPanel.style.setProperty("max-height", `${Math.max(0, Math.floor(room))}px`);
    };
    this.permissionsPanel.addEventListener("toggle", (event) => {
      if (/** @type {ToggleEvent} */ (event).newState === "open") placePermissions();
    });
    const resized = () => {
      if (this.permissionsPanel.matches(":popover-open")) placePermissions();
    };
    addEventListener("resize", resized);
    window.visualViewport?.addEventListener("resize", resized);
    this.composer.addControl(this.permissionsButton);
    this.composer.addControl(this.modelButton);
    // How full the model's context is: a ring in the header; a click shows what fills it (and Compact).
    this.contextPanel = el("div", { class: "ui-context-panel", id: "ui-context", popover: "auto" });
    this.contextPercent = el("span");
    this.contextButton = el("button", { type: "button", class: "ui-context", popovertarget: "ui-context" },
      el("span", { class: "ui-ring", "aria-hidden": "true" }), this.contextPercent);
    this.contextPanel.addEventListener("toggle", (event) => {
      if (/** @type {ToggleEvent} */ (event).newState === "open") {
        this.#fillContext();
        below(this.contextPanel, this.contextButton);
      }
    });
    // The sites the session may reach when all sites are not allowed: beside Files, for this session.
    this.sitesButton = el("button", { type: "button", class: "files-toggle ui-sites-toggle",
      title: "Allowed sites" }, icon("globe"), el("span", { class: "files-label" }, "Sites"),
    el("span", { class: "files-count" }));
    this.sitesButton.addEventListener("click", () => this.#sitesDialog(this.session));
    this.sessionView = el("div", { class: "session-view" },
      el("header", { class: "session-header" }, railToggle, this.title, this.contextButton, this.sitesButton, this.sideToggle),
      el("div", { class: "scroll-area" }, this.scroller, this.transcript.jump),
      this.dock = el("div", { class: "dock" }, this.asksView, this.queueView, this.notices, this.composer.element));
    setToastHost(this.dock);

    // The side panel: the session's files, and its app (or the file shown).
    this.fileRows = el("ul", { class: "ui-files" });
    // The file list is not redrawn while one of its menus or its delete dialog (filesDialog) is open, or while a press on
    // it lasts (filesPress: a row replaced between the press and the release gets no click). filesStale: it changed
    // meanwhile (#drawFiles, #filesFree).
    /** @type {HTMLDialogElement | null} */
    this.filesDialog = null;
    this.filesStale = false;
    this.filesPress = watchPress(this.fileRows, () => this.#filesFree());
    this.shownName = el("span", { class: "ui-shown-name" }, "Nothing shown yet");
    // Slot 1 of the bar: Reload in the preview (the app runs again, a page or Markdown is rendered again from the stored
    // file); Show preview in the source view (#drawAppBar). Both show the file again.
    this.reload = el("button", { type: "button", class: "ui-bar-button", title: "Reload", "aria-label": "Reload" }, icon("retry"));
    this.reload.addEventListener("click", () => this.session.panel.shown && void this.#show(this.session, this.session.panel.shown));
    // Errors that occur while the user uses the app: counted, and sent to the agent with one click.
    this.errorButton = el("button", { type: "button", class: "button button-small ui-errors", title: "Send errors to the agent" });
    // in its own row under the app bar, so that the bar's buttons keep their size on a narrow screen
    this.errorBar = el("div", { class: "ui-error-bar", hidden: true }, this.errorButton);
    this.errorButton.addEventListener("click", () => {
      const { panel } = this.session;
      if (this.session.controller || !panel.shown || !panel.errors.length) return;
      this.#expand(false); // so that the user sees the agent start on the errors
      if (window.matchMedia(COVERS).matches) this.#openSide(false);
      const errors = [...new Set(panel.errors)].slice(0, 10).join("\n");
      void this.#continue(this.session, `Fix these errors in ${panel.shown}:\n\n${errors}`);
    });
    this.downloadShown = el("button", { type: "button", class: "ui-bar-button", title: "Download", "aria-label": "Download" },
      icon("download"));
    this.downloadShown.addEventListener("click", () => this.#downloadShown());
    this.expand = el("button", { type: "button", class: "ui-bar-button", "aria-pressed": "false", title: "Maximize",
      "aria-label": "Maximize" }, icon("maximize"));
    this.expand.addEventListener("click", () => this.#expand(!this.shell.classList.contains("ui-expanded")));
    // Slot 2: switches between the preview and the file's source text (read-only), pressed while the source is shown.
    this.codeButton = el("button", { type: "button", class: "ui-bar-button", "aria-pressed": "false", title: "Source",
      "aria-label": "Source" }, icon("code"));
    this.codeButton.addEventListener("click", () => {
      const { panel } = this.session;
      if (!panel.shown) return;
      if (panel.testing) {
        toast("The agent is testing the app.");
        return;
      }
      if (panel.code) void this.#show(this.session, panel.shown);
      else this.#showCode(this.session, panel.shown);
    });
    // The URL an app navigated to when it left its page. A URL on another origin is reported by this page's CSP
    // (a frame-src violation); a URL on this origin by the page the server returns for it ("arrived", server/serve.mjs).
    // source: the frame's window, when the message gives it (the CSP violation event does not say which frame).
    /** @type {{url: string, at: number, source: MessageEventSource | null} | undefined} */
    this.leftFor = undefined;
    document.addEventListener("securitypolicyviolation", (event) => {
      if (event.effectiveDirective === "frame-src") this.leftFor = { url: event.blockedURI, at: Date.now(), source: null };
    });
    /** Site pages being read (read_url with scripts on, #render), keyed by their frame's window. @type {Map<Window, Rendering>} */
    this.renders = new Map();
    /**
     * The app frames that show a site's page: open_page's frames, and frames of a file saved from a site (StoredFile
     * external) or of a file whose base is a site URL. These frames never read or show the session's files
     * (#appRequest, #appGoes).
     * @type {WeakSet<HTMLIFrameElement>}
     */
    this.siteFrames = new WeakSet();
    /**
     * The session files each app frame may load, by the frame's window (#appAssets, #appRequest). Set once, when its
     * HTML is sent; locked when its page is written or it leaves its page.
     * @type {WeakMap<MessageEventSource, AppAccess>}
     */
    this.appAccess = new WeakMap();
    /** Counts the places requested so far (#go); the latest request takes precedence. */
    this.goes = 0;
    addEventListener("message", (event) => {
      if (event.data?.frameApp !== 1) return;
      // the app's page is written (its scripts run from now on), it left its page, or another page of the session
      // started in its frame: no session file is served to that frame from now on
      if (["written", "leaving", "ready"].includes(event.data.type) && event.source) {
        const access = this.appAccess.get(event.source);
        if (access) access.locked = true;
      }
      if (event.data.type === "net") return void this.#appRequest(event);
      if (event.data.type === "open") return void this.#appOpens(event, String(event.data.url ?? ""));
      if (event.data.type === "arrived") this.leftFor = { url: String(event.data.url ?? ""), at: Date.now(), source: event.source };
      if (event.data.type === "ready" && typeof event.data.path === "string") { // the app navigated to a page of the session
        const session = [...this.open.values(), this.session].find((one) => one.panel.frame?.contentWindow === event.source);
        if (session?.panel.shown && !samePath(event.data.path, appAddress(session.panel.shown))) {
          this.leftFor = { url: location.origin + event.data.path, at: Date.now(), source: event.source };
        }
      }
      if (event.data.type === "download") return void this.#appDownloads(event);
      if (event.data.type === "storage") return void this.#appKeeps(event);
      // An app the user is using left its page (location.href = …). The navigation is followed (a file of the session
      // is shown in the panel; a URL elsewhere opens in a new tab), and the app runs again in the panel.
      if (event.data.type === "leaving") {
        const session = [...this.open.values(), this.session].find((one) => one.panel.frame?.contentWindow === event.source);
        if (!session || session.panel.testing || !session.panel.shown) return;
        const path = session.panel.shown;
        const frame = session.panel.frame;
        setTimeout(() => {
          if (session.panel.frame !== frame) return; // replaced meanwhile; its navigation is not followed
          const url = this.#leftTo(event.source);
          if (!url) toast(`${path} went to an unknown address.`);
          // the app runs again, unless it navigated to a session file that is now shown in its place
          if (!url || !this.#appGoes(session, url, frame)) void this.#show(session, path);
        }, 600);
        return;
      }
      if (event.data.type !== "error") return;
      const session = [...this.open.values(), this.session].find((one) => one.panel.frame?.contentWindow === event.source);
      if (!session || session.panel.errors.length >= 50) return;
      session.panel.errors.push(String(event.data.text ?? "").slice(0, 2000));
      if (session === this.session) this.#drawAppBar();
    });
    this.appArea = el("div", { class: "ui-app" });
    const closeSide = el("button", { type: "button", class: "ui-bar-button ui-side-close", title: "Close preview",
      "aria-label": "Close preview" }, icon("close"));
    closeSide.addEventListener("click", () => {
      this.session.side = false;
      rememberSide(false);
      this.#openSide(false);
      this.#rest(this.session);
    });
    const grip = el("div", { class: "ui-grip", role: "separator", "aria-orientation": "vertical",
      title: "Resize" });
    this.#resizable(grip);
    // the count of the session's files; the agent's working files (tmp/) are in the /tmp folder under them (#drawFiles)
    this.filesTitle = el("h2", { class: "ui-files-title" }, "Files", el("span", { class: "ui-count" }));
    const closeFiles = el("button", { type: "button", class: "rail-toggle ui-files-close", "aria-label": "Close the files",
      title: "Close the files" }, icon("close"));
    closeFiles.addEventListener("click", () => this.#openFiles(false));
    const addFiles = el("button", { type: "button", class: "button button-small button-quiet", title: "Add files to this session" },
      icon("plus"), "Add");
    addFiles.addEventListener("click", () => this.composer.picker.click());
    this.addFiles = addFiles; // where the focus goes when the file list has nothing left to focus (#filesFocus)
    // The version history of one file (#openHistory), in the pane in place of the file list: the file as it is now (or
    // as it was deleted), then its versions, newest first, under their days (#drawHistory).
    this.historyBack = el("button", { type: "button", class: "rail-toggle ui-history-back", "aria-label": "Back to files",
      title: "Back to files" }, icon("back"));
    this.historyBack.addEventListener("click", () => this.#closeHistory());
    this.historyName = el("h2", { class: "ui-files-title ui-history-name" });
    const closeHistory = el("button", { type: "button", class: "rail-toggle ui-files-close", "aria-label": "Close the files",
      title: "Close the files" }, icon("close"));
    closeHistory.addEventListener("click", () => this.#openFiles(false));
    this.historyRows = el("ul", { class: "ui-history" });
    this.historyView = el("div", { class: "ui-history-view", hidden: true },
      el("div", { class: "ui-side-head" }, this.historyBack, this.historyName, closeHistory), this.historyRows);
    /** The file whose version history is shown, in the session shown (#openHistory). @type {{session: Session, fileId: string, path: string} | null} */
    this.history = null;
    this.historyDrawn = 0; // counts the draws of the history, so that an older one (still reading versions) is not shown
    // The session's files, a narrow list beside the transcript. Opening the list opens no file; a clicked file opens in
    // the preview. Both panes are focusable, so a click anywhere in them keeps the focus there (typing does not go to the
    // message box).
    this.filesHead = el("div", { class: "ui-side-head" }, this.filesTitle, addFiles, closeFiles);
    this.filesPane = el("aside", { class: "ui-files-pane", "aria-label": "Files", tabindex: "-1", inert: true },
      this.filesHead, this.fileRows, this.historyView);
    // Under the app bar: the sites whose loads by the app itself were refused (#drawBlocked).
    this.blockedSummary = el("span");
    this.blockedToggle = el("button", { type: "button", class: "ui-blocked-toggle", "aria-expanded": "false",
      "aria-controls": "ui-blocked-list" }, this.blockedSummary);
    this.blockedToggle.addEventListener("click", () => {
      this.session.panel.blockedOpen = !this.session.panel.blockedOpen;
      this.#drawBlocked();
    });
    /** The bar's text when no site is left to allow; not a toggle, as there is no list. */
    this.blockedStatus = el("span", { class: "ui-blocked-status" }, "Allowed — reload to apply");
    this.blockedReload = el("button", { type: "button", class: "button button-small button-quiet" }, "Reload");
    this.blockedReload.addEventListener("click", () => {
      const { panel } = this.session;
      if (panel.shown && !panel.testing) void this.#show(this.session, panel.shown);
    });
    this.blockedList = el("ul", { class: "ui-blocked-list", id: "ui-blocked-list" });
    this.blockedBar = el("div", { class: "ui-blocked", hidden: true },
      el("div", { class: "ui-blocked-head" }, this.blockedToggle, this.blockedStatus, this.blockedReload), this.blockedList);
    // Under the app bar, over a version or a file in /trash shown read-only (#showVersion): when it is from, Restore,
    // and Back to current while the file exists (#drawAppBar).
    this.versionText = el("span", { class: "ui-version-text" });
    this.versionRestore = el("button", { type: "button", class: "button button-small button-primary" });
    this.versionRestore.addEventListener("click", () => void this.#restoreShown());
    this.versionBack = el("button", { type: "button", class: "button button-small button-quiet" }, "Back to current");
    this.versionBack.addEventListener("click", () => this.#backToCurrent());
    this.versionBar = el("div", { class: "ui-version-bar", hidden: true }, this.versionText, this.versionRestore, this.versionBack);
    // below this width the asks above the message box are hidden while the preview is open, so the bar offers their sites
    window.matchMedia(COVERS).addEventListener("change", () => {
      this.#drawBlocked();
      this.#drawCovered();
    });
    // The preview: the file shown or the running app, resizable with the grip.
    this.side = el("aside", { class: "viewer ui-side", "aria-label": "Preview", tabindex: "-1" }, grip,
      // five slots: Reload or Show preview, Source, Download, Maximize, Close; the first two only for HTML, SVG and
      // Markdown (#drawAppBar)
      el("div", { class: "ui-app-bar" }, this.shownName, this.reload, this.codeButton, this.downloadShown, this.expand,
        closeSide),
      this.versionBar, this.errorBar, this.blockedBar, this.appArea);

    // Settings, for every session: one button at the bottom of the session list, opening a menu upward. First the items
    // that open a dialog (›), then the theme on one line; choosing a theme leaves the menu open.
    const themes = /** @type {const} */ ([["system", "System"], ["light", "Light"], ["dark", "Dark"]]);
    /** @param {string} label @param {string} count @param {() => void} action */
    const item = (label, count, action) => {
      const button = el("button", { type: "button", role: "menuitem", "aria-haspopup": "dialog" }, el("span", {}, label),
        el("span", { class: "menu-count" }, count), el("span", { class: "menu-go", "aria-hidden": "true" }, "›"));
      button.addEventListener("click", () => {
        if (window.matchMedia(NARROW).matches) this.shell.classList.remove("rail-open"); // the dialog is shown over the session, not the drawer
        action();
      });
      return button;
    };
    const settingsButton = el("button", { type: "button", class: "rail-settings" }, icon("settings"), el("span", {}, "Settings"));
    const settingsMenu = el("div", { class: "menu", role: "menu" });
    settingsMenu.hidden = true;
    const fillSettings = () => {
      const theme = savedTheme();
      const picks = themes.map(([value, label]) => {
        const pick = el("button", { type: "button", role: "menuitemradio", "data-stay": "", "aria-checked": String(theme === value) }, label);
        pick.addEventListener("click", () => {
          chooseTheme(value);
          for (const other of picks) other.setAttribute("aria-checked", String(other === pick));
        });
        return pick;
      });
      settingsMenu.replaceChildren(
        item("Models", String(connections().length || ""), () => this.#modelsDialog()),
        item("Credentials", String(credentials().length || ""), () => credentialsDialog(() => this.rail.menuClosed())),
        item("Storage", "", () => void this.#storageDialog()),
        el("div", { class: "menu-line menu-theme", role: "group", "aria-label": "Theme" },
          el("span", { class: "menu-theme-label" }, "Theme"), el("span", { class: "menu-segments" }, ...picks)));
    };
    settingsButton.addEventListener("click", fillSettings, { capture: true }); // refilled before it opens
    this.menus.wire(settingsButton, settingsMenu);
    onCredentials(() => {
      if (!this.session) return;
      this.#drawContext(); // the instructions name the credentials
      this.#drawPermissions(); // and the sites they allow
      this.#drawAsks(); // a requested site that a credential now names is no longer asked about
    });
    this.rail.element.append(el("div", { class: "rail-bottom" }, settingsButton, settingsMenu));
    const backdrop = el("div", { class: "rail-backdrop" });
    backdrop.addEventListener("click", () => this.shell.classList.remove("rail-open"));
    document.body.append(this.contextPanel, this.modelPanel, this.permissionsPanel);
    this.railPane = el("aside", { class: "rail", "aria-label": text.sessions }, this.rail.element);
    this.shell = el("div", { class: "shell" }, this.railPane, backdrop,
      el("main", { class: "main" }, el("div", { class: "workspace" }, this.sessionView, this.filesPane, this.side)));
    root.className = "app";
    root.replaceChildren(this.shell);
    // A click on a place in a session file that the agent cited (markdown-view.js) opens it in the session's panel.
    this.shell.addEventListener("click", (event) => {
      const cite = event.target instanceof Element ? event.target.closest(".ui-cite") : null;
      if (!(cite instanceof HTMLElement) || !this.session.id) return;
      const { path = "", page, sheet, line, end, q } = cite.dataset;
      void this.#go({ session: this.session.id, source: `file:${path}`, page: Number(page) || undefined, sheet,
        line: Number(line) || undefined, endLine: Number(end) || undefined, q });
    });

    /** The session shown. @type {Session} */
    this.session = this.#newSession(null, []);
    this.session.panel.host.classList.remove("is-away");
    this.session.panel.host.inert = false;
    try {
      const width = localStorage.getItem("side-width");
      if (width) this.shell.style.setProperty("--side-width", width);
      if (localStorage.getItem("rail-collapsed") && !window.matchMedia(NARROW).matches) this.shell.classList.add("rail-collapsed");
    } catch { /* the default width */ }
    store.onFiles = () => {
      this.#versionGone(this.session);
      if (this.session.panel.version) this.#drawAppBar(); // Back to current: whether the file still exists
      else this.#drawFiles();
      this.#refreshShown();
    };
    store.onSessions = () => this.#drawRail();
    this.#listenForDrops();
    // Typing while no text input has the focus (after a click in the session, for example) goes to the message box;
    // not while the panel has the focus (a game there uses keys), and not in a dialog or a menu.
    document.addEventListener("keydown", (event) => {
      if (event.defaultPrevented || event.isComposing || event.altKey) return;
      const outside = /** @type {Element | null} */ (event.target instanceof Element ? event.target : null);
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && (this.session.queue.length || this.composer.hasDraft())
          && outside !== this.composer.input
          && !outside?.closest("input, textarea, select, [contenteditable]:not([contenteditable=false]), .ui-side, .ui-files-pane, dialog, [role=menu]")
          && !document.querySelector("dialog[open], :popover-open")) {
        event.preventDefault(); // Send now (the message box handles this key itself)
        void this.#sendNowAll();
        return;
      }
      const typing = !event.ctrlKey && !event.metaKey && event.key.length === 1;
      const pasting = (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "v";
      if (!typing && !pasting) return;
      const at = /** @type {Element | null} */ (event.target instanceof Element ? event.target : null);
      if (at?.closest("input, textarea, select, [contenteditable]:not([contenteditable=false]), .ui-side, .ui-files-pane, dialog, [role=menu], :popover-open")) return;
      if (event.key === " " && at?.closest("button, summary, a[href], [role=button]")) return; // Space presses the focused control
      if (document.querySelector("dialog[open], :popover-open") || this.composer.input.disabled) return;
      this.composer.focus(); // the key press (or the paste) goes to the message box
    });
    document.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || event.defaultPrevented || document.querySelector("dialog[open], :popover-open")) return;
      if (this.menus.closeOpen()) event.preventDefault();
      else if (this.shell.classList.contains("ui-expanded")) this.#expand(false);
      else if (this.shell.classList.contains("rail-open")) this.shell.classList.remove("rail-open");
      else if (this.shell.classList.contains("side-open") && window.matchMedia(COVERS).matches) {
        this.session.side = false;
        this.#openSide(false);
        this.#rest(this.session);
      } else if (this.shell.classList.contains("files-open") && window.matchMedia(COVERS).matches) this.#openFiles(false);
      else if (this.session.controller || this.session.preparing) this.#stop();
    });
    addEventListener("hashchange", () => void this.#openSession(location.hash.slice(1) || null));
    void this.#openSession(location.hash.slice(1) || null);
  }

  /** @param {string | null} id @param {import("../core/protocol.js").Item[]} items @returns {Session} */
  #newSession(id, items) {
    const host = el("div", { class: "ui-host is-away", inert: true }, el("p", { class: "ui-hint" }, HINT));
    this.appArea.append(host);
    return { uid: newId(), id, controller: null, chips: [], draft: "", tools: null, queue: [], granting: new Set(), asks: new Map(),
      rulesAt: 0, toldAt: 0, grantedAt: 0, stops: 0, allowedAt: 0, joining: 0, drafted: 0,
      state: { session: /** @type {any} */ ({ id: id ?? "", title: "" }), items, length: 0, messages: messagesOf(items),
        unsaved: [], run: null, outcome: null },
      panel: { host, frame: null, shown: null, errors: [], blocked: new Map(), shows: 0 } };
  }

  /** The model the session shown uses. */
  get connection() {
    return this.#modelOf(this.session);
  }

  /** The model configuration for that model (configOf). */
  get config() {
    return configOf(this.connection);
  }

  /**
   * The model a session uses: its own (stored on the session), else the one chosen last in this tab, else the one
   * chosen last in this browser (a new session starts with it), with the session's effort.
   * @param {{id: string | null, choice?: {model: string, effort?: string}} | undefined} session
   */
  #modelOf(session) {
    const meta = session?.id ? this.store.sessions.get(session.id) : null;
    const choice = meta?.model ? { model: meta.model, effort: meta.effort } : session?.choice ?? this.lastChoice;
    const c = connections().find((one) => one.id === choice?.model) ?? activeConnection() ?? this.fallback;
    return choice?.model === c.id && choice.effort !== undefined ? { ...c, effortChoice: choice.effort } : c;
  }

  /** A model and its current effort, to store on a session. @param {import("../runtime/connection.js").Connection} c */
  #choiceOf(c) {
    return { model: c.id, effort: effortOf(c)?.value ?? "" };
  }

  /** The model of a session by its id ("" means the session shown, created or not). @param {string} id */
  #modelOfId(id) {
    return this.#modelOf(this.open.get(id) ?? (id ? { id } : this.session));
  }

  /**
   * Stores the model a session uses, and its effort, on that session; other sessions and tabs keep their own.
   * @param {Session} session @param {{model: string, effort?: string}} choice
   */
  #setModel(session, choice) {
    if (session.id) void this.store.setModel(session.id, choice);
    else session.choice = choice;
    this.lastChoice = { model: choice.model, effort: choice.effort ?? "" };
    session.tools = null; // view_image is offered only with vision
  }

  /** The tools of a session (its own files, its own app panel). @param {Session} session */
  #toolsOf(session) {
    session.tools ??= browserTools({ store: this.store, session: /** @type {string} */ (session.id), sandbox: this.sandbox,
      search: async (query, sessions) => (await this.index)?.search(query, { sessions, limit: 30 }) ?? { hits: [], byMeaning: false },
      askOthers: () => {
        session.asksOthers = true;
        if (session === this.session) this.#drawAsks();
      },
      askScripts: () => {
        session.asksScripts = true;
        if (session === this.session) this.#drawAsks();
      },
      vision: () => Boolean(this.#modelOf(session).vision), // the session's current model (it may change during a turn)
      resultChars: () => Math.floor(((this.#window(session) / 4) * CHARS_PER_TOKEN) / (session.ratio ?? 1)),
      turn: () => session.turnInfo ?? null,
      // what the agent shows is the file as it is now, not a version shown before (panel.version)
      panel: {
        run: (path, html, script, signal, options) => {
          session.panel.version = null;
          session.historyAt = null;
          this.#agentShows(session);
          return this.#runApp(session, path, html, script, signal, options);
        },
        show: (path, where) => {
          session.panel.version = null;
          session.historyAt = null;
          this.#agentShows(session);
          return this.#showFor(session, path, where);
        },
        page: (path, html) => {
          session.panel.version = null;
          session.historyAt = null;
          this.#agentShows(session);
          return this.#showPage(session, path, html);
        },
        open: () => session === this.session && this.shell.classList.contains("side-open"),
        render: (html, url, signal) => this.#render(session, html, url, signal),
        version: async (path, fileId, id) => {
          this.#agentShows(session);
          if (session === this.session) this.#openHistory(session, fileId, path, { open: !window.matchMedia(COVERS).matches, focus: false });
          else session.historyAt = { fileId, path }; // its version history opens when the user opens the session
          return this.#showVersion(session, fileId, id);
        },
        restored: (fileId) => {
          if (session.panel.version?.fileId !== fileId) return;
          session.panel.version = null;
          const live = this.store.list(session.id).find((file) => file.fileId === fileId);
          if (live) void this.#show(session, live.path);
        },
        drop: (path) => this.#release(session, path),
      } });
    return session.tools;
  }

  /** A session agent's rules (runtime/rules.js); a new session holds its own until it is created. @param {Session} session */
  #rules(session) {
    return session.id ? rulesOf(session.id) : session.rules ?? DEFAULT_RULES;
  }

  /**
   * Changes the rules of a session's agent. They are stored on the session and apply from its next step (turning all
   * sites off aborts its running requests to other sites at once). A change computed from the rules (a site added or
   * removed) is computed from the rules as stored in the database, in the same write, so a change made meanwhile in
   * another tab is preserved.
   * @param {Session} session
   * @param {Partial<import("../runtime/rules.js").Rules> | ((rules: import("../runtime/rules.js").Rules) => Partial<import("../runtime/rules.js").Rules>)} change
   */
  async #changeRules(session, change) {
    const of = (/** @type {import("../runtime/rules.js").Rules} */ rules) => (typeof change === "function" ? change(rules) : change);
    if (!session.id) { // not created yet: the session holds its own rules until it is
      const before = this.#rules(session);
      session.rules = { ...before, ...of(before) };
      this.#rulesChanged(session, before);
      return;
    }
    const id = session.id;
    await this.#rulesTurn(id, async () => {
      const before = this.#rules(session);
      const kept = await this.store.setRules(id, (saved) => of(this.#keptRules(id, saved)));
      if (!kept) return; // deleted in another tab meanwhile
      setRules(id, this.#keptRules(id, kept));
      this.rulesChannel?.postMessage({ id }); // another tab that has the session open rereads them
      this.#rulesChanged(session, before);
    });
  }

  /**
   * Runs one change or read of a session's rules at a time in this tab, so that rules read before a change was stored
   * cannot overwrite it afterwards. @param {string} id @param {() => Promise<void>} work
   */
  #rulesTurn(id, work) {
    const turn = (this.rulesTurns.get(id) ?? Promise.resolve()).then(work, work);
    this.rulesTurns.set(id, turn.catch(() => {}));
    return turn;
  }

  /**
   * A session's rules as stored in its record. When the record stores no sites (a session from before sites were
   * stored), its sites are those this tab holds (the sites its messages name).
   * @param {string} id @param {import("../runtime/store.js").SessionMeta} meta
   * @returns {import("../runtime/rules.js").Rules}
   */
  #keptRules(id, meta) {
    return { allSites: meta.allSites === true, scripts: meta.scripts === true, others: meta.others === true,
      sites: meta.sites ?? rulesOf(id).sites, ignored: meta.ignored ?? [] };
  }

  /**
   * Handles a change of a session's rules in another tab of this page. This tab rereads the rules of a session it has
   * open (a session opened later reads them when it opens, #openSession), so the agent in this tab follows them from its
   * next step, and its web access follows them at once.
   * @param {{id?: unknown}} message
   */
  async #rulesElsewhere({ id }) {
    const session = typeof id === "string" ? this.open.get(id) : undefined;
    if (session) await this.#readRules(session);
  }

  /**
   * Rereads a session's rules from the database, in turn with this tab's own changes of them (#rulesTurn), so that a
   * change another tab made while this tab did not have the session open, or was opening it, is not missed.
   * @param {Session} session
   */
  #readRules(session) {
    const id = session.id;
    if (!id) return Promise.resolve();
    return this.#rulesTurn(id, async () => {
      const kept = await this.store.keptSession(id);
      if (!kept) return;
      const before = this.#rules(session);
      await this.store.refresh(id);
      setRules(id, this.#keptRules(id, kept));
      if (JSON.stringify(this.#rules(session)) !== JSON.stringify(before)) this.#rulesChanged(session, before);
    });
  }

  /** Applies a change of a session's rules to the session and the view. @param {Session} session @param {import("../runtime/rules.js").Rules} before */
  #rulesChanged(session, before) {
    session.rulesAt++;
    session.tools = null; // the offered tools depend on the rules
    if (before.scripts && !this.#rules(session).scripts) session.panel.blocked = new Map(); // no app loads anything now
    if (this.sitesShown?.session === session) this.sitesShown.draw();
    if (session === this.session) {
      this.#drawPermissions();
      this.#drawContext();
      this.#drawAppBar(); // Run or Show
      this.#drawAsks(); // an allowed site, or allowed other sessions or scripts, is no longer asked about
      if (this.permissionsPanel.matches(":popover-open")) this.#fillPermissions();
    }
    // Page scripts turned off: a shown app stops (it is shown again as a page; its source text, when shown, stays).
    // Turned on: the shown page stays as it is, and runs when the user or the agent runs it (Run, open_page).
    // A test the agent is running stops at once.
    const shown = session.panel.shown;
    const off = before.scripts && !this.#rules(session).scripts;
    if (off) session.panel.stopTest?.();
    if (off && shown && /\.(html?|svg)$/i.test(shown) && !session.panel.testing && !session.panel.code) {
      void this.#show(session, shown);
    }
  }

  #drawPermissions() {
    const rules = this.#rules(this.session);
    for (const [key, node] of Object.entries(this.permissionIcons)) node.classList.toggle("is-on", rules[/** @type {"scripts" | "allSites" | "others"} */ (key)]);
    const said = `Permissions — Page scripts: ${rules.scripts ? "On" : "Off"}, Web access: ${rules.allSites ? "Always" : "Ask first"}, Read other sessions: ${rules.others ? "Always" : "Ask first"}`;
    if (this.permissionsButton.title !== said) {
      this.permissionsButton.title = said;
      this.permissionsButton.setAttribute("aria-label", said);
    }
    this.sitesButton.hidden = rules.allSites;
    const reach = this.#sitesOf(this.session).length;
    /** @type {HTMLElement} */ (this.sitesButton.querySelector(".files-count")).textContent = reach ? String(reach) : "";
  }

  /**
   * Fills the permissions panel in two groups, the agent's (Web access, Read other sessions) and the interactive pages'
   * (Page scripts): each permission with its icon and its two choices side by side, the current one marked (blue when
   * on), and a line under it; Web also with the session's sites while it is set to Ask first.
   */
  #fillPermissions() {
    const session = this.session;
    const rules = this.#rules(session);
    const row = (/** @type {string} */ name, /** @type {"allSites" | "scripts" | "others"} */ key, /** @type {string[]} */ [no, yes],
      /** @type {"play" | "globe" | "book"} */ shape, /** @type {string} */ note, /** @type {HTMLElement | null} */ more = null) => {
      const mark = icon(shape);
      mark.classList.toggle("is-on", rules[key]);
      const id = `ui-permission-note-${key}`;
      return el("div", { class: "ui-permission", role: "group", "aria-label": name, "aria-describedby": id },
        el("span", { class: "ui-permission-name" }, mark, name), more,
        el("div", { class: "ui-segments" }, ...[[false, no], [true, yes]].map(([value, label]) => {
          const pick = el("button", { type: "button", "aria-pressed": String(rules[key] === value), "data-permission": `${key}:${value}`,
            class: value && rules[key] ? "is-on" : undefined }, String(label));
          pick.addEventListener("click", () => {
            if (this.#rules(session)[key] !== value) void this.#changeRules(session, { [key]: value });
          });
          return pick;
        })), el("p", { class: "ui-permission-note", id }, note));
    };
    const group = (/** @type {string} */ name, /** @type {HTMLElement[]} */ rows) =>
      el("section", { class: "ui-permission-group", "aria-label": name }, el("h3", { class: "ui-permission-group-name" }, name), ...rows);
    // when the panel is redrawn after a choice here, the focus stays on the chosen button (keyboard use)
    const focusOn = /** @type {HTMLElement | null} */ (document.activeElement)?.closest?.(".ui-permissions-panel")
      ? /** @type {HTMLElement} */ (document.activeElement).dataset.permission ?? null : null;
    const count = this.#sitesOf(session).length;
    const many = count === 1 ? "1 site" : `${count} sites`;
    const sites = rules.allSites ? null : el("button", { type: "button", class: "ui-permission-sites", title: "Allowed sites",
      "aria-label": `Allowed sites: ${many}` }, many);
    sites?.addEventListener("click", () => {
      this.permissionsPanel.hidePopover();
      this.#sitesDialog(session);
    });
    this.permissionsPanel.replaceChildren(
      group(text.permissionsAgent, [
        row("Web access", "allSites", ["Ask first", "Always"], "globe", text.webAccessNote, sites),
        row("Read other sessions", "others", ["Ask first", "Always"], "book", text.othersNote)]),
      group(text.permissionsPages, [row("Page scripts", "scripts", ["Off", "On"], "play", text.scriptsNote)]));
    if (focusOn) /** @type {HTMLElement | null} */ (this.permissionsPanel.querySelector(`[data-permission="${CSS.escape(focusOn)}"]`))?.focus();
  }

  /** The sites a session may reach without all sites allowed: its own, and those a credential names. @param {Session} session */
  #sitesOf(session) {
    return [...new Set([...this.#rules(session).sites, ...credentialSites()])];
  }

  /**
   * Grants a request of a session's agent (an ask's Allow, or Allow these N). `change` makes the rule; `allowed` returns
   * whether the rules now allow it. One Allow at a time per ask (its row cannot be pressed again meanwhile); the agent is
   * told once the last running Allow has finished (#granted).
   * @param {Session} session @param {string[]} keys the asks @param {() => Promise<void>} change @param {() => boolean} allowed
   * @param {string} said
   */
  async #allow(session, keys, change, allowed, said) {
    if (keys.some((key) => session.granting.has(key))) return;
    for (const key of keys) session.granting.add(key);
    const stops = session.stops; // a Stop after this click cancels the restart this Allow would start
    if (session === this.session) this.#drawAsks();
    let made = false;
    try {
      await change();
      made = allowed();
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), { error: true });
    } finally {
      for (const key of keys) session.granting.delete(key);
      if (session === this.session) this.#drawAsks();
    }
    if (made) {
      session.grantedAt = Math.max(session.grantedAt, session.rulesAt);
      session.allowedAt = Math.max(session.allowedAt, stops); // only a saved Allow counts
      if (session === this.session) toast(said);
    }
    if (!session.granting.size) this.#granted(session);
  }

  /**
   * Tells the agent at once what the user allowed. As soon as the session is free, a turn starts that tells it. A
   * running model request that was prepared before the Allow stops (#interrupt), and the turn restarts from the saved
   * items. Running tools finish, and the agent is told before its next request (#note), or a turn starts that tells it
   * if no request follows.
   * @param {Session} session
   */
  #granted(session) {
    if (!session.id || session.grantedAt <= session.toldAt) return; // told already
    if (session.allowedAt !== session.stops) return; // Stop was pressed after the last Allow: no restart; the next turn tells the agent
    if (session.turn) { // (a first turn's items are saved only when it ends)
      session.goOn = true;
      this.#interrupt(session);
    } else if (session.state.items.length) {
      session.resume = true;
      this.#handoff(session, "free");
    }
  }

  /**
   * A dialog to view, add and remove the sites a session may reach when all sites are not allowed: those of the session
   * (written in its messages, or added here), and those a credential names (allowed in every session; changed under
   * Settings › Credentials).
   * @param {Session} session
   */
  #sitesDialog(session) {
    const body = el("div", { class: "dialog-form ui-sites-dialog" });
    const dialog = /** @type {HTMLDialogElement} */ (el("dialog", { class: "dialog ui-wide-dialog", "aria-labelledby": "ui-sites-title" }, body));
    const back = /** @type {HTMLElement | null} */ (document.activeElement);
    dialog.addEventListener("click", (event) => {
      if (event.target === dialog) dialog.close();
    });
    dialog.addEventListener("close", () => {
      dialog.remove();
      if (back?.isConnected) back.focus();
    });
    const draw = () => {
      // the typed text and the focus are preserved when the list is redrawn (after a change in another tab)
      const was = /** @type {HTMLInputElement | null} */ (body.querySelector(".ui-site-input"));
      const focusOf = (/** @type {Element} */ node) => `${node.localName}|${node.getAttribute("data-key") ?? node.getAttribute("aria-label") ?? node.textContent}`;
      const focused = document.activeElement && body.contains(document.activeElement) ? document.activeElement : null;
      const typing = was && focused === was ? { start: was.selectionStart, end: was.selectionEnd } : null;
      const focus = focused && focused !== was ? focusOf(focused) : null;
      const rules = this.#rules(session);
      const named = credentialSites().filter((site) => !rules.sites.includes(site));
      const input = /** @type {HTMLInputElement} */ (el("input", { type: "text", class: "ui-site-input", placeholder: "example.org",
        spellcheck: "false", "aria-label": "Site" }));
      input.value = was?.value ?? "";
      const error = el("p", { class: "form-error", role: "alert" });
      error.hidden = true;
      const form = el("form", { class: "ui-site-add" }, input, el("button", { type: "submit", class: "button button-small" }, "Add"));
      form.addEventListener("submit", async (event) => {
        event.preventDefault();
        const site = siteOf(input.value.replace(/^\s*[a-z]+:\/\//i, "").replace(/[/?#:].*$/, ""));
        if (!isSite(site)) {
          error.textContent = `Not a site: ${input.value}`;
          error.hidden = false;
          return;
        }
        input.value = "";
        const now = this.#rules(session);
        if (!now.sites.includes(site) || !mayAdd(now, site)) await this.#changeRules(session, (rules) => allowSite(rules, site));
        draw();
        /** @type {HTMLInputElement | null} */ (body.querySelector(".ui-site-input"))?.focus();
      });
      const own = rules.sites.map((site) => {
        const remove = el("button", { type: "button", class: "rail-toggle", "aria-label": `Remove ${site}`, title: `Remove ${site}` }, icon("close"));
        remove.addEventListener("click", async () => {
          await this.#changeRules(session, (now) => ({ sites: now.sites.filter((one) => one !== site) }));
          draw();
        });
        return el("li", { class: "ui-site" }, el("span", {}, site), remove);
      });
      const ignored = rules.ignored.map((site) => {
        const allow = el("button", { type: "button", class: "button button-small", "data-key": `allow:${site}` }, "Allow");
        allow.addEventListener("click", async () => {
          await this.#changeRules(session, (now) => allowSite(now, site));
          draw();
        });
        const again = el("button", { type: "button", class: "button button-small button-quiet", "data-key": `again:${site}` }, "Ask again");
        again.addEventListener("click", async () => {
          await this.#changeRules(session, (now) => askAgain(now, site));
          draw();
        });
        return el("li", { class: "ui-site is-ignored" }, el("span", {}, site), allow, again);
      });
      const manage = el("button", { type: "button", class: "link-button ui-note" }, "Change them under Settings › Credentials");
      manage.addEventListener("click", () => {
        dialog.close();
        credentialsDialog();
      });
      const done = el("button", { type: "button", class: "button button-primary" }, "Done");
      done.addEventListener("click", () => dialog.close());
      body.replaceChildren(...[el("h2", { id: "ui-sites-title" }, "Allowed sites"),
        form, error,
        el("div", { class: "ui-site-section" }, el("p", { class: "ui-presets-label" }, "This session"),
          own.length ? el("ul", { class: "ui-site-list" }, ...own) : el("p", { class: "ui-note" }, "None yet.")),
        ignored.length ? el("div", { class: "ui-site-section" }, el("p", { class: "ui-presets-label" }, "Ignored in this session"),
          el("ul", { class: "ui-site-list" }, ...ignored)) : null,
        named.length ? el("div", { class: "ui-site-section" }, el("p", { class: "ui-presets-label" }, "From credentials"),
          el("ul", { class: "ui-site-list" }, ...named.map((site) => el("li", { class: "ui-site is-credential" }, el("span", {}, site)))),
          manage) : null,
        el("div", { class: "form-actions" }, done)].filter((part) => part !== null));
      if (typing) {
        input.focus();
        input.setSelectionRange(typing.start, typing.end);
      } else if (focus) {
        // the same control, or the input field if the site was removed meanwhile
        /** @type {HTMLElement} */ ([...body.querySelectorAll("button, a")].find((node) => focusOf(node) === focus) ?? input).focus();
      }
    };
    draw();
    this.sitesShown = { session, draw }; // redrawn when the session's rules change (also in another tab)
    dialog.addEventListener("close", () => {
      if (this.sitesShown?.draw === draw) this.sitesShown = null;
    });
    document.body.append(dialog);
    dialog.showModal();
    /** @type {HTMLInputElement | null} */ (body.querySelector(".ui-site-input"))?.focus();
  }

  /** The report stylesheet for pages, and its hash (core/report.js). @returns {Promise<{css: string, hash: string}>} */
  #reportStyle() {
    this.pageStyle ??= fetch(new URL("../../css/report.css", import.meta.url)).then(async (response) => {
      if (!response.ok) throw new Error("The page stylesheet could not be loaded.");
      const css = (await response.text()).replace(/\r\n?/g, "\n"); // normalized as the HTML parser does, so its hash matches
      return { css, hash: `sha256-${btoa(String.fromCharCode(...sha256(new TextEncoder().encode(css))))}` };
    });
    this.pageStyle.catch(() => { this.pageStyle = null; });
    return this.pageStyle;
  }

  /**
   * Shows an HTML file as a page in a session without apps: cleaned (core/report.js) and shown with no scripts and no
   * loads. superseded: something else was shown or requested before the page was ready; the page is not shown.
   * @param {Session} session @param {string} path @param {string} html
   * @returns {Promise<{title: string, tables: number, charts: number, emptyCharts: number, emptyTables: number, left: string,
   *   empty: boolean} | {superseded: true}>}
   */
  async #showPage(session, path, html) {
    const shows = ++session.panel.shows;
    const cleaned = cleanReport(html, await this.#reportStyle());
    if (session.panel.shows !== shows) return { superseded: true };
    const result = { title: cleaned.title, tables: cleaned.tables, charts: cleaned.charts, emptyCharts: cleaned.emptyCharts,
      emptyTables: cleaned.emptyTables, left: removedText(cleaned.removed), empty: cleaned.empty };
    const frame = /** @type {HTMLIFrameElement} */ (el("iframe", { class: "viewer-frame ui-frame ui-page", title: path }));
    frame.setAttribute("sandbox", ""); // no scripts, no origin, no forms, no navigation of anything else
    frame.srcdoc = cleaned.document;
    this.#setShown(session, path, frame);
    session.panel.host.replaceChildren(frame);
    if (session === this.session) this.#drawAppBar();
    return result;
  }

  #drawRail() {
    const working = new Set([...this.open.values()].filter((session) => session.controller).map((session) => /** @type {string} */ (session.id)));
    const listed = this.store.listSessions().filter((session) => session.started !== false || session.id === this.session.id);
    this.rail.update(/** @type {any} */ (listed), this.session.id, working);
    const meta = this.session.id ? this.store.sessions.get(this.session.id) : null;
    this.title.textContent = meta?.title ?? "";
    document.title = meta ? `${meta.title} · ${text.appName}` : text.appName;
  }

  /**
   * Shows a session (or a new one, which is created with its first message or file). The session left keeps working.
   * If another session is requested meanwhile, or `latest` turns false (a newer place was requested, #go), this call
   * returns before showing the session.
   * @param {string | null} id @param {() => boolean} [latest]
   */
  async #openSession(id, latest = () => true) {
    const asked = (this.asked = (this.asked ?? 0) + 1);
    const stale = () => asked !== this.asked || !latest();
    if (id && id === this.session.id) return;
    if (id && this.store.sessions.has(id)) {
      await this.store.refresh(id); // reload from the store: another tab may have changed its model
      if (stale()) return;
    }
    /** @type {Session} */
    let session;
    if (id && this.open.has(id)) {
      session = /** @type {Session} */ (this.open.get(id));
    } else if (id && this.store.sessions.has(id)) {
      const { items, outcome } = await this.store.load(id);
      if (stale()) return; // another session or place was requested meanwhile
      const meta = this.store.sessions.get(id);
      setRules(id, { allSites: meta?.allSites === true, scripts: meta?.scripts === true, others: meta?.others === true,
        sites: meta?.sites ?? [...new Set(items.flatMap((item) => (item.type === "user" ? sitesIn(item.text) : [])))],
        ignored: meta?.ignored ?? [] });
      session = this.open.get(id) ?? this.#newSession(id, items);
      if (outcome && !session.state.outcome) session.state.outcome = outcome;
      if (!session.draft) session.draft = savedDraft(id); // the draft from when the page closed
      this.open.set(id, session);
      // a session stored before sessions had their own model is given the model it is shown with, from now on
      if (meta && !meta.model) void this.store.setModel(id, this.#choiceOf(this.#modelOf(session)));
    } else {
      if (id) history.replaceState(null, "", location.pathname);
      if (!this.session.id) { // already a new session
        this.#redraw();
        if (!window.matchMedia(NARROW).matches) this.composer.focus();
        return;
      }
      session = this.blank ?? this.#newSession(null, []); // a new session left before its first message keeps its draft
      this.blank = null;
    }
    if (session.id) {
      // reread its rules from the store, so a change another tab made while this tab did not receive it (the session
      // was not open here, or its transcript was being loaded) applies before the session is shown
      await this.#readRules(session);
      if (stale()) return;
    }
    const left = this.session;
    this.#expand(false);
    left.scroll = this.scroller.scrollTop;
    if (!left.id) this.blank = left;
    this.#rest(left); // a document or image in the session left is released; it is shown again at the same place on return
    left.panel.host.classList.add("is-away");
    left.panel.host.inert = true;
    // An app in the session left stops (no sound, no key handling) unless the agent is testing it; it runs again on return.
    if (left.panel.frame && !left.panel.testing) {
      const frame = left.panel.frame;
      left.panel.frame = null;
      frame.dispatchEvent(new Event("ui-replaced")); // its run ends (#runApp)
      frame.remove();
      left.panel.resting = true;
    }
    if (this.session !== session) { // toasts whose action applies to the previous session are removed
      for (const node of this.sessionToasts) node.remove();
      this.sessionToasts.clear();
    }
    this.session = session;
    session.panel.host.classList.remove("is-away");
    session.panel.host.inert = false;
    this.store.show(session.id);
    this.transcript.forget();
    this.asksPress.unpress(); // a press in the previous session must not defer drawing the new session's asks
    this.asksHeld = false;
    // nor an open menu, the delete dialog or a press on the file list drawing the new session's files
    this.menus.open?.close();
    this.filesDialog?.close();
    this.filesDialog = null;
    this.filesPress.unpress();
    this.history = null; // the version history of a file of the session left
    this.composer.reset();
    this.composer.setText(session.draft);
    this.composer.setChips(session.chips);
    this.#versionGone(session); // a version shown that was deleted while the session was not shown
    this.#redraw();
    const historyAt = session.historyAt; // the version history the agent opened while the session was not shown
    session.historyAt = null;
    if (historyAt && session.panel.version?.fileId === historyAt.fileId) {
      this.#openHistory(session, historyAt.fileId, historyAt.path, { open: !window.matchMedia(COVERS).matches, focus: false });
    }
    if (session.scroll === undefined) this.transcript.stickToBottom();
    else {
      this.scroller.scrollTop = session.scroll;
      this.transcript.stick = this.scroller.scrollHeight - session.scroll - this.scroller.clientHeight < 48;
    }
    this.transcript.jump.hidden = this.transcript.stick || !session.state.messages.length;
    if (!window.matchMedia(NARROW).matches) this.composer.focus();
    const place = session.panel.place; // what the agent showed while the user was in another session (#showFor)
    session.panel.place = undefined;
    if (place) void this.#place(session, place.path, place, { latest: () => this.session === session, open: false });
    else if (session.panel.resting && session.panel.shown) {
      session.panel.resting = false;
      void this.#show(session, session.panel.shown);
    } else if (!session.panel.shown) { // the newest app the agent made runs at once (not a page it fetched)
      const app = this.store.list().find((file) => /\.html?$/i.test(file.path) && !file.path.startsWith("tmp/"));
      if (app) void this.#show(session, app.path);
    }
    this.#openSide(session.side ?? (!sideClosed() && Boolean(session.panel.shown) && !window.matchMedia(COVERS).matches));
    if (window.matchMedia(COVERS).matches) this.#openFiles(false); // the file list opens only with the Files button
  }

  /**
   * Shows a place the user requested (a link in a message, a search hit): a message of a session, or a place in one of
   * its files in the panel (#place). The session is shown first. A place requested after this one takes precedence (this
   * call returns before showing anything more). A file that no longer exists is reported in a toast.
   * @param {{session: string, source: string} & Place} where   source: "message:<id>" or "file:<path>"
   */
  async #go({ session: id, source, ...where }) {
    const go = ++this.goes;
    const latest = () => go === this.goes;
    if (id !== this.session.id) {
      await this.#openSession(id, latest);
      if (this.session.id !== id || !latest()) return; // deleted, or another session or place was requested meanwhile
    }
    if (location.hash.slice(1) !== id) history.pushState(null, "", `#${id}`); // no hashchange: the session is already open here
    if (source.startsWith("message:")) {
      this.#uncover();
      this.transcript.reveal(source.slice(8), where.q ?? "", { each: where.each });
      return;
    }
    const path = source.slice(5);
    if (!this.store.get(path, id)) {
      toast(text.citeMissing(path));
      return;
    }
    await this.#place(this.session, path, where, { latest });
  }

  /** Uncovers the session's messages: ends Maximize, and on a narrow screen closes the preview or file list over them. */
  #uncover() {
    if (this.shell.classList.contains("ui-expanded")) this.#expand(false);
    if (!window.matchMedia(COVERS).matches) return;
    if (this.shell.classList.contains("side-open")) {
      this.session.side = false;
      this.#openSide(false);
      this.#rest(this.session);
    }
    if (this.shell.classList.contains("files-open")) this.#openFiles(false);
  }

  /**
   * Called when the agent shows a file or page (show_file, open_page) in the session shown. On a wide screen the preview
   * opens, also after the user closed it, and also for the file already shown at another place. On a narrow screen it
   * opens only when the user opens it (it would cover the session).
   * @param {Session} session
   */
  #agentShows(session) {
    if (session !== this.session || window.matchMedia(COVERS).matches) return;
    session.side = true;
    this.#openSide(true);
  }

  /**
   * The agent shows a file of its session in the panel at a place (show_file). In the session shown, this is #place;
   * #agentShows opens the preview (on a wide screen), and a closed preview shows the place once it is opened (the place
   * is held in view, pin). In another session, the file and the place are stored (panel.place) and shown when the user
   * opens that session.
   * @param {Session} session @param {string} path @param {Place} where
   * @returns {Promise<{page?: number, found: boolean} | null>} what was shown; null: not shown now (another session is
   *   shown, or something else was shown meanwhile)
   */
  async #showFor(session, path, where) {
    if (session === this.session) return this.#place(session, path, where, { open: false });
    session.panel.place = { ...where, path };
    return null;
  }

  /**
   * Shows a file of the session shown in the panel at a place, flashed and held in view: a document's page, section or
   * passage (DocView.reveal), or a text file's lines and passage, marked.
   * @param {Session} session @param {string} path @param {Place} where
   * @param {{latest?: () => boolean, open?: boolean}} [options] latest: whether this is still the place requested last;
   *   open: open the preview (the user requested the place)
   * @returns {Promise<{page?: number, found: boolean} | null>} the page shown (for a document), and whether everything
   *   requested was found; null: not shown (something else is shown or requested now)
   */
  async #place(session, path, { page, sheet, line, endLine, q = "", each = false }, { latest = () => true, open = true } = {}) {
    session.panel.place = undefined; // replaces a place the agent showed while the user was in another session
    session.panel.shows++; // a page still being prepared (#showPage) is not shown over this file
    if (open) {
      session.side = true;
      this.#openSide(true);
    }
    const { panel } = session;
    const version = Boolean(panel.version); // a version shown is replaced by the file as it is now
    panel.version = null;
    if (version || panel.shown !== path || panel.code || panel.resting || (DOCUMENT.test(path) && !panel.doc)) await this.#show(session, path);
    if (this.session !== session || panel.shown !== path || !latest()) return null;
    if (panel.doc) return panel.doc.reveal({ page, sheet, q, each });
    const shown = panel.host.querySelector(".viewer-markdown, pre.viewer-text, .ui-image");
    if (!shown) return null;
    clearMarks(shown);
    /** @type {HTMLElement[]} the requested lines */
    let lines = [];
    if (line && shown.matches("pre")) {
      const all = (shown.textContent ?? "").split("\n");
      if (line <= all.length) {
        const from = all.slice(0, line - 1).reduce((sum, one) => sum + one.length + 1, 0);
        const to = all.slice(0, Math.min(endLine ?? line, all.length)).reduce((sum, one) => sum + one.length + 1, 0) - 1;
        lines = markRange(shown, from, Math.max(from + 1, to));
      }
    }
    const found = q.trim() && !shown.matches(".ui-image") ? markText(shown, q, { each }) : []; // the passage too, where it occurs
    const marks = [...lines, ...found];
    if (!marks.length) flash(shown);
    else {
      pin(marks[0], "center", /** @type {HTMLElement} */ (scrollerOf(marks[0])), { smooth: true });
      if (shown.matches("pre")) for (const mark of marks) flashText(mark); // a single block of text: its marks flash
      else flash(marks[0].closest("p, li, pre, blockquote, table, h1, h2, h3, h4, h5, h6") ?? marks[0]);
    }
    return { found: !page && !sheet && (!line || lines.length > 0) && (!q.trim() || found.length > 0) }; // a file without pages matches no page or sheet
  }

  /**
   * Called when the preview is closed or the session is left. The document shown releases its file (its processing
   * stops and its image URLs are released), and the image shown releases its URL; each is shown again at the same place
   * when the preview shows it again.
   * @param {Session} session
   */
  #rest(session) {
    const { panel } = session;
    if (panel.doc) {
      panel.docAt = panel.doc.page();
      panel.doc.close();
      panel.doc = null;
      panel.resting = true;
    }
    if (panel.image) {
      URL.revokeObjectURL(panel.image);
      panel.image = undefined;
      panel.resting = true;
    }
  }

  /**
   * Shows or hides the preview beside the transcript (over it on a narrow screen, in place of the file list). A closed
   * preview is not maximized, so the session and the session list are visible again. Focus in the closed preview moves
   * to the Files button, or to the file list where the file list covers the session (a narrow screen).
   * @param {boolean} open
   */
  #openSide(open) {
    const focused = !open && this.side.contains(document.activeElement);
    if (!open) this.#setExpanded(false);
    this.side.inert = !open;
    this.shell.classList.toggle("side-open", open);
    if (open && window.matchMedia(COVERS).matches) this.#openFiles(false);
    this.#drawBlocked(); // whether the asks are visible has changed
    this.#drawCovered();
    if (focused) (this.sessionView.inert ? this.filesPane : this.sideToggle).focus();
  }

  /**
   * The user opens a file of the session shown: the preview opens with it.
   * @param {string} path
   */
  #openFile(path) {
    const session = this.session;
    session.panel.version = null; // the file as it is now, not a version of it
    session.side = true;
    this.#openSide(true);
    session.panel.shows++; // a page still being prepared (#showPage) is not shown over the file opened now
    void this.#show(session, path);
  }

  /** Shows or hides the session's file list beside the transcript (over it on a narrow screen). @param {boolean} open */
  #openFiles(open) {
    this.filesPane.inert = !open;
    this.shell.classList.toggle("files-open", open);
    this.sideToggle.setAttribute("aria-expanded", String(open));
    if (open && window.matchMedia(COVERS).matches) this.#openSide(false);
    this.#drawCovered();
  }

  /**
   * Makes whatever the preview or the file list covers inert, so the keyboard cannot reach what is not visible. The
   * preview, when expanded or open below 960px, covers the session list, the session and the file list; the file list,
   * open below 960px, covers the session list and the session. Focus in a covered part moves to the part that covers it.
   */
  #drawCovered() {
    const covers = window.matchMedia(COVERS).matches;
    const side = this.shell.classList.contains("side-open") && (covers || this.shell.classList.contains("ui-expanded"));
    const files = !side && covers && this.shell.classList.contains("files-open");
    const over = side ? this.side : files ? this.filesPane : null;
    const lost = over && [this.railPane, this.sessionView, this.filesPane].some((part) => part !== over && part.contains(document.activeElement));
    this.railPane.inert = Boolean(over);
    this.sessionView.inert = Boolean(over);
    this.filesPane.inert = !this.shell.classList.contains("files-open") || side;
    if (lost) over.focus({ preventScroll: true });
  }

  /** The panel's width follows the grip, and is remembered. @param {HTMLElement} grip */
  #resizable(grip) {
    grip.addEventListener("pointerdown", (event) => {
      event.preventDefault();
      grip.setPointerCapture(event.pointerId);
      this.shell.classList.add("is-resizing"); // the app's frame must not take the pointer events meanwhile
      const move = (/** @type {PointerEvent} */ e) => {
        const room = (this.side.parentElement?.clientWidth ?? window.innerWidth) - 360; // the session keeps at least 360 px
        const width = Math.max(320, Math.min(window.innerWidth - e.clientX, room));
        this.shell.style.setProperty("--side-width", `${Math.round(width)}px`);
      };
      const up = () => {
        grip.removeEventListener("pointermove", move);
        this.shell.classList.remove("is-resizing");
        try {
          localStorage.setItem("side-width", this.shell.style.getPropertyValue("--side-width"));
        } catch { /* not remembered */ }
      };
      grip.addEventListener("pointermove", move);
      grip.addEventListener("lostpointercapture", up, { once: true }); // pointer up, cancel, or leaving the window
    });
  }

  #redraw() {
    this.#drawModel();
    this.#drawPermissions();
    this.#drawRail();
    this.#drawFiles();
    this.#drawAppBar();
    this.#draw();
  }

  /**
   * Returns the session, creating it now if it is new (its first message or file creates it).
   * @param {string} title @param {Session} [session] the session shown, unless another is named
   */
  async #started(title, session = this.session) {
    if (session.id) return session;
    const rules = { ...this.#rules(session) };
    const meta = await this.store.newSession(title, { ...rules, ...this.#choiceOf(this.#modelOf(session)) }); // its model from now on
    setRules(meta.id, rules); // its agent's rules, from now on under its id
    session.id = meta.id;
    session.state.session.id = meta.id;
    this.open.set(meta.id, session);
    if (this.session === session) history.replaceState(null, "", `#${meta.id}`); // no hashchange: the session is already shown
    this.#drawRail();
    return session;
  }

  /**
   * After a turn, a line describing what changed in each text file outside tmp/ that the turn changed and that existed
   * before it, written by the model in the background one file after the other (as the title, #writeTitle). It
   * replaces the provisional change line (the start of the user's message) of what the turn wrote, also when that is
   * a version or in /trash by then (Store.setChange); on a failure that line stays.
   * @param {string} id @param {import("../runtime/tools.js").Turn} turn
   */
  async #describeChanges(id, turn) {
    for (const [path, { fileId, before }] of turn.touched) {
      if (!fileId) continue;
      // the content the turn wrote, also when the file was changed again or deleted since (a version, or in /trash)
      const bytes = this.store.sessions.has(id) ? await this.store.turnContent(id, fileId, turn.id).catch(() => null) : null;
      const after = bytes ? new TextDecoder().decode(bytes) : before;
      if (after === before) continue;
      try {
        const c = this.#modelOfId(id);
        const config = configOf(c);
        const result = await runModelStep({ connection: c, callPrefix: "change",
          request: { ...buildRequest({ model: config.model || MODEL_ID, system: CHANGE_PROMPT, tools: [], maxTokens: 1024,
            items: [{ id: "change", type: "user", text: changeExcerpt(path, before, after) }] }), ...(config.side_extra ?? {}) } });
        const line = (result.text.split("\n").map((one) => one.trim()).find(Boolean) ?? "")
          .replace(/^["'“”«»\s]+|["'“”«»\s.]+$/g, "").slice(0, 120);
        if (line && this.store.sessions.has(id)) await this.store.setChange(id, fileId, turn.id, line);
      } catch { /* the provisional line stays */ }
    }
  }

  /**
   * A better title than the first words, written by the model in the background.
   * @param {string} id @param {string} message what the session is about (the first message, or more)
   */
  async #writeTitle(id, message) {
    const first = this.store.sessions.get(id)?.title;
    try {
      const c = this.#modelOfId(id);
      const config = configOf(c);
      const result = await runModelStep({ connection: c, callPrefix: "title",
        request: { ...buildRequest({ model: config.model || MODEL_ID, system: TITLE_PROMPT, tools: [], maxTokens: 1024,
          items: [{ id: "title", type: "user", text: message.slice(0, 6000) }] }), ...(config.side_extra ?? {}) } });
      const line = result.text.split("\n").map((one) => one.trim()).find(Boolean) ?? "";
      const title = line.replace(/[*_`#>]+/g, "").replace(/^(title|titel)\s*:\s*/i, "")
        .replace(/^["'“”«»\s]+|["'“”«»\s.]+$/g, "").slice(0, 80);
      const now = this.store.sessions.get(id);
      if (title && now && now.titled !== "user" && (now.title === first || now.titled === "model")) await this.store.rename(id, title, "model");
    } catch { /* the first words stay the title */ }
  }

  /**
   * Draws the session shown. Streamed text ("live") updates only the transcript; the rest is updated in place (a
   * control that remains is never removed, so a click on it is not lost).
   * @param {"all" | "live"} [change]
   */
  #draw(change = "all") {
    const { state, controller } = this.session;
    this.transcript.update(state, change);
    if (change === "live") return;
    this.empty.hidden = state.messages.length > 0;
    const stoppable = controller ?? this.session.preparing?.controller; // Stop also ends the preparation of images
    this.composer.update({ running: Boolean(stoppable), stopping: Boolean(stoppable?.signal.aborted), disabled: false });
    this.errorButton.disabled = Boolean(controller); // the agent is running; errors can be sent when it is done
    this.#drawQueue();
    this.#drawAsks();
    this.#drawContext();
    this.#drawNotices();
    // at the end of the transcript: the work in progress before the agent resumes
    this.transcript.setLoading([this.session.preparing ? "Preparing images…" : "", this.session.compacting ? "Compacting…" : ""].filter(Boolean));
  }

  /** Under the transcript: the message being edited, and how the last turn ended. */
  #drawNotices() {
    const session = this.session;
    const { state } = session;
    /** @type {Map<string, () => HTMLElement>} */
    const rows = new Map();
    if (session.editing) {
      rows.set(`${session.uid}/editing`, () => {
        const cancel = el("button", { type: "button", class: "button button-small button-quiet" }, "Cancel");
        cancel.addEventListener("click", () => {
          if (!session.editing) return;
          session.editing = undefined;
          session.drafted++;
          session.draft = "";
          session.chips = [];
          keepDraft(session.id, "");
          if (this.session !== session) return;
          this.composer.setText("");
          this.composer.setChips([]);
          this.#draw();
        });
        return el("div", { class: "notice-inline", role: "status" },
          el("span", {}, "Editing. Send replaces this message and everything after it."), cancel);
      });
    }
    const outcome = state.outcome;
    if (outcome && !this.#reserved(session)) {
      // the user's message has no answer yet (only notes to the agent and compactions follow it)
      const last = state.items.findLast((item) => item.type !== "note");
      const unanswered = ["user", "compaction"].includes(last?.type ?? "") && outcome.kind !== "stopped";
      rows.set(`${session.uid}/outcome/${stampOf(outcome)}/${unanswered}`, () => {
        const again = el("button", { type: "button", class: "button button-small" }, unanswered ? "Try again" : "Continue");
        again.addEventListener("click", () => void this.#continue(session, outcome.code === "max_tokens"
          ? "Your previous reply hit the output length limit. Continue in smaller steps: write a compact working version "
            + "first, then expand it with edit_file."
          : "Continue where you stopped.", true));
        const said = outcome.code === "steps" ? "Step limit reached."
          : outcome.kind === "stopped" ? "Stopped."
            : outcome.message || "Something went wrong.";
        return el("div", { class: "notice-inline", role: outcome.kind === "stopped" ? "status" : "alert" },
          outcome.answer ? answerView(said, outcome.answer) : el("span", {}, said), outcome.retryable ? again : null);
      });
    }
    keyRows(this.notices, [...rows.keys()], (key) => /** @type {() => HTMLElement} */ (rows.get(key))(),
      { away: () => this.composer.focus() });
  }

  /**
   * The slash commands the composer offers for the session shown (what /scripts, /web and /read do depends on its
   * current permissions). @returns {import("./composer.js").Command[]}
   */
  #commands() {
    const rules = this.#rules(this.session);
    return [
      { name: "clear", bare: true, description: "Clear context in this session" },
      { name: "new", bare: true, description: "Start a new session" },
      { name: "compact", arg: true, description: "Summarize earlier messages to free context" },
      { name: "scripts", description: rules.scripts ? "Turn Page scripts off" : "Turn Page scripts on" },
      { name: "web", description: rules.allSites ? "Set Web access to Ask first" : "Set Web access to Always" },
      { name: "read", alias: "sessions", description: rules.others ? "Set Read other sessions to Ask first" : "Set Read other sessions to Always" },
    ];
  }

  /**
   * Runs a slash command, typed alone on one line or chosen in the composer's list. When the command is accepted, the
   * typed text is cleared (in the message box and the saved draft, unless more was typed meanwhile); when it is refused,
   * the text stays and a toast gives the reason. /new, /scripts, /web and /read run whatever the agent is doing: they
   * are never queued, and the attached files stay.
   * @param {string} name @param {string} arg the text typed after it
   */
  async #command(name, arg) {
    const session = this.session;
    const typed = session.draft;
    const taken = () => {
      if (session.draft !== typed) return;
      session.drafted++;
      session.draft = "";
      keepDraft(session.id, "");
      if (this.session === session) this.composer.setText("");
    };
    if (name === "new") {
      taken();
      this.rail.onOpen(null);
      return;
    }
    if (name === "compact") {
      if (session.id) { // reload its model from the store (another tab may have changed it); the checks use it
        await this.store.refresh(session.id);
        if (this.session === session) this.#drawModel();
      }
      if (this.#compactNow(session, arg)) taken();
      return;
    }
    if (name === "clear") {
      if (await this.#clear(session)) taken();
      return;
    }
    const word = arg.toLowerCase();
    const rules = this.#rules(session);
    if (name === "scripts") {
      const next = word === "" ? !rules.scripts : word === "on" ? true : word === "off" ? false : null;
      if (next === null) return void toast("Usage: /scripts [on|off]");
      await this.#changeRules(session, { scripts: next });
      taken();
      toast(next ? "Page scripts: On" : "Page scripts: Off");
      return;
    }
    const key = name === "web" ? "allSites" : "others";
    const next = word === "" ? !rules[key] : ["always", "on"].includes(word) ? true : ["ask", "off"].includes(word) ? false : null;
    if (next === null) return void toast(name === "web" ? "Usage: /web [always|ask]" : "Usage: /read [always|ask]");
    await this.#changeRules(session, { [key]: next });
    taken();
    if (name === "web") toast(next ? "Web access: Always" : "Web access: Ask first");
    else toast(next ? "Read other sessions: Always" : "Read other sessions: Ask first");
  }

  /**
   * /clear: the model receives nothing from before this point (a clear item); at its next step the agent is told the
   * full state again (the files, the permissions, NOTES.md). The transcript shown stays, and so do the files. Refused
   * while the agent works, and when no item was added since the session started or was last cleared. Returns whether
   * the context was cleared.
   * @param {Session} session @returns {Promise<boolean>}
   */
  async #clear(session) {
    if (this.#reserved(session)) {
      toast("The agent is working.");
      return false;
    }
    const cleared = session.state.items.findLastIndex((item) => item.type === "clear");
    if (!session.id || session.state.items.length === cleared + 1) {
      toast("Context is already clear.");
      return false;
    }
    const id = session.id;
    if (session.editing) { // as with /compact, editing of the message stops
      session.editing = undefined;
      session.chips = [];
      if (this.session === session) this.composer.setChips([]);
    }
    const items = [...session.state.items, /** @type {import("../core/protocol.js").ClearItem} */ ({ id: newId(), type: "clear" })];
    session.saving = true; // held while it is saved: a message sent meanwhile waits
    if (this.session === session) this.#draw();
    let saved = false;
    try {
      await this.store.setTold(id, null); // the agent is told the full state again at its next step
      await this.store.saveItems(id, items, null);
      saved = true;
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), { error: true });
    } finally {
      session.saving = false;
    }
    if (saved) {
      session.state.items = items;
      session.state.messages = messagesOf(items);
      session.state.outcome = null;
      session.goOn = false; // a pending resume of the last turn is cleared too
      session.resume = false;
      if (this.session === session) this.transcript.stickToBottom();
    }
    if (this.session === session) this.#draw();
    this.#handoff(session, "done"); // sends a message sent while it was being saved
    return saved;
  }

  /** Continues a session with a message of its own, which leaves the user's draft unchanged. @param {Session} session @param {string} message */
  async #continue(session, message, resume = false) {
    if (this.#reserved(session) || !session.id) return;
    // Continue: tool calls that a Stop left unrun run first; then the model resumes with their results.
    const calls = resume ? pendingCalls(session.state) : [];
    if (calls.length) {
      await this.#turn(session, [], calls);
      return;
    }
    const last = session.state.items.findLast((item) => item.type !== "note"); // a note to the agent is not an answer
    if (resume && (last?.type === "user" || last?.type === "tool_result" || last?.type === "compaction")) {
      await this.#turn(session, []); // the model answers again from the same point; no message is added
      return;
    }
    /** @type {import("../core/protocol.js").UserItem} */
    const item = { id: newId(), type: "user", text: message };
    addMessage(session.state, item.id, message, []);
    this.transcript.stickToBottom();
    await this.#turn(session, [item]);
  }

  /**
   * Sends the user's message at once, or puts it in the session's queue while the session is held (#reserved) or with
   * `queue` (Send now). Returns the result ("kept": not sent; the reason, if any, was shown).
   * @param {string} message @param {{queue?: boolean}} [options]
   * @returns {Promise<"sent" | "queued" | "kept">}
   */
  async #send(message, { queue = false } = {}) {
    const session = this.session;
    // The text and files present now are sent. Text typed or files attached while it waits stay in the draft.
    const chips = session.chips.filter((chip) => chip.state === "ready" && chip.path);
    const drafted = session.drafted;
    if (!message.trim() && !chips.length) return "kept";
    if (session.id) { // reload its model (another tab may have changed it); the checks below and /compact use it
      await this.store.refresh(session.id);
      if (this.session === session) this.#drawModel();
    }
    const files = chips.filter((chip) => session.chips.some((one) => one.key === chip.key)) // a file removed meanwhile is not sent
      .map((chip) => ({ wid: "", workspace: "", path: /** @type {string} */ (chip.path), size: chip.size }));
    // A message that alone does not fit in the context window is not sent; the text stays.
    const alone = estimate(this.#request("", [{ id: "", type: "user", text: message, files }]), session.ratio ?? 1).total;
    if (alone > this.#window(session)) {
      toast(`Too long: about ${tokensText(alone)} tokens, context window ${tokensText(this.#window(session))}. Attach it as a file.`,
        { error: true });
      return "kept";
    }
    session.chips = session.chips.filter((chip) => !chips.some((one) => one.key === chip.key));
    const unchanged = session.drafted === drafted;
    if (unchanged) {
      session.draft = "";
      keepDraft(session.id, "");
    }
    if (this.session === session) { // another session may be shown now; its draft must stay
      if (unchanged) this.composer.sent(message);
      this.composer.setChips(session.chips);
    }
    if (session.editing) {
      const editing = session.editing;
      session.editing = undefined;
      this.#dropPreparing(session); // a message sent after the edited one is replaced too
      // The session is held from now on; work that waited for the running turn runs after the edit (the edit's turn
      // tells the agent what was allowed).
      await this.#ready(session, async () => {
        if (session.controller) { // the running agent stops first; its items stay until the edit replaces them
          session.controller.abort();
          this.#draw();
          await session.finished;
        }
        const at = session.state.items.findIndex((item) => item.id === editing.id);
        if (at >= 0) { // removed before any wait: the stopped turn's #post then finds its message gone (no title for it)
          const removed = session.state.items.slice(at);
          session.state.items = session.state.items.slice(0, at);
          session.state.messages = messagesOf(session.state.items);
          session.state.outcome = null;
          await this.#untold(session, removed);
          await this.store.saveItems(/** @type {string} */ (session.id), session.state.items, null);
        }
        void this.#post(session, message, at < 0 ? files
          : [...editing.files.filter((file) => !files.some((one) => one.path === file.path)), ...files]);
      });
      return "sent";
    }
    if (queue || this.#reserved(session)) {
      session.queue.push({ id: newId(), text: message, files });
      if (this.session === session) this.#drawQueue();
      return "queued";
    }
    void this.#post(session, message, files); // the composer is available again at once
    return "sent";
  }

  /**
   * Draws the permission requests of the agent of the session shown: the sites it was refused (one row per site,
   * siteOf), and the other sessions or scripts if it was refused them, each with Allow (the session gets the permission
   * and the agent is told at once, #allow) and Ignore. A request ends when it is allowed meanwhile (here, under
   * Permissions, by a credential's site, or in another tab), when all sites are allowed, or when its site is ignored in
   * another tab. Three or more sites go into a fold, which stays until no site is requested. Nothing is drawn while a
   * press is on the asks; the changes are drawn after the click (watchPress).
   */
  #drawAsks() {
    if (this.asksPress.pressed) {
      this.asksHeld = true;
      return;
    }
    const session = this.session;
    const rules = this.#rules(session);
    const sites = this.#sitesOf(session);
    for (const site of [...session.asks.keys()]) {
      if (rules.allSites || siteAllowed(site, sites) || siteAllowed(site, rules.ignored ?? [])) session.asks.delete(site);
    }
    session.asksOthers = Boolean(session.asksOthers) && !rules.others;
    session.asksScripts = Boolean(session.asksScripts) && !rules.scripts;
    const count = session.asks.size;
    // A fold that appears while the user is interacting with the asks (a press deferred this draw, or the focus is
    // there) starts open, so the rows the user was at stay in place.
    if (!count) session.asksFold = null;
    else if (count >= 3 && !session.asksFold) {
      session.asksFold = { open: this.asksHeld || this.asksView.contains(document.activeElement) };
    }
    this.asksHeld = false;
    const fold = session.asksFold ?? null;
    const prefix = `${session.uid}/`;
    const sourceOf = (/** @type {Ask} */ ask) => (ask.tool === "app" ? ask.path ?? "app" : ask.tool);
    const sources = [...new Set([...session.asks.values()].map(sourceOf))];
    /** @type {string[]} */
    const keys = [];
    if (fold && sources.length > 1) { // grouped under the tool or app file that made the request
      for (const source of sources) {
        keys.push(`${prefix}source:${source}`);
        for (const [site, ask] of session.asks) if (sourceOf(ask) === source) keys.push(`${prefix}site:${site}`);
      }
    } else for (const site of session.asks.keys()) keys.push(`${prefix}site:${site}`);
    const busy = (/** @type {HTMLElement} */ row, /** @type {string} */ key) => {
      const now = String(session.granting.has(key));
      for (const button of row.querySelectorAll("button")) {
        if (button.getAttribute("aria-disabled") !== now) button.setAttribute("aria-disabled", now);
      }
    };
    const away = () => this.composer.focus();
    // the head and foot of the fold: focus in them moves to the message box when they are hidden
    const leaving = !fold && (this.asksHead.contains(document.activeElement) || this.asksFoot.contains(document.activeElement));
    keyRows(this.asksSites, keys, (key) => {
      const rest = key.slice(prefix.length);
      if (rest.startsWith("source:")) return el("li", { class: "ui-asks-source" }, rest.slice("source:".length));
      const site = rest.slice("site:".length);
      const allow = el("button", { type: "button", class: "button button-small" }, "Allow");
      allow.addEventListener("click", () => {
        if (!session.granting.has(`site:${site}`)) this.#allowSites(session, [site]);
      });
      const ignore = el("button", { type: "button", class: "button button-small button-quiet" }, "Ignore");
      ignore.addEventListener("click", () => {
        if (!session.granting.has(`site:${site}`)) this.#ignoreSites(session, [site]);
      });
      return el("li", { class: "ui-ask", "data-site": site }, el("span", { class: "ui-ask-text" }, "Allow requests to ",
        el("strong", {}, site), "?"), allow, ignore);
    }, {
      // an Allow being saved: its row cannot be pressed again meanwhile (it keeps the focus)
      update: (row, key) => {
        const rest = key.slice(prefix.length);
        if (rest.startsWith("site:")) busy(row, rest);
      },
      away,
    });
    this.asksHead.hidden = !fold;
    this.asksFoot.hidden = !fold;
    this.asksBody.classList.toggle("is-fold", Boolean(fold));
    this.asksBody.hidden = !count || Boolean(fold && !fold.open);
    if (fold) {
      this.asksSummary.textContent = `${count} ${count === 1 ? "site" : "sites"} requested`;
      this.asksToggle.setAttribute("aria-expanded", String(fold.open));
      this.asksAllowAll.textContent = count === 1 ? "Allow this site" : `Allow these ${count}`;
    }
    if (leaving) away();
    /** @type {Map<string, {says: Node[], allow: () => void, ignore: () => void}>} */
    const others = new Map();
    if (session.asksOthers) {
      others.set("others", { says: ["Allow reading other sessions?"],
        allow: () => void this.#allow(session, ["others"], () => this.#changeRules(session, { others: true }),
          () => this.#rules(session).others, "Read other sessions is set to Always."),
        ignore: () => { session.asksOthers = false; } });
    }
    if (session.asksScripts) {
      others.set("scripts", { says: [text.askScripts, el("span", { class: "ui-ask-note" }, text.askScriptsNote)],
        allow: () => void this.#allow(session, ["scripts"], () => this.#changeRules(session, { scripts: true }),
          () => this.#rules(session).scripts, text.scriptsAllowed),
        ignore: () => { session.asksScripts = false; } });
    }
    keyRows(this.asksOther, [...others.keys()].map((key) => prefix + key), (row) => {
      const key = row.slice(prefix.length);
      const ask = /** @type {{says: Node[], allow: () => void, ignore: () => void}} */ (others.get(key));
      const allow = el("button", { type: "button", class: "button button-small" }, "Allow");
      allow.addEventListener("click", () => {
        if (!session.granting.has(key)) ask.allow();
      });
      const ignore = el("button", { type: "button", class: "button button-small button-quiet" }, "Ignore");
      ignore.addEventListener("click", () => {
        if (session.granting.has(key)) return;
        ask.ignore();
        if (this.session === session) this.#drawAsks();
      });
      return el("li", { class: "ui-ask" }, el("span", { class: "ui-ask-text" }, ...ask.says), allow, ignore);
    }, { update: (row, key) => busy(row, key.slice(prefix.length)), away });
    this.asksView.hidden = !count && !others.size;
    this.#drawBlocked(); // a site requested here is not also offered in the bar
  }

  /** The sites of the asks currently drawn, in order; Ignore all and Allow these N act on them. */
  #shownAsks() {
    return [...this.asksSites.querySelectorAll(":scope > .ui-ask[data-site]")]
      .map((row) => /** @type {string} */ (/** @type {HTMLElement} */ (row).dataset.site)).filter((site) => this.session.asks.has(site));
  }

  /**
   * Allows sites the agent requested, in one change of the rules: one Allow (#allow), so one restart and one toast.
   * @param {Session} session @param {string[]} sites
   */
  #allowSites(session, sites) {
    void this.#allow(session, sites.map((site) => `site:${site}`),
      () => this.#changeRules(session, (now) => sites.reduce(allowSite, now)),
      () => sites.every((site) => this.#rules(session).allSites || siteAllowed(site, this.#sitesOf(session))),
      sites.length === 1 ? `${sites[0]} is now an allowed site.` : `${sites.join(", ")} are now allowed sites.`);
  }

  /**
   * Ignores sites the agent requested, in one change of the rules. The change is stored on the session, so the agent's
   * requests to them are refused without asking the user again (net.js refusal), until they are allowed or set to Ask
   * again (Sites).
   * @param {Session} session @param {string[]} sites
   */
  #ignoreSites(session, sites) {
    for (const site of sites) session.asks.delete(site);
    if (session === this.session) this.#drawAsks();
    this.#changeRules(session, (now) => sites.reduce(ignoreSite, now))
      .catch((error) => toast(error instanceof Error ? error.message : String(error), { error: true }));
  }

  /**
   * Send now (Ctrl+Enter, or its button under the queue): the draft is added to the session's queue, and the queue is
   * sent at once as one message (#sendNow). A draft that cannot be sent yet (a file not ready) stays, and nothing is
   * stopped.
   */
  async #sendNowAll() {
    const session = this.session; // the session where Send now was used, whichever session is shown when the draft is taken
    session.joining++; // the queue waits for the draft, so both are sent as one message (#handoff)
    /** @type {import("./composer.js").Sent} */
    let sent = "kept";
    try {
      sent = await this.composer.submit({ queue: true });
    } finally {
      session.joining--;
      if (sent === "queued" || sent === "empty") this.#sendNow(session);
      // run the handoff skipped meanwhile; if the draft was kept, the queue is sent as usual
      const held = session.joining ? undefined : session.heldEnd;
      if (held) {
        session.heldEnd = undefined;
        this.#handoff(session, held);
      }
    }
  }

  /**
   * Sends a session's queue now as one message. The agent's turn stops for it (#interrupt; a running compaction
   * finishes first), and the queue is sent as soon as the session is free (#handoff).
   * @param {Session} session
   */
  #sendNow(session) {
    if (!session.queue.length) return;
    session.sendAll = true;
    if (this.#reserved(session)) this.#interrupt(session);
    else this.#handoff(session, "free");
    if (this.session === session) this.#draw();
  }

  /** All messages of a session's queue joined into one (in the order written); the queue is emptied. @param {Session} session */
  #takeQueue(session) {
    const queued = session.queue;
    session.queue = [];
    if (this.session === session) this.#drawQueue();
    const files = queued.flatMap((one) => one.files).filter((file, i, all) => all.findIndex((other) => other.path === file.path) === i);
    return { text: queued.map((one) => one.text).filter((text) => text.trim()).join("\n\n"), files };
  }

  /** Draws the queue of the session shown: each message with a remove button, and under the last one a Send now button. */
  #drawQueue() {
    const session = this.session;
    this.queueView.hidden = !session.queue.length;
    const prefix = `${session.uid}/`;
    const byKey = new Map(session.queue.map((queued) => [`${prefix}q/${queued.id}`, queued]));
    keyRows(this.queueView, [...byKey.keys(), ...(session.queue.length ? [`${prefix}now`] : [])], (key) => {
      const queued = byKey.get(key);
      if (!queued) {
        const now = el("button", { type: "button", class: "ui-queue-now" }, `${/Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl"}+Enter to send now`);
        now.addEventListener("click", () => {
          if (this.session === session) void this.#sendNowAll();
        });
        return el("li", { class: "ui-queue-foot" }, now);
      }
      const remove = el("button", { type: "button", class: "rail-toggle", "aria-label": "Remove from the queue",
        title: "Remove from the queue" }, icon("close"));
      remove.addEventListener("click", () => {
        session.queue = session.queue.filter((one) => one !== queued);
        if (this.session === session) this.#drawQueue();
      });
      return el("li", { class: "ui-queued" }, el("span", { class: "ui-queued-label" }, "Queued"),
        el("span", { class: "ui-queued-text", title: queued.text }, queued.text),
        queued.files.length ? el("span", { class: "ui-queued-files" }, `${queued.files.length} file${queued.files.length === 1 ? "" : "s"}`) : null,
        remove);
    }, { away: () => this.composer.focus() });
  }

  /**
   * Whether the session is held: a turn being prepared or running, a compaction, or a turn that ended and is being
   * saved. A message sent meanwhile waits in its queue; the pending work runs when the session is free (#handoff).
   * @param {Session} session
   */
  #reserved(session) {
    return Boolean(session.starting || session.preparing || session.controller || session.compacting || session.saving);
  }

  /**
   * Prepares a session's next turn with the session held (#reserved): `work` prepares the turn and starts it (#turn
   * takes over the hold). If `work` ends without starting a turn, the pending work runs (#handoff).
   * @param {Session} session @param {() => Promise<void>} work
   */
  async #ready(session, work) {
    const hold = {};
    session.starting = hold;
    try {
      await work();
    } finally {
      if (session.starting === hold) {
        session.starting = null;
        session.preparing = null;
        if (this.session === session) this.#draw();
        this.#handoff(session, "free");
      }
    }
  }

  /**
   * Called when the session is free again (a turn saved, a compaction done, a prepared turn that did not start); the
   * pending work runs. First Send now's queue, as one message (its turn also tells the agent what was allowed); after a
   * turn or a compaction that ended done, the next queued message; otherwise a turn that tells the agent what the user
   * allowed (resume; goOn after a turn that ended done). Returns whether anything was started.
   * @param {Session} session @param {"done" | "stopped" | "failed" | "free"} ended
   */
  #handoff(session, ended) {
    if (this.#reserved(session)) return false;
    if (session.joining) { // Send now is adding the draft to the queue: it runs this handoff when done (#sendNowAll)
      session.heldEnd = session.heldEnd === "done" || ended === "done" ? "done" : "free";
      return false;
    }
    if (session.sendAll && session.queue.length) {
      session.sendAll = false;
      const all = this.#takeQueue(session);
      void this.#post(session, all.text, all.files);
      return true;
    }
    session.sendAll = false;
    const next = ended === "done" ? session.queue[0] : undefined;
    if (next) {
      session.queue = session.queue.filter((one) => one !== next);
      if (this.session === session) this.#drawQueue();
      void this.#post(session, next.text, next.files);
      return true;
    }
    if (session.id && session.state.items.length && (session.resume || (session.goOn && ended === "done"))) {
      session.resume = false; // the turn's first step tells the agent (#note)
      session.goOn = false;
      void this.#turn(session, []);
      return true;
    }
    return false;
  }

  /**
   * Stops the session's turn for pending work, losing nothing but a model request. For Send now it stops at once (a
   * running tool stops too, as with Stop), but during a compaction only before the next request. For a permission (goOn)
   * it stops only while a model request prepared before the permission is running (a running tool finishes; the agent
   * is told before its next request).
   * @param {Session} session
   */
  #interrupt(session) {
    const controller = session.turn ? session.controller : null;
    if (!controller || controller.signal.aborted || session.compacting) return;
    if (session.sendAll && session.queue.length) controller.abort(SEND_NOW);
    else if (session.goOn && session.request) {
      session.resume = true; // the turn restarts from the saved items and tells the agent
      controller.abort(GRANTED);
    }
  }

  /**
   * Sends a message of a session now and starts its turn.
   * @param {Session} session @param {string} message @param {import("../core/protocol.js").AttachedFile[]} files
   */
  async #post(session, message, files) {
    await this.#ready(session, async () => {
      const first = !session.state.items.length;
      if (!session.id && await this.#started(firstWords(message), session) !== session) return;
      // The sites the message names: this session may reach them from now on.
      // A site the user ignored stays ignored: naming it ("avoid example.org"), or a parent domain of it, does not allow
      // it (mayAdd); Allow in Sites does.
      const rules = this.#rules(session);
      const found = sitesIn(message).filter((site) => !rules.sites.includes(site) && mayAdd(rules, site));
      if (found.length) {
        /** @type {string[]} */
        let added = [];
        await this.#changeRules(session, (now) => {
          added = found.filter((site) => !now.sites.includes(site) && mayAdd(now, site));
          return { sites: [...now.sites, ...added] };
        });
        if (!rules.allSites && added.length && session === this.session) {
          toast(added.length === 1 ? `${added[0]} is now an allowed site.` : `${added.join(", ")} are now allowed sites.`, { action: { label: "Edit", run: () => this.#sitesDialog(session) } });
        }
      }
      /** @type {import("../core/protocol.js").ImageRef[]} */
      const images = [];
      // The message is shown at once; the images for the model are added to it as they are created (before the turn).
      const seeing = this.#modelOf(session).vision && files.some((file) => /\.(png|jpe?g|gif|webp|svg|bmp)$/i.test(file.path));
      /** @type {import("../core/protocol.js").UserItem} */
      const item = { id: newId(), type: "user", text: message, ...(files.length ? { files } : {}), ...(seeing ? { images } : {}) };
      addMessage(session.state, item.id, message, files, [...images]);
      const shown = session.state.messages.at(-1); // the drawn message: its images are reassigned as they come (redrawn on change)
      // "Preparing images…": Stop aborts it (#stop), and an edit or a deletion replaces it (#dropPreparing)
      const preparing = seeing ? { controller: new AbortController(), item, shown } : null;
      if (preparing) session.preparing = preparing;
      const mine = () => !preparing || session.preparing === preparing;
      if (session === this.session) {
        this.transcript.stickToBottom();
        this.#draw();
      }
      if (preparing) { // the images among the files, as the model sees them: as many as fit in 40% of the context window,
        // and, together with the message, in the whole window
        const ratio = session.ratio ?? 1;
        const room = Math.min(this.#window(session) * 0.4,
          this.#window(session) - estimate(this.#request(/** @type {string} */ (session.id), [{ ...item, images: [] }]), ratio).total);
        const fits = (/** @type {import("../core/protocol.js").ImageRef} */ image) => imageTokens([...images, image]) * ratio <= room;
        for (const file of files) {
          if (preparing.controller.signal.aborted) break;
          const stored = this.store.get(file.path, session.id);
          if (!stored) continue;
          try {
            if (/^image\/(png|jpeg|gif|webp|svg\+xml|bmp)$/.test(stored.type)) {
              const image = await makeImage(stored.bytes, stored.type, file.path, file.path);
              if (!fits(image)) break;
              images.push(image);
            }
          } catch { /* not readable as an image; it remains only a file */ }
          if (shown?.kind === "user") shown.images = [...images];
          if (images.length >= MAX_IMAGES) break;
          if (session === this.session) this.#draw();
        }
        if (!images.length) delete item.images;
        if (session === this.session) this.#draw(); // "Preparing images…" stays until the turn starts (#turn)
      }
      if (first && mine()) {
        const id = /** @type {string} */ (session.id);
        const named = this.store.sessions.get(id)?.title;
        if (message.trim() && session.chips.length === 0 && files.length && named === (files.length === 1 ? files[0].path : `${files.length} files`)) {
          await this.store.rename(id, firstWords(message), "words");
        }
      }
      if (!mine()) return; // an edit or a deletion replaced this message (#dropPreparing): it is not sent or saved
      const stopped = Boolean(preparing?.controller.signal.aborted); // Stop pressed while images were prepared
      await this.#turn(session, [item], [], stopped);
      // No title for a message stopped before its turn started, or replaced by an edit (#send) or deleted during its turn
      if (stopped || this.open.get(session.id ?? "") !== session || !session.state.items.some((one) => one.id === item.id)) return;
      // The title: written by the model after the first message and its answer, and again after the second. After a
      // /clear, only the items after it count and are sent, as for the agent's own requests.
      const since = session.state.items.slice(session.state.items.findLastIndex((one) => one.type === "clear") + 1);
      const exchanges = since.filter((one) => one.type === "user").length;
      if (session.id && exchanges <= 2) void this.#writeTitle(session.id, this.#conversation(session, since));
    });
  }

  /**
   * The session's items, shortened, for its title: each message, the agent's answer to it, and the files.
   * @param {Session} session @param {import("../core/protocol.js").Item[]} items
   */
  #conversation(session, items) {
    const parts = [];
    let answer = "";
    for (const item of items) {
      if (item.type === "user") {
        if (answer) parts.push(`The agent answered: ${answer.slice(0, 1200)}`);
        answer = "";
        const attached = (item.files ?? []).map((file) => file.path);
        parts.push(`The user wrote: ${item.text.slice(0, 2000)}${attached.length ? `\n[Attached files: ${attached.join(", ")}]` : ""}`);
      } else if (item.type === "assistant" && item.text) answer = item.text;
    }
    if (answer) parts.push(`The agent answered: ${answer.slice(0, 1200)}`);
    const made = session.id ? this.store.list(session.id).map((file) => file.path).slice(0, 8) : [];
    if (made.length) parts.push(`Files in the session: ${made.join(", ")}`);
    return parts.join("\n\n");
  }

  /**
   * One turn of a session, which keeps running whichever session is shown.
   * @param {Session} session @param {import("../core/protocol.js").Item[]} begin
   * @param {{call_id: string, name: string, input: Record<string, unknown>}[]} [rerun] calls to run first (Continue)
   * @param {boolean} [stopped] Stop was pressed before the turn started: it ends at once as stopped, its items saved
   */
  async #turn(session, begin, rerun = [], stopped = false) {
    const sessionId = /** @type {string} */ (session.id);
    const state = session.state;
    const draw = (/** @type {"all" | "live"} */ change = "all") => {
      if (this.session === session) this.#draw(change);
    };
    const controller = new AbortController();
    if (stopped) controller.abort();
    const stops = session.stops;
    // the files this turn changes keep one version each; their change line is the start of the user's message until
    // the model describes the change (#describeChanges)
    const asked = [...state.items, ...begin].findLast((item) => item.type === "user");
    session.turnInfo = { id: newId(), touched: new Map(),
      label: asked?.type === "user" ? String(asked.text ?? "").trim().replace(/\s+/g, " ").slice(0, 60) : "" };
    session.starting = null; // the turn holds the session from now on
    session.preparing = null; // "Preparing images…" is removed in the draw that shows the running turn
    session.turn = true;
    session.controller = controller;
    /** @type {() => void} */
    let ended = () => {};
    session.finished = new Promise((resolve) => (ended = resolve));
    state.outcome = null;
    this.#interrupt(session); // Send now used while the turn was being prepared: the turn stops before it starts
    this.#drawRail();
    draw();
    const history = state.items;
    let stepAt = -1; // index among the turn's items where the items of the running model request begin
    const progress = [...history, ...begin];
    session.progress = progress;
    // Saved as interrupted while it runs, so a reload or a closed tab offers Continue (the turn's end saves its outcome).
    const keep = () => void this.store.saveItems(sessionId, [...progress], INTERRUPTED);
    keep();
    /** @type {import("../core/loop.js").ToolListener} */
    const onTool = (callId, phase, done) => {
      if (phase === "done" && done) {
        progress.push(done);
        keep();
      }
      showToolPhase(state, callId, phase, done);
      draw();
    };
    if (rerun.length) {
      try {
        await runTools(this.#toolsOf(session), rerun, controller.signal, onTool, newId, begin);
      } catch { /* Stopped again: the finished results are kept, and no model request is made */ }
    }
    const result = controller.signal.aborted
      ? { status: /** @type {const} */ ("stopped"), items: [...begin], usage: null, error: null }
      : await runTurn({
      history, start: begin, tools: this.#toolsOf(session), offered: () => offeredTools(configOf(this.#modelOf(session))),
      modelId: () => this.#modelOf(session).model || MODEL_ID, newId,
      signal: controller.signal,
      prepare: (all, signal) => this.#prepare(session, all, signal),
      onItem: (item) => {
        const before = progress.at(-1);
        progress.push(item);
        keep();
        // a note for the message just sent is placed before it, where the model receives it (as in messagesOf)
        const shown = messagesOf([item]);
        if (item.type === "note" && before?.type === "user" && state.messages.at(-1)?.kind === "user") state.messages.splice(-1, 0, ...shown);
        else state.messages.push(...shown);
        draw();
      },
      onUsage: (usage) => {
        if (session.sent && usage.input_tokens > 0) session.ratio = Math.min(3, Math.max(0.3, usage.input_tokens / session.sent));
        if (this.session === session) this.#drawContext();
      },
      step: async (items, signal, onEvent) => {
        stepAt = items.length - history.length;
        session.request = true;
        try {
          this.#interrupt(session); // pending work since the last #note: this request is not sent
          signal?.throwIfAborted();
          const request = this.#request(sessionId, items);
          session.sent = estimate(request).total;
          return await runModelStep({ connection: this.#modelOf(session), request, callPrefix: `call_${newId()}`, signal, onEvent });
        } finally {
          session.request = false;
        }
      },
      onStepStart: () => {
        startStep(state);
        draw();
      },
      onEvent: (event) => {
        if (applyEvent(state, event)) draw("live");
      },
      onStepEnd: (item) => {
        if (item.text || item.thinking || item.tool_calls.length) {
          progress.push(item);
          keep();
        }
        endStep(state, item);
        draw();
      },
      onTool,
      onFailure: (error) => {
        failStep(state, error);
        draw();
      },
    }).catch((error) => ({ status: /** @type {const} */ ("failed"), items: [], usage: null,
      error: { code: "failed", message: String(error?.message || error), retryable: true } }));
    // A model request stopped for a permission it did not include (#interrupt): the text it wrote, and the tool calls
    // it requested that did not run, are discarded; the turn restarts from the saved items (#handoff) and tells the
    // agent about the permission. If Stop was pressed after that, the turn ends as stopped.
    const granted = result.status === "stopped" && controller.signal.reason === GRANTED && stepAt >= 0
      && session.stops === stops;
    const items = [...history, ...(granted ? result.items.slice(0, stepAt) : result.items)];
    session.saving = true; // held until it is saved and #handoff has decided on the pending work
    session.turn = false;
    if (session.controller === controller) session.controller = null;
    session.progress = undefined;
    const outcome = state.outcome;
    state.items = items;
    state.messages = messagesOf(items);
    state.run = null;
    if (result.status === "stopped" && !granted) stopTools(state); // marks the calls that never ran (and sets an outcome, replaced below)
    state.outcome = granted ? null : result.status === "failed" ? (outcome ?? { kind: "failed", ...result.error })
      : result.status === "stopped" ? { kind: "stopped", code: controller.signal.aborted ? "stopped" : "steps", message: "",
        retryable: true } : null;
    try {
      await this.store.saveItems(sessionId, items, state.outcome);
    } finally {
      session.saving = false;
    }
    const turnInfo = session.turnInfo;
    session.turnInfo = null;
    if (turnInfo?.touched.size) void this.#describeChanges(sessionId, turnInfo);
    this.#reindex(sessionId);
    ended();
    const went = this.#handoff(session, result.status);
    this.#drawRail();
    draw();
    // Reload the app as the user will use it, not in the state the agent's last test left it.
    if (session.panel.tested && session.panel.shown && session.panel.frame && /\.(html?|svg)$/i.test(session.panel.shown)) {
      session.panel.tested = false;
      void this.#show(session, session.panel.shown);
    }
    if (!went && this.session !== session && !controller.signal.aborted) {
      const title = this.store.sessions.get(sessionId)?.title ?? "A session";
      toast(result.status === "failed" ? `"${title}" stopped with an error`
        : result.status === "stopped" ? `"${title}" paused at the step limit` : `"${title}" is done`,
        { error: result.status === "failed" });
    }
  }

  #stop() {
    const session = this.session;
    session.stops++; // an Allow pressed before this does not start the agent again (#granted)
    session.resume = false;
    session.goOn = false;
    session.controller?.abort();
    session.preparing?.controller.abort();
    this.#draw();
  }

  /**
   * Drops the message whose images are being prepared (#post): an edit sent or the session deleted replaces it. It is
   * not sent and nothing of it is saved; it leaves the transcript at once, not when its images stop.
   * @param {Session} session
   */
  #dropPreparing(session) {
    const preparing = session.preparing;
    session.preparing = null;
    preparing?.controller.abort();
    if (preparing) session.state.messages = session.state.messages.filter((one) => one !== preparing.shown);
  }

  /**
   * Puts a message of the session back in the composer, to change and send again. A running agent keeps running until
   * the changed message is sent (sending it stops the agent); Cancel leaves it running.
   * @param {Session} session @param {string} id
   */
  #editMessage(session, id) {
    // the running turn holds its message; a message whose images are being prepared is not in the items yet
    const item = (session.progress ?? session.state.items).find((one) => one.id === id)
      ?? (session.preparing?.item.id === id ? session.preparing.item : undefined);
    if (item?.type !== "user") return;
    session.editing = { id, files: [] };
    session.chips = (item.files ?? []).filter((file) => this.store.get(file.path, session.id))
      .map((file) => ({ key: newId(), name: file.path, size: file.size, state: /** @type {const} */ ("ready"), path: file.path }));
    this.composer.setChips(session.chips);
    this.composer.setText(item.text);
    session.drafted++;
    session.draft = item.text;
    this.composer.focus();
    this.#draw();
  }

  /**
   * Called with removed items (an edit, Try again). A note among them is no longer in the model's input, so the agent is
   * told the full state again at its next step (as after a compaction).
   * @param {Session} session @param {import("../core/protocol.js").Item[]} removed
   */
  async #untold(session, removed) {
    if (session.id && removed.some((item) => item.type === "note")) await this.store.setTold(session.id, null);
  }

  /** Rewrites the last answer: the turn after the last message runs again. @param {Session} session */
  async #retry(session) {
    if (this.#reserved(session) || !session.id) return;
    const id = session.id;
    const at = session.state.items.findLastIndex((item) => item.type === "user");
    if (at < 0) return;
    await this.#ready(session, async () => {
      await this.#untold(session, session.state.items.slice(at + 1));
      session.state.items = session.state.items.slice(0, at + 1);
      session.state.messages = messagesOf(session.state.items);
      session.state.outcome = null;
      await this.store.saveItems(id, session.state.items, null);
      this.transcript.stickToBottom();
      await this.#turn(session, []);
    });
  }

  /**
   * Draws the model and its effort beside Send, in one button. Their text is changed in place (it is redrawn before each
   * step, possibly while it is being clicked). No effort is shown for a model without levels, or at Default.
   */
  #drawModel() {
    const c = this.connection;
    const effort = effortOf(c);
    setText(this.modelLabel, c.name);
    setText(this.modelEffort, effort?.value ? effortName(effort.value) : "");
    this.modelEffort.hidden = !effort?.value;
    const said = effort?.value ? `Model: ${c.name} (${effortName(effort.value)})` : `Model: ${c.name}`;
    if (this.modelButton.title !== said) {
      this.modelButton.title = said;
      this.modelButton.setAttribute("aria-label", said);
    }
  }

  /**
   * Sets the effort level for the session shown, from its agent's next step (stored on the session; a new session with
   * this model starts with it). @param {string} value
   */
  #chooseEffort(value) {
    const c = this.connection;
    if (effortOf(c)?.value === value) return;
    chooseEffort(c.id, value);
    this.#setModel(this.session, { model: c.id, effort: value });
    this.#changedModel();
  }

  /** Updates the model button, the context and the models menu after the session's model or its settings changed. */
  #changedModel() {
    this.#drawModel();
    this.#drawContext();
    if (this.modelPanel.matches(":popover-open")) this.#fillModels();
  }

  /** Fills the models menu with the models connected in this browser, to switch to, change (or remove) or add one. */
  #fillModels() {
    const kept = connections();
    const rows = kept.map((c) => {
      const current = c.id === this.connection.id;
      const pick = el("button", { type: "button", class: "ui-model-pick", "aria-current": current ? "true" : undefined,
        "data-model": c.id }, el("span", { class: "ui-model-name" }, c.name), el("span", { class: "ui-note" }, modelNote(c)));
      // for a model with levels, the menu stays open with its effort below, so that an effort can be chosen too
      pick.addEventListener("click", () => {
        if (!current) this.#useModel(c);
        if (!effortOf(c)) {
          this.modelPanel.hidePopover();
          return;
        }
        this.#fillModels();
        /** @type {HTMLElement | null} */ (this.modelPanel.querySelector(`[data-model="${CSS.escape(c.id)}"]`))?.focus();
      });
      return el("div", { class: `ui-model-row${current ? " is-current" : ""}` }, pick);
    });
    const manage = el("button", { type: "button", class: "button button-small button-quiet" }, "Add or change models…");
    manage.addEventListener("click", () => {
      this.modelPanel.hidePopover();
      this.#modelsDialog();
    });
    // the effort of the model in use
    const effort = effortOf(this.connection);
    const line = effort ? el("div", { class: "ui-effort-line", role: "group", "aria-label": `Reasoning effort for ${this.connection.name}` },
      el("span", {}, "Effort"),
      el("div", { class: "ui-segments" }, ...effort.choices.map((value) => {
        const pick = el("button", { type: "button", "aria-pressed": String(value === effort.value), "data-effort": value },
          effortName(value));
        pick.addEventListener("click", () => {
          this.modelPanel.hidePopover();
          this.#chooseEffort(value);
        });
        return pick;
      }))) : null;
    // when the menu is redrawn after a choice here, the focus stays on the chosen level (keyboard use)
    const focusOn = /** @type {HTMLElement | null} */ (document.activeElement)?.closest?.(".ui-segments") ? effort?.value ?? null : null;
    this.modelPanel.replaceChildren(...[el("div", { class: "ui-model-list" }, ...rows), line, el("div", { class: "ui-model-add" }, manage)]
      .filter((node) => node !== null));
    if (focusOn !== null) /** @type {HTMLElement | null} */ (this.modelPanel.querySelector(`[data-effort="${CSS.escape(focusOn)}"]`))?.focus();
  }

  /**
   * Settings › Models: the models this browser has connected (change or remove one), those this installation offers
   * that are not connected yet, and Add a model.
   */
  #modelsDialog() {
    const body = el("div", { class: "dialog-form ui-models" });
    const dialog = /** @type {HTMLDialogElement} */ (el("dialog", { class: "dialog ui-credentials-dialog", "aria-labelledby": "ui-models-title" }, body));
    const back = /** @type {HTMLElement | null} */ (document.activeElement);
    dialog.addEventListener("click", (event) => {
      if (event.target === dialog) dialog.close();
    });
    dialog.addEventListener("close", () => {
      dialog.remove();
      if (back?.isConnected) back.focus();
      this.rail.menuClosed();
    });
    const problem = el("p", { class: "form-error", role: "alert" });
    problem.hidden = true;
    const draw = () => {
      const kept = connections();
      const close = el("button", { type: "button", class: "button button-quiet" }, "Close");
      close.addEventListener("click", () => dialog.close());
      const add = el("button", { type: "button", class: "button button-primary" }, "Add a model");
      add.addEventListener("click", () => showForm(null));
      const offeredList = el("div", {});
      void offered().then((list) => {
        const fresh = list.filter((one) => one.shared && !connections().some((c) => c.preset === one.id));
        if (!fresh.length) return;
        offeredList.replaceChildren(el("p", { class: "ui-presets-label" }, "Available from this server"),
          el("ul", { class: "ui-credential-list" }, ...fresh.map((one) => {
            const connect = /** @type {HTMLButtonElement} */ (el("button", { type: "button", class: "button button-small" }, "Connect"));
            connect.addEventListener("click", async () => {
              connect.disabled = true;
              problem.hidden = true;
              try {
                this.#useModel(await connectShared(one));
                draw();
              } catch (error) {
                problem.textContent = `Could not connect ${one.name}: ${error instanceof Error ? error.message : error}`;
                problem.hidden = false;
                connect.disabled = false;
              }
            });
            return el("li", { class: "ui-credential" }, el("div", { class: "ui-credential-text" },
              el("span", { class: "ui-model-name" }, one.name), el("span", { class: "ui-note" }, one.note ?? "No key needed.")), connect);
          })));
      });
      body.replaceChildren(el("h2", { id: "ui-models-title" }, "Models"),
        el("ul", { class: "ui-credential-list" }, ...kept.map((c) => {
          const edit = c.preset ? null : el("button", { type: "button", class: "button button-small button-quiet",
            "aria-label": `Change ${c.name}` }, "Edit");
          edit?.addEventListener("click", () => showForm(c));
          // a model the installation offers gets no Remove (it would only be connected again); only one added here does
          const remove = c.preset ? null : el("button", { type: "button", class: "button button-small button-quiet button-danger-text",
            "aria-label": `Remove ${c.name}` }, "Remove");
          remove?.addEventListener("click", () => this.#removeModel(c, () => (connections().length ? draw() : dialog.close())));
          return el("li", { class: "ui-credential" }, el("div", { class: "ui-credential-text" },
            el("span", { class: "ui-model-name" }, c.name + (c.id === this.connection.id ? " · in use" : "")),
            el("span", { class: "ui-note" }, modelNote(c))), edit, remove);
        })), offeredList, problem, el("div", { class: "form-actions" }, close, add));
    };
    /** The form to add (null) or change a model, in the dialog; Cancel returns to the list. @param {import("../runtime/connection.js").Connection | null} c */
    const showForm = (c) => {
      const { form, focus } = connectForm({ initial: c, onCancel: draw,
        onDone: (made) => {
          this.#useModel(made, Boolean(c) && c?.id !== this.connection.id);
          draw();
        },
        onRemove: c ? () => this.#removeModel(c, () => (connections().length ? draw() : dialog.close())) : undefined });
      body.replaceChildren(form);
      focus();
    };
    draw();
    document.body.append(dialog);
    dialog.showModal();
    /** @type {HTMLElement | null} */ (body.querySelector(".form-actions .button-primary"))?.focus();
  }

  /**
   * Removes a connected model once the user confirms. @param {import("../runtime/connection.js").Connection} c
   * @param {() => void} [after] called once it is removed (the Models dialog redraws itself)
   */
  #removeModel(c, after) {
    askDialog(document.body, { title: `Remove ${c.name}?`, confirm: "Remove", danger: true,
      body: "Sessions are not deleted.",
      onConfirm: async () => {
        removeConnection(c.id);
        after?.();
        if (!connections().length) return void location.reload(); // no model left: the page shows the form to connect one
        // a session that used it uses the one chosen last from now on
        for (const session of [...this.open.values(), this.session]) session.tools = null;
        this.#drawModel();
        this.#draw();
      } });
  }

  /**
   * Switches the session shown to another model from now on (a running turn uses it from its next step); other
   * sessions keep their models, and a new session starts with it. If the model needs a key this page does not have,
   * the user is asked for it now.
   * @param {import("../runtime/connection.js").Connection} c @param {boolean} [quiet] a change to another model: no toast
   */
  #useModel(c, quiet = false) {
    if (quiet) { // another model was changed, not chosen; a new session still starts with the model in use
      useConnection(this.connection.id);
      for (const session of [...this.open.values(), this.session]) session.tools = null; // its vision may have changed
      return;
    }
    const same = c.id === this.connection.id;
    useConnection(c.id);
    this.#setModel(this.session, this.#choiceOf(c));
    for (const session of [...this.open.values(), this.session]) session.tools = null; // view_image is offered only with vision
    this.#drawModel();
    this.#draw();
    toast(same ? `${c.name} is saved.` : `Model: ${c.name}`);
    void modelKey(c);
  }

  /**
   * Handles a request from an app (frames/netshim.js). A URL on this origin (a relative one, such as "data.csv") is
   * answered with the session's file beside the app; any other URL goes through the web relay, for a site the session
   * may reach.
   * @param {MessageEvent} event
   */
  async #appRequest(event) {
    const rendering = this.renders.get(/** @type {Window} */ (event.source));
    const session = rendering?.session ?? [...this.open.values(), this.session].find((one) => one.panel.frame?.contentWindow === event.source);
    if (!session) return;
    const { id, request } = event.data;
    const reply = (/** @type {object} */ body, /** @type {Transferable[]} */ transfer = []) =>
      /** @type {Window} */ (event.source).postMessage({ frameNet: 1, id, ...body }, "*", transfer);
    const method = String(request?.method || "GET").toUpperCase();
    let url;
    try {
      url = new URL(String(request?.url));
    } catch {
      return reply({ error: "Not a web address." });
    }
    if (rendering) { // a site's page being read: all its requests go to its site through the relay
      if (url.origin === location.origin) return reply({ error: "Not a file of the site." });
      rendering.pending++;
      rendering.requests++;
      try {
        // the page's own requests (a consent script's, an advert's) do not prompt the user: the agent did not make them
        const answer = await relayed({ url: url.href, method, headers: request?.headers ?? {},
          body: request?.body instanceof ArrayBuffer ? request.body : null }, rendering.signal, /** @type {string} */ (session.id),
          { by: "page", tool: "read_url" });
        reply({ answer }, [answer.bytes]);
      } catch (error) {
        rendering.failed++;
        reply({ error: error instanceof Error ? error.message : String(error) });
      } finally {
        rendering.pending--;
        rendering.last = Date.now();
      }
      return;
    }
    const { panel } = session;
    const site = Boolean(panel.frame && this.siteFrames.has(panel.frame)); // the frame the request came from (above)
    if (url.origin === location.origin) { // relative to the app: a file of the session
      if (site) return reply({ error: "Not a file of the site." }); // a site's page never reads the session's files
      const { path, file } = this.#appFile(session, url);
      // only a file the app's HTML names, for an element that loads its type, and only before the page is written
      const access = event.source && event.source === panel.frame?.contentWindow ? this.appAccess.get(event.source) : undefined;
      const kinds = access && !access.locked && this.#rules(session).scripts ? access.allow.get(path) : undefined;
      const refuse = () => {
        session.panel.webLog?.push(`${method} ${path} (a session file) 403`);
        reply({ error: BLOCKED_LOCAL });
      };
      if (!kinds) return refuse();
      const empty = (/** @type {number} */ status, /** @type {string} */ statusText) =>
        reply({ answer: { status, statusText, url: url.href, headers: {}, bytes: new ArrayBuffer(0) } });
      if (method !== "GET" && method !== "HEAD") {
        session.panel.webLog?.push(`${method} ${path} (a session file) 405: an app cannot change files`);
        return empty(405, "Method Not Allowed");
      }
      if (path === "vendor/d3.min.js" && kinds.has("script")) { // the bundled d3, never a file of the session
        try {
          const bytes = method === "HEAD" ? new ArrayBuffer(0) : await (await fetch(new URL("../../vendor/d3/d3.min.js", import.meta.url))).arrayBuffer();
          session.panel.webLog?.push(`${method} ${path} 200`);
          return reply({ answer: { status: 200, statusText: "OK", url: url.href, headers: { "content-type": "text/javascript" }, bytes } }, [bytes]);
        } catch (error) {
          return reply({ error: error instanceof Error ? error.message : String(error) });
        }
      }
      if (file && !fitsAsset(kinds, file.type, path)) return refuse();
      session.panel.webLog?.push(`${method} ${path} (a session file) ${file ? 200 : 404}`);
      if (!file) return empty(404, "Not Found");
      const bytes = method === "HEAD" ? new ArrayBuffer(0) : file.bytes.slice(0);
      return reply({ answer: { status: 200, statusText: "OK", url: url.href, headers: { "content-type": file.type }, bytes } }, [bytes]);
    }
    // A request counts as the agent's only while the agent tests an app of the session; the loads of a site's page, or
    // of an app the user runs, count as the page's own (net.js From). frame: a refusal that arrives after this frame
    // was replaced is dropped (onRefused).
    /** @type {import("../runtime/net.js").From} */
    const from = { by: panel.testing && !site ? "agent" : "page", tool: "app", path: panel.shown ?? undefined,
      frame: panel.frame ?? undefined };
    const log = (/** @type {string} */ line) => {
      if (panel.frame === from.frame) panel.webLog?.push(line); // not into the log of a later test
    };
    try {
      if (!this.#rules(session).scripts) throw new Error("This session has no apps.");
      const answer = await relayed({ url: url.href, method, headers: request?.headers ?? {},
        body: request?.body instanceof ArrayBuffer ? request.body : null }, undefined, /** @type {string} */ (session.id), from);
      log(`${method} ${answer.url} ${answer.status}`);
      reply({ answer }, [answer.bytes]);
    } catch (error) {
      // a site refused for the page's own loads is counted (blocked_hosts), not logged line by line
      if (!(error instanceof Refused && from.by === "page")) log(`${method} ${url.href} failed: ${error instanceof Error ? error.message : error}`);
      reply({ error: error instanceof Error ? error.message : String(error) });
    }
  }

  /** Stores an app's localStorage contents (frames/app.html) on the session, for that file. @param {MessageEvent} event */
  #appKeeps(event) {
    const session = [...this.open.values(), this.session].find((one) => one.panel.frame?.contentWindow === event.source);
    const items = event.data.items;
    if (!session?.id || !session.panel.shown || !items || typeof items !== "object") return;
    if (session.panel.frame?.dataset.version) return; // a version's changes are not kept
    if (session.panel.testing || session.panel.frame?.dataset.agent) { // a test's changes are not stored; the user's app data stays as the user left it
      if (session.panel.webLog && !session.panel.webLog.includes(TEST_STORAGE)) session.panel.webLog.push(TEST_STORAGE);
      return;
    }
    const kept = Object.fromEntries(Object.entries(items).filter(([k, v]) => typeof k === "string" && typeof v === "string"));
    if (JSON.stringify(kept).length > 6_000_000) return;
    void this.store.keepAppStorage(session.id, session.panel.shown, kept);
  }

  /**
   * A file an app downloads (an export it made) is saved to the user's computer as a normal download; during the
   * agent's test it is noted in the report instead.
   * @param {MessageEvent} event
   */
  #appDownloads(event) {
    const session = [...this.open.values(), this.session].find((one) => one.panel.frame?.contentWindow === event.source);
    const { name, mime, bytes } = event.data;
    if (!session || !(bytes instanceof ArrayBuffer)) return;
    const file = String(name || "download").replace(/[\\/]/g, "_").slice(0, 200);
    if (session.panel.testing) {
      session.panel.webLog?.push(`Test download skipped for ${file}.`);
      return;
    }
    save(file, new Blob([bytes], { type: String(mime || "application/octet-stream") }));
  }

  /** An app opens a URL (a link, window.open); see #appGoes. @param {MessageEvent} event @param {string} url */
  #appOpens(event, url) {
    const session = [...this.open.values(), this.session].find((one) => one.panel.frame?.contentWindow === event.source);
    if (session && /^https?:\/\//i.test(url)) this.#appGoes(session, url, session.panel.frame);
  }

  /**
   * The URL the app frame with this window navigated to when it left its page (leftFor, within the last 2 s): the URL
   * named in the frame's own message, or the one this page's CSP refused (which names no frame). "" if unknown.
   * @param {MessageEventSource | null} source
   */
  #leftTo(source) {
    const left = this.leftFor;
    return left && (left.source === source || left.source === null) && Date.now() - left.at < 2000 ? left.url : "";
  }

  /**
   * Handles a navigation by an app (a link, window.open, location.href). A file of the session (a relative URL, such as
   * "about.html") is shown in the panel. A URL elsewhere opens in a new tab only when the user clicked in the app: this
   * page has user activation, which the app cannot create, and the focus is in the app's frame (a click elsewhere in the
   * page moves the focus out). A URL that an app opens without a click is not opened. When all sites are not allowed,
   * only the session's sites open (the user can allow another site, then click again). During the agent's test, the
   * navigation is noted in the report instead. A site's page (siteFrames) shows no file of the session.
   * @param {Session} session @param {string} url @param {HTMLIFrameElement | null} frame the app frame it came from
   * @returns {boolean} whether a file of the session is shown in its place
   */
  #appGoes(session, url, frame) {
    if (this.#isOwn(url)) {
      const { path, file } = this.#appFile(session, new URL(url));
      if (frame && this.siteFrames.has(frame)) {
        if (session.panel.testing) session.panel.webLog?.push(`went to ${path}: not a file of the site`);
        else toast(`${path} is not a file of the site.`);
        return false;
      }
      if (session.panel.testing) {
        session.panel.webLog?.push(file ? `went to ${path} (a session file; the panel shows it to the user, `
          + "not during a test: test it with its own open_page)" : `went to ${path}, which is not a session file`);
      } else if (file) {
        void this.#show(session, path);
        return true;
      } else toast(`The app links to ${path}, which is not a file in this session.`);
      return false;
    }
    if (session.panel.testing) session.panel.webLog?.push(`opened ${url} (it opens in a new tab for the user; not during a test)`);
    else if (!navigator.userActivation?.isActive || document.activeElement !== session.panel.frame) toast(`The app tried to open ${url} without a click.`);
    else if (!this.#rules(session).allSites && !siteAllowed(new URL(url).hostname, this.#sitesOf(session))) {
      const site = siteOf(new URL(url).hostname);
      // the toast is removed when another session is shown, because its Allow applies to this session
      this.sessionToasts.add(toast(`${site} is not an allowed site.`, { action: { label: "Allow", run: () => {
        if (session !== this.session) return;
        void this.#changeRules(session, (now) => allowSite(now, site));
      } } }));
    } else window.open(url, "_blank", "noopener,noreferrer");
    return false;
  }

  /** Whether a URL is on this origin (an app's relative URL resolves to one). @param {string} url */
  #isOwn(url) {
    try {
      return new URL(url).origin === location.origin;
    } catch {
      return false;
    }
  }

  /**
   * The session files an app frame may load before its page is written: those its HTML names in elements that load
   * images, media, stylesheets and scripts (namedAssets), as #appFile resolves them, with the kinds of those elements.
   * None for a site's page, or for a version or a file in /trash shown read-only.
   * @param {Session} session @param {string} path @param {string} html @param {HTMLIFrameElement} frame
   * @returns {Promise<Map<string, Set<AssetKind>>>}
   */
  async #appAssets(session, path, html, frame) {
    /** @type {Map<string, Set<AssetKind>>} */
    const allow = new Map();
    if (this.siteFrames.has(frame) || frame.dataset.version) return allow;
    for (const [url, kind] of await namedAssets(html, /\.svg$/i.test(path), new URL(appAddress(path), location.origin))) {
      if (url.origin !== location.origin) continue; // another site: through the relay, under Web access
      const named = this.#appFile(session, url).path;
      allow.set(named, (allow.get(named) ?? new Set()).add(kind));
    }
    return allow;
  }

  /**
   * The session file an app references by a relative URL. The app's page is at /frames/app/<its path>, so "data.csv" in
   * "site/index.html" arrives as /frames/app/site/data.csv. It resolves to site/data.csv, or otherwise to data.csv (as
   * if the path were written from the top of the session's files).
   * @param {Session} session @param {URL} url @returns {{path: string, file: ReturnType<Store["get"]>}}
   */
  #appFile(session, url) {
    let asked = url.pathname.replace(/^\/frames\/app\//, "").replace(/^\/frames\//, "").replace(/^\//, "");
    try {
      asked = decodeURIComponent(asked);
    } catch { /* malformed escape; used unchanged */ }
    const exact = this.store.get(asked, session.id);
    if (exact) return { path: asked, file: exact };
    const shown = session.panel.shown ?? "";
    const folder = shown.includes("/") ? shown.slice(0, shown.lastIndexOf("/") + 1) : "";
    const top = folder && asked.startsWith(folder) ? this.store.get(asked.slice(folder.length), session.id) : null;
    return top ? { path: asked.slice(folder.length), file: top } : { path: asked, file: null };
  }

  /** The context window of a session's model, in tokens. @param {Session} [session] */
  #window(session = this.session) {
    return Number(this.#modelOf(session).context) || 32_768;
  }

  /** The request of a session's next step. @param {string} sessionId @param {import("../core/protocol.js").Item[]} items */
  #request(sessionId, items) {
    const c = this.#modelOfId(sessionId);
    const config = configOf(c);
    return { ...buildRequest({ model: config.model || MODEL_ID, system: systemPrompt(), items,
      tools: offeredTools(config), reasoningField: config.reasoning_field ?? null, modelId: config.model || MODEL_ID,
      vision: Boolean(config.vision), apiItems: c.api === "responses" }), ...effortBody(config.effort) };
  }

  /** How full a session's context is now. @param {Session} session */
  #fill(session) {
    const items = session.progress ?? session.state.items;
    return estimate(this.#request(/** @type {string} */ (session.id), items), session.ratio ?? 1);
  }

  /**
   * Runs before each step of a turn: a context that is nearly full is compacted, and the changes are sent to the agent
   * as a note. The compaction and the note are the turn's next items.
   * @param {Session} session @param {import("../core/protocol.js").Item[]} all @param {AbortSignal | undefined} signal
   */
  async #prepare(session, all, signal) {
    // reload its model and settings from the store (another tab may have changed them); the step uses them
    await this.store.refresh(/** @type {string} */ (session.id));
    if (this.session === session) this.#drawModel();
    const compaction = await this.#compactIfDue(session, all, signal);
    if (compaction) {
      signal?.throwIfAborted(); // Stop was pressed during the summary: discard it
      await this.store.setTold(/** @type {string} */ (session.id), null); // after it, the agent is told the full state again
    }
    const note = await this.#note(session, compaction ? [...all, compaction] : all);
    return [compaction, note];
  }

  /**
   * The note sent to the agent before its next step (runtime/state.js): the full state at a session's start and after a
   * compaction, otherwise what the user changed since the last note; null when nothing changed.
   * @param {Session} session @param {import("../core/protocol.js").Item[]} all
   * @returns {Promise<import("../core/protocol.js").NoteItem | null>}
   */
  async #note(session, all) {
    const id = /** @type {string} */ (session.id);
    // this note tells the agent what the user allowed meanwhile, so no resume is needed for it after the turn
    session.goOn = false;
    session.resume = false;
    session.toldAt = session.rulesAt;
    const now = stateOf(this.store, id);
    const restored = this.store.sessions.get(id)?.restored ?? []; // files the user restored since the last note
    const { text, label } = told(this.store.toldOf(id), now, this.store, id, restored);
    await this.store.setTold(id, now);
    await this.store.toldRestored(id, restored.length);
    return text ? { id: newId(), type: "note", text, label } : null;
  }

  /**
   * A compaction, when the context is full enough, else null.
   * @param {Session} session @param {import("../core/protocol.js").Item[]} all @param {AbortSignal | undefined} signal
   */
  async #compactIfDue(session, all, signal) {
    const since = all.findLastIndex((item) => item.type === "compaction" || item.type === "clear");
    const fresh = all.slice(since + 1);
    // Only once the model has taken a step since the last compaction (or clear), and has seen the images that tools
    // returned since its last step (a message's images stay after the summary with the message, core/openai.js).
    if (!fresh.some((item) => item.type === "assistant")) return null;
    const unseen = all.slice(all.findLastIndex((item) => item.type === "assistant") + 1);
    if (unseen.some((item) => item.type === "tool_result" && item.images?.length)) return null;
    const { total } = estimate(this.#request(/** @type {string} */ (session.id), all), session.ratio ?? 1);
    if (total < this.#window(session) * COMPACT_AT) return null;
    session.compacting = true;
    if (this.session === session) this.#draw();
    try {
      return await this.#compaction(session, all, signal, { auto: true });
    } finally {
      session.compacting = false; // "Compacting…" is removed when the turn draws the compaction (or ends, if it failed)
    }
  }

  /**
   * The session so far, summarized as a compaction item.
   * @param {Session} session @param {import("../core/protocol.js").Item[]} all @param {AbortSignal | undefined} signal
   * @param {{auto: boolean, focus?: string}} how
   * @returns {Promise<import("../core/protocol.js").CompactionItem>}
   */
  async #compaction(session, all, signal, { auto, focus = "" }) {
    const before = estimate(this.#request(/** @type {string} */ (session.id), all), session.ratio ?? 1).total;
    // The user's latest message without an answer is not summarized; it follows the summary unchanged (core/openai.js).
    const last = all.findLast((item) => item.type === "user");
    const answered = all.at(-1)?.type === "assistant" && /** @type {any} */ (all.at(-1)).tool_calls.length === 0;
    const keep = last && !answered ? last.id : "";
    const reserve = estimate(this.#request(/** @type {string} */ (session.id), last && keep ? [last] : []), session.ratio ?? 1).total;
    const c = this.#modelOf(session);
    const config = configOf(c);
    const summary = await summarize({ connection: c, items: all.filter((item) => item.id !== keep), model: config.model || MODEL_ID,
      extra: config.side_extra, signal, focus, contextWindow: this.#window(session), ratio: session.ratio ?? 1, reserve });
    return { id: newId(), type: "compaction", summary, tokens_before: Math.round(before), auto, ...(keep ? { keep } : {}) };
  }

  /**
   * Compacts a session now (the Compact button, or /compact). Returns whether the compaction started; it runs with the
   * session held, and messages written meanwhile are sent when it ends (#handoff).
   * @param {Session} session @param {string} focus @returns {boolean}
   */
  #compactNow(session, focus = "") {
    const limit = focusLimit(this.#window(session), session.ratio ?? 1);
    if (focus.length > limit) {
      toast(`Too long after /compact: ${focus.length.toLocaleString("en")} characters (max ${limit.toLocaleString("en")}).`,
        { error: true });
      return false;
    }
    if (this.#reserved(session)) {
      toast("The agent is working.");
      return false;
    }
    const cleared = session.state.items.findLastIndex((item) => item.type === "clear");
    if (!session.id || session.state.items.length === cleared + 1) { // nothing, or nothing since /clear
      toast("Nothing to compact.");
      return false;
    }
    if (session.state.items.at(-1)?.type === "compaction") {
      toast("The session was just compacted.");
      return false;
    }
    if (session.editing) {
      session.editing = undefined;
      session.chips = [];
      if (this.session === session) this.composer.setChips([]);
    }
    const controller = new AbortController();
    session.controller = controller;
    /** @type {() => void} */
    let ended = () => {};
    session.finished = new Promise((resolve) => (ended = resolve));
    session.compacting = true; // "Compacting…", until the compaction is drawn in its place
    this.#drawRail();
    if (this.session === session) this.#draw();
    void (async () => {
      try {
        const item = await this.#compaction(session, session.state.items, controller.signal, { auto: false, focus });
        controller.signal.throwIfAborted(); // Stop was pressed during the summary: discard it
        // The compaction is kept from this point. Clear the controller so Stop is no longer offered; saving holds the
        // session until the save ends.
        session.saving = true;
        if (session.controller === controller) session.controller = null;
        if (this.session === session) this.#draw();
        // Saved first, then used: if a save fails, the session continues without the compaction. If only saveItems
        // fails, the agent is told the full state again at its next step, which is harmless.
        const items = [...session.state.items, item];
        try {
          await this.store.setTold(/** @type {string} */ (session.id), null); // after it, the agent is told the full state again
          await this.store.saveItems(/** @type {string} */ (session.id), items, session.state.outcome);
        } finally {
          session.saving = false;
        }
        session.state.items = items;
        session.state.messages = messagesOf(items);
        if (this.session === session) this.transcript.stickToBottom();
      } catch (error) {
        if (!controller.signal.aborted) toast(`Could not compact: ${error instanceof Error ? error.message : error}`, { error: true });
      } finally {
        session.compacting = false;
        if (session.controller === controller) session.controller = null;
        ended();
      }
      // messages written meanwhile are sent now (all of them if Send now was used; else the next one, unless stopped)
      this.#handoff(session, controller.signal.aborted ? "stopped" : "done");
      this.#drawRail();
      if (this.session === session) this.#draw();
    })();
    return true;
  }

  /** Draws the ring in the header for how full the session's context is (its nodes stay; text and size are updated). */
  #drawContext() {
    const session = this.session;
    const items = session.progress ?? session.state.items;
    this.contextButton.hidden = !session.id || !items.length;
    if (this.contextButton.hidden) {
      if (this.contextPanel.matches(":popover-open")) this.contextPanel.hidePopover(); // it showed the previous session
      return;
    }
    const { total } = this.#fill(session);
    const share = Math.min(1, total / this.#window());
    const percent = Math.round(share * 100);
    const level = share >= COMPACT_AT ? "is-full" : share >= 0.5 ? "is-half" : "";
    const className = `ui-context ${level}`.trim();
    if (this.contextButton.className !== className) this.contextButton.className = className;
    this.contextButton.style.setProperty("--fill", String(share));
    const title = `Context: ${tokensText(total)} of ${tokensText(this.#window())} tokens (${percent}%)`;
    if (this.contextButton.title !== title) {
      this.contextButton.title = title;
      this.contextButton.setAttribute("aria-label", title);
    }
    setText(this.contextPercent, `${percent}%`);
    if (this.contextPanel.matches(":popover-open")) this.#fillContext();
  }

  /** Fills the context panel: built once, then its text, sizes and Compact's state are updated in place. */
  #fillContext() {
    const session = this.session;
    const items = session.progress ?? session.state.items;
    const { total, parts, imageCount } = this.#fill(session);
    const window = this.#window();
    const share = (/** @type {number} */ n) => `${Math.max(0, (n / window) * 100).toFixed(1)}%`;
    /** @type {[string, number, string][]} */
    const rows = [["Instructions and tools", parts.instructions, "a"], ["Session notes (NOTES.md)", parts.notes, "f"],
      ["Messages", parts.messages, "c"], ["Tool results", parts.results, "d"], [`Images (${imageCount} in view)`, parts.images, "e"]];
    if (!this.contextParts) {
      const compact = el("button", { type: "button", class: "button button-small" }, "Compact now");
      const models = el("button", { type: "button", class: "link-button ui-note", title: "Settings › Models" });
      models.addEventListener("click", () => {
        this.contextPanel.hidePopover();
        this.#modelsDialog();
      });
      compact.addEventListener("click", () => {
        this.contextPanel.hidePopover();
        this.#compactNow(this.session);
      });
      const segments = rows.map(([, , key]) => el("span", { class: `ui-seg ui-seg-${key}` }));
      const lines = rows.map(([, , key]) => el("li", {}, el("span", { class: `ui-dot ui-seg-${key}` }), el("span"), el("span")));
      const parts = { total: el("span"), share: el("span"), bar: el("div", { class: "ui-context-bar", role: "img" },
        ...segments, sized(el("span", { class: "ui-seg-limit", title: "Automatic compaction threshold" }), "left", `${COMPACT_AT * 100}%`)),
      segments, lines, note: el("p", { class: "ui-note" }), models, compact };
      this.contextParts = parts;
      this.contextPanel.replaceChildren(el("h2", {}, "Context"),
        el("p", { class: "ui-context-total" }, parts.total, parts.share), parts.bar,
        el("ul", { class: "ui-context-rows" }, ...lines), parts.note, el("div", { class: "ui-context-actions" }, models, compact));
    }
    const view = this.contextParts;
    setText(view.total, `${tokensText(total)} of ${tokensText(window)} tokens`);
    setText(view.share, ` · ${share(total)}`);
    view.bar.setAttribute("aria-label", `${share(total)} of the context is used`);
    rows.forEach(([label, n], i) => {
      const shown = i !== 1 || n > 0; // the notes, only when there are any
      view.segments[i].hidden = !shown;
      view.lines[i].hidden = !shown;
      view.segments[i].style.setProperty("width", share(n));
      setText(view.lines[i].children[1], label);
      setText(view.lines[i].children[2], tokensText(n));
    });
    const compactions = items.filter((item) => item.type === "compaction").length;
    setText(view.note, `Compacts at ${COMPACT_AT * 100}%. `
      + (compactions ? `Compacted ${compactions === 1 ? "once" : `${compactions} times`}. ` : "") + "/compact [what to keep]");
    setText(view.models, `${this.connection.name}${this.config.vision ? " · sees images" : ""}`);
    view.compact.disabled = this.#reserved(session);
  }

  /** The Storage dialog: what this browser stores, and a button to delete all sessions. */
  async #storageDialog() {
    let used = "";
    try {
      const { usage = 0, quota = 0 } = await navigator.storage.estimate();
      used = `Storage used: ${size(usage)} of ${size(quota)}`;
    } catch { /* not known */ }
    const sessions = this.store.sessions.size;
    const back = /** @type {HTMLElement | null} */ (document.activeElement);
    const close = el("button", { type: "button", class: sessions ? "button button-quiet" : "button button-primary" }, "Close");
    const wipe = sessions ? el("button", { type: "button", class: "button button-danger" }, "Delete all sessions including files") : null;
    const dialog = /** @type {HTMLDialogElement} */ (el("dialog", { class: "dialog", "aria-labelledby": "ui-storage-title" },
      el("div", { class: "dialog-form" }, el("h2", { id: "ui-storage-title" }, "Storage"), el("p", {}, `Sessions: ${sessions}`),
        used ? el("p", {}, used) : null, el("p", {}, "Models and credentials are not deleted with the sessions."),
        el("div", { class: "form-actions" }, close, wipe))));
    close.addEventListener("click", () => dialog.close());
    dialog.addEventListener("click", (event) => event.target === dialog && dialog.close());
    dialog.addEventListener("close", () => {
      dialog.remove();
      if (back?.isConnected) back.focus();
      this.rail.menuClosed();
    });
    wipe?.addEventListener("click", () => askDialog(document.body, { title: sessions === 1 ? "Delete 1 session?" : `Delete all ${sessions} sessions?`,
      confirm: "Delete all sessions including files", danger: true, body: "Their files are deleted too. This cannot be undone.",
      onConfirm: async () => {
        for (const session of this.open.values()) session.controller?.abort();
        await this.store.deleteAll();
        try {
          for (const key of Object.keys(localStorage)) if (key.startsWith("draft.")) localStorage.removeItem(key);
        } catch { /* no drafts stored */ }
        location.replace(location.pathname); // reload as a fresh page with no data
      } }));
    document.body.append(dialog);
    dialog.showModal();
    close.focus();
  }

  /** @param {File[]} files */
  async #attach(files) {
    for (const file of files.filter((one) => one.size > MAX_ATTACH)) {
      toast(`${file.name}: too large (${size(file.size)}, max ${size(MAX_ATTACH)})`, { error: true });
    }
    files = files.filter((one) => one.size <= MAX_ATTACH);
    if (!files.length) return;
    const session = await this.#started(files.length === 1 ? files[0].name : `${files.length} files`);
    const sessionId = /** @type {string} */ (session.id);
    const drawChips = () => {
      if (this.session === session) this.composer.setChips(session.chips);
    };
    for (const file of files) {
      const chip = { key: newId(), name: file.name, size: file.size, state: /** @type {const} */ ("uploading"), path: "" };
      session.chips = [...session.chips, chip];
      drawChips();
      try {
        const path = this.store.freePath(file.name.replace(/[\\/]/g, "_"), sessionId);
        const bytes = await file.arrayBuffer();
        await this.store.put(path, bytes, file.type, sessionId, null, false, { created: "Uploaded" });
        this.#reindex(sessionId);
        if (/\.xlsx$/i.test(path)) { // the model is told the sheets (read_xlsx reads the first unless one is named)
          const sheets = await sheetNames(bytes);
          if (sheets.length) await this.store.annotate(path, `sheets: ${sheets.map((name) => JSON.stringify(name)).join(", ")}`, sessionId);
        }
        if (!session.chips.some((one) => one.key === chip.key)) { // removed while it was read
          await this.store.remove(path, sessionId);
          continue;
        }
        session.chips = session.chips.map((one) => (one.key === chip.key ? { ...one, state: "ready", path } : one));
      } catch {
        session.chips = session.chips.map((one) => (one.key === chip.key ? { ...one, state: "failed" } : one));
      }
      drawChips();
    }
  }

  /**
   * Files dropped from outside the page are added to the session (#attach) when they are dropped on the file list (open)
   * or the message box (enabled); the zone is highlighted while they are over it. Files dropped anywhere else have no
   * effect: the browser neither opens nor downloads them. A drag that starts in the page or in an app it shows (an image,
   * a selection) never adds files; text dragged onto the message box is handled by the browser (it is inserted).
   */
  #listenForDrops() {
    let inside = false; // a drag that started in this page, or in an app shown in the panel
    document.addEventListener("dragstart", (event) => {
      setTimeout(() => { inside = !event.defaultPrevented; }); // a drag that a handler cancelled gets no dragend
    }, true);
    document.addEventListener("dragend", () => { inside = false; }, true);
    addEventListener("message", (event) => { // the app frame's harness reports drags inside it (frames/app.html)
      if (event.data?.frameApp !== 1 || event.data.type !== "drag") return;
      if ([...this.open.values(), this.session].some((one) => one.panel.frame?.contentWindow === event.source)) inside = event.data.on === true;
    });
    /** @param {DragEvent} event @returns {HTMLElement | null} the zone under the drag that accepts files */
    const zoneOf = (event) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return null;
      const files = this.filesPane;
      if (files.contains(target) && !files.inert && this.shell.classList.contains("files-open")) return files;
      const box = this.composer.element;
      if (box.contains(target) && !box.closest("[inert]") && !this.composer.attach.disabled) return box;
      return null;
    };
    /** @type {HTMLElement | null} */
    let shown = null;
    /** @param {HTMLElement | null} zone */
    const show = (zone) => {
      if (zone === shown) return;
      shown?.classList.remove("is-drop-target");
      zone?.classList.add("is-drop-target");
      shown = zone;
    };
    // No pointer events reach the page while a drag is in progress, so a pointer move or press in the page means every
    // drag has ended (its dragend may never arrive here: a drag from a frame, or from an element removed meanwhile).
    const ended = () => {
      inside = false;
      show(null);
    };
    document.addEventListener("pointermove", ended, { capture: true, passive: true });
    document.addEventListener("pointerdown", ended, { capture: true, passive: true });
    /** @param {DragEvent} event @returns {HTMLElement | null | undefined} the zone that accepts the files; undefined: the browser handles it */
    const taker = (event) => {
      const zone = zoneOf(event);
      const files = Boolean(event.dataTransfer?.types.includes("Files"));
      if (!files && zone === this.composer.element) return undefined;
      return files && !inside ? zone : null;
    };
    document.addEventListener("dragover", (event) => {
      const zone = taker(event);
      if (zone === undefined) return show(null);
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = zone ? "copy" : "none";
      show(zone);
    });
    document.addEventListener("dragleave", (event) => {
      if (!event.relatedTarget) show(null); // out of the window, or into a frame
    });
    document.addEventListener("drop", (event) => {
      const zone = taker(event);
      show(null);
      inside = false;
      if (zone === undefined) return;
      event.preventDefault();
      if (zone && event.dataTransfer?.files.length) void this.#attach([...event.dataTransfer.files]);
    });
    document.addEventListener("paste", (event) => {
      if (event.defaultPrevented) return; // the composer handled it
      const files = [...(event.clipboardData?.files ?? [])];
      if (event.clipboardData?.getData("text/plain")) return; // text, even when an image of it is included
      if (files.length) {
        event.preventDefault();
        void this.#attach(files);
      }
    });
  }

  /**
   * Draws the session's file list: its files (NOTES.md first), then the folder /tmp with the agent's working files
   * (tmp/), then the folder /trash with the deleted files; each folder is closed until the user opens it
   * (session.tmpOpen, session.trashOpen) and shown only while it holds any. Each file is one line: an icon, its name
   * (the end of a long name's stem is cut, its extension stays) and ⋯ with its actions; the rest is in its tooltip.
   * While one of its menus or dialogs is open, or a press on it lasts, the list is not redrawn (#filesFree redraws it
   * after). A redraw keeps the focus on the same file or folder, or on the file next to one that is gone. While a
   * file's version history is open, it is shown in the list's place (#drawHistory).
   */
  #drawFiles() {
    const inHistory = Boolean(this.history);
    this.filesHead.hidden = inHistory;
    this.fileRows.hidden = inHistory;
    this.historyView.hidden = !inHistory;
    if (inHistory) void this.#drawHistory();
    if (this.filesDialog || this.filesPress.pressed || (this.menus.open && this.fileRows.contains(this.menus.open.button))) {
      this.filesStale = true;
      return;
    }
    this.filesStale = false;
    const session = this.session;
    const { panel } = session;
    const version = panel.version;
    const all = this.store.list();
    const tmp = all.filter((file) => file.path.startsWith("tmp/"));
    const files = all.filter((file) => !file.path.startsWith("tmp/"));
    const trash = this.store.listTrash(session.id);
    if (!tmp.length) session.tmpOpen = false;
    if (!trash.length) session.trashOpen = false;
    /** @type {HTMLElement} */ (this.sideToggle.querySelector(".files-count")).textContent = files.length ? String(files.length) : "";
    /** @type {HTMLElement} */ (this.filesTitle.querySelector(".ui-count")).textContent = files.length ? ` (${files.length})` : "";
    // what had the focus in the list: a file's name or ⋯, or a folder's control; and the rows in the order shown
    const active = document.activeElement instanceof HTMLElement && this.fileRows.contains(document.activeElement)
      ? document.activeElement : null;
    const was = active && {
      key: /** @type {HTMLElement | null} */ (active.closest("li.ui-file"))?.dataset.key ?? null,
      folder: /** @type {HTMLElement | null} */ (active.closest("li.ui-folder"))?.dataset.folder ?? null,
      control: active.classList.contains("ui-file-more") ? "more" : active.classList.contains("ui-empty-trash") ? "empty"
        : active.classList.contains("ui-folder-toggle") ? "toggle" : "name" };
    const order = [...this.fileRows.querySelectorAll("li.ui-file")].map((li) => /** @type {HTMLElement} */ (li).dataset.key ?? "");
    // an action runs only while its session is shown (#openSession closes the menu of the session left)
    const act = (/** @type {() => void} */ run) => () => { if (this.session === session) run(); };
    const hasVersions = (/** @type {string | undefined} */ fileId) => this.store.versionCount(session.id, fileId) > 0;
    /**
     * @param {{path: string, size: number, modified: number}} file @param {string} key @param {boolean} shown
     * @param {() => void} onOpen @param {[string, () => void][]} entries
     */
    const row = (file, key, shown, onOpen, entries) => {
      const name = file.path.startsWith("tmp/") ? file.path.slice(4) : file.path;
      const [stem, ext] = nameParts(name);
      const about = [file.path, file.path === NOTES ? "Session notes" : null, `Size: ${size(file.size)}`,
        `Updated: ${text.dateTime(file.modified)}`].filter(Boolean).join("\n");
      const open = el("button", { type: "button", class: "ui-file-name", title: about },
        el("span", { class: "ui-file-stem" }, stem), ext ? el("span", { class: "ui-file-ext" }, ext) : null);
      open.addEventListener("click", act(onOpen));
      const more = el("button", { type: "button", class: "ui-file-more", "aria-label": `File actions: ${name}` }, icon("more"));
      const actions = menu(entries.map(([label, run]) => [label, act(run)]));
      this.menus.wire(more, actions);
      // data-path only on a file of the session: a file in /trash may have the same path
      return el("li", { class: `ui-file menu-anchor${shown ? " is-shown" : ""}`, ...(key.startsWith("file:") ? { "data-path": file.path } : {}), "data-key": key },
        icon("file"), open, more, actions);
    };
    const live = (/** @type {import("../runtime/store.js").StoredFile} */ file) => {
      const working = file.path.startsWith("tmp/");
      /** @type {[string, () => void][]} */
      const entries = [
        ...(working ? /** @type {[string, () => void][]} */ ([["Copy to Files", () => void this.#copyToFiles(session, file.path)]]) : []),
        ...(!working && file.fileId && hasVersions(file.fileId)
          ? /** @type {[string, () => void][]} */ ([["Version history", () => this.#openHistory(session, /** @type {string} */ (file.fileId), file.path)]]) : []),
        ["Download", () => this.#download(file.path)],
        ["Delete", () => (working ? this.#askRemove(session, file.path) : void this.#trash(session, file.path))],
      ];
      const shown = file.path === panel.shown && (!version || version.fileId === file.fileId);
      return row(file, `file:${file.path}`, shown, () => this.#openFile(file.path), entries);
    };
    const trashed = (/** @type {import("../runtime/store.js").Trashed} */ one) => {
      /** @type {[string, () => void][]} */
      const entries = [
        ["Restore", () => void this.#restoreTrashed(session, one.fileId)],
        ...(hasVersions(one.fileId) ? /** @type {[string, () => void][]} */ ([["Version history", () => this.#openHistory(session, one.fileId, one.path)]]) : []),
        ["Download", () => save(one.path.split("/").pop() || "file", new Blob([one.blob], { type: one.type || "application/octet-stream" }))],
        ["Delete permanently", () => this.#askDeleteForever(session, one)],
      ];
      return row(one, `trash:${one.fileId}`, version?.fileId === one.fileId, () => void this.#openVersion(session, one.fileId, null), entries);
    };
    /**
     * A folder: a line that opens and closes it (with an action beside it, if any), and its files under it.
     * @param {"tmp" | "trash"} name @param {HTMLElement[]} rows @param {boolean} open @param {boolean} holds the file
     *   shown is in it while it is closed @param {() => void} flip @param {HTMLElement | null} [extra]
     */
    const folder = (name, rows, open, holds, flip, extra = null) => {
      const toggle = el("button", { type: "button", class: `ui-folder-toggle ui-${name}-toggle${holds ? " is-holding" : ""}`,
        "aria-expanded": String(open), "aria-controls": `ui-${name}-files` },
      el("span", { class: "ui-caret", "aria-hidden": "true" }, open ? "▾" : "▸"), `/${name}`, el("span", { class: "ui-count" }, ` (${rows.length})`));
      toggle.addEventListener("click", flip);
      return el("li", { class: `ui-folder ui-${name}`, "data-folder": name }, el("div", { class: "ui-folder-head" }, toggle, extra),
        el("ul", { class: "ui-folder-files", id: `ui-${name}-files`, hidden: !open }, ...rows));
    };
    const tmpFolder = tmp.length ? folder("tmp", tmp.map(live), Boolean(session.tmpOpen),
      !session.tmpOpen && !version && Boolean(panel.shown?.startsWith("tmp/")), () => {
        session.tmpOpen = !session.tmpOpen;
        this.#drawFiles();
      }) : null;
    let trashFolder = null;
    if (trash.length) {
      const empty = el("button", { type: "button", class: "button button-small button-quiet ui-empty-trash", hidden: !session.trashOpen }, "Empty trash");
      empty.addEventListener("click", act(() => this.#askEmptyTrash(session)));
      trashFolder = folder("trash", trash.map(trashed), Boolean(session.trashOpen),
        !session.trashOpen && Boolean(version && trash.some((one) => one.fileId === version.fileId)), () => {
          session.trashOpen = !session.trashOpen;
          this.#drawFiles();
        }, empty);
    }
    // the session's notes (NOTES.md) first: the agent always reads it
    const ordered = [...files.filter((file) => file.path === NOTES), ...files.filter((file) => file.path !== NOTES)];
    this.fileRows.replaceChildren(...(ordered.length ? ordered.map(live) : [el("li", { class: "ui-note ui-files-empty" }, "No files yet")]),
      ...(tmpFolder ? [tmpFolder] : []), ...(trashFolder ? [trashFolder] : []));
    if (was) this.#filesFocus(was, order);
  }

  /**
   * Puts the focus back after the file list was redrawn: on the same control of the same file or folder; for a file
   * that is gone, on the next file shown (else the one before it), else on its folder; else on the last file shown,
   * else on a folder, else on Add.
   * @param {{key: string | null, folder: string | null, control: string}} was @param {string[]} order the rows as shown before
   */
  #filesFocus(was, order) {
    const rowOf = (/** @type {string} */ key) => /** @type {HTMLElement | null} */ (this.fileRows.querySelector(`li.ui-file[data-key="${CSS.escape(key)}"]`));
    const folderOf = (/** @type {string | null} */ name) => (name ? this.fileRows.querySelector(`li.ui-folder[data-folder="${name}"]`) : null);
    const seen = (/** @type {Element | null | undefined} */ element) => (element instanceof HTMLElement && this.#inSight(element) ? element : null);
    /** @type {Element | null | undefined} */
    let to = null;
    if (was.control === "toggle" || was.control === "empty") {
      const folder = folderOf(was.folder);
      to = seen(folder?.querySelector(was.control === "empty" ? ".ui-empty-trash" : ".ui-folder-toggle")) ?? seen(folder?.querySelector(".ui-folder-toggle"));
    } else {
      const same = was.key ? rowOf(was.key) : null;
      if (same && this.#inSight(same)) to = same.querySelector(was.control === "more" ? ".ui-file-more" : ".ui-file-name");
      if (!to) {
        const at = was.key ? order.indexOf(was.key) : -1;
        const near = [...order.slice(at + 1), ...order.slice(0, Math.max(at, 0)).reverse()];
        to = near.map(rowOf).find((li) => li && this.#inSight(li))?.querySelector(".ui-file-name") ?? seen(folderOf(was.folder)?.querySelector(".ui-folder-toggle"));
      }
    }
    if (!to) {
      const rows = [...this.fileRows.querySelectorAll("li.ui-file")].filter((li) => this.#inSight(li));
      to = rows.at(-1)?.querySelector(".ui-file-name")
        ?? [...this.fileRows.querySelectorAll(".ui-folder-toggle")].find((one) => this.#inSight(one)) ?? this.addFiles;
    }
    /** @type {HTMLElement} */ (to).focus();
  }

  /** Redraws the file list if it changed while one of its menus or dialogs was open, or a press lasted (#drawFiles). */
  #filesFree() {
    if (this.filesStale) queueMicrotask(() => this.filesStale && this.#drawFiles());
  }

  /**
   * A dialog of the file list; the list is not redrawn while it is open (#drawFiles), and is redrawn when it closes.
   * @param {Omit<Parameters<typeof askDialog>[1], "afterClose">} options
   */
  #filesAsk(options) {
    const dialog = askDialog(document.body, { ...options,
      afterClose: () => {
        if (this.filesDialog !== dialog) return; // closed by a session switch, which drew the list (#openSession)
        this.filesDialog = null;
        this.#filesFree();
      } });
    this.filesDialog = dialog;
  }

  /**
   * Delete in a working file's menu (tmp/): asks first, as the file is deleted at once (not while the agent tests it).
   * @param {Session} session @param {string} path
   */
  #askRemove(session, path) {
    if (session.panel.testing && session.panel.shown === path) {
      toast("The agent is testing this file.");
      return;
    }
    this.#filesAsk({ title: `Delete ${path}?`, confirm: "Delete", danger: true, onConfirm: () => this.#removeFile(session, path) });
  }

  /**
   * Delete in a file's menu (not a working file): the file goes to /trash at once, from where it can be restored (not
   * while the agent tests it). @param {Session} session @param {string} path
   */
  async #trash(session, path) {
    if (session.panel.testing && session.panel.shown === path) {
      toast("The agent is testing this file.");
      return;
    }
    this.#release(session, path);
    if (!session.id || !(await this.store.trashFile(path, session.id))) return;
    this.#reindex(session.id);
    toast(`Moved ${path} to /trash.`);
  }

  /** Restore in the menu of a file in /trash. @param {Session} session @param {string} fileId */
  async #restoreTrashed(session, fileId) {
    const file = await this.store.restoreTrashed(fileId, session.id);
    if (file) await this.#restored(session, file, { path: file.path, trash: true });
  }

  /**
   * After the user restored a file: a version of it shown is replaced by the file, the agent is told at its next step
   * (runtime/state.js), and a toast says so.
   * @param {Session} session @param {import("../runtime/store.js").StoredFile} file
   * @param {import("../runtime/store.js").Restored} restored
   */
  async #restored(session, file, restored) {
    if (!session.id) return;
    if (session.panel.version?.fileId === file.fileId) {
      session.panel.version = null;
      if (session === this.session) await this.#show(session, file.path);
    }
    this.#reindex(session.id);
    toast(`Restored ${file.path}.`);
    await this.store.noteRestored(session.id, restored);
  }

  /** Delete permanently in the menu of a file in /trash: asks first. @param {Session} session @param {import("../runtime/store.js").Trashed} one */
  #askDeleteForever(session, one) {
    this.#filesAsk({ title: `Permanently delete ${one.path} and its version history? This cannot be undone.`,
      confirm: "Delete permanently", danger: true,
      // nothing is deleted if it was restored meanwhile (in another tab); a version of it shown ends (#versionGone)
      onConfirm: async () => {
        if (await this.store.deleteTrashedPermanently(one.fileId, session.id)) this.#versionGone(session);
      } });
  }

  /** Empty trash, beside the open folder /trash: asks first. @param {Session} session */
  #askEmptyTrash(session) {
    this.#filesAsk({ title: "Permanently delete all files in /trash? This cannot be undone.", confirm: "Empty trash", danger: true,
      onConfirm: async () => {
        if (await this.store.emptyTrash(session.id)) this.#versionGone(session);
      } });
  }

  /** A version shown is no longer shown (it is deleted): the panel shows nothing. @param {Session} session */
  #endVersion(session) {
    session.panel.version = null;
    this.#setShown(session, null, null);
    session.panel.host.replaceChildren(el("p", { class: "ui-hint" }, HINT));
  }

  /**
   * A version shown that no longer exists (deleted permanently or pruned, or a file in /trash restored or deleted, in
   * another tab): the panel shows the file as it is now, else nothing, and the version history of a file that no longer
   * exists closes. The focus, if it was in the panel and is no longer visible, moves to Add (else to the panel).
   * @param {Session} session
   */
  #versionGone(session) {
    const version = session.panel.version;
    if (!version || !session.id) return;
    const trashed = this.store.listTrash(session.id).some((one) => one.fileId === version.fileId);
    if (version.id === null ? trashed : this.store.hasVersion(session.id, version.id)) return;
    const focused = session === this.session && this.side.contains(document.activeElement);
    const live = this.store.list(session.id).find((file) => file.fileId === version.fileId);
    session.panel.version = null;
    if (live) void this.#show(session, live.path);
    else {
      this.#endVersion(session);
      if (!trashed && this.history?.fileId === version.fileId) {
        this.history = null;
        this.#drawFiles(); // the list again before the focus moves (Add is in it)
      }
    }
    if (session !== this.session) return;
    this.#drawAppBar();
    if (focused && !(document.activeElement instanceof HTMLElement && this.#inSight(document.activeElement))) {
      (this.#inSight(this.addFiles) ? this.addFiles : this.side).focus();
    }
  }

  /**
   * Shows a file's version history in the file pane, in place of the file list, until Back to files or until another
   * session is shown. open: opens the pane; focus: moves the focus to Back to files.
   * @param {Session} session @param {string} fileId @param {string} path @param {{open?: boolean, focus?: boolean}} [options]
   */
  #openHistory(session, fileId, path, { open = true, focus = true } = {}) {
    if (session !== this.session) return;
    this.history = { session, fileId, path };
    if (open) this.#openFiles(true);
    this.#drawFiles();
    if (focus) this.historyBack.focus();
  }

  /** Back to files: the file list again, with the focus on the file's ⋯ (else its folder, else Add). */
  #closeHistory() {
    const history = this.history;
    if (!history) return;
    const focused = this.historyView.contains(document.activeElement);
    this.history = null;
    this.#drawFiles();
    if (!focused) return;
    const live = this.store.list(history.session.id).find((file) => file.fileId === history.fileId);
    const row = this.fileRows.querySelector(`li.ui-file[data-key="${CSS.escape(live ? `file:${live.path}` : `trash:${history.fileId}`)}"]`);
    const to = row && this.#inSight(row) ? row.querySelector(".ui-file-more")
      : this.fileRows.querySelector(`li.ui-folder[data-folder="${live ? "tmp" : "trash"}"] .ui-folder-toggle`);
    (/** @type {HTMLElement | null} */ (to) ?? this.addFiles).focus();
  }

  /**
   * Draws the version history shown (#openHistory): the file as it is now ("Current"), or as it was deleted when it is
   * in /trash, then its versions, newest first, under the day of each; each with its time, size and change lines. The
   * entry shown in the panel is marked. Rows that did not change stay (a click in progress is kept, dom.js keyRows).
   * The history closes when the file no longer exists.
   */
  async #drawHistory() {
    const history = this.history;
    if (!history) return;
    const drawn = ++this.historyDrawn;
    const { session, fileId } = history;
    const live = this.store.list(session.id).find((file) => file.fileId === fileId) ?? null;
    const trashed = live ? null : this.store.listTrash(session.id).find((one) => one.fileId === fileId) ?? null;
    const head = live ?? trashed;
    if (!head || !session.id) { // deleted permanently
      const focused = this.historyView.contains(document.activeElement);
      this.history = null;
      this.#drawFiles();
      if (focused) this.addFiles.focus();
      return;
    }
    history.path = head.path;
    this.historyName.textContent = head.path;
    this.historyName.title = head.path;
    const versions = await this.store.listVersions(session.id, fileId);
    if (drawn !== this.historyDrawn || this.history !== history) return;
    /** @type {{id: number | null | "current", modified: number, size: number, changes: string[]}[]} */
    const entries = [{ id: live ? "current" : null, modified: head.modified, size: head.size, changes: head.changes ?? [] },
      ...versions.map((one) => ({ id: one.id, modified: one.modified, size: one.size, changes: one.changes ?? [] }))];
    const dayOf = (/** @type {number} */ ms) => new Date(ms).toDateString();
    const now = new Date();
    const today = dayOf(now.getTime());
    const yesterday = dayOf(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).getTime());
    /** @type {Map<string, () => HTMLElement>} */
    const makers = new Map();
    for (const entry of entries) {
      const day = dayOf(entry.modified);
      const name = day === today ? text.periodToday : day === yesterday ? text.periodYesterday : text.date(entry.modified);
      const dayKey = `day:${day}:${name}`;
      if (!makers.has(dayKey)) makers.set(dayKey, () => el("li", { class: "ui-history-day" }, name));
      makers.set(`${entry.id}|${entry.modified}|${entry.size}|${entry.changes.join("\n")}|${live?.path ?? ""}`,
        () => this.#historyEntry(session, fileId, entry, live?.path ?? null));
    }
    const { panel } = session;
    keyRows(this.historyRows, [...makers.keys()], (key) => /** @type {() => HTMLElement} */ (makers.get(key))(), {
      update: (row) => {
        const id = row.dataset.entry;
        if (id === undefined) return;
        const shown = id === "current" ? !panel.version && panel.shown === live?.path
          : panel.version?.fileId === fileId && String(panel.version.id) === id;
        row.classList.toggle("is-active", shown);
        row.firstElementChild?.setAttribute("aria-current", String(shown));
      },
      away: () => this.historyBack.focus(),
    });
  }

  /**
   * An entry of the version history: its time, size and change lines; "Current" for the file as it is now. A click
   * shows it in the panel (a version or a file in /trash read-only).
   * @param {Session} session @param {string} fileId @param {{id: number | null | "current", modified: number, size: number,
   *   changes: string[]}} entry @param {string | null} path the file's path now, if it is not in /trash
   */
  #historyEntry(session, fileId, entry, path) {
    const button = el("button", { type: "button", class: "ui-history-item" },
      el("span", { class: "ui-history-top" }, el("span", { class: "ui-history-time" }, text.time(entry.modified)),
        el("span", { class: "ui-history-size" }, size(entry.size)),
        entry.id === "current" ? el("span", { class: "ui-history-badge" }, "Current") : null),
      ...(entry.changes.length ? [el("span", { class: "ui-history-changes" }, ...entry.changes.map((line) => el("span", { class: "ui-history-change" }, line)))] : []));
    button.addEventListener("click", () => {
      if (this.session !== session) return;
      if (entry.id !== "current") void this.#openVersion(session, fileId, entry.id);
      else if (path) this.#openFile(path);
    });
    return el("li", { class: "ui-history-entry", "data-entry": String(entry.id) }, button);
  }

  /** The user opens a version (or a file in /trash, id null): the preview opens with it. @param {Session} session
   * @param {string} fileId @param {number | null} id */
  async #openVersion(session, fileId, id) {
    session.side = true;
    this.#openSide(true);
    await this.#showVersion(session, fileId, id);
  }

  /**
   * Shows a version of a file read-only in the panel (panel.version), or a file in /trash as it was deleted (id null).
   * Returns whether it is shown (false: it no longer exists, or the agent is testing in the panel).
   * @param {Session} session @param {string} fileId @param {number | null} id
   */
  async #showVersion(session, fileId, id) {
    if (session.panel.testing) {
      toast("The agent is testing the app.");
      return false;
    }
    const record = id === null ? this.store.listTrash(session.id).find((one) => one.fileId === fileId) ?? null : await this.store.getVersion(id);
    if (!record || record.fileId !== fileId || record.session !== session.id) return false;
    /** @type {ArrayBuffer} */
    let bytes;
    try {
      bytes = await record.blob.arrayBuffer();
    } catch {
      return false; // deleted meanwhile
    }
    if (session.panel.testing) return false;
    session.panel.version = { fileId, path: record.path, id, modified: record.modified, bytes, type: record.type, size: record.size,
      ...(record.external ? { external: true } : {}), ...("deletedAt" in record ? { deletedAt: record.deletedAt } : {}) };
    session.panel.shows++; // a page still being prepared (#showPage) is not shown over the version
    await this.#show(session, record.path);
    return true;
  }

  /** Restore in the bar over a version or a file in /trash shown: restores it, and the panel shows the file. */
  async #restoreShown() {
    const session = this.session;
    const version = session.panel.version;
    if (!version || !session.id) return;
    const focused = this.versionBar.contains(document.activeElement);
    const file = version.id === null ? await this.store.restoreTrashed(version.fileId, session.id)
      : await this.store.restoreVersion(version.fileId, version.id, session.id);
    if (!file) {
      toast(`${version.path} no longer exists.`);
      return;
    }
    await this.#restored(session, file, version.id === null ? { path: file.path, trash: true }
      : { path: file.path, when: text.dateTime(version.modified) });
    if (focused) this.side.focus(); // the bar is hidden now
  }

  /** Back to current in the bar over a version shown: the panel shows the file as it is now. */
  #backToCurrent() {
    const session = this.session;
    const version = session.panel.version;
    if (!version) return;
    const focused = this.versionBar.contains(document.activeElement);
    const live = this.store.list(session.id).find((file) => file.fileId === version.fileId);
    session.panel.version = null;
    if (live) void this.#show(session, live.path);
    else this.#endVersion(session);
    if (focused) this.side.focus(); // the bar is hidden now
  }

  /** Copies a working file (tmp/x) to the session's files (as x, or as x (2) if x exists). @param {Session} session @param {string} path */
  async #copyToFiles(session, path) {
    const file = session.id ? this.store.get(path, session.id) : null;
    if (!file || !session.id) return;
    const to = this.store.freePath(path.replace(/^(tmp\/)+/, ""), session.id);
    await this.store.put(to, file.bytes.slice(0), file.type, session.id, null, Boolean(file.external), { created: "Copied from /tmp" }); // a site's page stays external
    this.#reindex(session.id);
    toast(`Copied to Files: ${to}`);
  }

  /** @param {string} path */
  #download(path) {
    const file = this.store.get(path);
    if (file) this.#saveContent(path, file);
  }

  /** Download in the panel's bar: what the panel shows (a version shown, else the file). */
  #downloadShown() {
    const path = this.session.panel.shown;
    const file = path ? this.#contentOf(this.session, path) : null;
    if (path && file) this.#saveContent(path, file);
  }

  /** @param {string} path @param {{bytes: ArrayBuffer, type: string}} file */
  #saveContent(path, file) {
    save(path.split("/").pop() || "file", new Blob([file.bytes], { type: file.type || "application/octet-stream" }));
  }

  /**
   * What the panel shows for a path: the version shown read-only (panel.version), else the session's file.
   * @param {Session} session @param {string} path
   * @returns {{type: string, size: number, bytes: ArrayBuffer, modified: number, external?: boolean} | null}
   */
  #contentOf(session, path) {
    const version = session.panel.version;
    if (version && version.path === path) return version;
    return session.id ? this.store.get(path, session.id) : null;
  }

  /**
   * Saves a session as a file on the user's computer. "session" (JSON): the session's stored data, namely its settings,
   * its model, its context (the next request as the API receives it: system prompt, tools, messages), every item (each
   * step's and tool call's times and tokens in stats), and its files' names and sizes.
   * "context" (text): the model's input at its next step, unchanged (contextText).
   * @param {{id: string, title: string}} meta @param {"session" | "context"} kind
   */
  async #export(meta, kind) {
    // as stored now (another tab may have run a turn since), or the current items while a turn runs here
    await this.store.refresh(meta.id);
    const held = this.open.get(meta.id) ?? (this.session.id === meta.id ? this.session : null);
    const items = held?.controller ? held.progress ?? held.state.items : await this.store.transcript(meta.id);
    const c = this.#modelOfId(meta.id);
    const base = meta.title.replace(/[\\/:*?"<>|]+/g, "_").trim().slice(0, 80) || "session";
    if (kind === "context") {
      const text = contextText(this.#request(meta.id, items), c.api === "responses", configOf(c).reasoning_field);
      return save(`${base}.context.txt`, new Blob([text], { type: "text/plain" }));
    }
    const request = this.#request(meta.id, items);
    const out = { exported_at: new Date().toISOString(), session: this.store.sessions.get(meta.id) ?? meta,
      model: { name: c.name, model: c.model, context: c.context, vision: c.vision, api: c.api ?? "chat", effort: effortOf(c)?.value ?? "" },
      context: c.api === "responses" ? toResponses(request) : request, // the next request as the model's API receives it
      items, files: (await this.store.keptFiles(meta.id)).map(({ bytes: _, ...file }) => file) };
    save(`${base}.session.json`, new Blob([JSON.stringify(out, null, 2)], { type: "application/json" }));
  }

  /** Draws the bar above the app: the item shown in the session shown, and its app's errors. */
  #drawAppBar() {
    const { panel } = this.session;
    const n = new Set(panel.errors).size;
    const version = panel.version;
    this.errorBar.hidden = !n || Boolean(version); // Fix sends errors of the file as it is now
    this.versionBar.hidden = !version;
    if (version) {
      const trashed = version.id === null;
      this.versionText.textContent = trashed ? `In trash (deleted ${text.dateTime(version.deletedAt ?? 0)})`
        : `Viewing version from ${text.dateTime(version.modified)}`;
      this.versionRestore.textContent = trashed ? "Restore" : "Restore this version";
      this.versionBack.hidden = trashed || !this.store.list(this.session.id).some((file) => file.fileId === version.fileId);
    }
    this.errorButton.textContent = `${n} ${n === 1 ? "error" : "errors"} · Fix`;
    this.shownName.textContent = panel.shown ?? "Nothing shown yet";
    // HTML, SVG and Markdown have a preview and a source view (slots 1 and 2); other files have neither.
    const viewed = Boolean(panel.shown && SOURCE.test(panel.shown));
    const code = Boolean(panel.code);
    this.downloadShown.hidden = !panel.shown;
    this.reload.hidden = !viewed;
    this.codeButton.hidden = !viewed;
    this.expand.hidden = !panel.shown;
    const back = code ? "Show preview" : "Reload";
    if (this.reload.title !== back) {
      this.reload.replaceChildren(icon(code ? "play" : "retry"));
      this.reload.title = back;
      this.reload.setAttribute("aria-label", back);
    }
    this.codeButton.setAttribute("aria-pressed", String(code));
    this.#drawBlocked();
    this.#drawFiles();
  }

  /**
   * Draws the bar under the app bar for the session shown: the sites refused for its app's own loads (a site's page, or
   * an app the user runs), each with Allow. A site the agent requested is left out while the asks above the message box
   * are visible (#asksInSight); the user decides on it there, where Allow tells the agent. When the asks are hidden
   * (Maximize, or the preview over the session on a narrow screen), the bar offers the site, and its Allow acts as the
   * ask's Allow (#allowSites). Any other Allow here only changes the session's rules; the agent does not restart.
   * Reload runs the app again (not during a test).
   */
  #drawBlocked() {
    const session = this.session;
    const { panel } = session;
    const rules = this.#rules(session);
    const sites = this.#sitesOf(session);
    const focused = this.blockedBar.contains(document.activeElement) ? document.activeElement : null;
    const allowed = (/** @type {string} */ site) => rules.allSites || siteAllowed(site, sites);
    const asks = this.#asksInSight();
    const left = [...panel.blocked.keys()].filter((site) => !allowed(site) && !(asks && session.asks.has(site)));
    panel.blockedAllowed = [...panel.blocked.keys()].some(allowed);
    this.blockedBar.hidden = !left.length && !panel.blockedAllowed;
    const n = left.length;
    this.blockedSummary.textContent = `${n} blocked ${n === 1 ? "site" : "sites"} — page may be incomplete`;
    this.blockedToggle.hidden = !n;
    this.blockedStatus.hidden = Boolean(n);
    this.blockedToggle.setAttribute("aria-expanded", String(Boolean(panel.blockedOpen)));
    this.blockedList.hidden = !panel.blockedOpen || !n;
    this.blockedReload.hidden = !panel.blockedAllowed || Boolean(panel.testing);
    const prefix = `${session.uid}/`;
    keyRows(this.blockedList, left.map((site) => prefix + site), (key) => {
      const site = key.slice(prefix.length);
      const allow = el("button", { type: "button", class: "button button-small" }, "Allow");
      allow.addEventListener("click", () => {
        if (session.asks.has(site)) {
          this.#allowSites(session, [site]); // the agent requested it too: the agent is told, as with the ask's Allow
          return;
        }
        this.#changeRules(session, (now) => allowSite(now, site))
          .catch((error) => toast(error instanceof Error ? error.message : String(error), { error: true }));
      });
      return el("li", { class: "ui-blocked-site" }, el("span", {}, site), allow);
    }, { away: () => this.#blockedAway() });
    // the focus was on a control of the bar that is gone or hidden now (the bar after Reload, the toggle with no site left)
    if (focused && !this.#inSight(focused)) this.#blockedAway();
  }

  /** Moves the focus from a removed control of the bar to the next visible control of the bar, else to the preview. */
  #blockedAway() {
    const next = [this.blockedReload, this.blockedToggle, this.reload].find((one) => this.#inSight(one));
    (next ?? this.side).focus();
  }

  /** Whether an element is in the document and rendered (not hidden, nor inside a hidden element). @param {Element} element */
  #inSight(element) {
    return element.isConnected && element.getClientRects().length > 0;
  }

  /** Whether the asks above the message box are visible: not under Maximize, and not under the preview on a narrow screen. */
  #asksInSight() {
    return !this.shell.classList.contains("ui-expanded")
      && !(this.shell.classList.contains("side-open") && window.matchMedia(COVERS).matches);
  }

  /** Maximize: the app fills the whole window, and the session and the session list are hidden. @param {boolean} on */
  #expand(on) {
    // Restore on a narrow screen returns to the session (the panel would cover it).
    if (!on && this.shell.classList.contains("ui-expanded") && window.matchMedia(COVERS).matches) {
      this.session.side = false;
      this.#openSide(false);
      this.#rest(this.session);
    }
    this.#setExpanded(on);
    this.#drawBlocked(); // whether the asks are visible has changed
    this.#drawCovered();
  }

  /** The maximized state and its button (Maximize or Restore). @param {boolean} on */
  #setExpanded(on) {
    this.shell.classList.toggle("ui-expanded", on);
    const label = on ? "Restore" : "Maximize";
    this.expand.replaceChildren(icon(on ? "minimize" : "maximize"));
    this.expand.title = label;
    this.expand.setAttribute("aria-label", label);
    this.expand.setAttribute("aria-pressed", String(on));
  }

  /**
   * A file's source text in the panel, read-only (the app stops meanwhile; Show preview runs it again). again: the same
   * file's newer version (#refreshShown), shown at the same scroll position.
   * @param {Session} session @param {string} path @param {boolean} [again]
   */
  #showCode(session, path, again = false) {
    const file = this.#contentOf(session, path);
    if (!file) return;
    const top = again ? session.panel.host.querySelector(".ui-code")?.scrollTop ?? 0 : 0;
    this.#setShown(session, path, null);
    session.panel.code = true;
    const pre = el("pre", { class: "viewer-text ui-code" }, new TextDecoder().decode(file.bytes).slice(0, 500_000));
    session.panel.host.replaceChildren(pre);
    pre.scrollTop = top;
    if (session === this.session) this.#drawAppBar();
  }

  /**
   * Shows the panel's file again once it changed (the agent edited it, or it was changed in another tab of this page),
   * so the panel never shows an old version: its preview, or its source text when that is shown; a file deleted in
   * another tab is no longer shown. Not while a test runs in the panel.
   */
  #refreshShown() {
    const session = this.session;
    const path = session.panel.shown;
    // resting (the preview closed): the current version is shown when the preview shows it again
    if (!session.id || !path || session.panel.testing || session.panel.resting || session.panel.version) return;
    const file = this.store.get(path, session.id);
    if (!file) {
      this.#release(session, path);
      return;
    }
    if (file.modified === session.panel.shownAt) return;
    session.panel.shownAt = file.modified;
    if (session.panel.code) this.#showCode(session, path, true);
    else void this.#show(session, path);
  }

  /** Deletes a session's file; the panel releases it if it was shown. @param {Session} session @param {string} path */
  async #removeFile(session, path) {
    this.#release(session, path);
    await this.store.remove(path, session.id);
    this.#reindex(session.id);
  }

  /**
   * A file that is being deleted is no longer attached to the message being written, and no longer shown (a version of
   * it shown read-only stays). @param {Session} session @param {string} path
   */
  #release(session, path) {
    if (session.chips.some((chip) => chip.path === path)) {
      session.chips = session.chips.filter((chip) => chip.path !== path);
      if (session === this.session) this.composer.setChips(session.chips);
    }
    if (session.panel.shown === path && !session.panel.version) {
      this.#setShown(session, null, null);
      session.panel.host.replaceChildren(el("p", { class: "ui-hint" }, HINT));
    }
  }

  /** Rebuilds a session's search entries shortly after its messages or files changed. @param {string} id */
  #reindex(id) {
    clearTimeout(this.reindexing.get(id));
    this.reindexing.set(id, setTimeout(() => {
      this.reindexing.delete(id);
      void this.index.then((index) => index?.update(id)).catch(() => {});
    }, REINDEX_MS));
  }

  /** @param {Session} session @param {string | null} path @param {HTMLIFrameElement | null} frame */
  #setShown(session, path, frame) {
    if (session.panel.version && session.panel.version.path !== path) session.panel.version = null; // another file is shown
    // Something new to show opens the panel, unless the user closed it in this session.
    if (session === this.session && path && session.side === undefined && !window.matchMedia(COVERS).matches) this.#openSide(true);
    session.panel.code = false;
    session.panel.resting = false; // the panel shows its current item
    session.panel.shows++;
    if (session.panel.doc && path === session.panel.shown) session.panel.docAt ??= session.panel.doc.page(); // the same file again: at the same page
    session.panel.doc?.close();
    session.panel.doc = null;
    if (session.panel.image) URL.revokeObjectURL(session.panel.image);
    session.panel.image = undefined;
    if (path !== session.panel.shown) session.panel.docAt = undefined; // another file: starts at its beginning
    // The frame shown until now is removed before anything new is mounted; its run ends (see #runApp).
    const before = session.panel.frame;
    session.panel.frame = null;
    before?.dispatchEvent(new Event("ui-replaced"));
    before?.remove();
    session.panel.frame = frame;
    session.panel.shown = path;
    session.panel.shownAt = path ? this.store.get(path, session.id)?.modified ?? 0 : 0; // the version shown
    session.panel.errors = [];
    session.panel.blocked = new Map();
    session.panel.blockedOpen = false;
    if (session === this.session) this.#drawAppBar();
  }

  /** Shows a session's file: an HTML or SVG file runs; text is shown as text, Markdown rendered. @param {Session} session @param {string} path */
  async #show(session, path) {
    const file = this.#contentOf(session, path);
    if (!file) {
      toast(`${path} no longer exists.`);
      return;
    }
    if (session.panel.testing) {
      toast("The agent is testing the app.");
      return;
    }
    if (/\.(html?|svg)$/i.test(path)) {
      const html = new TextDecoder().decode(file.bytes);
      if (!this.#rules(session).scripts) { // a session without scripts: the page, cleaned
        try {
          await this.#showPage(session, path, html);
        } catch (error) {
          toast(`${path} could not be shown: ${error instanceof Error ? error.message : error}`, { error: true });
        }
        return;
      }
      await this.#runApp(session, path, html, "", undefined);
      return;
    }
    this.#setShown(session, path, null);
    if (DOCUMENT.test(path) || file.type === "application/pdf") { // as the agent reads it
      const { panel } = session;
      const doc = new DocView({ open: (bytes, name) => this.sandbox.openDocument(bytes, name), path, bytes: file.bytes,
        pdf: /\.pdf$/i.test(path) || file.type === "application/pdf" });
      panel.doc = doc;
      panel.host.replaceChildren(doc.root);
      if (session === this.session) this.#drawAppBar();
      const at = panel.docAt;
      panel.docAt = undefined;
      await doc.show(at);
      return;
    }
    const body = new TextDecoder().decode(file.bytes);
    const host = session.panel.host;
    if (/\.md$/i.test(path)) {
      host.replaceChildren(el("div", { class: "viewer-markdown markdown prose" }, renderMarkdown(body)));
    } else if (isText(path)) {
      host.replaceChildren(el("pre", { class: "viewer-text" }, body.slice(0, 500_000)));
    } else if (/^image\/(png|jpeg|gif|webp|bmp)$/.test(file.type)) {
      session.panel.image = URL.createObjectURL(new Blob([file.bytes], { type: file.type })); // released with what is shown (#setShown, #rest)
      host.replaceChildren(el("img", { class: "ui-image", alt: path, src: session.panel.image, draggable: "false" }));
    } else {
      const download = el("button", { type: "button", class: "button button-small" }, "Download");
      download.addEventListener("click", () => this.#saveContent(path, file));
      host.replaceChildren(el("p", { class: "ui-hint" }, `${path} (${size(file.size)}) cannot be shown here. `), download);
    }
  }

  /**
   * A site's page as rendered after its scripts have run (read_url, with scripts on). The page runs in a hidden app
   * frame with its own URL as its base, so its loads come from its site through the relay, and it is read once its
   * requests have stopped (or RENDER_MS after it was written). Nothing of it reaches the user: its links, downloads and
   * windows are not opened.
   * @param {Session} session @param {string} html @param {string} url @param {AbortSignal | undefined} signal
   * @returns {Promise<{html: string, requests: number, failed: number} | null>} null: it could not be read
   */
  #render(session, html, url, signal) {
    const frame = /** @type {HTMLIFrameElement} */ (el("iframe", { class: "ui-render", title: "", "aria-hidden": "true", tabindex: "-1" }));
    frame.setAttribute("sandbox", "allow-scripts");
    frame.inert = true;
    const stopAll = new AbortController();
    /** @type {Rendering} */
    const state = { session, pending: 0, requests: 0, failed: 0, last: Date.now(),
      signal: signal ? AbortSignal.any([signal, stopAll.signal]) : stopAll.signal };
    return new Promise((resolve) => {
      let over = false;
      let asked = false;
      let written = 0;
      /** @param {{html: string, requests: number, failed: number} | null} value */
      const finish = (value) => {
        if (over) return;
        over = true;
        clearInterval(tick);
        clearTimeout(deadline);
        removeEventListener("message", heard);
        signal?.removeEventListener("abort", stop);
        stopAll.abort(new DOMException("Stopped", "AbortError"));
        if (frame.contentWindow) this.renders.delete(frame.contentWindow);
        frame.remove();
        resolve(value);
      };
      const read = () => {
        if (asked || over) return;
        if (!written) return finish(null); // never written: nothing to read
        asked = true;
        frame.contentWindow?.postMessage({ frameTest: 1, script: "return document.documentElement.outerHTML" }, "*");
        setTimeout(() => finish(null), 5000);
      };
      /** @param {MessageEvent} event */
      const heard = (event) => {
        if (event.source !== frame.contentWindow || !event.data?.frameApp) return;
        const { type } = event.data;
        if (type === "ready") {
          void this.netText.then((net) => frame.contentWindow?.postMessage({ html: withBase(html, url), net, web: true }, "*"));
        } else if (type === "written") {
          written = Date.now();
          clearTimeout(deadline);
          deadline = setTimeout(read, RENDER_MS);
        }
        else if (type === "leaving") finish(null); // it navigated to another page (a consent wall, a redirect by script)
        else if (type === "tested") {
          finish(typeof event.data.value === "string" ? { html: event.data.value, requests: state.requests, failed: state.failed } : null);
        }
      };
      const tick = setInterval(() => {
        const now = Date.now();
        if (written && state.pending === 0 && now - Math.max(written, state.last) > QUIET_MS) read();
      }, 200);
      let deadline = setTimeout(read, RENDER_START_MS);
      const stop = () => finish(null);
      addEventListener("message", heard);
      signal?.addEventListener("abort", stop, { once: true });
      frame.src = new URL(`../..${appAddress("page.html")}`, import.meta.url).href;
      document.body.append(frame);
      if (frame.contentWindow) this.renders.set(frame.contentWindow, state);
    });
  }

  /**
   * Runs an HTML file in a new app frame in the session's panel and tests it: what it logged and threw, what it tried
   * to load, then the script (if any) and the page's visible text. A session that is not shown runs its app hidden.
   * @param {Session} session @param {string} path @param {string} html @param {string} script
   * @param {AbortSignal | undefined} signal
   * @param {{shot?: boolean, site?: boolean}} [options] shot: a screenshot at the end, for the model; site: a site's page
   *   open_page fetched (Panel site)
   * @returns {Promise<object>}
   */
  #runApp(session, path, html, script, signal, options = {}) {
    const frame = /** @type {HTMLIFrameElement} */ (el("iframe", { class: "viewer-frame ui-frame", title: path }));
    frame.setAttribute("sandbox", "allow-scripts allow-forms");
    this.#setShown(session, path, frame);
    if (options.site || this.#contentOf(session, path)?.external || SITE_BASE.test(html)) this.siteFrames.add(frame);
    // a version (panel.version) runs with an empty localStorage that is not kept: the app's data stays as the user left it
    if (session.panel.version) frame.dataset.version = "1";
    const blocked = session.panel.blocked; // this run's map; #setShown gives the next run a new one
    /** @type {{path: string, title: string, loaded: boolean, errors: string[], console: string[], blocked: string[],
     *          result?: string, script_error?: string, text?: string, stopped?: boolean, failed?: string,
     *          layout?: object, problems?: string[], asserts?: number, shot?: string, shot_error?: string, web: string[],
     *          opened?: string[], blocked_hosts?: Record<string, number>}} */
    const report = { path, title: "", loaded: false, errors: [], console: [], blocked: [], web: [] };
    session.panel.webLog = signal ? report.web : null; // the app's network requests while the agent tests it
    session.panel.testing = Boolean(signal); // a call by the agent (the user's own Run has no signal)
    session.panel.tested = Boolean(signal); // the app shows the state a test left; it restarts when the turn ends
    if (signal) frame.classList.add("is-testing");
    if (signal) frame.dataset.agent = "1"; // the agent's frame: what it writes to localStorage is never stored
    return new Promise((resolve) => {
      let tested = false;
      let over = false;
      /** @type {ReturnType<typeof setTimeout> | undefined} */
      let timer;
      /** @type {ReturnType<typeof setTimeout> | undefined} the app's destination, read a moment after it left (leaving) */
      let leaveTimer;
      /** @type {ReturnType<typeof setTimeout> | undefined} the end, a moment after the test (tested) */
      let endTimer;
      /** @type {(() => void) | undefined} */
      let stopTest;
      const finish = () => {
        if (over) return;
        over = true;
        clearTimeout(timer);
        clearTimeout(loadTimer);
        clearTimeout(leaveTimer);
        clearTimeout(endTimer);
        removeEventListener("message", heard);
        signal?.removeEventListener("abort", stopped);
        if (signal) session.panel.testing = false;
        if (session.panel.stopTest === stopTest) session.panel.stopTest = undefined;
        session.panel.webLog = null;
        if (!report.web.length) delete /** @type {any} */ (report).web;
        if (blocked.size) report.blocked_hosts = Object.fromEntries([...blocked].map(([site, { n }]) => [site, n]));
        if (session === this.session) this.#drawBlocked(); // shows Reload, now that the test is over
        frame.classList.remove("is-testing");
        if (session !== this.session && session.panel.frame === frame) {
          frame.remove();
          session.panel.frame = null;
          session.panel.resting = true;
        }
        resolve(report);
      };
      const drop = () => {
        frame.remove();
        if (session.panel.frame === frame) session.panel.frame = null;
        if (session === this.session) this.#drawAppBar();
      };
      const test = () => {
        if (tested || over) return;
        tested = true;
        frame.contentWindow?.postMessage({ frameTest: 1, script, shot: Boolean(options.shot) }, "*");
        timer = setTimeout(() => {
          report.script_error = `The app did not finish the test within ${TEST_MS / 1000} s; it was stopped.`;
          drop();
          finish();
        }, TEST_MS);
      };
      /** @param {MessageEvent} event */
      const heard = (event) => {
        if (event.source !== frame.contentWindow || !event.data?.frameApp) return;
        const data = event.data;
        const line = String(data.text ?? "").slice(0, 2000);
        if (data.type === "ready") {
          if (typeof data.path === "string" && !samePath(data.path, appAddress(path))) { // it navigated to another page
            this.leftFor = { url: location.origin + data.path, at: Date.now(), source: event.source };
            return;
          }
          // the HTML is sent once to a frame; a later "ready" (the page reloaded, or a message of the page's own) is not
          // answered, and the frame stays locked
          const window_ = frame.contentWindow;
          if (!window_ || this.appAccess.has(window_)) return;
          /** @type {AppAccess} */
          const access = { allow: new Map(), locked: false };
          this.appAccess.set(window_, access);
          void Promise.all([this.netText, this.#appAssets(session, path, html, frame)]).then(([net, allow]) => {
            access.allow = allow;
            frame.contentWindow?.postMessage({ html, net,
              storage: session.id && !frame.dataset.version ? this.store.appStorage(session.id, path) : {} }, "*");
          });
          clearTimeout(loadTimer);
          loadTimer = setTimeout(() => {
            report.failed = `The app's scripts, modules and styles did not finish loading within ${PREPARE_MS / 1000} s.`;
            drop();
            finish();
          }, PREPARE_MS);
        } else if (data.type === "written") {
          clearTimeout(loadTimer);
          loadTimer = setTimeout(test, LOAD_MS); // the harness is in the page now; its load event may never arrive
        } else if (data.type === "console" && report.console.length < 100) report.console.push(`${data.level}: ${line}`);
        else if (data.type === "error" && report.errors.length < 50) report.errors.push(line);
        else if (data.type === "blocked" && report.blocked.length < 50) report.blocked.push(line);
        else if (data.type === "leaving" && !over) { // it left its page (location.href = …): its test ends at that point
          clearTimeout(leaveTimer);
          leaveTimer = setTimeout(() => { // the navigation target is known a moment later (see the constructor)
            if (over) return;
            const url = this.#leftTo(frame.contentWindow);
            const own = url && this.#isOwn(url) ? this.#appFile(session, new URL(url)) : null;
            report.failed = own ? `The app went to ${own.path} (location.href, location.assign or a form)`
              + (own.file ? ": for the user, the panel shows that file then. The test ended there: test that page with "
                + "its own open_page." : ", which is not a session file. The test ended there.")
              : `The app left its page${url ? ` for ${url}` : ""} (location.href, location.assign or a form). An app `
                + "stays on its page here: for the user, an address elsewhere opens in a new tab (as a link or "
                + "window.open does). The test ended there.";
            drop();
            finish();
          }, 600);
        }
        else if (data.type === "loaded") {
          report.loaded = true;
          report.title = String(data.title ?? "");
          test();
        } else if (data.type === "tested") {
          if (script) {
            if (typeof data.error === "string") report.script_error = data.error.slice(0, 4000);
            else if (data.nothing) report.result = "(Script finished without returning a value; return what you want to inspect.)";
            else report.result = String(data.value ?? "").slice(0, 20_000);
            if (typeof data.asserts === "number") report.asserts = data.asserts;
            if (Array.isArray(data.failures) && data.failures.length && !report.script_error) {
              report.script_error = `Assertion failed: ${String(data.failures[0]).slice(0, 2000)}`;
            }
          }
          report.text = String(data.text ?? "");
          if (typeof data.shot === "string" && data.shot.length < 12_000_000) report.shot = data.shot;
          if (typeof data.shot_error === "string") report.shot_error = data.shot_error.slice(0, 500);
          if (data.looks && typeof data.looks === "object") {
            const { problems = [], ...layout } = data.looks;
            report.layout = layout;
            if (Array.isArray(problems) && problems.length) report.problems = problems.map(String).slice(0, 10);
          }
          clearTimeout(timer);
          clearTimeout(endTimer);
          endTimer = setTimeout(finish, 300); // code the test triggered may still log or throw
        }
      };
      const stopped = () => {
        report.stopped = true;
        drop(); // an app stuck in a loop stops together with the call
        finish();
      };
      if (signal) {
        stopTest = () => { // Page scripts turned Off: none of its scripts keeps running
          report.failed = "Page scripts was set to Off during the test, so the app was stopped.";
          drop();
          finish();
        };
        session.panel.stopTest = stopTest;
      }
      let loadTimer = setTimeout(() => {
        report.failed = "The app frame did not start.";
        drop();
        finish();
      }, 10_000);
      addEventListener("message", heard);
      signal?.addEventListener("abort", stopped, { once: true });
      frame.addEventListener("ui-replaced", () => { // something else is shown in its place (#setShown): this run ends
        report.stopped = true;
        finish();
      }, { once: true });
      frame.src = new URL(`../..${appAddress(path)}`, import.meta.url).href;
      session.panel.host.replaceChildren(frame);
    });
  }
}
