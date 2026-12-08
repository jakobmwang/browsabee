// The shared search index: one SQLite file (node:sqlite, built into Node) with the pieces of the shared sources' files,
// their words (FTS5, where the file's name counts too) and their vectors. The indexer (indexer.mjs) writes it; the
// search workers (worker.mjs) only read it, and WAL lets them read while the indexer writes. meta.version gets a new
// value after changes, so the workers know when to read the vectors again. A piece's id is never reused
// (AUTOINCREMENT), so vectors read before a change are never matched with another piece's text.

import { DatabaseSync } from "node:sqlite";
import { MODEL } from "../../web/js/search/core.js";

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS pieces (
    id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, path TEXT NOT NULL, part INTEGER NOT NULL, title TEXT NOT NULL,
    text TEXT NOT NULL, sum TEXT NOT NULL, model TEXT NOT NULL, vector BLOB NOT NULL, UNIQUE (source, path, part));
  CREATE VIRTUAL TABLE IF NOT EXISTS words USING fts5(title, text, content='pieces', content_rowid='id',
    tokenize='unicode61 remove_diacritics 0');
  CREATE TRIGGER IF NOT EXISTS pieces_added AFTER INSERT ON pieces BEGIN
    INSERT INTO words(rowid, title, text) VALUES (new.id, new.title, new.text); END;
  CREATE TRIGGER IF NOT EXISTS pieces_removed AFTER DELETE ON pieces BEGIN
    INSERT INTO words(words, rowid, title, text) VALUES ('delete', old.id, old.title, old.text); END;
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  INSERT OR IGNORE INTO meta (key, value) VALUES ('version', ''), ('indexer', '');`;

/** @param {string} file @param {{readOnly?: boolean}} [options] */
export function openIndex(file, { readOnly = false } = {}) {
  const db = new DatabaseSync(file, { readOnly });
  db.exec("PRAGMA busy_timeout = 5000");
  if (!readOnly) {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec(SCHEMA);
    if (!version(db)) bump(db);
  }
  return db;
}

/** The index's version: a new value after each change (never a value it had before, also after the index is recreated).
 *  @param {DatabaseSync} db @returns {string} */
export function version(db) {
  return String(db.prepare("SELECT value FROM meta WHERE key = 'version'").get()?.value ?? "");
}

/** @param {DatabaseSync} db */
export function bump(db) {
  db.prepare("UPDATE meta SET value = ? WHERE key = 'version'").run(`${Date.now()}-${Math.random().toString(36).slice(2)}`);
}

/**
 * Allows one indexer at a time. The indexer holds meta.indexer ("<pid>:<time>") and renews it while it runs; a hold not
 * renewed for STALE_MS (its process is gone) is taken over. Taking the hold is one UPDATE, so two indexers cannot both
 * get it.
 * @param {DatabaseSync} db @param {number} staleMs @returns {{held: string, tookOver: boolean} | null} null if another holds it
 */
export function takeIndexer(db, staleMs) {
  const mine = `${process.pid}:${Date.now()}`;
  db.exec("BEGIN IMMEDIATE");
  const before = String(db.prepare("SELECT value FROM meta WHERE key = 'indexer'").get()?.value ?? "");
  const taken = db.prepare(`UPDATE meta SET value = ? WHERE key = 'indexer'
    AND (value = '' OR CAST(substr(value, instr(value, ':') + 1) AS INTEGER) < ?)`).run(mine, Date.now() - staleMs);
  db.exec("COMMIT");
  if (taken.changes !== 1) return null;
  return { held: mine, tookOver: before !== "" }; // the previous holder stopped; its last writes may not be searchable yet
}

/**
 * Runs a write while this indexer holds the index. The hold is checked and renewed in the write's own transaction, so
 * an indexer that was taken over cannot write after the check.
 * @param {DatabaseSync} db @param {string} held @param {() => void} write @returns {string} the renewed hold
 */
export function writeHeld(db, held, write) {
  const renewed = `${process.pid}:${Date.now()}`;
  db.exec("BEGIN IMMEDIATE");
  try {
    if (db.prepare("UPDATE meta SET value = ? WHERE key = 'indexer' AND value = ?").run(renewed, held).changes !== 1) {
      throw new Error("Another indexer took over the index.");
    }
    write();
    db.exec("COMMIT");
    return renewed;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** Renews the hold; returns the renewed hold, or null if another indexer has taken it over. @param {DatabaseSync} db @param {string} held @returns {string | null} */
export function renewIndexer(db, held) {
  const renewed = `${process.pid}:${Date.now()}`;
  return db.prepare("UPDATE meta SET value = ? WHERE key = 'indexer' AND value = ?").run(renewed, held).changes === 1 ? renewed : null;
}

/** @param {DatabaseSync} db @param {string} held */
export function releaseIndexer(db, held) {
  db.prepare("UPDATE meta SET value = '' WHERE key = 'indexer' AND value = ?").run(held);
}

/** The fingerprint of each indexed file of a source (with this model; a file indexed with another model counts as changed).
 *  @param {DatabaseSync} db @param {string} source @returns {Map<string, string>} */
export function sumsOf(db, source) {
  const rows = db.prepare("SELECT path, sum, model FROM pieces WHERE source = ? AND part = 0").all(source);
  return new Map(rows.map((row) => [String(row.path), row.model === MODEL ? String(row.sum) : ""]));
}

/**
 * Replaces a file's pieces with new ones (each with its title, which is the file's path, with the page for a
 * document). It has no transaction of its own and runs inside writeHeld's.
 * @param {DatabaseSync} db @param {string} source @param {string} path @param {string} sum
 * @param {{title: string, text: string, vector: Float32Array}[]} pieces
 */
export function replaceFile(db, source, path, sum, pieces) {
  const insert = db.prepare("INSERT INTO pieces (source, path, part, title, text, sum, model, vector) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  db.prepare("DELETE FROM pieces WHERE source = ? AND path = ?").run(source, path);
  pieces.forEach((piece, part) => insert.run(source, path, part, piece.title, piece.text, sum, MODEL,
    new Uint8Array(piece.vector.buffer, piece.vector.byteOffset, piece.vector.byteLength)));
}

/** @param {DatabaseSync} db @param {string} source @param {string} path */
export function removeFile(db, source, path) {
  db.prepare("DELETE FROM pieces WHERE source = ? AND path = ?").run(source, path);
}

/** @param {DatabaseSync} db @param {string} source a source no longer in the settings, whose indexed pieces are deleted */
export function removeSource(db, source) {
  db.prepare("DELETE FROM pieces WHERE source = ?").run(source);
}

/** @param {DatabaseSync} db @returns {string[]} */
export function sources(db) {
  return db.prepare("SELECT DISTINCT source FROM pieces").all().map((row) => String(row.source));
}
