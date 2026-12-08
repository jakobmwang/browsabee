// @ts-check
/**
 * The frames where run_js runs: three sandboxed frames (web/frames/), created when first needed and then kept loaded.
 *
 * - The code frame runs the model's JavaScript in a new worker for each call. Its CSP lists no URL, so the code
 *   cannot load or send anything anywhere. This page sends it d3, linkedom and the net shim as text.
 * - The database frame runs DuckDB for the code's sql(); it reads only the files this page sends it.
 * - The document frame reads PDF, Word, Excel and PowerPoint files with digpdf for the code's digpdf.html() (the HTML
 *   as digpdf produces it). For view_image, it renders PDF pages and returns the images a file contains. It receives
 *   each file's bytes from this page.
 *
 * A call can use the session's files (a Drive, runtime/tools.js), by their paths. This page fetches the bytes a call
 * reads, within per-call budgets. It saves what the code writes, so a write is saved even when the call ends just
 * after it, and it records what the call did with files (FileActivity), for the call's card and the model.
 *
 * Each frame is an <iframe sandbox="allow-scripts"> (no origin, no cookies, and no channel to the page except its
 * one MessageChannel port). The page controls everything that matters from outside the frames: one call at a time,
 * a deadline per call that starts before any frame is ready, a heartbeat while a call runs (a frame that stops
 * answering pings is replaced), and Stop. Messages from a frame are accepted only if they belong to the running call,
 * and a call may have only a few requests open at once; any other message is dropped or refused. A frame that
 * misbehaves is destroyed and never trusted again.
 */

import { emptyActivity } from "../core/runjs.js";
import "../../frames/scan.js"; // __rewriteImports, which makes the code's import( calls load through the relay

const DEADLINE_MS = 30_000;
/** An import declaration on its own lines: `import x from "…"`, `import * as x from`, `import { a, b as c } from`, `import "…"`. */
const IMPORT_DECLARATION = /^([ \t]*)import[ \t]+(?:([\w$]+)[ \t]*,?[ \t]*)?(?:\*[ \t]*as[ \t]+([\w$]+)|\{([^}]*)\})?[ \t\n]*(?:from[ \t]*)?(["'])([^"'\n]+)\5[ \t]*;?/gm;

/**
 * Rewrites the code's import declarations as awaited import() calls that bind the same names. The code runs as the
 * body of an async function, where an import declaration is a syntax error. Only declarations that the scanner finds
 * in the code itself (not in a string or a comment) are changed. Line numbers are preserved, so errors report the line
 * the model wrote.
 * @param {string} code
 */
export function importCalls(code) {
  if (!/(^|\n)[ \t]*import[ \t]+[\w${*"']/.test(code)) return code;
  const real = new Set(/** @type {any} */ (globalThis).__scan(code).specs.map((/** @type {{start: number}} */ spec) => spec.start));
  let n = 0;
  return code.replace(IMPORT_DECLARATION, (whole, indent, name, all, named, quote, spec, offset) => {
    if (!real.has(offset + whole.lastIndexOf(quote + spec + quote))) return whole;
    const module = `__module${n++}`;
    const parts = [`const ${module} = await __import(${JSON.stringify(spec)});`];
    if (name) parts.push(`const ${name} = ${module}.default ?? ${module};`);
    if (all) parts.push(`const ${all} = ${module};`);
    if (named?.trim()) parts.push(`const { ${named.replace(/\s+as\s+/g, ": ").replace(/\s+/g, " ").trim()} } = ${module};`);
    return indent + parts.join(" ") + "\n".repeat((whole.match(/\n/g) ?? []).length);
  });
}
const PING_MS = 500;
const SILENCE_MS = 3_000;   // a frame with a ping unanswered this long is treated as dead (crashed or out of memory)
const GRACE_MS = 2_000;     // time a frame has to cancel or clean up before it is replaced
const MiB = 1024 * 1024;
const MAX_READ_BYTES = 50 * MiB;  // fs.readFile reads a whole file up to this size (as large as an attachment)
const MAX_DOC_BYTES = 50 * MiB;   // input to digpdf.html (its HTML output is capped separately, in the document frame)
const MAX_CALL_BYTES = 100 * MiB; // total bytes of session files one call fetches, each file counted once
const MAX_SQL_BYTES = 50 * MiB;   // the part of that total sent to DuckDB
const MAX_WRITES = 20;            // fs.writeFile calls in one call
const MAX_WRITE_BYTES = 25 * MiB; // total bytes of those writes
const MAX_OPEN_ASKS = 8;    // fs, sql and doc requests one call may have pending at once (fetch is not counted)
const MAX_NET = 50;         // web requests (fetch) in one call
const MAX_TABLE_NAMES = 200; // table file names the database frame allows before the list is reset to the call's files
const TABLE = /\.(csv|tsv|xlsx)$/i; // file types DuckDB reads
const TEXT = /\.(csv|tsv|txt|json|md|html|xml|svg)$/i; // file types fs.readFile returns as text


/**
 * The result of a call. `value` is the code's return value as text, and `svg` a returned SVG chart.
 * @typedef {{status: "ok" | "error", seconds: number, value?: string, svg?: string, svgChars?: number,
 *            console?: string, error?: string, read?: ReadPage, files?: FileActivity}} RunOutcome
 * @typedef {{title: string, text: string, chars: number, scripts: boolean}} ReadPage
 *   a whole web page as text (core/readable.js). chars: its length. scripts: whether the page has scripts that a
 *   browser would run.
 * @typedef {{type: "run", code: string} | {type: "read", html: string, url: string}} Work
 *   the task of a job in the code frame, which is to run the model's code or to read a web page
 * @typedef {{list: () => Promise<import("../core/protocol.js").FileEntry[]>,
 *            fetch: (path: string, maxBytes?: number) => Promise<ArrayBuffer>,
 *            write: (path: string, bytes: ArrayBuffer) => Promise<string>}} Drive
 *   The session's files (runtime/tools.js). fetch rejects a file larger than maxBytes with a RangeError that includes
 *   its size. write creates the file or replaces the one at that path, and resolves to its path.
 * @typedef {import("../core/runjs.js").FileActivity} FileActivity
 * @typedef {(request: import("./net.js").NetRequest, signal?: AbortSignal) => Promise<import("./net.js").NetAnswer>} Net
 * @typedef {{job: number, queries: Set<number>, reads: Set<number>, asks: Set<number>, webOpen?: number, used: () => void,
 *            drive: Drive | null, files: FileActivity, net: Net | null, netCount: number,
 *            listed: Promise<string[]> | null, over: AbortController, cache: Map<string, Promise<ArrayBuffer>>,
 *            fetched: number, sql: Map<string, Promise<ArrayBuffer>>,
 *            sqlBytes: number, sqlCharged: Map<string, number>, sqlTurn: Promise<unknown>, sent: Set<string>,
 *            registered: Set<string>, stale: boolean, writes: number, written: number}} Active
 *   files: what the call did with files. listed: the session's paths, read once per call. cache: the fetched bytes,
 *   by path (each file counted once against fetched). sql: table bytes, by the name a query used. sqlCharged: the
 *   bytes each file (by path) was charged against the SQL budget. sqlTurn: the previous query (queries run one at a
 *   time). sent: the names the database frame has received. registered: every name a query of the call registered
 *   (sent again to a new frame). stale: a file the frame holds has changed (the next query replaces the frame).
 *   over: aborts the call's remaining fetches once the call ends.
 */

/**
 * A file change the code requested, held in `files.pending` until it completes. Stop does not wait for it, but the
 * code that reports the stopped call does (core/runjs.js), so a change that is saved is never left out of the report.
 * @template T
 * @param {FileActivity} files @param {Promise<T>} change
 * @returns {Promise<T>}
 */
function pending(files, change) {
  files.pending.add(change);
  const done = () => files.pending.delete(change);
  change.then(done, done);
  return change;
}

/**
 * The file path for a name (a leading "/" is allowed). Throws an error that explains why when the name is not a path.
 * @param {string} name
 * @returns {string}
 */
export function pathOf(name) {
  const path = name.replace(/^\/+/, "");
  if (!path || path.split("/").some((part) => part === "" || part === "." || part === "..")) {
    throw new Error(`${JSON.stringify(name)} does not name a file: give its path, as fs.readdir() lists it.`);
  }
  return path;
}

/** Whether bytes are a PDF. The header may come after up to 1 KB of other bytes. @param {ArrayBuffer} bytes */
export function isPdf(bytes) {
  return new TextDecoder("latin1").decode(new Uint8Array(bytes, 0, Math.min(bytes.byteLength, 1024))).includes("%PDF-");
}

/** A size in human-readable form (MiB or KiB). @param {number} bytes */
function mib(bytes) {
  return bytes >= MiB ? `${(bytes / MiB).toFixed(1).replace(/\.0$/, "")} MiB` : `${Math.ceil(bytes / 1024)} KiB`;
}

/** @param {string} name */
/** Thrown when a file held open for a view is no longer in the document frame's worker (the worker was restarted). */
class GoneError extends Error {}

/**
 * @typedef {{name: string, html: (signal?: AbortSignal) => Promise<string>,
 *            image: (page: number, box: string | null, signal?: AbortSignal) => Promise<ArrayBuffer>,
 *            held: (sha: string, signal?: AbortSignal) => Promise<ArrayBuffer>, close: () => void}} DocumentHandle
 *   a file held open in the document frame for a view (Sandbox.openDocument). html returns its HTML, image a PDF page
 *   or a box of a page as PNG, and held an image the file contains, by its SHA-256.
 */

/**
 * A queued job's promise that rejects immediately when the signal aborts (Stop), even while the job is still queued.
 * @template T @param {Promise<T>} promise @param {AbortSignal | undefined} signal @returns {Promise<T>}
 */
function untilStopped(promise, signal) {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason ?? new DOMException("Stopped", "AbortError"));
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

const RENDER_MS = 20_000; // time limit for reading one fetched page in the reading frame

/** @param {string} name */
function callBudget(name) {
  return new Error(`One call can read at most ${mib(MAX_CALL_BYTES)} of files; ${name} would pass that. `
    + "Read fewer or smaller files in one call.");
}

/** @param {string} name @param {number} size */
function tooLargeToRead(name, size) {
  return new Error(`${name} is too large to read whole (${mib(size)}; at most ${mib(MAX_READ_BYTES)}). `
    + "Query a table with sql() instead.");
}

export class Frame {
  /**
   * @param {string} src
   * @param {Promise<Record<string, unknown>>} hello sent with the port, once the frame has loaded
   * @param {(data: any) => void} onMessage called for every message that is not a reply, ready or pong
   * @param {{loadMs?: number, notLoaded?: string}} [options] loadMs: the time after creation within which the frame's
   *   page must load; otherwise the frame is destroyed with the reason notLoaded (0 means no limit)
   */
  constructor(src, hello, onMessage, { loadMs = 0, notLoaded = "did not load" } = {}) {
    /** @type {Map<number, {resolve: (data: any) => void, reject: (error: Error) => void}>} */
    this.waiting = new Map();
    this.next = 0;
    /** The reason this frame is no longer used, or null while it is in use. @type {string | null} */
    this.dead = null;
    this.pinged = 0;
    /** How long a ping may go unanswered, and the reason given when the frame is then destroyed (watch). */
    this.silence = { ms: SILENCE_MS, reason: "stopped responding" };
    /** @type {ReturnType<typeof setInterval> | 0} */
    this.heartbeat = 0;
    /** Callbacks waiting for the next pong (see alive). @type {Set<() => void>} */
    this.probes = new Set();
    this.isReady = false;
    /** Whether missing pongs are expected now (another frame in the same process is starting) and not counted. */
    this.excused = () => false;
    this.job = 0; // the call that uses the database frame
    this.names = ""; // for the database frame, the file names it allows, one per line
    /** Handles the running call's final message; onDeath handles the frame's death.
     * @type {((data: any) => void) | null} */
    this.onDone = null;
    /** @type {((reason: string) => void) | null} */
    this.onDeath = null;
    const channel = new MessageChannel();
    this.port = channel.port1;
    /** @type {(value?: unknown) => void} */
    let ready = () => {};
    /** @type {(error: Error) => void} */
    let failed = () => {};
    this.ready = new Promise((resolve, reject) => {
      ready = resolve;
      failed = reject;
    });
    this.ready.catch(() => {}); // a frame destroyed before anything awaited ready
    this.failed = failed;
    /** @type {() => void} */
    let greet = () => {};
    /** Resolves when the frame has received its port and the `hello` message (it answers pings from then on).
     * @type {Promise<void>} */
    this.greeted = new Promise((resolve) => { greet = resolve; });
    this.port.onmessage = ({ data }) => {
      if (this.dead || !data || typeof data !== "object") return;
      if (data.type === "pong") {
        this.pinged = 0;
        for (const probe of this.probes) probe();
        this.probes.clear();
      } else if (data.type === "ready") {
        this.isReady = true;
        ready();
      } else if (data.type === "failed") {
        this.destroy(String(data.error));
      } else if (data.type === "reply" && this.waiting.has(data.n)) {
        const waiter = this.waiting.get(data.n);
        this.waiting.delete(data.n);
        waiter?.resolve(data);
      } else {
        onMessage(data);
      }
    };
    hello.catch(() => {}); // a rejection before the frame has loaded is handled in the load listener (below)
    this.iframe = document.createElement("iframe");
    this.iframe.setAttribute("sandbox", "allow-scripts");
    this.iframe.hidden = true;
    const loading = loadMs ? setTimeout(() => this.destroy(notLoaded), loadMs) : 0;
    this.iframe.addEventListener("load", () => {
      clearTimeout(loading);
      hello.then((message) => {
        if (this.dead) return;
        this.iframe.contentWindow?.postMessage({ ...message, type: "hello" }, "*", [channel.port2]);
        greet();
      }, (/** @type {Error} */ error) => this.destroy(error.message));
    }, { once: true });
    this.iframe.src = src;
    document.body.append(this.iframe);
  }

  /** @param {Record<string, unknown>} message @param {Transferable[]} [transfer] buffers transferred, not copied */
  post(message, transfer = []) {
    if (!this.dead) this.port.postMessage(message, transfer);
  }

  /**
   * Sends a message and waits for its reply.
   * @param {Record<string, unknown>} message
   * @param {Transferable[]} [transfer] buffers transferred rather than copied
   * @returns {Promise<any>}
   */
  request(message, transfer = []) {
    if (this.dead) return Promise.reject(new Error(this.dead));
    const n = ++this.next;
    return new Promise((resolve, reject) => {
      this.waiting.set(n, { resolve, reject });
      this.port.postMessage({ ...message, n }, transfer);
    });
  }

  /** Pings the frame while a call uses it; no pong for this.silence.ms means the frame is dead. @param {boolean} on */
  watch(on) {
    if (on && (this.heartbeat || this.dead)) return; // already watched; the timer is never restarted
    clearInterval(this.heartbeat);
    this.heartbeat = 0;
    this.pinged = 0;
    if (!on) return;
    let last = performance.now();
    let waited = false;
    this.heartbeat = setInterval(() => {
      // Measured from the unanswered ping, so a timer throttled in a background tab does not cause a false alarm.
      // While the database or document frame starts in the same process, it blocks that process for seconds (DuckDB
      // and its Excel extension), and the code frame cannot answer; missing pongs during that time are not counted.
      // A late tick (this page was busy) may run before the pong queued behind it is handled, so the next tick decides.
      const now = performance.now();
      const late = now - last > 2 * PING_MS && !waited;
      last = now;
      waited = late;
      if (late) return;
      if (this.excused()) this.pinged = 0;
      else if (this.pinged && now - this.pinged > this.silence.ms) this.destroy(this.silence.reason);
      else if (!this.pinged) {
        this.pinged = performance.now();
        this.post({ type: "ping" });
      }
    }, PING_MS);
  }

  /** Whether the frame answers a ping within `ms`. @param {number} ms @returns {Promise<boolean>} */
  alive(ms) {
    if (this.dead || !this.isReady) return Promise.resolve(false);
    return new Promise((resolve) => {
      const answered = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        this.probes.delete(answered);
        resolve(false);
      }, ms);
      this.probes.add(answered);
      this.post({ type: "ping" });
    });
  }

  /** Destroys the frame; every request waiting on it fails with `reason`. @param {string} reason */
  destroy(reason) {
    if (this.dead) return;
    this.dead = reason;
    this.watch(false);
    this.failed(new Error(reason));
    for (const waiter of this.waiting.values()) waiter.reject(new Error(reason));
    this.waiting.clear();
    this.port.close();
    this.iframe.remove();
    this.onDeath?.(reason);
  }
}

export class Sandbox {
  /**
   * @param {string} assets the URL of the versioned assets ("/assets/<version>")
   * @param {{deadlineMs?: number}} [options]
   */
  constructor(assets, { deadlineMs = DEADLINE_MS } = {}) {
    this.assets = assets;
    this.deadlineMs = deadlineMs;
    /** @type {Frame | null} */
    this.code = null;
    /** @type {Frame | null} */
    this.database = null;
    /** @type {Frame | null} */
    this.reader = null;
    /** The frame that lays out fetched web pages to read them (frames/render.html). @type {Frame | null} */
    this.renderer = null;
    /** @type {Promise<string> | null} */
    this.readableSource = null;
    /** The number of frames currently starting (missing pongs from the code frame are not counted meanwhile). */
    this.starting = 0;
    this.disposed = false;
    this.jobs = 0;
    /** The table file names the database frame allows (the frame is replaced when a name is added).
     * @type {Set<string>} */
    this.tableNames = new Set();
    /** @type {Promise<unknown>} */
    this.queue = Promise.resolve();
    /** d3, linkedom, the page reader and the net shim as text, fetched once, for the code frame.
     * @type {Promise<Record<string, string>> | null} */
    this.libraries = null;
    /** The running call. @type {Active | null} */
    this.active = null;
    /** The number of files opened for a view so far (openDocument), used to give each one a new handle. */
    this.documents = 0;
  }

  /**
   * Runs code once any earlier call has ended. Rejects with an AbortError if `signal` aborts (Stop); the worker is
   * terminated immediately and nothing is reported.
   * @param {string} code
   * @param {AbortSignal} [signal]
   * @param {{drive?: Drive | null, files?: FileActivity, net?: Net | null}} [options] drive: the session's files.
   *   files: the record of what the call does with files and the web (the caller holds it, so what was done before a
   *   Stop is known). net: web access through the relay (without it, fetch() fails).
   * @returns {Promise<RunOutcome>}
   */
  run(code, signal, { drive = null, files = emptyActivity(), net = null } = {}) {
    const turn = this.queue.then(() => {
      signal?.throwIfAborted(); // stopped while queued (another session's call was running), so it never starts
      // the code's import("https://…") loads through the relay via __import (frames/netshim.js, scan.js); an import
      // declaration, as at the top of a module, is first rewritten into such a call
      const own = /** @type {(code: string) => string} */ (/** @type {any} */ (globalThis).__rewriteImports)(importCalls(code));
      return this.#job({ type: "run", code: own }, signal, drive, 0, files, net);
    });
    this.queue = turn.catch(() => {});
    return untilStopped(turn, signal);
  }

  /** Registers a starting frame; until it is ready or has failed, missing pongs from the code frame are not counted.
   * @param {Frame} frame */
  #starts(frame) {
    this.starting++;
    let over = false;
    const done = () => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      this.starting--;
    };
    const timer = setTimeout(done, 20_000); // a frame that never becomes ready excuses missing pongs only this long
    frame.ready.then(done, done);
  }

  /** Destroys the frames (signing out), so that none of the user's data stays in the page and no frame starts again. */
  dispose() {
    this.disposed = true;
    this.code?.destroy("closed");
    this.database?.destroy("closed");
    this.reader?.destroy("closed");
    this.renderer?.destroy("closed");
  }

  /**
   * The stylesheets a fetched page links to (absolute URLs, at most a few), found in the reading frame.
   * @param {string} html @param {string} url @param {AbortSignal} [signal]
   * @returns {Promise<string[]>}
   */
  async stylesheets(html, url, signal) {
    const reply = await this.#rendered({ type: "links", html, url }, signal);
    return Array.isArray(reply.links) ? reply.links.filter((link) => typeof link === "string") : [];
  }

  /** The reading frame, created when first needed and then kept loaded. It is laid out but not visible. */
  #renderer() {
    if (!this.renderer || this.renderer.dead) {
      const frame = new Frame(`${this.assets}/frames/render.html`, Promise.resolve({}), () => {});
      frame.iframe.hidden = false; // a page is evaluated as it would be displayed, so the frame must be laid out
      frame.iframe.style.cssText = "position:fixed;left:-20000px;top:0;width:1280px;height:2000px;border:0;"
        + "visibility:hidden;pointer-events:none";
      frame.iframe.setAttribute("aria-hidden", "true");
      frame.iframe.tabIndex = -1;
      this.renderer = frame;
    }
    return this.renderer;
  }

  /**
   * Sends a request to the reading frame, with a limit of RENDER_MS and until Stop. A frame that does not reply in time
   * is replaced.
   * @param {Record<string, unknown>} message @param {AbortSignal | undefined} signal
   */
  async #rendered(message, signal) {
    signal?.throwIfAborted();
    const frame = this.#renderer();
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    /** @type {() => void} */
    let onAbort = () => {};
    const over = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("The page took too long to read.")), RENDER_MS);
      onAbort = () => reject(signal?.reason ?? new DOMException("Stopped", "AbortError"));
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    try {
      await Promise.race([frame.ready, over]);
      const reply = await Promise.race([frame.request(message), over]);
      if (typeof reply.error === "string") throw new Error(reply.error);
      return reply;
    } catch (error) {
      if (signal?.aborted || /too long/.test(String(error))) frame.destroy("stopped"); // this also ends the work in it
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  /** The page reader (core/readable.js) as text, for the reading frame. */
  #readable() {
    this.readableSource ??= fetch(`${this.assets}/js/core/readable.js`).then((response) => {
      if (!response.ok) throw new Error("could not load the page reader");
      return response.text();
    });
    this.readableSource.catch(() => {
      this.readableSource = null;
    });
    return this.readableSource;
  }

  #libraries() {
    const text = (/** @type {string} */ path) => fetch(`${this.assets}/vendor/${path}`).then((response) => {
      if (!response.ok) throw new Error(`could not load ${path}`);
      return response.text();
    });
    const own = (/** @type {string} */ path) => fetch(`${this.assets}/${path}`).then((response) => {
      if (!response.ok) throw new Error(`could not load ${path}`);
      return response.text();
    });
    this.libraries ??= Promise.all([text("d3/d3.min.js"), text("linkedom/worker.js"), own("js/core/readable.js"),
      own("frames/scan.js"), own("frames/netshim.js")])
      .then(([d3, linkedom, readable, scan, net]) => ({ d3, linkedom, readable, net: `${scan}\n${net}` }));
    this.libraries.catch(() => {
      this.libraries = null; // fetched again for the next frame
    });
    return this.libraries;
  }

  /**
   * @param {Work} work
   * @param {AbortSignal | undefined} signal
   * @param {Drive | null} drive
   * @param {number} spentMs
   * @param {FileActivity} [files]
   * @param {Net | null} [net]
   * @returns {Promise<RunOutcome>}
   */
  #job(work, signal, drive, spentMs, files = emptyActivity(), net = null) {
    signal?.throwIfAborted();
    const job = ++this.jobs;
    const started = performance.now();
    if (!this.code || this.code.dead) {
      this.code = new Frame(`${this.assets}/frames/code.html`, this.#libraries(), (data) => this.#heard(data));
      this.code.excused = () => this.starting > 0;
    }
    const frame = this.code;
    let usedDatabase = false;
    /** @type {Active} */
    const active = { job, queries: new Set(), reads: new Set(), asks: new Set(), used: () => { usedDatabase = true; },
      drive, files, net, netCount: 0, listed: null, over: new AbortController(), cache: new Map(),
      fetched: 0, sql: new Map(), sqlBytes: 0, sqlCharged: new Map(), sqlTurn: Promise.resolve(),
      sent: new Set(), registered: new Set(), stale: false, writes: 0, written: 0 };
    this.active = active;

    return new Promise((resolve, reject) => {
      let over = false;
      /** @type {ReturnType<typeof setTimeout> | 0} */
      let grace = 0;
      const seconds = Math.round(this.deadlineMs / 1000);
      const timer = setTimeout(() => cancel(work.type === "read" ? `Reading the page took longer than ${seconds} s.`
        : `The code was stopped after ${seconds} s, its time limit. Make it do less, or work on less data at once.`),
      Math.max(0, this.deadlineMs - spentMs));

      /** @param {(() => void)} settle */
      const close = async (settle) => {
        if (over) return;
        over = true;
        clearTimeout(timer);
        clearTimeout(grace);
        signal?.removeEventListener("abort", stop);
        frame.watch(false);
        frame.onDone = null;
        frame.onDeath = null;
        this.active = null;
        active.over.abort(); // fetches still in progress no longer belong to any call
        this.#tidyReader(active.reads.size > 0);
        await this.#tidy(job, usedDatabase, active.queries.size > 0);
        settle();
      };
      const took = () => Math.round((performance.now() - started) / 10) / 100;
      /** @param {Omit<RunOutcome, "seconds">} outcome */
      const finish = (outcome) => void close(() => resolve({ ...outcome, seconds: took(),
        files })); // the call's own record; a file change still in progress is added to it when it completes
      /** The job destroys its own frame. This is not a crash, so onDeath is cleared and `why` gives the actual cause.
       * @param {string} why */
      const drop = (why) => {
        frame.onDeath = null;
        frame.destroy(why);
      };

      /** At the deadline, asks the frame to terminate the worker; the console output up to then is still reported.
       * @param {string} why */
      const cancel = (why) => {
        if (over) return;
        if (!frame.isReady) {
          drop("did not start");
          finish({ status: "error", error: "The code runner did not start. Try again." });
          return;
        }
        frame.onDone = (data) => finish({ status: "error", error: why, console: String(data.console || "") });
        frame.post({ type: "cancel", job });
        grace = setTimeout(() => {
          drop("did not stop in time");
          finish({ status: "error", error: why });
        }, GRACE_MS);
      };
      // On Stop, the worker is terminated now and nothing is reported. A frame still starting is not waited for.
      const stop = () => {
        if (!frame.isReady) drop("stopped before it started");
        else frame.post({ type: "cancel", job });
        void close(() => reject(signal?.reason ?? new DOMException("Stopped", "AbortError")));
      };
      signal?.addEventListener("abort", stop, { once: true });

      frame.onDeath = async () => {
        // The other frames may have shared this frame's process (Chrome puts frames of one site in one process) and
        // so have ended with it. One that does not answer a ping is destroyed too, before the next call sends it work.
        await Promise.all([this.database, this.reader].map(async (other) => {
          if (other && !other.dead && !(await other.alive(1000))) other.destroy("stopped responding");
        }));
        finish({ status: "error", error: work.type === "read" ? "Reading the page stopped responding, so it was ended."
          : "The code stopped responding and was ended. Try again with less data or a simpler approach." });
      };
      frame.onDone = (data) => {
        /** @type {Omit<RunOutcome, "seconds">} */
        const outcome = { status: typeof data.error === "string" ? "error" : "ok" };
        if (typeof data.value === "string") outcome.value = data.value; // including "": the code did return it
        for (const key of /** @type {const} */ (["svg", "error", "console"])) {
          if (typeof data[key] === "string" && data[key]) outcome[key] = data[key];
        }
        if (typeof data.svgChars === "number") outcome.svgChars = data.svgChars;
        if (data.read && typeof data.read === "object") {
          outcome.read = { title: String(data.read.title ?? ""), text: String(data.read.text ?? ""),
            chars: Number(data.read.chars) || 0, scripts: data.read.scripts === true };
        }
        finish(outcome);
      };
      frame.ready.then(() => {
        if (over) return;
        frame.watch(true);
        frame.post({ ...work, job });
      }, () => {}); // a frame that failed to start is reported by onDeath or by the deadline
    });
  }

  /** Handles a message from the code frame that is not a reply: the call's result or a request from its code.
   * @param {any} data */
  #heard(data) {
    const frame = this.code;
    const active = this.active;
    if (!frame || !active || data.job !== active.job) return; // dropped when it is not from the running call
    if (data.type === "done") {
      frame.onDone?.(data);
    } else if (data.type === "ask" && Number.isInteger(data.n) && !active.asks.has(data.n)) {
      // at most MAX_OPEN_ASKS fs, sql and doc requests may be pending at once; web requests are queued instead (net.js)
      const web = data.op === "net";
      if (!web && active.asks.size - (active.webOpen ?? 0) >= MAX_OPEN_ASKS) {
        frame.post({ type: "answer", job: active.job, n: data.n,
          error: `At most ${MAX_OPEN_ASKS} file, SQL, or document requests can be pending at once. Await an existing request before starting another.` });
        return;
      }
      active.asks.add(data.n);
      if (web) active.webOpen = (active.webOpen ?? 0) + 1;
      void this.#answer(frame, active, data).finally(() => {
        active.asks.delete(data.n);
        if (web) active.webOpen = (active.webOpen ?? 1) - 1;
      });
    }
  }

  /**
   * @param {Frame} frame
   * @param {Active} active
   * @param {{n: number, op: string, args: any}} data
   */
  async #answer(frame, active, { n, op, args }) {
    /** @type {{value?: unknown, error?: string}} */
    let answer;
    try {
      if (op === "readdir") answer = { value: await this.#readdir(active, args?.name) };
      else if (op === "readFile") answer = { value: await this.#readFile(active, String(args?.name)) };
      else if (op === "net") answer = { value: await this.#net(active, args) };
      else if (op === "writeFile") {
        answer = { value: await this.#writeFile(active, String(args?.name), args?.bytes) };
      }
      else if (op === "sql") {
        active.queries.add(n);
        try {
          const files = Array.isArray(args?.files) ? args.files.map(String) : null;
          answer = { value: await this.#sql(active, String(args?.query), files) };
        } finally {
          active.queries.delete(n);
        }
      } else if (op === "doc") {
        active.reads.add(n); // added before any await, so a call that ends in the meantime finds the read and ends it
        try {
          answer = { value: await this.#doc(active, String(args?.name)) };
        } finally {
          active.reads.delete(n);
        }
      } else answer = { error: "Unknown request." };
    } catch (error) {
      answer = { error: error instanceof Error ? error.message : String(error) };
    }
    const transfer = answer.value instanceof Uint8Array ? [answer.value.buffer]
      : /** @type {any} */ (answer.value)?.bytes instanceof ArrayBuffer ? [/** @type {any} */ (answer.value).bytes] : []; // created for this answer only
    if (this.active === active) frame.post({ type: "answer", job: active.job, n, ...answer }, transfer);
  }

  /** The call's drive. Throws when the call has none. @param {Active} active */
  #drive(active) {
    if (!active.drive) throw new Error("The files cannot be reached here.");
    return active.drive;
  }

  /**
   * A web request from the code (its fetch()), sent through the relay to a site the session may access; at most
   * MAX_NET per call.
   * @param {Active} active @param {any} args
   */
  async #net(active, args) {
    if (!active.net) throw new Error("The web cannot be reached here.");
    if (active.netCount >= MAX_NET) throw new Error(`One call can make at most ${MAX_NET} web requests.`);
    active.netCount++;
    let headers = {};
    try {
      headers = JSON.parse(String(args?.headers ?? "{}"));
    } catch { /* no headers */ }
    const method = String(args?.method || "GET");
    try {
      const got = await active.net({ url: String(args?.url), method, headers,
        body: args?.bytes instanceof ArrayBuffer ? args.bytes : null }, active.over.signal);
      active.files.web.push(`${method} ${got.url} ${got.status}`);
      return got;
    } catch (error) {
      active.files.web.push(`${method} ${String(args?.url)} failed`);
      throw error;
    }
  }

  /**
   * Records what the call did with a file.
   * @param {Active} active @param {"read" | "written"} kind @param {string} path
   */
  #did(active, kind, path) {
    const list = active.files[kind];
    if (!list.includes(path)) list.push(path);
  }

  /**
   * A file's bytes for this call, fetched once per call and counted once against the call's budget. A file larger
   * than `max` (the limit for its use) or than the remaining budget is not fetched; in the first case, the error comes
   * from `tooLarge`.
   * @param {Active} active
   * @param {string} name
   * @param {number} max
   * @param {(size: number) => Error} tooLarge
   * @returns {Promise<ArrayBuffer>}
   */
  async #bytes(active, name, max, tooLarge) {
    const path = pathOf(name);
    let bytes = active.cache.get(path);
    if (!bytes) {
      const left = MAX_CALL_BYTES - active.fetched;
      const cap = Math.min(max, left);
      if (cap <= 0) throw callBudget(name);
      const drive = this.#drive(active);
      active.fetched += cap; // reserved before the bytes arrive, so concurrent reads never exceed the budget together
      bytes = drive.fetch(path, cap).then((got) => {
        active.fetched += got.byteLength - cap;
        this.#did(active, "read", path);
        return got;
      }, (/** @type {any} */ error) => {
        active.fetched -= cap; // not read, so nothing is charged, and a later read tries again
        active.cache.delete(path);
        if (active.over.signal.aborted) throw new Error("The call has ended.");
        if (error instanceof RangeError && typeof (/** @type {any} */ (error).size) === "number") {
          const size = /** @type {any} */ (error).size;
          throw size > max ? tooLarge(size) : callBudget(name);
        }
        throw new Error(`${name} could not be read${error?.message ? `: ${error.message}` : "."}`);
      });
      active.cache.set(path, bytes);
    }
    return bytes;
  }

  /**
   * The paths of the session's files (those under a folder, if one is named); listed once per call.
   * @param {Active} active
   * @param {unknown} folder
   * @returns {Promise<string[]>}
   */
  async #readdir(active, folder) {
    const name = typeof folder === "string" ? folder.replace(/^\/+|\/+$/g, "") : "";
    const drive = this.#drive(active);
    active.listed ??= drive.list().then((files) => files.map((file) => file.path), (/** @type {any} */ error) => {
      active.listed = null;
      throw new Error(`The files could not be listed${error?.message ? `: ${error.message}` : "."}`);
    });
    const paths = await active.listed;
    return paths.filter((path) => !name || path === name || path.startsWith(`${name}/`));
  }

  /**
   * Saves what the code wrote, as a new file or a new version of the file at that path, within the call's limits. No
   * write starts once the call has ended, and a write already sent is saved even if the call ends in the meantime.
   * @param {Active} active
   * @param {string} name
   * @param {unknown} bytes
   */
  async #writeFile(active, name, bytes) {
    if (!(bytes instanceof ArrayBuffer)) throw new Error("fs.writeFile takes a string, a Uint8Array or an ArrayBuffer.");
    const path = pathOf(name);
    const drive = this.#drive(active);
    if (active.writes >= MAX_WRITES) throw new Error(`One call can write at most ${MAX_WRITES} files.`);
    if (active.written + bytes.byteLength > MAX_WRITE_BYTES) {
      throw new Error(`One call can write at most ${mib(MAX_WRITE_BYTES)} in all.`);
    }
    if (this.active !== active) throw new Error("The call has ended.");
    active.writes++;
    active.written += bytes.byteLength;
    let got;
    try {
      got = await pending(active.files, drive.write(path, bytes));
    } catch (/** @type {any} */ error) {
      throw new Error(`${path} could not be written${error?.message ? `: ${error.message}` : "."}`);
    }
    active.cache.set(got, Promise.resolve(bytes)); // the rest of this call reads the new content
    this.#forgetTable(active, got, false); // a later query reads the new content
    this.#did(active, "written", got);
    void active.listed?.then((paths) => {
      if (!paths.includes(got)) paths.unshift(got); // added to the listing already read in this call
    }, () => {});
    return got;
  }

  /**
   * A PDF, Word, Excel or PowerPoint file as HTML, read by digpdf in the document frame, which starts on the first read
   * and is then kept loaded.
   * @param {Active} active
   * @param {string} name
   * @returns {Promise<{html: string, notes: string[]}>}
   */
  async #doc(active, name) {
    const bytes = await this.#bytes(active, name, MAX_DOC_BYTES,
      (size) => new Error(`${name} is too large to read (${mib(size)}; at most ${mib(MAX_DOC_BYTES)}).`));
    if (this.active !== active) throw new Error("The call has ended."); // no frame is started for an ended call
    if (bytes.byteLength > MAX_DOC_BYTES) throw new Error(`${name} is too large to read (${mib(bytes.byteLength)}).`);
    const reader = await this.#reader();
    if (this.active !== active || reader.dead) throw new Error("The call has ended.");
    const copy = bytes.slice(0);
    const reply = await this.#ask(reader, { type: "doc", name, bytes: copy }, [copy]);
    if (this.active !== active) throw new Error("The call has ended.");
    return { html: String(reply.html), notes: Array.isArray(reply.notes) ? reply.notes.map(String) : [] };
  }

  /**
   * A web page that read_url fetched, as text. A PDF is first converted to HTML by the document frame, and hidden is
   * the count in that frame's reply. The HTML is read in the code frame (core/readable.js). Like a call, the read waits
   * in the queue until any running call has ended, and Stop (the signal) ends it immediately.
   * @param {{html?: string, pdf?: ArrayBuffer, url: string, css?: {url: string, css: string}[]}} page
   *   css: each fetched stylesheet, by the URL the page linked it from (#readPage does not use it)
   * @param {AbortSignal} [signal]
   * @returns {Promise<ReadPage & {hidden: number, hiddenTexts?: {text: string, kind: string}[]}>}
   */
  readPage(page, signal) {
    const turn = this.queue.then(() => this.#readPage(page, signal));
    this.queue = turn.catch(() => {});
    return turn;
  }

  /**
   * Page n (from 1) of a PDF, or the box "x0,y0,x1,y1" of that page on digpdf's 0-1000 grid, rendered by digpdf as PNG
   * (2 pixels per point; a box gets up to 2000 pixels on its long side). Like a call, it waits in the queue until any
   * running call has ended.
   * @param {ArrayBuffer} pdf @param {string} name @param {number} page @param {string | null} box
   * @param {AbortSignal} [signal]
   * @returns {Promise<ArrayBuffer>}
   */
  pdfImage(pdf, name, page, box, signal) {
    const turn = this.queue.then(() => signal?.throwIfAborted()).then(() => this.#onReader(async ({ reader }) => {
      const frame = await reader();
      if (!frame) throw new DOMException("Stopped", "AbortError");
      const copy = pdf.slice(0);
      const reply = await this.#ask(frame, { type: "image", name, bytes: copy, page, box }, [copy]);
      if (!(reply.image instanceof ArrayBuffer)) throw new Error("digpdf drew nothing.");
      return reply.image;
    }, signal, 0));
    this.queue = turn.catch(() => {});
    return untilStopped(turn, signal);
  }

  /**
   * digpdf's HTML of a PDF, Word, Excel or PowerPoint file, outside a call. Search indexes it in pieces, so the HTML is
   * returned whole, without the size limit on the HTML that code receives. Like a call, it waits in the queue until
   * any running call has ended.
   * @param {ArrayBuffer} bytes @param {string} name @param {AbortSignal} [signal]
   * @returns {Promise<string>}
   */
  documentHtml(bytes, name, signal) {
    if (bytes.byteLength > MAX_DOC_BYTES) return Promise.reject(new Error(`${name} is too large to read (${mib(bytes.byteLength)}).`));
    const turn = this.queue.then(() => signal?.throwIfAborted()).then(() => this.#onReader(async ({ reader }) => {
      const frame = await reader();
      if (!frame) throw new DOMException("Stopped", "AbortError");
      const copy = bytes.slice(0);
      const reply = await this.#ask(frame, { type: "doc", name, bytes: copy, whole: true }, [copy]);
      return String(reply.html);
    }, signal, 0));
    this.queue = turn.catch(() => {});
    return untilStopped(turn, signal);
  }

  /**
   * An image contained in a PDF, Word, Excel or PowerPoint file, by its SHA-256 (data-sha256 in the file's HTML), in
   * the format stored in the file (digpdf returns PDF images as JPEG or PNG). Like a call, it waits in the queue until
   * any running call has ended.
   * @param {ArrayBuffer} bytes @param {string} name @param {string} sha
   * @param {AbortSignal} [signal]
   * @returns {Promise<ArrayBuffer>}
   */
  heldImage(bytes, name, sha, signal) {
    const turn = this.queue.then(() => signal?.throwIfAborted()).then(() => this.#onReader(async ({ reader }) => {
      const frame = await reader();
      if (!frame) throw new DOMException("Stopped", "AbortError");
      const copy = bytes.slice(0);
      const reply = await this.#ask(frame, { type: "image", name, bytes: copy, sha }, [copy]);
      if (!(reply.image instanceof ArrayBuffer)) throw new Error("digpdf gave no image.");
      return reply.image;
    }, signal, 0));
    this.queue = turn.catch(() => {});
    return untilStopped(turn, signal);
  }

  /**
   * A file held open in the document frame for one view of it (the panel's view). The file is sent there once, and
   * its HTML, rendered pages and contained images are read from that copy. Like a call, each read waits in the queue
   * until any running call has ended. An aborted signal cancels a read that has not started and stops waiting for one
   * in progress, which runs to completion because the frame is not stopped for a view. close() releases the copy.
   * @param {ArrayBuffer} bytes @param {string} name
   * @returns {DocumentHandle}
   */
  openDocument(bytes, name) {
    const handle = `view-${++this.documents}`;
    /** @type {Frame | null} the frame that holds the copy */
    let holder = null;
    let closed = false;
    /** @param {Frame} frame */
    const ensure = async (frame) => {
      if (holder === frame) return;
      const copy = bytes.slice(0);
      await this.#ask(frame, { type: "open", handle, bytes: copy }, [copy]);
      if (closed) { // closed while the copy was being sent, so the copy is released
        frame.request({ type: "close", handle }).catch(() => {});
        throw new DOMException("The document view was closed.", "AbortError");
      }
      holder = frame;
    };
    /** @template T @param {(frame: Frame) => Promise<T>} work @param {AbortSignal | undefined} signal @returns {Promise<T>} */
    const turn = (work, signal) => {
      const run = this.queue.then(() => {
        if (closed) throw new DOMException("The document view was closed.", "AbortError");
        signal?.throwIfAborted();
      }).then(() => this.#onReader(async ({ reader }) => {
        const frame = await reader();
        if (!frame) throw new DOMException("Stopped", "AbortError");
        await ensure(frame);
        try {
          return await work(frame);
        } catch (error) {
          if (!(error instanceof GoneError)) throw error;
          holder = null; // the worker was restarted; the copy is sent again, once
          await ensure(frame);
          return await work(frame);
        }
      }, undefined, 0));
      this.queue = run.catch(() => {});
      return untilStopped(run, signal);
    };
    return {
      name,
      html: (signal) => turn(async (frame) => String((await this.#ask(frame, { type: "doc", name, handle, whole: true })).html), signal),
      image: (page, box, signal) => turn(async (frame) => {
        const reply = await this.#ask(frame, { type: "image", name, handle, page, box });
        if (!(reply.image instanceof ArrayBuffer)) throw new Error("digpdf drew nothing.");
        return reply.image;
      }, signal),
      held: (sha, signal) => turn(async (frame) => {
        const reply = await this.#ask(frame, { type: "image", name, handle, sha });
        if (!(reply.image instanceof ArrayBuffer)) throw new Error("digpdf gave no image.");
        return reply.image;
      }, signal),
      close: () => {
        if (closed) return;
        closed = true;
        const frame = holder;
        holder = null;
        if (frame && !frame.dead) frame.request({ type: "close", handle }).catch(() => {}); // not queued, so it does not wait for other work
      },
    };
  }

  /** @param {{html?: string, pdf?: ArrayBuffer, url: string, css?: {url: string, css: string}[]}} page @param {AbortSignal | undefined} signal */
  async #readPage({ html = "", pdf, url, css = [] }, signal) {
    signal?.throwIfAborted();
    const started = performance.now();
    let hidden = 0;
    if (pdf) {
      const read = await this.#onReader(async ({ reader }) => {
        const frame = await reader();
        if (!frame) throw new DOMException("Stopped", "AbortError");
        const copy = pdf.slice(0);
        const reply = await this.#ask(frame, { type: "doc", name: "page.pdf", bytes: copy }, [copy]);
        return { html: String(reply.html), hidden: Number(reply.hidden) || 0 };
      }, signal, 0);
      ({ html, hidden } = read);
    }
    // The time spent reading the PDF counts against the page's deadline.
    const outcome = await this.#job({ type: "read", html, url }, signal, null, performance.now() - started);
    if (outcome.status !== "ok" || !outcome.read) throw new Error(outcome.error ?? "The page could not be read.");
    return { ...outcome.read, hidden };
  }

  /**
   * Runs work on the document frame outside a call (a preview of hidden text, a fetched PDF). The work has exclusive
   * use of the frame from the moment it requests it (no call runs meanwhile), so when the time limit is reached or the
   * signal aborts, the frame is destroyed, whether the work in it has started or not. digpdf cannot be interrupted,
   * and its result would belong to no work. Stopped work changes nothing after its next await; its downloads are
   * aborted with it (`signal`).
   * @template T
   * @param {(turn: {stopped: () => boolean, reader: () => Promise<Frame | null>, signal: AbortSignal}) => Promise<T>} work
   * @param {AbortSignal | undefined} signal
   * @param {number} spentMs time already spent, by which the work's deadline is shortened
   * @returns {Promise<T>}
   */
  async #onReader(work, signal, spentMs) {
    let stopped = false;
    let usesReader = false;
    /** @type {(error: Error) => void} */
    let fail = () => {};
    /** @type {Promise<never>} */
    const over = new Promise((_, reject) => { fail = reject; });
    const halt = new AbortController();
    /** @param {Error} error */
    const stop = (error) => {
      stopped = true;
      halt.abort();
      if (usesReader) this.reader?.destroy(error.message);
      fail(error);
    };
    const timer = setTimeout(() => stop(new Error("The document reader timed out.")),
      Math.max(0, this.deadlineMs - spentMs));
    const leave = () => stop(new DOMException("The session was closed.", "AbortError"));
    signal?.addEventListener("abort", leave, { once: true });
    const reader = async () => {
      usesReader = true;
      const frame = await this.#reader();
      return stopped || frame.dead ? null : frame;
    };
    try {
      return await Promise.race([work({ stopped: () => stopped, reader, signal: halt.signal }), over]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", leave);
      if (usesReader) this.reader?.watch(false); // no call runs meanwhile, so this was the frame's only work
    }
  }

  /** The document frame, started on the first read and then kept loaded. @returns {Promise<Frame>} */
  async #reader() {
    if (this.disposed) throw new Error("The document reader is closed.");
    if (!this.reader || this.reader.dead) {
      this.reader = new Frame(`${this.assets}/frames/doc.html`, Promise.resolve({}), () => {});
      this.#starts(this.reader);
    }
    const reader = this.reader;
    await reader.ready.catch((/** @type {Error} */ error) => {
      throw new Error(`The document reader could not start: ${error.message}`);
    });
    return reader;
  }

  /**
   * Sends one request to the document frame, with the heartbeat on while it runs.
   * @param {Frame} reader
   * @param {Record<string, unknown>} message
   * @param {Transferable[]} [transfer]
   */
  async #ask(reader, message, transfer) {
    reader.watch(true);
    const reply = await reader.request(message, transfer).catch((/** @type {Error} */ error) => {
      throw new Error(`The document reader ${error.message}; the next read starts a fresh one.`);
    });
    if (typeof reply.error === "string") throw reply.gone ? new GoneError(reply.error) : new Error(reply.error);
    return reply;
  }

  /**
   * CSV and other text as a string; anything else (Excel, a PDF, an image) as bytes.
   * @param {Active} active
   * @param {string} name
   */
  async #readFile(active, name) {
    const bytes = await this.#bytes(active, name, MAX_READ_BYTES, (size) => tooLargeToRead(name, size));
    if (bytes.byteLength > MAX_READ_BYTES) throw tooLargeToRead(name, bytes.byteLength);
    return TEXT.test(name) ? new TextDecoder().decode(bytes) : new Uint8Array(bytes.slice(0));
  }

  /**
   * Handles a change to a file that the call's queries may have read (replaced, or refused because it changed or was
   * deleted). The names the queries used for it are dropped (a deleted one is not sent again), and a database frame
   * that holds it is marked to be replaced when the next query starts, because a frame never registers a name twice.
   * The frame is never replaced during a running query; the next query sends the call's files, with this file's
   * current content, to a new frame. A change completed after the call ended has no effect, because the frame may
   * belong to another call by then.
   * @param {Active} active @param {string} path @param {boolean} gone
   */
  #forgetTable(active, path, gone) {
    if (this.active !== active) return;
    const same = (/** @type {string} */ name) => {
      try {
        return pathOf(name) === path;
      } catch {
        return false;
      }
    };
    // The file is held for a query (one may be sending these bytes to the frame now) or in the frame; in both cases,
    // the next query starts on a new frame.
    if ([...active.sql.keys(), ...active.sent].some(same)) active.stale = true;
    for (const name of [...active.sql.keys()]) if (same(name)) active.sql.delete(name);
    if (gone) for (const name of [...active.registered]) if (same(name)) active.registered.delete(name);
  }

  /**
   * The bytes of the table files a query names, fetched once per call, one after another, each within the remainder
   * of the call's SQL budget (a file is counted once, whatever name it is used under). A PDF is never sent to DuckDB
   * (its bytes still count against the call's fetches).
   * @param {Active} active
   * @param {string[]} names as the query gives them
   * @returns {Promise<ArrayBuffer[]>}
   */
  async #tableBytes(active, names) {
    /** @type {Promise<ArrayBuffer>[]} */
    const got = []; // this query's own list; a file change in the meantime may drop the call's entry, but not these
    for (const name of names) {
      const held = active.sql.get(name);
      if (held) {
        got.push(held);
        continue;
      }
      const key = pathOf(name);
      const paid = active.sqlCharged.get(key) ?? 0; // the bytes charged for this file (under any name, at any version)
      const cap = MAX_SQL_BYTES - active.sqlBytes + paid;
      const tooMuch = () => new Error(`sql() can use at most ${mib(MAX_SQL_BYTES)} of files in one call; ${name} `
        + "would pass that.");
      if (cap <= 0) throw tooMuch();
      const bytes = this.#bytes(active, name, cap, tooMuch).then((got) => {
        if (isPdf(got)) throw new Error(`${name} is a PDF, not a table. Use read_file to read it, or digpdf.html() in run_js for programmatic parsing.`);
        return got;
      });
      active.sql.set(name, bytes);
      got.push(bytes);
      try {
        const size = (await bytes).byteLength;
        // Charged by its current size (also a file the call already held, or a larger version after a write).
        if (size > paid) {
          if (active.sqlBytes + size - paid > MAX_SQL_BYTES) throw tooMuch();
          active.sqlBytes += size - paid;
          active.sqlCharged.set(key, size);
        }
      } catch (error) {
        if (active.sql.get(name) === bytes) active.sql.delete(name);
        throw error;
      }
    }
    return Promise.all(got);
  }

  /**
   * Runs a query in the database frame over the files it names. A call runs one query at a time, because each query
   * may replace the frame and spend the budget.
   * @param {Active} active
   * @param {string} query
   * @param {string[] | null} files
   */
  #sql(active, query, files) {
    const turn = active.sqlTurn.then(() => this.#query(active, query, files));
    active.sqlTurn = turn.catch(() => {});
    return turn;
  }

  /**
   * The database frame allows every table file name that a query on this page has used. When a name is added, the
   * frame is replaced once that file's bytes have been fetched, and the call's files are sent to the new frame. Only
   * the files named by a query of this call are registered in it. Each file is sent to the frame once per call, with
   * the first query that needs it.
   * @param {Active} active
   * @param {string} query
   * @param {string[] | null} files
   */
  async #query(active, query, files) {
    if (this.active !== active) throw new Error("The call has ended.");
    if (active.stale) { // a file the frame holds changed; no query runs now (one at a time), so it is replaced here
      active.stale = false;
      active.sent.clear();
      if (this.database && !this.database.dead) this.database.destroy("a file it held changed");
    }
    // When files is not given, the table files the query names in quotes ('data.csv', 'report/sales.xlsx') are used.
    const named = [...query.matchAll(/'([^']+\.(?:csv|tsv|xlsx))'/gi)].map((m) => m[1]);
    const wanted = [...new Set(files ?? named)];
    for (const name of wanted) {
      pathOf(name); // throws if the name is not a path of the session's files
      if (!TABLE.test(name)) throw new Error(`${JSON.stringify(name)} is not a table file (CSV, TSV or Excel).`);
    }
    const needed = [...new Set([...wanted, ...active.registered])];
    const bytes = await this.#tableBytes(active, needed); // fetched before the frame is replaced for them
    if (this.active !== active) throw new Error("The call has ended.");
    const fresh = needed.filter((name) => !this.tableNames.has(name));
    if (fresh.length) {
      if (this.tableNames.size + fresh.length > MAX_TABLE_NAMES) {
        this.tableNames = new Set(needed); // reset to the files this call needs
      }
      for (const name of fresh) this.tableNames.add(name);
    }
    const names = [...this.tableNames].join("\n");
    if (this.database && !this.database.dead && this.database.names !== names) {
      this.database.destroy("its files changed"); // its allowed paths are fixed when it starts
    }
    if (!this.database || this.database.dead) {
      this.database = new Frame(`${this.assets}/frames/duckdb.html`,
        Promise.resolve({ names: names.split("\n") }), () => {});
      this.database.names = names;
      this.#starts(this.database);
      active.sent.clear(); // a frame created during the call has none of the call's files, so they are sent again
    }
    const database = this.database;
    active.used(); // from here on the call uses the database frame; a stop while it starts replaces it
    await database.ready.catch((/** @type {Error} */ error) => {
      throw new Error(`The database could not start: ${error.message}`);
    });
    if (this.active !== active || database.dead) throw new Error("The call has ended.");
    /** @type {Record<string, ArrayBuffer>} */
    const given = {};
    needed.forEach((name, i) => {
      if (active.sent.has(name)) return; // an earlier query of this call already sent it
      active.sent.add(name);
      active.registered.add(name);
      given[name] = bytes[i].slice(0);
    });
    database.watch(true);
    const reply = await database.request({ type: "sql", job: active.job, query, files: given }, Object.values(given))
      .catch((/** @type {Error} */ error) => ({ error: `The database ${error.message}; the next query starts a fresh one.` }));
    if (typeof reply.error === "string") {
      // The files may not have been registered, so a later query of the call sends them again (the frame skips
      // the ones it already has).
      for (const name of Object.keys(given)) active.sent.delete(name);
      throw new Error(reply.error);
    }
    return reply.rows;
  }

  /**
   * After a call, turns off the document frame's heartbeat, or destroys the frame if a read is still in progress
   * (digpdf cannot be interrupted, and its result would belong to no call).
   * @param {boolean} busy
   */
  #tidyReader(busy) {
    const reader = this.reader;
    if (!reader || reader.dead) return;
    reader.watch(false);
    if (busy) reader.destroy("a file was still being read");
  }

  /**
   * After a call, asks the database frame to drop the call's files and connection, or destroys the frame if that is
   * not possible (a query is still running, objects were left behind, or there is no reply in time).
   * @param {number} job
   * @param {boolean} used whether the call ran SQL
   * @param {boolean} busy whether a query was still running
   */
  async #tidy(job, used, busy) {
    const database = this.database;
    if (!used || !database || database.dead) return;
    database.watch(false);
    if (busy) {
      database.destroy("a query was still running");
      return;
    }
    const timeout = new Promise((resolve) => setTimeout(() => resolve({ clean: false }), GRACE_MS));
    const reply = await Promise.race([database.request({ type: "end", job }).catch(() => ({ clean: false })), timeout]);
    if (!(/** @type {{clean?: boolean}} */ (reply).clean)) database.destroy("left objects behind");
  }
}
