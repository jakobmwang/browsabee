// @ts-check
/**
 * Search over the sessions stored in this browser, in their messages and files, by meaning (vectors from the embedding
 * model) and by words (BM25). The index is a separate IndexedDB database ("search") next to the store, and is built
 * from the store. A session's entries are rebuilt when its messages or files change, and deleted with the session. The
 * list of existing sessions is read from the database each time, not from this tab's copy (another tab may have
 * created or deleted a session).
 *
 * An entry is one piece of one message or one file. A text longer than the embedding model accepts at once is split
 * into pieces, and a PDF, Word, Excel or PowerPoint file is first converted page by page (digpdf-text.js). The index
 * covers the user's messages, the model's answers, the session's text files and files of those four kinds. It excludes
 * files under tmp/ (the agent's working files) and other files that are not valid UTF-8 text. An entry for which the
 * model could not compute a vector is stored without one (found only by its words) and retried at the next update; the
 * same applies to an entry with a vector from another model.
 *
 * Each piece is stored as soon as its vector is computed, so a tab closed midway loses only the piece in progress, and
 * the next update resumes from there. Small sources are indexed before large ones, so a large file does not delay the
 * rest. Messages and text files are ordered by their length in characters, then documents by their size in bytes (a
 * document's text is known only after conversion, and a compressed document holds far more text than its byte count).
 *
 * @typedef {{session: string, source: string, part: number, pieces: number, title: string, text: string, sum: string,
 *            model: string, vector: Float32Array | null, page?: number, sheet?: string}} IndexEntry
 *   source: "message:<item id>" or "file:<path>"; part: the piece's index in its source; pieces: the number of pieces
 *   in its source; title: the title passed to the embedding model (a file's path, with the page for a document; empty
 *   for a message); sum: the fingerprint of the whole message or file the piece belongs to (core.js indexedSum,
 *   documentSum); model: "" when there is no vector; page: the document page the piece is on (from 1); sheet: the name
 *   of an Excel sheet
 * @typedef {{session: string, sessionTitle: string, source: string, title: string, snippet: string, score: number,
 *            page?: number, sheet?: string}} Hit
 * @typedef {{title: string, text: string, page?: number, sheet?: string}} Part   a page of a document, or a whole
 *   message or text file
 * @typedef {{sum: string, size: number, document: boolean, parts: () => Promise<Part[]>}} Source   size: the length in
 *   characters for a message or text file, or the size in bytes for a document (PDF, Word, Excel or PowerPoint)
 * @typedef {{id: string, source: string, sum: string, size: number, document: boolean}} Job   a session's source to
 *   be indexed
 * @typedef {{added: number, removed: number, failed: number}} Counts
 * @typedef {{file: string, done: number, total: number, key: string}} Making   a file this tab is indexing, and the
 *   number of its pieces indexed so far; key: its key in pendingFiles (keyOf)
 * @typedef {{query: (text: string) => Promise<Float32Array>, split: (text: string, title?: string) => Promise<string[]>,
 *            embed: (text: string, title?: string) => Promise<Float32Array>}} Models   shared.js
 * @typedef {(bytes: ArrayBuffer, name: string) => Promise<string>} ReadDocument   converts a file to HTML with digpdf
 * @typedef {{file: string, done: number, total: number, queued: number}} Progress   the path of the file being indexed,
 *   the number of its pieces indexed and of all its pieces (0 until it is converted and split), and the number of
 *   files queued after it in that tab
 */
import { BREAKS } from "../core/readable.js";
import { isText } from "../runtime/store.js";
import { documentSum, fingerprint, fingerprintBytes, indexedSum, MODEL, rank, snippet, withoutScripts } from "./core.js";
import { digpdfPages, isDigpdfFile, pageTitle } from "./digpdf-text.js";

const DB = "search";
const INDEXING = "search-indexing"; // channel on which this page's tabs report whether they index files, and which
const SAY_MS = 5_000; // a tab that indexes files reports it at this interval; other tabs count it for 3 times as long
const PROGRESS_MS = 250; // the watchers (and the other tabs) get progress per indexed piece at most this often
const ENTRIES = "entries";

/** @template T @param {IDBRequest<T>} request @returns {Promise<T>} */
function done(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** @param {IDBTransaction} tx */
function finished(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve(undefined);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

/** A text file's text, or null if it is not text (not valid UTF-8, or with NUL bytes) or is blank. @param {import("../runtime/store.js").StoredFile} file */
function fileText(file) {
  if (!isText(file.path, file.type)) return null;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(file.bytes);
    return text.includes("\u0000") || !text.trim() ? null : text;
  } catch {
    return null;
  }
}

/**
 * linkedom, loaded the first time an HTML file is indexed. It runs no scripts and loads no resources (in the browser
 * and in Node). The browser's DOMParser on this page would report a CSP violation for each inline style and handler.
 * @type {Promise<{DOMParser: new () => DOMParser}> | null}
 */
let linkedom = null;

/**
 * Sums of HTML files with no text (for example only scripts). Each is converted once in this tab, then skipped.
 * @type {Set<string>}
 */
const emptyHtml = new Set();

/**
 * An HTML file's text without scripts, styles, noscript, templates or tags. Each block starts a new line, and other
 * whitespace is collapsed. Scripts and styles are removed before linkedom parses the rest (withoutScripts), because
 * linkedom ends a script's text differently from browsers. @param {string} html
 */
async function htmlText(html) {
  const loading = linkedom ?? /** @type {Promise<{DOMParser: new () => DOMParser}>} */ (/** @type {unknown} */ (
    import("../../vendor/linkedom/worker.js")));
  linkedom = loading;
  loading.catch(() => {
    linkedom = null;
  });
  const { DOMParser } = await loading;
  const document = new DOMParser().parseFromString(withoutScripts(html), "text/html");
  for (const node of document.querySelectorAll("script, style, noscript, template")) node.remove();
  let text = "";
  /** @type {(Node | string)[]} nodes still to be read, the next one last (a string marks the end of a block) */
  const left = [...document.childNodes].reverse();
  while (left.length) {
    const node = /** @type {Node | string} */ (left.pop());
    if (typeof node === "string") text += node;
    else if (node.nodeType === 3) text += /** @type {Text} */ (node).data.replace(/\s+/g, " ");
    else if (node.nodeType === 1) {
      if (BREAKS.has(/** @type {Element} */ (node).localName)) {
        text += "\n";
        left.push("\n");
      }
      for (let i = node.childNodes.length - 1; i >= 0; i--) left.push(node.childNodes[i]);
    }
  }
  return text.split("\n").map((line) => line.replace(/ +/g, " ").trim()).filter(Boolean).join("\n");
}

/**
 * A file as a source, or null if it is not indexed.
 * @param {import("../runtime/store.js").StoredFile} file @param {ReadDocument | null} read
 * @returns {Promise<Source | null>}
 */
async function fileSource(file, read) {
  if (file.path.startsWith("tmp/")) return null;
  if (isDigpdfFile(file.path)) {
    if (!read) return null;
    const bytes = file.bytes;
    const sheets = /\.xlsx$/i.test(file.path);
    return { sum: documentSum(`bytes:${fingerprintBytes(bytes)}`), size: bytes.byteLength, document: true,
      parts: async () => digpdfPages(await read(bytes.slice(0), file.path)).map((page) => ({ title: pageTitle(file.path, page),
        text: page.text, page: page.page, ...(sheets && page.name ? { sheet: page.name } : {}) })) };
  }
  const text = fileText(file);
  if (text === null) return null;
  if (/\.html?$/i.test(file.path)) { // a separate sum prefix, raised when htmlText changes, so only HTML files are rebuilt
    const sum = indexedSum(`html-v2:${fingerprint(text)}`);
    if (emptyHtml.has(sum)) return null;
    return { sum, size: text.length, document: false, parts: async () => { // converted when indexed, not at each update
      const readable = await htmlText(text);
      if (!readable) emptyHtml.add(sum);
      return readable ? [{ title: file.path, text: readable }] : [];
    } };
  }
  return { sum: indexedSum(fingerprint(text)), size: text.length, document: false,
    parts: async () => [{ title: file.path, text }] };
}

/** A message as a source, or null. @param {import("../core/protocol.js").Item} item @returns {Source | null} */
function messageSource(item) {
  if ((item.type !== "user" && item.type !== "assistant") || !item.text.trim()) return null;
  const text = item.text;
  return { sum: indexedSum(fingerprint(text)), size: text.length, document: false, parts: async () => [{ title: "", text }] };
}

/**
 * One session's searchable sources, by source key.
 * @param {import("../runtime/store.js").Store} store @param {string} id @param {ReadDocument | null} read
 */
async function sourcesOf(store, id, read) {
  /** @type {Map<string, Source>} */
  const sources = new Map();
  for (const item of await store.transcript(id)) {
    const source = messageSource(item);
    if (source) sources.set(`message:${item.id}`, source);
  }
  for (const file of await store.keptFiles(id)) {
    const source = await fileSource(file, read).catch(() => null); // one file that cannot be read does not stop the others
    if (source) sources.set(`file:${file.path}`, source);
  }
  return sources;
}

/**
 * A source as currently stored in the database, or null (deleted, or no longer indexed).
 * @param {import("../runtime/store.js").Store} store @param {string} id @param {string} source @param {ReadDocument | null} read
 * @returns {Promise<Source | null>}
 */
async function sourceNow(store, id, source, read) {
  if (!(await store.keptSession(id))) return null;
  if (source.startsWith("file:")) {
    const file = await store.keptFile(id, source.slice(5));
    return file ? fileSource(file, read) : null;
  }
  const item = (await store.transcript(id)).find((it) => `message:${it.id}` === source);
  return item ? messageSource(item) : null;
}

/**
 * An entry's location in its document, as its page (and sheet). For an entry created before entries stored these
 * fields (by a tab running an older version), the location is parsed from its title, if the title has the form that
 * pageTitle gives for the file's path.
 * @param {IndexEntry} entry @returns {{page?: number, sheet?: string}}
 */
export function placeOf(entry) {
  if (Number.isInteger(entry.page) && /** @type {number} */ (entry.page) > 0) {
    return { page: entry.page, ...(typeof entry.sheet === "string" && entry.sheet ? { sheet: entry.sheet } : {}) };
  }
  const path = entry.source.startsWith("file:") ? entry.source.slice(5) : "";
  if (!path || !isDigpdfFile(path) || !entry.title.startsWith(`${path}, `)) return {};
  const rest = entry.title.slice(path.length + 2);
  if (/\.xlsx$/i.test(path)) {
    const sheet = /^sheet (.+)$/.exec(rest)?.[1];
    return sheet ? { sheet } : {};
  }
  const page = new RegExp(`^${/\.pptx$/i.test(path) ? "slide" : "page"} ([1-9]\\d{0,6})$`).exec(rest)?.[1];
  return page ? { page: Number(page) } : {};
}

/** Whether a source's entries are complete, of its current version, with vectors from this model. @param {IndexEntry[]} entries @param {string} sum */
function whole(entries, sum) {
  return entries.length > 0 && entries.every((e) => e.sum === sum && e.model === MODEL && e.vector && e.pieces === entries.length);
}

/** Another tab's progress from its message, if the value has that form. @param {unknown} value @returns {Progress | null} */
function progressOf(value) {
  const p = /** @type {any} */ (value);
  const count = (/** @type {unknown} */ n) => Number.isSafeInteger(n) && /** @type {number} */ (n) >= 0;
  return p && typeof p.file === "string" && p.file.trim() !== "" && count(p.done) && count(p.total) && count(p.queued)
    && p.done <= p.total ? { file: p.file, done: p.done, total: p.total, queued: p.queued } : null;
}

/** Whether a job is for a file (not a message). @param {Job} job */
const isFile = (job) => job.source.startsWith("file:");
/** A key for a job's source, the same however many updates plan it. @param {Job} job */
const keyOf = (job) => `${job.id}\n${job.source}`;

/** Messages and text files before documents, smaller first in each group; equal jobs keep their order. @param {Job} a @param {Job} b */
const bySize = (a, b) => Number(a.document) - Number(b.document) || a.size - b.size;

/** @param {Counts} counts @param {Counts} more */
function add(counts, more) {
  counts.added += more.added;
  counts.removed += more.removed;
  counts.failed += more.failed;
}

export class SessionIndex {
  /**
   * @param {IDBDatabase} db
   * @param {import("../runtime/store.js").Store} store
   * @param {{models: Models, read?: ReadDocument}} parts
   *   models: the embedding models; read: converts a file to HTML with digpdf (without it, PDF and Office files are
   *   not indexed)
   */
  constructor(db, store, { models, read }) {
    this.db = db;
    this.store = store;
    this.models = models;
    this.read = read ?? null;
    /** @type {Promise<unknown>} runs changes in this tab one at a time */
    this.queue = Promise.resolve();
    /** The sources being indexed in this tab; each is indexed by one job at a time. @type {Map<string, Promise<Counts>>} */
    this.making = new Map();
    /** True when pieces were stored without vectors in this tab (the model failed); rebuilt once a search gets a vector. */
    this.behind = false;
    this.catchingUp = false; // a failure while those are rebuilt is retried at the next update, not at the next search
    /**
     * The files this tab plans to index and has not indexed yet, by keyOf. Each file has one entry however many updates
     * planned it; sum is the version planned last. @type {Map<string, {sum: string}>}
     */
    this.pendingFiles = new Map();
    /**
     * The file this tab is indexing now, and its piece counts; null while it indexes none (between files, or while it
     * waits for another tab that indexes the same file). @type {Making | null}
     */
    this.current = null;
    /** The files this tab is indexing now (each job's own progress object), the latest last. @type {Set<Making>} */
    this.makingFiles = new Set();
    /**
     * The file this tab indexes next (its job has started; it may wait for another tab that indexes it). Each job sets
     * its own object, and only the job that set it clears it. key: its key in pendingFiles (keyOf).
     * @type {{file: string, key: string} | null}
     */
    this.next = null;
    this.moved = false; // this tab's progress changed since it was last broadcast to the other tabs
    /** @type {Set<(indexing: boolean, progress: Progress | null) => void>} */
    this.watchers = new Set();
    this.told = false; // the indexing state last reported to the watchers
    this.toldAt = 0;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    this.telling = undefined;
    // The page's other tabs that index files, by tab ID, with the time of each tab's last message and its progress. A
    // tab that closed while indexing is no longer counted after 3 * SAY_MS.
    this.tab = [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, "0")).join("");
    /** @type {Map<string, {at: number, progress: Progress | null}>} */
    this.others = new Map();
    /** @type {ReturnType<typeof setInterval> | undefined} */
    this.saying = undefined;
    /** @type {ReturnType<typeof setInterval> | undefined} */
    this.expiring = undefined;
    this.channel = typeof BroadcastChannel === "function" ? new BroadcastChannel(INDEXING) : null;
    if (this.channel) {
      this.channel.onmessage = ({ data }) => {
        if (typeof data?.tab !== "string" || data.tab === this.tab) return;
        if (data.ask) { // a tab that just opened gets this tab's state at once, not at the next piece or after SAY_MS
          if (this.pendingFiles.size > 0) this.channel?.postMessage({ tab: this.tab, on: true, progress: this.#own() });
          return;
        }
        if (data.on) this.others.set(data.tab, { at: Date.now(), progress: progressOf(data.progress) });
        else this.others.delete(data.tab);
        if (this.others.size && !this.expiring) this.expiring = setInterval(() => this.#expire(), SAY_MS);
        this.#tell();
      };
      this.channel.postMessage({ tab: this.tab, ask: true });
    }
  }

  /** Whether files are being indexed now, in this tab or another of the page's tabs. */
  get indexing() {
    return this.pendingFiles.size > 0 || this.others.size > 0;
  }

  /**
   * The file being indexed now. This is the file this tab is indexing, else the one another tab reported last, else
   * the one this tab indexes next. Null while no file is known (messages are indexed before files).
   * @returns {Progress | null}
   */
  get progress() {
    if (this.pendingFiles.size > 0 && this.#making()) return this.#own();
    /** @type {Progress | null} */
    let latest = null;
    let at = 0;
    for (const other of this.others.values()) {
      if (other.progress && other.at >= at) ({ at, progress: latest } = other);
    }
    return latest ?? this.#own();
  }

  /**
   * The file this tab is indexing, as reported: the current file, or, when it is no longer pending (deleted while being
   * indexed; its job continues until its next piece), the latest other file being indexed that is still pending.
   * @returns {Making | null}
   */
  #making() {
    const pending = (/** @type {Making} */ one) => this.pendingFiles.has(one.key);
    if (this.current && pending(this.current)) return this.current;
    return [...this.makingFiles].reverse().find(pending) ?? null;
  }

  /** This tab's progress, as broadcast to the other tabs. @returns {Progress | null} */
  #own() {
    const next = this.next && this.pendingFiles.has(this.next.key) ? this.next : null; // a deleted file is not reported
    const file = this.#making() ?? (next ? { file: next.file, done: 0, total: 0 } : null);
    return this.pendingFiles.size > 0 && file ? { file: file.file, done: file.done, total: file.total,
      queued: Math.max(0, this.pendingFiles.size - 1) } : null;
  }

  /**
   * Registers a watcher called when file indexing starts or stops, and with the progress in between.
   * @param {(indexing: boolean, progress: Progress | null) => void} watcher @returns {() => void} removes the watcher
   */
  onIndexing(watcher) {
    this.watchers.add(watcher);
    return () => this.watchers.delete(watcher);
  }

  /** Notifies the watchers at once when indexing starts or stops, and of its progress at most every PROGRESS_MS. */
  #tell() {
    if (this.indexing !== this.told) return this.#tellNow();
    if (!this.indexing || this.telling) return;
    this.telling = setTimeout(() => this.#tellNow(), Math.max(0, this.toldAt + PROGRESS_MS - Date.now()));
  }

  #tellNow() {
    clearTimeout(this.telling);
    this.telling = undefined;
    this.told = this.indexing;
    this.toldAt = Date.now();
    const progress = this.told ? this.progress : null;
    if (this.moved && this.pendingFiles.size > 0) this.channel?.postMessage({ tab: this.tab, on: true, progress: this.#own() });
    this.moved = false;
    for (const watcher of this.watchers) watcher(this.told, progress);
  }

  /** Records a job's own progress object (#makeNow) as this tab's current file. @param {Making} mine */
  #progressed(mine) {
    this.current = mine;
    this.moved = true;
    this.#tell();
  }

  /** Stops counting other tabs that have not reported indexing files for 3 * SAY_MS. */
  #expire() {
    for (const [tab, { at }] of this.others) if (Date.now() - at > 3 * SAY_MS) this.others.delete(tab);
    if (!this.others.size) {
      clearInterval(this.expiring);
      this.expiring = undefined;
    }
    this.#tell();
  }

  /** Applies `change` to pendingFiles (files planned, indexed, or no longer to be indexed). @param {() => void} change */
  #files(change) {
    const was = this.pendingFiles.size > 0;
    change();
    const now = this.pendingFiles.size > 0;
    if (!now) this.current = this.next = null;
    this.moved = true; // the number of files after the current one
    if (now !== was) {
      clearInterval(this.saying);
      this.saying = now ? setInterval(() => this.channel?.postMessage({ tab: this.tab, on: true, progress: this.#own() }), SAY_MS) : undefined;
      this.channel?.postMessage({ tab: this.tab, on: now, progress: this.#own() });
      this.moved = false;
    }
    this.#tell();
  }

  /**
   * Runs the jobs, small before large. A job that fails is retried at the next update.
   * @param {Job[]} jobs @param {Counts} [counts] totals of what was indexed, summed here
   */
  async #makeAll(jobs, counts) {
    for (const job of jobs.sort(bySize)) {
      // a file no longer pending (deleted, indexed meanwhile, or planned again in another version) is not reported as next
      const next = isFile(job) && this.pendingFiles.get(keyOf(job))?.sum === job.sum
        ? { file: job.source.slice("file:".length), key: keyOf(job) } : null;
      if (next) {
        this.next = next;
        this.moved = true;
        this.#tell();
      }
      try {
        const made = await this.#make(job);
        if (counts) add(counts, made);
      } catch {
        if (counts) counts.failed++;
      } finally {
        if (next) {
          if (this.next === next) this.next = null;
          // once indexed, it is no longer pending, unless a later update planned another version of it
          this.#files(() => this.pendingFiles.get(keyOf(job))?.sum === job.sum && this.pendingFiles.delete(keyOf(job)));
        }
      }
    }
  }

  /**
   * Records a session's plan. Its files to index become pending (one entry each). Its files planned earlier that
   * are no longer to be indexed (deleted, or indexed meanwhile) are removed from pendingFiles.
   * @param {string} id @param {Job[]} jobs
   */
  #planned(id, jobs) {
    const files = new Map(jobs.filter(isFile).map((job) => [keyOf(job), job]));
    this.#files(() => {
      for (const key of [...this.pendingFiles.keys()]) if (key.startsWith(`${id}\n`) && !files.has(key)) this.pendingFiles.delete(key);
      for (const [key, job] of files) this.pendingFiles.set(key, { sum: job.sum });
    });
  }

  /**
   * @param {import("../runtime/store.js").Store} store
   * @param {{models: Models, read?: ReadDocument}} parts
   */
  static async open(store, parts) {
    const request = indexedDB.open(DB, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(ENTRIES, { keyPath: ["session", "source", "part"] }).createIndex("session", "session");
    };
    const db = await done(request);
    db.onversionchange = () => db.close();
    return new SessionIndex(db, store, parts);
  }

  /** A session's stored entries. @param {string} id @returns {Promise<IndexEntry[]>} */
  async entriesOf(id) {
    return done(this.db.transaction(ENTRIES).objectStore(ENTRIES).index("session").getAll(id));
  }

  /** A source's stored entries. @param {string} id @param {string} source @returns {Promise<IndexEntry[]>} */
  async #entriesOfSource(id, source) {
    return done(this.db.transaction(ENTRIES).objectStore(ENTRIES).getAll(IDBKeyRange.bound([id, source], [id, source, []])));
  }

  /**
   * Runs one change of a session's entries at a time, in this tab and, where the browser has Web Locks, across tabs.
   * @template T @param {string} id @param {() => Promise<T>} change @returns {Promise<T>}
   */
  #serial(id, change) {
    const locked = () => (navigator.locks ? navigator.locks.request(`search-index:${id}`, change) : change());
    const next = this.queue.then(locked, locked);
    this.queue = next.catch(() => {});
    return next;
  }

  /**
   * Updates a session's entries to match its messages and files. New and changed sources are indexed (small ones
   * first), and entries of removed sources are deleted. All entries of a deleted session are deleted.
   * @param {string} id @returns {Promise<Counts>}
   */
  async update(id) {
    const { jobs, removed } = await this.#serial(id, () => this.#plan(id));
    const counts = { added: 0, removed, failed: 0 };
    await this.#makeAll(jobs, counts);
    return counts;
  }

  /**
   * Updates every session. Entries of removed sources are deleted first, then the sources to index are indexed, small
   * before large across all sessions (among equal sizes, the most recently updated session first). One tab runs this at
   * a time (where the browser has Web Locks). A tab that calls it meanwhile runs it afterwards, so when one tab closes,
   * another resumes the work it left.
   * @returns {Promise<void>}
   */
  async updateAll() {
    const all = async () => {
      const sessions = [...(await this.store.keptSessions()).values()]
        .sort((a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0));
      /** @type {Job[]} */
      const jobs = [];
      for (const session of sessions) {
        const plan = await this.#serial(session.id, () => this.#plan(session.id)).catch(() => null);
        if (plan) jobs.push(...plan.jobs);
      }
      await this.#makeAll(jobs);
      // entries of deleted sessions (deleted in a tab that was closed before it deleted their entries). A session created
      // in another tab after the list above was read is not deleted; this is checked again before its entries are deleted.
      const kept = new Set(sessions.map((session) => session.id));
      const indexed = new Set(/** @type {string[]} */ (await done(this.db.transaction(ENTRIES).objectStore(ENTRIES).index("session").getAllKeys()))
        .map((key) => /** @type {any} */ (key)[0]));
      for (const id of indexed) {
        if (!kept.has(id)) await this.#serial(id, async () => ((await this.store.keptSession(id)) ? null : this.#drop(id))).catch(() => {});
      }
    };
    if (!navigator.locks) return all();
    await navigator.locks.request("search-index-all", all);
  }

  /** Deletes a session's entries (the session was deleted). @param {string} id */
  drop(id) {
    return this.#serial(id, () => this.#drop(id));
  }

  /**
   * Returns a session's sources whose current version is not fully indexed, and deletes the entries of sources that no
   * longer exist. Runs in #serial.
   * @param {string} id @returns {Promise<{jobs: Job[], removed: number}>}
   */
  async #plan(id) {
    if (!(await this.store.keptSession(id))) {
      this.#planned(id, []);
      return { jobs: [], removed: (await this.#drop(id)).removed };
    }
    const sources = await sourcesOf(this.store, id, this.read);
    /** @type {Map<string, IndexEntry[]>} */
    const kept = new Map();
    for (const entry of await this.entriesOf(id)) kept.set(entry.source, [...(kept.get(entry.source) ?? []), entry]);
    let removed = 0;
    for (const [source, entries] of kept) if (!sources.has(source)) removed += await this.#put(entries, null);
    /** @type {Job[]} */
    const jobs = [];
    for (const [source, { sum, size, document }] of sources) if (!whole(kept.get(source) ?? [], sum)) jobs.push({ id, source, sum, size, document });
    this.#planned(id, jobs);
    return { jobs, removed };
  }

  /**
   * Indexes one source, piece by piece. Each piece is stored as soon as its vector is computed, and the source's
   * entries of an older version are deleted in the same transaction as the first piece. Indexing stops when the source
   * changes or is deleted (a later update indexes it). A source is indexed by one tab at a time where the browser has
   * Web Locks, otherwise by one job at a time in this tab. Another tab that requests it meanwhile waits, then resumes
   * from the pieces the first one stored.
   * @param {Job} job @returns {Promise<Counts>}
   */
  #make(job) {
    const key = `${job.id}\n${job.source}\n${job.sum}`;
    let making = this.making.get(key);
    if (!making) {
      const make = () => this.#makeNow(job);
      making = (navigator.locks ? navigator.locks.request(`search-make:${job.id}\n${job.source}`, make) : make())
        .finally(() => this.making.delete(key));
      this.making.set(key, making);
    }
    return making;
  }

  /** @param {Job} job @returns {Promise<Counts>} */
  async #makeNow(job) {
    // a file's progress, in an object owned by this job. When the job ends, the object is no longer reported, and
    // another job's progress is not affected.
    const mine = isFile(job) ? { file: job.source.slice("file:".length), done: 0, total: 0, key: keyOf(job) } : null;
    if (mine) this.makingFiles.add(mine);
    try {
      return await this.#makeSource(job, mine);
    } finally {
      if (mine) {
        this.makingFiles.delete(mine);
        if (this.current === mine) {
          this.current = [...this.makingFiles].at(-1) ?? null;
          this.moved = true;
          this.#tell();
        }
      }
    }
  }

  /**
   * @param {Job} job @param {Making | null} mine the job's progress (for a file), reported as pieces are indexed
   * @returns {Promise<Counts>}
   */
  async #makeSource({ id, source, sum }, mine) {
    const progressed = (/** @type {number} */ done, /** @type {number} */ total) => {
      if (!mine) return;
      mine.done = done;
      mine.total = total;
      this.#progressed(mine);
    };
    const counts = { added: 0, removed: 0, failed: 0 };
    const current = async () => (await sourceNow(this.store, id, source, this.read))?.sum === sum;
    const old = await this.#entriesOfSource(id, source);
    if (whole(old, sum)) return counts; // indexed meanwhile (in another tab)
    const now = await sourceNow(this.store, id, source, this.read);
    if (now?.sum !== sum) return counts; // changed or deleted; a later update indexes it
    progressed(0, 0);
    /** @type {Part[]} */
    let parts;
    try {
      parts = await now.parts();
    } catch {
      counts.failed++; // digpdf could not convert it; retried at the next update
      return counts;
    }
    /** @type {Part[]} */
    let pieces = [];
    let byWords = false; // the model cannot split it; each part is stored whole and found by its words until the next update
    try {
      for (const { title, text, ...where } of parts) for (const piece of await this.models.split(text, title)) pieces.push({ title, text: piece, ...where });
    } catch {
      counts.failed++;
      if (!this.catchingUp) this.behind = true;
      // the pieces already indexed stay; the rest are indexed at the next update
      if (old.some((e) => e.sum === sum && e.vector)) return counts;
      pieces = parts;
      byWords = true;
    }
    const n = pieces.length;
    const made = (/** @type {IndexEntry} */ e) => e.part < n && e.sum === sum && e.model === MODEL && !!e.vector && e.pieces === n
      && e.text === pieces[e.part].text && e.title === pieces[e.part].title && e.page === pieces[e.part].page
      && e.sheet === pieces[e.part].sheet;
    const ready = new Set(old.filter(made).map((e) => e.part));
    let stale = old.filter((e) => !made(e));
    let piecesMade = ready.size;
    progressed(piecesMade, n);
    for (let part = 0; part < n; part++) {
      if (ready.has(part)) continue;
      const { title, text, ...where } = pieces[part];
      /** @type {Float32Array | null} */
      let vector = null;
      if (!byWords) {
        try {
          vector = await this.models.embed(text, title);
        } catch {
          byWords = true; // the remaining pieces are stored without vectors and found by their words until the next update
          counts.failed++;
          if (!this.catchingUp) this.behind = true;
        }
      }
      /** @type {IndexEntry} */
      const entry = { session: id, source, part, pieces: n, title, text, sum, model: vector ? MODEL : "", vector, ...where };
      const gone = stale;
      if (!(await this.#serial(id, async () => (await current()) && (await this.#put(gone, entry), true)))) return counts;
      counts.removed += gone.length;
      counts.added++;
      stale = [];
      progressed(++piecesMade, n);
    }
    if (stale.length) { // nothing new to store, but entries of an older version to delete
      const gone = stale;
      if (await this.#serial(id, async () => (await current()) && (await this.#put(gone, null), true))) counts.removed += gone.length;
    }
    return counts;
  }

  /**
   * Deletes entries and stores one, in one transaction. @param {IndexEntry[]} gone @param {IndexEntry | null} entry
   * @returns {Promise<number>} the number of entries deleted
   */
  async #put(gone, entry) {
    const tx = this.db.transaction(ENTRIES, "readwrite");
    const store = tx.objectStore(ENTRIES);
    for (const e of gone) store.delete([e.session, e.source, e.part]);
    if (entry) store.put(entry);
    await finished(tx);
    return gone.length;
  }

  /** @param {string} id */
  async #drop(id) {
    const tx = this.db.transaction(ENTRIES, "readwrite");
    const keys = await done(tx.objectStore(ENTRIES).index("session").getAllKeys(id));
    for (const key of keys) tx.objectStore(ENTRIES).delete(key);
    await finished(tx);
    return { removed: keys.length };
  }

  /**
   * The best hits for a query, in all sessions or in one, with one hit per message or file, ranked by its best piece.
   * Searches by meaning and by words, or only by words if the query model failed (error holds the failure message).
   * @param {string} query @param {{session?: string, sessions?: Set<string>, limit?: number}} [options]
   *   session: search only this session; sessions: search only these sessions
   * @returns {Promise<{hits: Hit[], byMeaning: boolean, error?: string}>}
   */
  async search(query, { session, sessions: only, limit = 10 } = {}) {
    /** @type {Float32Array | null} */
    let vector = null;
    let error = "";
    try {
      vector = await this.models.query(query);
    } catch (failure) {
      error = failure instanceof Error ? failure.message : String(failure);
    }
    if (vector && this.behind) { // the model returns vectors again; entries stored without vectors are rebuilt with them
      this.behind = false;
      this.catchingUp = true;
      void this.updateAll().catch(() => {}).finally(() => { this.catchingUp = false; });
    }
    // the existing sessions are read after the vector is returned, so a session deleted meanwhile is not found
    const sessions = await this.store.keptSessions();
    const store = this.db.transaction(ENTRIES).objectStore(ENTRIES);
    /** @type {IndexEntry[]} */
    const all = session ? await done(store.index("session").getAll(session)) : await done(store.getAll());
    // an entry with a vector from another model is found by its words until it is rebuilt
    const entries = all.filter((entry) => sessions.has(entry.session) && (!only || only.has(entry.session)))
      .map((entry) => (entry.model === MODEL ? entry : { ...entry, vector: null }));
    const hits = rank(query, vector, entries, limit, (entry) => `${/** @type {IndexEntry} */ (entry).session}\n${/** @type {IndexEntry} */ (entry).source}`)
      .map(({ index, score }) => {
        const entry = entries[index];
        return { session: entry.session, sessionTitle: sessions.get(entry.session)?.title ?? "", source: entry.source,
          title: entry.title, snippet: snippet(entry.text, query), score, ...placeOf(entry) };
      });
    return { hits, byMeaning: vector !== null, ...(error ? { error } : {}) };
  }
}
