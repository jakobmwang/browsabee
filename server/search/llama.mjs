// The embedding model on the server: llama.cpp's server (llama-server) with the same model file the page uses
// (vendor.json), so its vectors and the page's vectors are directly comparable. It is started separately, for example:
//   llama-server -m embeddinggemma-2-Q8_0.gguf --embeddings -c 2048 -b 2048 -ub 2048 --port 8090

import { fitsPiece, splitText } from "../../web/js/search/core.js";

const DEADLINE_MS = 10 * 60_000; // a long text on a CPU takes minutes

/** @param {string} url @param {string} path @param {unknown} body */
async function call(url, path, body) {
  const response = await fetch(`${url.replace(/\/+$/, "")}${path}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    signal: AbortSignal.timeout(DEADLINE_MS),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`llama-server ${path} answered ${response.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

/** Vectors of texts that already have their prefixes (core.js asQuery, asDocument). @param {string} url @param {string[]} texts */
export async function embed(url, texts) {
  const answer = await call(url, "/v1/embeddings", { input: texts });
  return answer.data.sort((/** @type {any} */ a, /** @type {any} */ b) => a.index - b.index)
    .map((/** @type {any} */ item) => Float32Array.from(item.embedding));
}

/** The number of the model's tokens in a text (without the start and end tokens). @param {string} url @param {string} text */
export async function count(url, text) {
  return (await call(url, "/tokenize", { content: text, add_special: false })).tokens.length;
}

/**
 * Splits a text into pieces that fit the context with their prefix (core.js splitText, at paragraphs, then lines,
 * sentences, words), counted by the model's own tokenizer.
 * @param {string} url @param {string} text @param {string} title the title of its pieces @returns {Promise<string[]>}
 */
export function split(url, text, title) {
  return splitText(text, fitsPiece((t) => count(url, t), title));
}
