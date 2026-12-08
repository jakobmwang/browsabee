// Runs searches in the shared index in worker threads (worker.mjs), so the server keeps handling requests while they
// run and several searches can run at once. Before a search, the index's version is checked. If the indexer changed
// it, one worker reads the vectors again into shared memory and every worker receives them.

import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";
import { openIndex, version } from "./store.mjs";

export class Searcher {
  /** @param {string} file the index file @param {number} [count] the number of workers */
  constructor(file, count = Math.max(1, Math.min(4, availableParallelism() - 1))) {
    this.file = file;
    this.db = openIndex(file, { readOnly: true });
    this.workers = Array.from({ length: count }, () => {
      const worker = new Worker(new URL("./worker.mjs", import.meta.url), { workerData: { file } });
      worker.unref();
      return { worker, busy: 0 };
    });
    /** @type {Map<number, {resolve: (value: any) => void, reject: (error: Error) => void}>} */
    this.waiting = new Map();
    this.next = 0;
    for (const { worker } of this.workers) {
      worker.on("message", (message) => {
        const waiter = this.waiting.get(message.n);
        this.waiting.delete(message.n);
        if (message.error) waiter?.reject(new Error(message.error));
        else waiter?.resolve(message);
      });
    }
    this.loaded = "\u0000"; // no version: the first search reads the vectors
    /** @type {Promise<void> | null} */
    this.loading = null;
    /** Searches in progress (close waits for them). @type {Set<Promise<unknown>>} */
    this.running = new Set();
    this.closed = false;
  }

  /** @param {{worker: Worker, busy: number}} slot @param {Record<string, unknown>} message */
  #ask(slot, message) {
    const n = ++this.next;
    slot.busy++;
    return new Promise((resolve, reject) => {
      this.waiting.set(n, { resolve, reject });
      slot.worker.postMessage({ ...message, n });
    }).finally(() => slot.busy--);
  }

  /** Makes the workers use the index's current vectors. */
  async #fresh() {
    const now = version(this.db);
    if (now === this.loaded) return;
    this.loading ??= (async () => {
      const data = await this.#ask(this.workers[0], { type: "load" });
      await Promise.all(this.workers.map((slot) => this.#ask(slot, { type: "use", ids: data.ids, files: data.files, vectors: data.vectors, keys: data.keys })));
      this.loaded = data.version;
    })().finally(() => {
      this.loading = null;
    });
    await this.loading;
  }

  /**
   * @param {string} query @param {number[] | null} vector the query's vector (core.js asQuery), or null for words only
   * @param {number} limit
   * @returns {Promise<{source: string, path: string, title: string, snippet: string, score: number}[]>}
   */
  search(query, vector, limit) {
    if (this.closed) return Promise.reject(new Error("The search was closed."));
    const run = (async () => {
      await this.#fresh();
      const slot = this.workers.reduce((a, b) => (b.busy < a.busy ? b : a));
      return (await this.#ask(slot, { type: "search", query, vector, limit })).hits;
    })();
    this.running.add(run);
    return run.finally(() => this.running.delete(run));
  }

  /** Stops accepting searches, and terminates the workers once the searches in progress have finished. */
  async close() {
    this.closed = true;
    await Promise.allSettled([...this.running]);
    await Promise.all(this.workers.map(({ worker }) => worker.terminate()));
    this.db.close();
  }
}
