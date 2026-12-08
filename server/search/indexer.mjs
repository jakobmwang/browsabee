// The indexer updates the shared search index to match the files of the sources in search.json, for example nightly
// from cron. New and changed files get vectors from llama-server; unchanged files are skipped; entries of removed files
// are deleted. It indexes text files (by extension), HTML files as their text, and PDF, Word, Excel and PowerPoint
// files page by page as converted by digpdf (the page's own copy in web/vendor/digpdf; search/digpdf-text.js). Other
// files are skipped.
//
//   node server/search/indexer.mjs

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative, sep } from "node:path";
import { asDocument, fingerprint, indexedSum } from "../../web/js/search/core.js";
import { digpdfPages, isDigpdfFile, pageTitle } from "../../web/js/search/digpdf-text.js";
import { embed, split } from "./llama.mjs";
import { searchSettings } from "./settings.mjs";
import { bump, openIndex, releaseIndexer, removeFile, removeSource, renewIndexer, replaceFile, sources as indexedSources, sumsOf,
  takeIndexer, writeHeld } from "./store.mjs";

const TEXT = new Set([".txt", ".md", ".csv", ".tsv", ".json", ".xml", ".log", ".yaml", ".yml", ".ini", ".toml", ".sql", ".rst"]);
const HTML = new Set([".html", ".htm"]);
const MAX_BYTES = 20 * 1024 * 1024;
const BATCH = 8; // pieces per call to llama-server
const BUMP_MS = 60_000; // during a long run, the files indexed so far become searchable by their vectors at this interval
const STALE_MS = 5 * BUMP_MS; // an indexer that has not renewed its hold for this long is treated as stopped

/** The indexable files under a folder, as paths relative to it (no hidden files or folders). @param {string} root */
function filesUnder(root) {
  /** @type {string[]} */
  const found = [];
  const walk = (/** @type {string} */ dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && (TEXT.has(extname(entry.name).toLowerCase()) || HTML.has(extname(entry.name).toLowerCase())
        || isDigpdfFile(entry.name))) {
        found.push(relative(root, full).split(sep).join("/"));
      }
    }
  };
  walk(root);
  return found.sort();
}

const ENTITIES = /** @type {Record<string, string>} */ ({
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", aring: "å", Aring: "Å", aelig: "æ", AElig: "Æ",
  oslash: "ø", Oslash: "Ø", eacute: "é", Eacute: "É", auml: "ä", Auml: "Ä", ouml: "ö", Ouml: "Ö", uuml: "ü", Uuml: "Ü",
  ndash: "–", mdash: "—", hellip: "…", laquo: "«", raquo: "»", copy: "©", shy: "",
});

/** The character for a code point, or U+FFFD if the number is not a valid code point. @param {number} n */
function character(n) {
  return Number.isInteger(n) && n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : "\uFFFD";
}

/** An HTML page's text without scripts, styles, comments, tags or attributes. @param {string} html */
function htmlText(html) {
  const tags = /<!--[\s\S]*?(?:-->|$)|<[/!?]?[a-z](?:[^>"']|"[^"]*"|'[^']*')*>/gi;
  const parts = [];
  let at = 0;
  for (let match = tags.exec(html); match; match = tags.exec(html)) {
    parts.push(html.slice(at, match.index), " ");
    at = tags.lastIndex;
    const raw = /^<(script|style|noscript|template)(?=[\s/>])/i.exec(match[0]);
    if (raw) { // its content is not text; skip to its end tag, as a browser does (a "/>" does not close it)
      const end = new RegExp(`</${raw[1]}(?=[\\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>`, "ig");
      end.lastIndex = at;
      const found = end.exec(html);
      at = found ? end.lastIndex : html.length;
      tags.lastIndex = at;
    }
  }
  parts.push(html.slice(at));
  return parts.join("")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name) => (name[0] === "#"
      ? character(name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : Number(name.slice(1)))
      : ENTITIES[name] ?? whole))
    .replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n\n").trim();
}

/** A file's text, or "" if it is not text (not valid UTF-8, or with NUL bytes). @param {Buffer} bytes @param {string} full */
function textOf(bytes, full) {
  let raw;
  try {
    raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return "";
  }
  if (raw.includes("\u0000")) return "";
  return HTML.has(extname(full).toLowerCase()) ? htmlText(raw) : raw;
}

/** @type {Promise<any> | null} digpdf, loaded at the first document */
let digpdf = null;

/**
 * The indexable content of a file: its fingerprint and its parts (a whole text file, or a document's pages), each with
 * the title its pieces get; null if the file is too large or has no text.
 * @param {string} full @param {string} path @returns {Promise<{sum: string, parts: () => Promise<{title: string, text: string}[]>} | null>}
 */
async function fileOf(full, path) {
  if (statSync(full).size > MAX_BYTES) return null;
  const bytes = readFileSync(full);
  if (isDigpdfFile(path)) {
    return { sum: `sha256:${createHash("sha256").update(bytes).digest("hex")}`, parts: async () => {
      digpdf ??= import("../../web/vendor/digpdf/digpdf.mjs").then((module) => module.load());
      const { html } = await (await digpdf).html(bytes, path.split("/").pop());
      return digpdfPages(html).map((page) => ({ title: pageTitle(path, page), text: page.text }));
    } };
  }
  const text = textOf(bytes, full);
  return text.trim() ? { sum: fingerprint(text), parts: async () => [{ title: path, text }] } : null;
}

export async function index(settings = searchSettings(), log = console.log) {
  if (!settings) throw new Error("There is no search.json: the shared search is not set up.");
  if (!settings.llama) throw new Error('search.json names no "llama" (the address of llama-server).');
  const db = openIndex(settings.index);
  const taken = takeIndexer(db, STALE_MS);
  if (!taken) {
    db.close();
    throw new Error("Another indexer is running.");
  }
  /** @type {string | null} */
  let held = taken.held;
  let changed = taken.tookOver; // the previous indexer may have written without raising the version
  /** Writes only while this indexer holds the index (one that paused for a long time may have been taken over). @param {() => void} write */
  const write = (change) => {
    try {
      held = writeHeld(db, /** @type {string} */ (held), change);
    } catch (error) {
      if (/took over/.test(String(error))) held = null;
      throw error;
    }
    changed = true;
  };
  const raise = setInterval(() => {
    held = held && renewIndexer(db, held);
    if (!held || !changed) return; // if taken over, the run stops at its next write
    bump(db);
    changed = false;
  }, BUMP_MS);
  const counts = { added: 0, changed: 0, removed: 0, unchanged: 0, skipped: 0, failed: 0 };
  try {
    const names = new Set(settings.sources.map((s) => s.name));
    for (const old of indexedSources(db)) {
      if (names.has(old)) continue;
      write(() => removeSource(db, old));
    }
    for (const source of settings.sources) {
      let found;
      try {
        found = filesUnder(source.path);
      } catch (error) {
        // not readable now (for example a share that is not mounted); its indexed entries stay until it can be read again
        counts.failed++;
        log(`${source.name}: ${error instanceof Error ? error.message : error}`);
        continue;
      }
      const kept = sumsOf(db, source.name);
      const present = new Set();
      for (const path of found) {
        present.add(path);
        let file;
        try {
          file = await fileOf(join(source.path, path), path);
        } catch {
          counts.failed++;
          continue;
        }
        if (!file) {
          counts.skipped++;
          if (kept.has(path)) write(() => removeFile(db, source.name, path));
          continue;
        }
        const sum = indexedSum(file.sum); // reindexed when the file or the piece size changes
        if (kept.get(path) === sum) {
          counts.unchanged++;
          continue;
        }
        try {
          /** @type {{title: string, text: string}[]} */
          const pieces = [];
          for (const part of await file.parts()) {
            for (const text of await split(settings.llama, part.text, part.title)) pieces.push({ title: part.title, text });
          }
          if (!pieces.length) {
            counts.skipped++;
            if (kept.has(path)) write(() => removeFile(db, source.name, path));
            continue;
          }
          const vectors = [];
          for (let at = 0; at < pieces.length; at += BATCH) {
            vectors.push(...await embed(settings.llama, pieces.slice(at, at + BATCH).map((piece) => asDocument(piece.text, piece.title))));
          }
          write(() => replaceFile(db, source.name, path, sum, pieces.map((piece, i) => ({ ...piece, vector: vectors[i] }))));
          counts[kept.has(path) ? "changed" : "added"]++;
        } catch (error) {
          if (!held) throw error;
          counts.failed++;
          log(`${source.name}/${path}: ${error instanceof Error ? error.message : error}`);
        }
      }
      for (const path of kept.keys()) {
        if (present.has(path)) continue;
        write(() => removeFile(db, source.name, path));
        counts.removed++;
      }
    }
  } finally {
    clearInterval(raise);
    if (held) {
      if (changed) bump(db); // this run's changes become searchable by their vectors, also when it stopped midway
      releaseIndexer(db, held);
    }
    db.close();
  }
  log(JSON.stringify(counts));
  return counts;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  index().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
