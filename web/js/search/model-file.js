// @ts-check
/**
 * The embedding model's file, stored in this browser. It is fetched once from the server into IndexedDB (a separate
 * database), in 4 MiB chunks stored as Blobs (the browser stores them on disk), and read back as one Blob. IndexedDB is
 * available on any page, including over http on a network address (OPFS, the file system for pages, is not). A
 * download is marked complete only after its byte count is checked; a download interrupted midway (its tab closed, the
 * server stopped) is removed. A tab fetches a file only once at a time; a caller that requests it meanwhile waits for
 * the same download. Tabs that fetch the same file at the same time (where no Web Lock lets one tab run the models,
 * shared.js) end up with one copy. The first tab to finish notifies the others (BroadcastChannel), which stop and use
 * its copy; of copies finished at the same time, one is kept.
 *
 * @typedef {{id: string, url: string, size: number, got: number, chunks: number, whole: boolean, at: number}} Download
 *   a download of a file. got: the bytes received so far, stored in `chunks` chunks; whole: all `size` bytes are
 *   stored; at: when the record was last written
 */

const DB = "model-files";
const DOWNLOADS = "downloads"; // Download, by id
const CHUNKS = "chunks"; // {id, n, bytes: Blob}, by [id, n]
const CHUNK = 4 * 1024 * 1024;
const STALL_MS = 30_000; // the download fails when the server sends no bytes for this long
const TOUCH_MS = 10_000; // a running download is marked as active at least this often
const LEFT_MS = 60_000; // an incomplete download not marked as active for this long is treated as interrupted

/** An error with this module's own message (other errors come from the browser and are reported with what failed). */
class ModelError extends Error {}
/** A download stopped because another tab stored the complete file. */
class Taken extends Error {}

/** BroadcastChannel to this page's other tabs in this browser, notified when a complete file is stored. */
const tabs = typeof BroadcastChannel === "function" ? new BroadcastChannel(DB) : null;

/** The running download of each file in this tab, and the callbacks that receive its progress. @type {Map<string, {file: Promise<Blob>, follow: Set<(got: number, size: number) => void>}>} */
const flights = new Map();

/** @template T @param {IDBRequest<T>} request @returns {Promise<T>} */
function done(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** Resolves when a transaction commits; rejects if it does not. @param {IDBTransaction} tx @returns {Promise<void>} */
function committed(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new ModelError("Could not save the search model in this browser."));
    tx.onerror = () => reject(tx.error ?? new ModelError("Could not save the search model in this browser."));
  });
}

/** @returns {Promise<IDBDatabase>} */
function open() {
  const request = indexedDB.open(DB, 1);
  request.onupgradeneeded = () => {
    request.result.createObjectStore(DOWNLOADS, { keyPath: "id" });
    request.result.createObjectStore(CHUNKS, { keyPath: ["id", "n"] });
  };
  return done(request);
}

/** Removes downloads and their chunks. @param {IDBDatabase} db @param {string[]} ids */
async function remove(db, ids) {
  if (!ids.length) return;
  const tx = db.transaction([DOWNLOADS, CHUNKS], "readwrite");
  for (const id of ids) {
    tx.objectStore(DOWNLOADS).delete(id);
    tx.objectStore(CHUNKS).delete(IDBKeyRange.bound([id, 0], [id, Infinity]));
  }
  await committed(tx);
}

/**
 * Of the complete downloads of `url`, keeps one (the first by id) and removes the others, in one transaction, so two
 * tabs that do this at the same time keep the same one. @param {IDBDatabase} db @param {string} url @returns {Promise<Download | null>}
 */
function keepOne(db, url) {
  const tx = db.transaction([DOWNLOADS, CHUNKS], "readwrite");
  /** @type {Download | null} */
  let kept = null;
  const all = tx.objectStore(DOWNLOADS).getAll();
  all.onsuccess = () => {
    const whole = /** @type {Download[]} */ (all.result).filter((one) => one.url === url && one.whole).sort((a, b) => (a.id < b.id ? -1 : 1));
    kept = whole[0] ?? null;
    for (const one of whole.slice(1)) {
      tx.objectStore(DOWNLOADS).delete(one.id);
      tx.objectStore(CHUNKS).delete(IDBKeyRange.bound([one.id, 0], [one.id, Infinity]));
    }
  };
  return committed(tx).then(() => kept);
}

/** A complete download's file, or null if its chunks are incomplete or do not match its size. @param {IDBDatabase} db @param {Download} download */
async function read(db, { id, size, chunks }) {
  const kept = /** @type {{n: number, bytes: Blob}[]} */ (await done(db.transaction(CHUNKS).objectStore(CHUNKS)
    .getAll(IDBKeyRange.bound([id, 0], [id, Infinity]))));
  if (kept.length !== chunks || kept.some((chunk, n) => chunk.n !== n)) return null;
  const file = new Blob(kept.map((chunk) => chunk.bytes));
  return file.size === size ? file : null;
}

/**
 * The file at `url`, from this browser's storage or fetched into it now (`progress` receives the bytes so far).
 * @param {string} url @param {(got: number, size: number) => void} [progress] @returns {Promise<Blob>}
 */
export function modelFile(url, progress) {
  let flight = flights.get(url);
  if (!flight) {
    /** @type {Set<(got: number, size: number) => void>} */
    const follow = new Set();
    const file = load(url, (got, size) => { for (const one of follow) one(got, size); });
    const own = { file, follow };
    flight = own;
    flights.set(url, own);
    // a failed download is removed from flights, so the next call starts a new one
    file.then(() => own.follow.clear(), () => {
      own.follow.clear();
      if (flights.get(url) === own) flights.delete(url);
    });
  }
  if (progress) flight.follow.add(progress);
  return flight.file;
}

/** Deletes the stored file at `url` (it failed to load), so the next call fetches it again. @param {string} url */
export async function forgetModel(url) {
  flights.delete(url);
  const db = await open();
  try {
    const all = /** @type {Download[]} */ (await done(db.transaction(DOWNLOADS).objectStore(DOWNLOADS).getAll()));
    await remove(db, all.filter((one) => one.url === url && one.whole).map((one) => one.id));
  } finally {
    db.close();
  }
}

/** @param {string} url @param {(got: number, size: number) => void} progress @returns {Promise<Blob>} */
async function load(url, progress) {
  // where this page stored the file before (OPFS, in secure contexts); that copy is no longer read
  void navigator.storage?.getDirectory?.().then((root) => root.removeEntry("models", { recursive: true })).catch(() => {});
  const db = await open();
  try {
    const cutOff = (/** @type {Download} */ one) => !one.whole && Date.now() - one.at > LEFT_MS;
    for (let tries = 1; ; tries++) {
      for (let kept = await keepOne(db, url); kept; kept = await keepOne(db, url)) {
        const file = await read(db, kept);
        if (file) return file;
        await remove(db, [kept.id]);
      }
      // remove other files and interrupted downloads (a download another tab is running now stays)
      const all = /** @type {Download[]} */ (await done(db.transaction(DOWNLOADS).objectStore(DOWNLOADS).getAll()));
      await remove(db, all.filter((one) => one.url !== url || cutOff(one)).map((one) => one.id));
      try {
        const file = await download(db, url, progress);
        try { // remove downloads interrupted while this one ran
          const now = /** @type {Download[]} */ (await done(db.transaction(DOWNLOADS).objectStore(DOWNLOADS).getAll()));
          await remove(db, now.filter(cutOff).map((one) => one.id));
        } catch { /* removed at the next start */ }
        return file;
      } catch (error) {
        if (!(error instanceof Taken)) throw error;
        // the copies that other tabs stored were gone
        if (tries >= 3) throw new ModelError("Could not save the search model in this browser.");
      }
    }
  } finally {
    db.close();
  }
}

/** @param {IDBDatabase} db @param {string} url @param {(got: number, size: number) => void} progress @returns {Promise<Blob>} */
async function download(db, url, progress) {
  const id = [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const stop = new AbortController();
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  let stalled = false;
  /** @template T @param {Promise<T>} promise the server's next data, which must arrive within STALL_MS @returns {Promise<T>} */
  const watched = async (promise) => {
    timer = setTimeout(() => {
      stalled = true;
      stop.abort();
    }, STALL_MS);
    try {
      return await promise;
    } finally {
      clearTimeout(timer);
    }
  };
  /** @type {Download} */
  const record = { id, url, size: 0, got: 0, chunks: 0, whole: false, at: Date.now() };
  let taken = false;
  const heard = (/** @type {MessageEvent} */ { data }) => {
    if (data?.type !== "whole" || data.url !== url) return;
    taken = true;
    stop.abort();
  };
  tabs?.addEventListener("message", heard);
  try {
    const response = await watched(fetch(url, { signal: stop.signal }));
    const size = Number(response.headers.get("content-length"));
    if (response.status !== 200 || !response.body || !size) {
      throw new ModelError(`Search model download failed (HTTP ${response.status}).`);
    }
    record.size = size;
    /** Writes the buffered bytes as a chunk, or only marks the download as active. @param {Uint8Array[]} parts */
    const write = async (parts) => {
      const tx = db.transaction([DOWNLOADS, CHUNKS], "readwrite");
      if (parts.length) {
        const bytes = new Blob(/** @type {BlobPart[]} */ (parts));
        tx.objectStore(CHUNKS).put({ id, n: record.chunks, bytes });
        record.chunks++;
        record.got += bytes.size;
      }
      record.at = Date.now();
      tx.objectStore(DOWNLOADS).put(record);
      await committed(tx);
    };
    await write([]);
    progress(0, size);
    const reader = response.body.getReader();
    /** @type {Uint8Array[]} */
    let parts = [];
    let held = 0;
    for (;;) {
      const { done: end, value } = await watched(reader.read());
      if (value) {
        parts.push(value);
        held += value.length;
      }
      if (held >= CHUNK || (end && held)) {
        await write(parts);
        parts = [];
        held = 0;
        progress(record.got, size);
      } else if (Date.now() - record.at > TOUCH_MS) {
        await write([]);
      }
      if (end) break;
    }
    if (record.got !== size) throw new ModelError("Search model download ended incomplete.");
    record.whole = true;
    await write([]);
    // the copy that is kept, this one or one that another tab finished at the same time
    const kept = await keepOne(db, url);
    const file = kept && (await read(db, kept));
    if (!file) throw new ModelError("Search model download ended incomplete.");
    tabs?.postMessage({ type: "whole", url });
    return file;
  } catch (error) {
    await remove(db, [id]).catch(() => {});
    if (taken) throw new Taken();
    if (stalled) throw new Error(`Search model download stalled (no data for ${STALL_MS / 1000} s).`);
    if (error instanceof ModelError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof DOMException) throw new Error(`Could not save the search model in this browser: ${message}`); // IndexedDB error (full)
    throw new Error(`Search model download failed: ${message}`); // a network error
  } finally {
    tabs?.removeEventListener("message", heard);
  }
}
