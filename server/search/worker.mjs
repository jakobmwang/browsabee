// A search worker (worker_threads) with its own read-only connection to the index, so a search never blocks the server
// and several searches can run at once. All workers share the vectors (in a SharedArrayBuffer, read once by one
// worker), together with the file each piece belongs to. A file counts once in a result, by its best piece, so one long
// file cannot fill the result.
//
//   {type: "load"}                                -> {version, ids, files, vectors, keys}: shared memory and file keys
//   {type: "use", ids, files, vectors, keys}      -> sets the vectors to search from now on
//   {type: "search", query, vector, limit}        -> {hits}

import { parentPort, workerData } from "node:worker_threads";
import { joinRanked, MODEL, snippet, words, wordsNeeded } from "../../web/js/search/core.js";
import { openIndex, version } from "./store.mjs";

const DIMS = 768;
const db = openIndex(workerData.file, { readOnly: true });
let ids = new Int32Array(0); // each piece's id
let files = new Int32Array(0); // each piece's file, as an index into keys
let vectors = new Float32Array(0);
/** @type {string[]} "source\npath" */
let keys = [];
/** @type {Map<number, string>} a piece's file key, by its id */
let keyOfId = new Map();

const fileKey = (/** @type {any} */ row) => `${row.source}\n${row.path}`;

function load() {
  const at = version(db);
  const rows = db.prepare("SELECT id, source, path, vector FROM pieces WHERE model = ? ORDER BY id").all(MODEL);
  const idBuffer = new SharedArrayBuffer(rows.length * 4);
  const fileBuffer = new SharedArrayBuffer(rows.length * 4);
  const vectorBuffer = new SharedArrayBuffer(rows.length * DIMS * 4);
  const idView = new Int32Array(idBuffer);
  const fileView = new Int32Array(fileBuffer);
  const vectorView = new Float32Array(vectorBuffer);
  /** @type {Map<string, number>} */
  const numbers = new Map();
  rows.forEach((row, i) => {
    const blob = /** @type {Uint8Array} */ (row.vector);
    const key = fileKey(row);
    if (!numbers.has(key)) numbers.set(key, numbers.size);
    idView[i] = Number(row.id);
    fileView[i] = /** @type {number} */ (numbers.get(key));
    vectorView.set(new Float32Array(blob.buffer.slice(blob.byteOffset, blob.byteOffset + DIMS * 4)), i * DIMS);
  });
  return { version: at, ids: idBuffer, files: fileBuffer, vectors: vectorBuffer, keys: [...numbers.keys()] };
}

/** @param {{ids: SharedArrayBuffer, files: SharedArrayBuffer, vectors: SharedArrayBuffer, keys: string[]}} data */
function use(data) {
  ids = new Int32Array(data.ids);
  files = new Int32Array(data.files);
  vectors = new Float32Array(data.vectors);
  keys = data.keys;
  keyOfId = new Map();
  for (let i = 0; i < ids.length; i++) keyOfId.set(ids[i], keys[files[i]]);
}

/** Each file's best piece by the query vector, best files first. @param {ArrayLike<number>} query @param {number} keep */
function byVector(query, keep) {
  const best = new Float32Array(keys.length).fill(-Infinity);
  const bestPiece = new Int32Array(keys.length);
  for (let i = 0; i < ids.length; i++) {
    let sum = 0;
    const base = i * DIMS;
    for (let d = 0; d < DIMS; d++) sum += query[d] * vectors[base + d];
    const f = files[i];
    if (sum > best[f]) {
      best[f] = sum;
      bestPiece[f] = i;
    }
  }
  const order = Array.from({ length: keys.length }, (_, f) => f).filter((f) => best[f] > -Infinity)
    .sort((a, b) => best[b] - best[a]).slice(0, keep);
  return order.map((f) => ({ index: ids[bestPiece[f]], score: best[f] }));
}

/**
 * Each file's best piece by the query's words (FTS5's BM25, where lower is better), among the pieces that contain at
 * least half of the query's words (core.js wordsNeeded), as in the page. FTS5 counts how many of the words a piece
 * contains (one match per word) before each file's best piece is chosen.
 * @param {string} query @param {number} keep
 */
function byWords(query, keep) {
  const terms = [...new Set(words(query))];
  if (!terms.length) return [];
  const quoted = terms.map((term) => `"${term.replaceAll('"', '""')}"`);
  // held: one match per word, joined over the list of words (one statement regardless of the number of words).
  // found is materialized first, because bm25() cannot be used inside the grouping itself.
  const rows = db.prepare(`WITH held AS (
      SELECT id, count(*) AS n FROM (SELECT words.rowid AS id FROM json_each(?) AS term, words WHERE words MATCH term.value) GROUP BY id),
    found AS MATERIALIZED (
      SELECT pieces.id AS id, pieces.source AS source, pieces.path AS path, bm25(words) AS score
      FROM words JOIN pieces ON pieces.id = words.rowid WHERE words MATCH ?)
    SELECT found.id AS id, found.source AS source, found.path AS path, min(found.score) AS score
    FROM found JOIN held ON held.id = found.id WHERE held.n >= ?
    GROUP BY found.source, found.path ORDER BY score LIMIT ?`)
    .all(JSON.stringify(quoted), quoted.join(" OR "), wordsNeeded(terms.length), keep);
  /** @type {{index: number, score: number}[]} */
  const ranked = [];
  for (const row of rows) {
    keyOfId.set(Number(row.id), fileKey(row));
    ranked.push({ index: Number(row.id), score: -Number(row.score) });
  }
  return ranked;
}

/** @param {string} query @param {number[] | null} vector @param {number} limit */
function search(query, vector, limit) {
  const keep = Math.max(limit * 4, 50);
  // keep every candidate; a piece removed since the vectors were read has no row, and the next candidate takes its place
  const ranked = joinRanked([vector ? byVector(vector, keep) : [], byWords(query, keep)], (id) => keyOfId.get(id) ?? String(id), keep);
  if (!ranked.length) return [];
  // a file's entry from the vectors may be a piece replaced since the vectors were read; then its entry from the words
  // is used
  const wanted = ranked.flatMap((r) => [r.index, ...(r.also ?? [])]);
  const rows = db.prepare(`SELECT id, source, path, title, text FROM pieces WHERE id IN (${wanted.map(() => "?").join(",")})`)
    .all(...wanted);
  const byId = new Map(rows.map((row) => [Number(row.id), row]));
  return ranked.flatMap(({ index, score, also = [] }) => {
    const row = [index, ...also].map((id) => byId.get(id)).find(Boolean);
    return row ? [{ source: String(row.source), path: String(row.path), title: String(row.title), snippet: snippet(String(row.text), query), score }] : [];
  }).slice(0, limit);
}

parentPort?.on("message", (message) => {
  try {
    if (message.type === "load") parentPort?.postMessage({ n: message.n, ...load() });
    else if (message.type === "use") {
      use(message);
      parentPort?.postMessage({ n: message.n });
    } else if (message.type === "search") {
      parentPort?.postMessage({ n: message.n, hits: search(String(message.query), message.vector, Number(message.limit)) });
    }
  } catch (error) {
    parentPort?.postMessage({ n: message.n, error: error instanceof Error ? error.message : String(error) });
  }
});
