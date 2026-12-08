// The shared search (server/search/). The page sends a query and, when it could compute one, the query's vector (from
// its own embedding model, the same model file as the server's). The server ranks the shared sources' pieces by both
// and responds with the best files. Without a vector, the server computes one with llama-server if it can, otherwise
// it ranks by words only. Without search.json there is no shared search.
//
//   POST /api/search {query, vector?, model?, limit?} -> {hits: [{source, path, title, snippet, score}], byMeaning}

import { existsSync } from "node:fs";
import { asQuery, MODEL } from "../../web/js/search/core.js";
import { searchSettings } from "../search/settings.mjs";

const DIMS = 768;
const MAX_LIMIT = 50;
/** @type {import("../search/searcher.mjs").Searcher | null} */
let searcher = null;
let searcherFile = "";

/** @param {import("node:http").ServerResponse} response @param {number} status @param {unknown} value */
function json(response, status, value) {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(value));
}

/** @param {import("node:http").IncomingMessage} request @param {import("node:http").ServerResponse} response @param {Buffer} body */
async function handle(request, response, body) {
  const settings = searchSettings();
  if (!settings || !existsSync(settings.index)) return json(response, 404, { error: { message: "There is no shared search on this server." } });
  let given;
  try {
    given = JSON.parse(body.toString("utf8"));
  } catch {
    return json(response, 400, { error: { message: "The request is not JSON." } });
  }
  const query = typeof given?.query === "string" ? given.query.trim() : "";
  if (!query) return json(response, 400, { error: { message: "Give a search (query)." } });
  const limit = Math.min(MAX_LIMIT, Math.max(1, Math.floor(Number(given.limit)) || 10));
  let vector = null;
  if (given.vector != null) {
    if (given.model !== MODEL) {
      return json(response, 409, { error: { message: `The shared index uses ${MODEL}; the vector is of ${String(given.model)}.` } });
    }
    if (!Array.isArray(given.vector) || given.vector.length !== DIMS || !given.vector.every(Number.isFinite)) {
      return json(response, 400, { error: { message: `The vector must be ${DIMS} numbers.` } });
    }
    vector = given.vector;
  } else if (settings.llama) {
    const { embed } = await import("../search/llama.mjs");
    vector = await embed(settings.llama, [asQuery(query)]).then((v) => Array.from(v[0]), () => null);
  }
  if (!searcher || searcherFile !== settings.index) {
    // imported only here, because a server without a shared search does not need node:sqlite
    const { Searcher } = await import("../search/searcher.mjs");
    if (!searcher || searcherFile !== settings.index) {
      void searcher?.close(); // its searches in progress still complete
      searcher = new Searcher(settings.index);
      searcherFile = settings.index;
    }
  }
  return json(response, 200, { hits: await searcher.search(query, vector, limit), byMeaning: vector !== null });
}

export default { paths: ["/api/search"], maxBody: 64 * 1024, handle };
