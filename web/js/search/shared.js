// @ts-check
/**
 * One set of embedding models for all of this page's tabs in this browser, instead of one set per tab. The tab that
 * holds the Web Lock "search-model" runs them (embedder.js). One model serves searches; it starts at once and stays
 * loaded, so a search never waits for a text being indexed. The other serves indexing and is stopped when it has no
 * work. The other tabs send their texts to that tab over a BroadcastChannel and receive the results. When that tab
 * closes, the next tab waiting for the lock starts the models, and the texts without a result yet are sent again.
 *
 * The channel reaches only the page's own tabs (its origin), which share the same sessions in the same database. The
 * frames of the agent's code and of the model have an opaque origin and cannot join it. Where the browser has no Web
 * Locks (http on a network address), each tab runs its own models.
 *
 * The state of the search model (downloading, starting, failed) is broadcast to every tab over the same channel.
 *
 * @typedef {{kind: "query" | "split" | "embed", text: string, title?: string}} Ask
 * @typedef {import("./embedder.js").ModelState} ModelState
 */
import { Embedder } from "./embedder.js";

const LOCK = "search-model";

export class SharedModels {
  /** @param {string} assets the base URL of the page's files (vendor/ is under it) */
  constructor(assets) {
    this.assets = assets;
    /** The models, when this tab runs them. @type {{search: Embedder, index: Embedder} | null} */
    this.local = null;
    /** This tab's requests that have no result yet, by number. @type {Map<number, {ask: Ask, resolve: (value: any) => void, reject: (error: Error) => void}>} */
    this.waiting = new Map();
    this.asked = 0;
    /** The state of the search model in the tab that runs it. @type {ModelState} */
    this.state = { phase: "idle" };
    /** Callbacks notified of each change of the state. @type {Set<(state: ModelState) => void>} */
    this.watchers = new Set();
    /** @type {BroadcastChannel | null} */
    this.channel = null;
    this.tab = "";
    if (!navigator.locks || typeof BroadcastChannel !== "function") {
      this.#run();
      return;
    }
    this.tab = crypto.randomUUID();
    const channel = new BroadcastChannel(LOCK);
    channel.onmessage = ({ data }) => this.#heard(data);
    this.channel = channel;
    void navigator.locks.request(LOCK, () => {
      this.#run();
      channel.postMessage({ type: "running" }); // the other tabs resend their requests that have no result
      return new Promise(() => {}); // held until this tab closes
    });
  }

  /** Runs the models in this tab, and handles this tab's pending requests here. */
  #run() {
    const search = new Embedder(this.assets, { keep: true, onState: (state) => {
      this.#setState(state);
      this.channel?.postMessage({ type: "state", state });
    } });
    this.local = { search, index: new Embedder(this.assets) };
    void this.local.search.warm();
    for (const [n, waiting] of this.waiting) {
      this.waiting.delete(n);
      this.#answer(waiting.ask).then(waiting.resolve, waiting.reject);
    }
  }

  /** @param {ModelState} state */
  #setState(state) {
    this.state = state;
    for (const watcher of this.watchers) watcher(state);
  }

  /** Registers a watcher for each change of the search model's state. @param {(state: ModelState) => void} watcher @returns {() => void} removes the watcher */
  onState(watcher) {
    this.watchers.add(watcher);
    return () => this.watchers.delete(watcher);
  }

  /** @param {Ask} ask @returns {Promise<any>} */
  #answer({ kind, text, title }) {
    const { search, index } = /** @type {{search: Embedder, index: Embedder}} */ (this.local);
    if (kind === "query") return search.query(String(text));
    if (kind === "split") return index.split(String(text), String(title ?? ""));
    return index.embed(String(text), String(title ?? ""));
  }

  /** @param {any} data */
  #heard(data) {
    const channel = /** @type {BroadcastChannel} */ (this.channel);
    if (data?.type === "ask" && this.local) {
      const { from, n } = data;
      channel.postMessage({ type: "state", state: this.state }); // a tab that sends a request gets the model's current state
      this.#answer(data).then((result) => channel.postMessage({ type: "answer", to: from, n, result }),
        (error) => channel.postMessage({ type: "answer", to: from, n, error: error instanceof Error ? error.message : String(error) }));
    } else if (data?.type === "answer" && data.to === this.tab) {
      const waiting = this.waiting.get(data.n);
      if (!waiting) return; // already answered (the request was sent again)
      this.waiting.delete(data.n);
      if (typeof data.error === "string") waiting.reject(new Error(data.error));
      else waiting.resolve(data.result);
    } else if (data?.type === "state" && !this.local && data.state && typeof data.state.phase === "string") {
      this.#setState(data.state);
    } else if (data?.type === "running") {
      for (const [n, { ask }] of this.waiting) channel.postMessage({ type: "ask", from: this.tab, n, ...ask });
    }
  }

  /** @param {Ask} ask @returns {Promise<any>} */
  #ask(ask) {
    if (this.local) return this.#answer(ask);
    return new Promise((resolve, reject) => {
      const n = ++this.asked;
      this.waiting.set(n, { ask, resolve, reject });
      /** @type {BroadcastChannel} */ (this.channel).postMessage({ type: "ask", from: this.tab, n, ...ask });
    });
  }

  /** A query's vector. @param {string} text @returns {Promise<Float32Array>} */
  query(text) {
    return this.#ask({ kind: "query", text });
  }

  /** A searchable text split into pieces that fit the model (Embedder.split). @param {string} text @param {string} [title] @returns {Promise<string[]>} */
  split(text, title = "") {
    return this.#ask({ kind: "split", text, title });
  }

  /** A piece's vector (Embedder.embed). @param {string} text @param {string} [title] @returns {Promise<Float32Array>} */
  embed(text, title = "") {
    return this.#ask({ kind: "embed", text, title });
  }
}
