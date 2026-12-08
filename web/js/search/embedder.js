// @ts-check
/**
 * The embedding model for search, in its own frame (frames/embed.html), which takes texts and returns vectors. The
 * model file is fetched once and stored in this browser (model-file.js), and the frame receives it from there as a
 * Blob. A model loaded for CONTEXT_TOKENS (2,048) uses up to about 1.2 GB of memory while it processes a text of that
 * length (measured in Chromium). One tab runs the models for all tabs (shared.js).
 *
 * @typedef {{phase: "idle" | "download" | "start" | "ready" | "failed", got?: number, size?: number, error?: string}} ModelState
 *   download: the file is being fetched (got of size bytes); start: the frame is loading it; failed: the last start or
 *   call failed
 */
import { Frame } from "../runtime/sandbox.js";
import { asDocument, asQuery, CONTEXT_TOKENS, fitsPiece, splitText } from "./core.js";
import { forgetModel, modelFile } from "./model-file.js";

const FILE = "embeddinggemma-2/embeddinggemma-2-Q8_0.gguf";
const IDLE_MS = 5 * 60_000;
// The frame replies to pings while the model loads and processes text (wllama runs in a worker of the frame). No reply
// for this long means the frame is gone (crashed, out of memory).
const SILENCE_MS = 10_000;
const LOAD_MS = 15_000; // how long the model's frame (frames/embed.html) may take to load

export class Embedder {
  /**
   * @param {string} assets the base URL of the page's files (vendor/ is under it)
   * @param {{keep?: boolean, onState?: (state: ModelState) => void}} [options] keep: the model stays loaded until
   *   stop(), instead of being stopped IDLE_MS after its last work; onState: called on each change of the model's state
   */
  constructor(assets, { keep = false, onState = () => {} } = {}) {
    this.assets = assets;
    this.keep = keep;
    this.onState = onState;
    this.url = new URL(`${assets}/vendor/${FILE}`, location.href).href;
    /** @type {Frame | null} */
    this.frame = null;
    /** @type {ReturnType<typeof setTimeout> | 0} */
    this.idle = 0;
    this.busy = 0;
    /** The queue of pieces to index, processed one at a time in order. @type {Promise<unknown>} */
    this.pieces = Promise.resolve();
  }

  /** The frame, started if it is not running. */
  #ready() {
    if (!this.frame || this.frame.dead) {
      const file = modelFile(this.url, (got, size) => {
        if (this.frame === frame) this.onState({ phase: "download", got, size });
      });
      const frame = new Frame(`${this.assets}/frames/embed.html`, file.then((blob) => {
        if (this.frame === frame) this.onState({ phase: "start" });
        return { file: blob, contextTokens: CONTEXT_TOKENS };
      }), () => {}, { loadMs: LOAD_MS, notLoaded: "Search model failed to load." });
      frame.silence = { ms: SILENCE_MS, reason: "Search model stopped responding." };
      // the frame is watched for silence from when it has the file (before that, nothing in it runs), while it starts
      // and while it handles a request (#ask)
      void frame.greeted.then(() => {
        if (this.busy) frame.watch(true);
      });
      frame.ready.then(() => {
        if (this.frame === frame) this.onState({ phase: "ready" });
      }, (/** @type {Error} */ error) => {
        if (this.frame === frame) this.onState({ phase: "failed", error: error.message });
        if (/could not start/.test(error.message)) void forgetModel(this.url).catch(() => {});
      });
      this.frame = frame;
    }
    return this.frame;
  }

  /** @param {Record<string, unknown>} message */
  async #ask(message) {
    clearTimeout(this.idle);
    this.busy++;
    const frame = this.#ready();
    try {
      await frame.ready;
      frame.watch(true);
      const reply = await frame.request(message);
      if (typeof reply.error === "string") throw new Error(reply.error);
      return reply;
    } catch (error) {
      // the frame died during the call (it crashed, or stopped responding); this is also reported as the model's state
      if (frame.dead && frame.isReady && this.frame === frame) this.onState({ phase: "failed", error: frame.dead });
      throw error;
    } finally {
      if (--this.busy === 0) {
        this.frame?.watch(false);
        if (!this.keep) this.idle = setTimeout(() => this.stop(), IDLE_MS);
      }
    }
  }

  /**
   * Starts the model and embeds one short text, so the first search does not wait for the start. A failure here shows
   * at the next use.
   */
  async warm() {
    await this.#ask({ type: "embed", texts: [asQuery("warm up")] }).catch(() => {});
  }

  /** A query's vector. @param {string} text @returns {Promise<Float32Array>} */
  async query(text) {
    const { vectors } = await this.#ask({ type: "embed", texts: [asQuery(text)] });
    return vectors[0];
  }

  /**
   * A searchable text split into pieces that fit the model with their prefix (core.js splitText, at paragraphs, then
   * lines, sentences, words), counted by the model's own tokenizer.
   * @param {string} text @param {string} [title] @returns {Promise<string[]>}
   */
  async split(text, title = "") {
    const count = async (/** @type {string} */ t) => /** @type {number} */ ((await this.#ask({ type: "count", text: t })).tokens);
    return splitText(text, fitsPiece(count, title));
  }

  /**
   * A piece's vector (a piece of a searchable text, with the title of that text). Pieces are sent to the model one at
   * a time, in the order of the calls.
   * @param {string} text @param {string} [title] @returns {Promise<Float32Array>}
   */
  async embed(text, title = "") {
    const turn = this.pieces.then(() => this.#ask({ type: "embed", texts: [asDocument(text, title)] }));
    this.pieces = turn.catch(() => {});
    return (await turn).vectors[0];
  }

  /**
   * Stops the model and frees its memory, and cancels a start in progress (a download continues). The next text starts
   * it again.
   */
  stop() {
    clearTimeout(this.idle);
    this.frame?.destroy("stopped");
    this.frame = null;
    this.onState({ phase: "idle" });
  }
}
