// The shared search's settings, from the optional search.json next to server/ (without it there is no shared search):
//   {"llama": "http://127.0.0.1:8090", "index": "search.sqlite", "sources": [{"name": "Shared", "path": "/data/shared"}]}
// llama: the URL of llama-server with the embedding model (llama.mjs); index: the SQLite file, relative to the folder
// of search.json (default search.sqlite); sources: the folders whose files are indexed, each under its own name.

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const FILE = fileURLToPath(new URL("../../search.json", import.meta.url));

/** @returns {{llama: string, index: string, sources: {name: string, path: string}[]} | null} */
export function searchSettings() {
  let given;
  try {
    given = JSON.parse(readFileSync(process.env.SEARCH_SETTINGS || FILE, "utf8"));
  } catch {
    return null;
  }
  const base = dirname(process.env.SEARCH_SETTINGS || FILE);
  const sources = (Array.isArray(given?.sources) ? given.sources : [])
    .filter((/** @type {any} */ s) => typeof s?.name === "string" && s.name.trim() && typeof s?.path === "string" && s.path.trim())
    .map((/** @type {any} */ s) => ({ name: s.name.trim(), path: resolve(base, s.path) }));
  return {
    llama: typeof given?.llama === "string" ? given.llama.trim() : "",
    index: resolve(base, typeof given?.index === "string" && given.index.trim() ? given.index.trim() : "search.sqlite"),
    sources,
  };
}
