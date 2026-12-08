// @ts-check
/**
 * All data the page stores, in this browser (IndexedDB) and nowhere else. The data is the sessions (title and
 * transcript) and each session's files. It remains until the user deletes it or the browser clears it. The open
 * session's files are also held in memory, so that the tools can access them immediately.
 *
 * @typedef {{id: string, title: string, created_at: number, updated_at: number, titled?: "words" | "model" | "user",
 *            started?: boolean, allSites?: boolean, scripts?: boolean, sites?: string[], others?: boolean, ignored?: string[],
 *            told?: import("./state.js").Told | null, restored?: Restored[],
 *            apps?: Record<string, Record<string, string>>, model?: string, effort?: string}} SessionMeta
 *   allSites, scripts, sites, others, ignored: the permissions of the session's agent (runtime/rules.js); when they
 *   are not set, the defaults in rules.js apply. model, effort: the model the session uses (a connection's id,
 *   runtime/connection.js) and that model's effort ("" means Default). told: the session's settings and files as last sent to the model
 *   (runtime/state.js). apps: each app's localStorage, by the app's path. Times are in seconds. titled: who set the
 *   title; a title the user set is never replaced. started: false until the session's first message; a session
 *   created by attaching a file is listed only once a message is sent in it. restored: the files the user restored
 *   since the agent was last told (runtime/state.js).
 * @typedef {{path: string, when?: string, trash?: boolean}} Restored   a file the user restored: to an earlier version
 *   from `when` (a date and time as shown), or from /trash
 * @typedef {{path: string, type: string, size: number, bytes: ArrayBuffer, modified: number, note?: string,
 *            external?: boolean, fileId?: string, turn?: string, changes?: string[], draft?: number}} StoredFile
 *   note: information sent to the model about the file besides its size (an Excel file's sheets). external: the
 *   content came from a site (a page saved by open_page or read_url); when the file is shown, its frame never reads
 *   the session's files. The flag is preserved when the file is written again, because content written over a site's
 *   page may still contain the site's code. fileId: the file's identity, which its versions and its place in /trash
 *   keep (a file stored before versions existed gets one when it is next written or deleted); a new file with the
 *   path of a deleted one is another file. turn: the turn (or the upload, copy or restore) that wrote this content;
 *   writes of the same turn replace it, a later turn's write keeps it as a version first. changes: what changed in
 *   this content, oldest first (one line per version; the lines of versions removed by pruning come first). draft: the
 *   place of the turn's provisional change line, counted from the end of changes (0: the last line), until Store.setChange
 *   replaces it. Files under tmp/ (working files) have no versions, turn or changes.
 * @typedef {{id: number, session: string, fileId: string, path: string, blob: Blob, type: string, size: number,
 *            modified: number, turn?: string, changes?: string[], draft?: number, external?: boolean}} Version
 *   An earlier content of a file (its record as it was, with the bytes in a Blob, so that listing versions does not
 *   read their bytes). id: increasing, the number the agent and the user see.
 * @typedef {{session: string, fileId: string, path: string, blob: Blob, type: string, size: number, modified: number,
 *            deletedAt: number, turn?: string, changes?: string[], draft?: number, external?: boolean, note?: string}} Trashed
 *   A deleted file in /trash: its last content and when it was deleted. Its versions stay until it is deleted
 *   permanently.
 * @typedef {import("../core/protocol.js").Item} Item
 */

/** @template T @param {IDBRequest<T>} request @returns {Promise<T>} */
function done(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** Resolves when a transaction is committed; rejects when it is aborted or fails.
 * @param {IDBTransaction} tx @returns {Promise<void>} */
function committed(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("The browser did not keep the change."));
    tx.onerror = () => reject(tx.error ?? new Error("The browser did not keep the change."));
  });
}

/** A random id (crypto.randomUUID requires HTTPS, which a page served from a network address may not have). */
export function newKey() {
  return Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, "0")).join("");
}

const now = () => Math.floor(Date.now() / 1000);

const WEEK_MS = 7 * 86_400_000;

/** Whether two contents are the same bytes. @param {ArrayBuffer} a @param {ArrayBuffer} b */
function sameBytes(a, b) {
  if (a.byteLength !== b.byteLength) return false;
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
  return true;
}

/** The calendar day of a time, in the browser's time zone. @param {number} ms */
function dayOf(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

/**
 * Which of a file's versions to keep: every version from the last 7 days; of older ones, the first version of the
 * first day and the last version of each day. The change lines of a removed version are put before those of the next
 * version kept (empty lines left out), or returned as carry when no later version is kept (they go to the current file).
 * @param {{id: number, modified: number, changes?: string[]}[]} versions @param {number} at the time now (ms)
 * @returns {{drop: number[], changes: Map<number, string[]>, carry: string[]}} drop: the ids to delete; changes: the
 *   new change lines of the versions kept that receive lines
 */
export function pruneVersions(versions, at) {
  const sorted = [...versions].sort((a, b) => a.modified - b.modified || a.id - b.id);
  /** @type {Set<number>} */
  const keep = new Set();
  if (sorted.length) keep.add(sorted[0].id);
  /** @type {Map<string, number>} */
  const lastOfDay = new Map();
  for (const version of sorted) {
    if (at - version.modified < WEEK_MS) keep.add(version.id);
    else lastOfDay.set(dayOf(version.modified), version.id);
  }
  for (const id of lastOfDay.values()) keep.add(id);
  /** @type {Map<number, string[]>} */
  const changes = new Map();
  /** @type {string[]} */
  let carry = [];
  for (const version of sorted) {
    const own = (version.changes ?? []).filter(Boolean);
    if (!keep.has(version.id)) carry.push(...own);
    else if (carry.length) {
      changes.set(version.id, [...carry, ...own]);
      carry = [];
    }
  }
  return { drop: sorted.filter((version) => !keep.has(version.id)).map((version) => version.id), changes, carry };
}

export class Store {
  /** @param {IDBDatabase} db @param {SessionMeta[]} sessions */
  constructor(db, sessions) {
    this.db = db;
    /** @type {Map<string, SessionMeta>} */
    this.sessions = new Map(sessions.map((session) => [session.id, session]));
    /** The id of the session shown. @type {string | null} */
    this.sessionId = null;
    /** The files of every session this page has opened (a session running in the background needs its own files).
     * @type {Map<string, Map<string, StoredFile>>} */
    this.cache = new Map();
    /** Called when the files of the session shown change. @type {() => void} */
    this.onFiles = () => {};
    /** @type {() => void} */
    this.onSessions = () => {};
    /** For each session whose files are held: how many versions each file has (by fileId), the ids of its versions,
     * and its /trash, newest first. @type {Map<string, {counts: Map<string, number>, ids: Set<number>, trash: Trashed[]}>} */
    this.extras = new Map();
    // A file of a session saved, changed or deleted in another tab of this page: this tab rereads it (#fileElsewhere)
    this.filesChannel = typeof BroadcastChannel === "function" ? new BroadcastChannel("files") : null;
    if (this.filesChannel) this.filesChannel.onmessage = ({ data }) => void this.#fileElsewhere(data ?? {});
  }

  /**
   * Another tab saved, changed or deleted a file of a session, or changed its versions or /trash: if this tab holds
   * that session's files, it rereads the file and the session's versions and /trash from the database.
   * @param {{session?: unknown, path?: unknown, kind?: unknown}} message
   */
  async #fileElsewhere({ session, path, kind }) {
    if (typeof session !== "string" || !this.cache.has(session)) return;
    if (typeof path === "string") {
      const file = await this.keptFile(session, path);
      const files = this.cache.get(session);
      if (!files) return;
      if (file) files.set(path, file);
      else files.delete(path);
    }
    if (kind === "versions" || kind === "trash") await this.#readExtras(session);
    // an app's storage may have been removed (#dropApps: remove, #purge)
    if (kind === "trash" || kind === "apps" || path === undefined) await this.refresh(session);
    if (session === this.sessionId) this.onFiles();
  }

  /** Tells this page's other tabs about a change to a session's files. @param {string} session @param {string | null} path
   * @param {"versions" | "trash" | "apps"} [kind] apps: the session's record changed too (#dropApps) */
  #post(session, path, kind) {
    this.filesChannel?.postMessage({ session, ...(path === null ? {} : { path }), ...(kind ? { kind } : {}) });
  }

  /** Reads a session's version counts and /trash into memory. @param {string} session */
  async #readExtras(session) {
    const tx = this.db.transaction(["versions", "trash"]);
    const versions = /** @type {Version[]} */ (await done(tx.objectStore("versions").index("session").getAll(session)));
    const trash = /** @type {Trashed[]} */ (await done(tx.objectStore("trash").index("session").getAll(session)));
    /** @type {Map<string, number>} */
    const counts = new Map();
    for (const version of versions) counts.set(version.fileId, (counts.get(version.fileId) ?? 0) + 1);
    this.extras.set(session, { counts, ids: new Set(versions.map((version) => version.id)), trash: trash.sort((a, b) => b.deletedAt - a.deletedAt) });
  }

  /** @param {() => void} [onBlocked] called when another tab holds the database open at an older version */
  static async open(onBlocked) {
    const request = indexedDB.open("store", 4);
    request.onblocked = () => onBlocked?.();
    request.onupgradeneeded = (event) => {
      const db = request.result;
      // versions 1 and 2 stored chats under other keys ("chats", "chat"), which this page cannot read: they are
      // replaced; from version 3 on, only the stores and indexes that are missing are created and existing data stays
      if (event.oldVersion > 0 && event.oldVersion < 3) for (const name of [...db.objectStoreNames]) db.deleteObjectStore(name);
      const has = (/** @type {string} */ name) => db.objectStoreNames.contains(name);
      if (!has("sessions")) db.createObjectStore("sessions", { keyPath: "id" });
      if (!has("items")) db.createObjectStore("items", { keyPath: "id" });
      if (!has("files")) db.createObjectStore("files", { keyPath: ["session", "path"] }).createIndex("session", "session");
      if (!has("versions")) {
        const versions = db.createObjectStore("versions", { keyPath: "id", autoIncrement: true });
        versions.createIndex("session", "session");
        versions.createIndex("file", ["session", "fileId"]);
        versions.createIndex("path", ["session", "path"]);
      }
      if (!has("trash")) db.createObjectStore("trash", { keyPath: ["session", "fileId"] }).createIndex("session", "session");
    };
    const db = await done(request);
    // a newer version of this page in another tab opens the database at a higher version; this tab closes its
    // connection and reloads to load that version
    db.onversionchange = () => {
      db.close();
      location.reload();
    };
    return new Store(db, await done(db.transaction("sessions").objectStore("sessions").getAll()));
  }

  /** The sessions, most recently updated first. */
  listSessions() {
    return [...this.sessions.values()].sort((a, b) => b.updated_at - a.updated_at);
  }

  /** @param {SessionMeta} session */
  async #putSession(session) {
    this.sessions.set(session.id, session);
    this.onSessions();
    await done(this.db.transaction("sessions", "readwrite").objectStore("sessions").put(session));
  }

  /**
   * Creates a new session and shows it. @param {string} title
   * @param {Partial<import("./rules.js").Rules> & {model?: string, effort?: string}} [rules] the permissions of its
   *   agent (runtime/rules.js) and the model it uses
   */
  async newSession(title, rules = {}) {
    const session = { id: newKey(), title, created_at: now(), updated_at: now(), started: false, ...rules };
    this.cache.set(session.id, new Map());
    this.extras.set(session.id, { counts: new Map(), ids: new Set(), trash: [] });
    this.show(session.id);
    await this.#putSession(session);
    return session;
  }

  /** Loads a session's transcript and how its last turn ended, and reads the session's files (with their version
   * counts and /trash) into memory. @param {string} id @returns {Promise<{items: Item[], outcome: any}>} */
  async load(id) {
    const tx = this.db.transaction(["items", "files"]);
    const saved = await done(tx.objectStore("items").get(id));
    if (!this.cache.has(id)) {
      const files = await done(tx.objectStore("files").index("session").getAll(id));
      await this.#readExtras(id);
      this.cache.set(id, new Map(files.map(({ session: _, ...file }) => [file.path, file])));
    }
    return { items: saved?.items ?? [], outcome: saved?.outcome ?? null };
  }

  /** Shows a session's files (null for no session). @param {string | null} id */
  show(id) {
    this.sessionId = id;
    this.onFiles();
  }

  /**
   * Changes some of a session's fields, immediately in this tab's copy and then in the record as currently stored in
   * the database. Another tab may have changed other fields in the meantime; those changes are preserved.
   * @param {string} id @param {(now: SessionMeta) => Partial<SessionMeta>} change
   * @param {string} [file] the change is made only if the session has this file in the database (then not at once in
   *   this tab's copy)
   */
  async #change(id, change, file) {
    const mine = this.sessions.get(id);
    if (!mine) return;
    if (file === undefined) {
      this.sessions.set(id, { ...mine, ...change(mine) });
      this.onSessions();
    }
    const tx = this.db.transaction(file === undefined ? "sessions" : ["sessions", "files"], "readwrite");
    const kept = committed(tx); // resolves once the change is committed, so another tab reading it then finds it
    kept.catch(() => {}); // awaited below; if the session was deleted in the meantime, the method returns before that
    const store = tx.objectStore("sessions");
    if (!(await this.#stillKept(tx, id))) return;
    if (file !== undefined && (await done(tx.objectStore("files").getKey([id, file]))) === undefined) return;
    const saved = await done(store.get(id));
    const next = { ...saved, ...change(saved) };
    if (this.sessions.has(id)) this.sessions.set(id, next); // if deleted in the meantime, it stays deleted in this tab
    this.onSessions();
    await done(store.put(next));
    await kept;
  }

  /** Updates this tab's copy of a session's record from the database (another tab may have changed it).
   * @param {string} id */
  async refresh(id) {
    const saved = await done(this.db.transaction("sessions").objectStore("sessions").get(id));
    if (!saved || !this.sessions.has(id) || JSON.stringify(saved) === JSON.stringify(this.sessions.get(id))) return;
    this.sessions.set(id, saved);
    this.onSessions(); // redrawn only when the record changed (a redraw removes the focus from the list)
  }

  /**
   * Saves a session's transcript and how its last turn ended (so that Continue is available after a reload).
   * @param {string} id @param {Item[]} items @param {object | null} [outcome]
   */
  async saveItems(id, items, outcome = null) {
    if (!this.sessions.has(id)) return;
    const tx = this.db.transaction(["sessions", "items"], "readwrite");
    if (!(await this.#stillKept(tx, id))) return;
    tx.objectStore("items").put({ id, items, outcome });
    await committed(tx);
    await this.#change(id, (session) => ({ updated_at: now(), started: session.started || items.length > 0 }));
  }

  /**
   * Whether a session's record still exists, read in the transaction that writes the session's data. A session
   * deleted in another tab in the meantime stays deleted (none of its data is written again) and is also removed from
   * this tab's copy.
   * @param {IDBTransaction} tx @param {string} id
   */
  async #stillKept(tx, id) {
    if (await done(tx.objectStore("sessions").get(id))) return true;
    this.sessions.delete(id);
    this.onSessions();
    return false;
  }

  /**
   * Saves some or all of a session's permissions (runtime/rules.js). change is either the change itself or a function
   * that computes it from the record as currently stored in the database, within the same write (another tab may have
   * changed the record since this tab read it).
   * @param {string} id @param {Partial<import("./rules.js").Rules> | ((saved: SessionMeta) => Partial<import("./rules.js").Rules>)} change
   * @returns {Promise<SessionMeta | null>} the record after the change
   */
  async setRules(id, change) {
    await this.#change(id, (saved) => (typeof change === "function" ? change(saved) : change));
    return this.sessions.get(id) ?? null;
  }

  /** Saves the model a session uses and its effort. @param {string} id @param {{model?: string, effort?: string}} change */
  async setModel(id, change) {
    await this.#change(id, () => change);
  }

  /** Another session's files as stored (read by the agent when it may read other sessions).
   * @param {string} id @returns {Promise<StoredFile[]>} */
  async filesOf(id) {
    return this.keptFiles(id); // read from the database, because another tab may have changed them
  }

  /** A session's files as currently stored in the database (another tab may have changed them).
   * @param {string} id @returns {Promise<StoredFile[]>} */
  async keptFiles(id) {
    const files = await done(this.db.transaction("files").objectStore("files").index("session").getAll(id));
    return files.map(({ session: _, ...file }) => file);
  }

  /** The sessions as currently stored in the database (another tab may have created or deleted some).
   * @returns {Promise<Map<string, SessionMeta>>} */
  async keptSessions() {
    const all = await done(this.db.transaction("sessions").objectStore("sessions").getAll());
    return new Map(all.map((session) => [session.id, session]));
  }

  /** A session's record as currently stored in the database, or null if it does not exist.
   * @param {string} id @returns {Promise<SessionMeta | null>} */
  async keptSession(id) {
    return (await done(this.db.transaction("sessions").objectStore("sessions").get(id))) ?? null;
  }

  /** One file as currently stored in the database.
   * @param {string} id @param {string} path @returns {Promise<StoredFile | null>} */
  async keptFile(id, path) {
    const file = await done(this.db.transaction("files").objectStore("files").get([id, path]));
    if (!file) return null;
    const { session: _, ...rest } = file;
    return rest;
  }

  /** Only a session's transcript, without loading its files (used when the agent reads another session).
   * @param {string} id */
  async transcript(id) {
    const saved = await done(this.db.transaction("items").objectStore("items").get(id));
    return /** @type {Item[]} */ (saved?.items ?? []);
  }

  /** An app's saved localStorage contents (the app frame has no localStorage of its own).
   * @param {string} id @param {string} path */
  appStorage(id, path) {
    return this.sessions.get(id)?.apps?.[path] ?? {};
  }

  /** Only while the file exists: an app still shown in another tab after its file was deleted may send its contents.
   * @param {string} id @param {string} path @param {Record<string, string>} items */
  async keepAppStorage(id, path, items) {
    await this.#change(id, (session) => ({ apps: { ...(session.apps ?? {}), [path]: items } }), path);
  }

  /** The session's settings and files as last sent to the model (runtime/state.js). @param {string} id */
  toldOf(id) {
    return this.sessions.get(id)?.told ?? null;
  }

  /** @param {string} id @param {import("./state.js").Told | null} told */
  async setTold(id, told) {
    await this.#change(id, () => ({ told }));
  }

  /** Notes a file the user restored, for the next note to the agent (runtime/state.js). @param {string} id @param {Restored} restored */
  async noteRestored(id, restored) {
    await this.#change(id, (session) => ({ restored: [...(session.restored ?? []), restored] }));
  }

  /** Removes the restored files the agent was told about (the first n). @param {string} id @param {number} n */
  async toldRestored(id, n) {
    if (n) await this.#change(id, (session) => ({ restored: (session.restored ?? []).slice(n) }));
  }

  /** @param {string} id @param {string} title @param {"words" | "model" | "user"} [by] */
  async rename(id, title, by = "user") {
    await this.#change(id, () => ({ title, titled: by }));
  }

  /** Deletes a session, its files, their versions and its /trash. @param {string} id */
  async deleteSession(id) {
    this.sessions.delete(id);
    this.cache.delete(id);
    this.extras.delete(id);
    if (this.sessionId === id) this.show(null);
    this.onSessions();
    const tx = this.db.transaction(["sessions", "items", "files", "versions", "trash"], "readwrite");
    tx.objectStore("sessions").delete(id);
    tx.objectStore("items").delete(id);
    for (const name of ["files", "versions", "trash"]) {
      for (const key of await done(tx.objectStore(name).index("session").getAllKeys(id))) tx.objectStore(name).delete(key);
    }
  }

  /** Deletes every session and file (with versions and /trash) this browser stores for this site. */
  async deleteAll() {
    const tx = this.db.transaction(["sessions", "items", "files", "versions", "trash"], "readwrite");
    for (const name of ["sessions", "items", "files", "versions", "trash"]) tx.objectStore(name).clear();
    await new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    this.sessions.clear();
    this.cache.clear();
    this.extras.clear();
  }

  // A session's files (by default those of the session shown)

  /** @param {string | null} session */
  #files(session) {
    return (session && this.cache.get(session)) || new Map();
  }

  /** Most recently modified first. @param {string | null} [session] */
  list(session = this.sessionId) {
    return [...this.#files(session).values()].sort((a, b) => b.modified - a.modified);
  }

  /** @param {string} path @param {string | null} [session] */
  get(path, session = this.sessionId) {
    return this.#files(session).get(path) ?? null;
  }

  /**
   * The requested path, or a numbered variant of it if the path is taken ("data (2).csv").
   * @param {string} path @param {string | null} [session]
   */
  freePath(path, session = this.sessionId) {
    const files = this.#files(session);
    if (!files.has(path)) return path;
    const dot = path.lastIndexOf(".");
    const [stem, ext] = dot > path.lastIndexOf("/") + 1 ? [path.slice(0, dot), path.slice(dot)] : [path, ""];
    for (let n = 2; ; n++) if (!files.has(`${stem} (${n})${ext}`)) return `${stem} (${n})${ext}`;
  }

  /**
   * Saves a file in a session, first in the database, then in this tab's list. Throws if the session was deleted in
   * another tab; the file is then not saved. check, if given, is called in the same transaction that writes the file,
   * with the session records as stored at that point (no change from another tab can come in between); it must only
   * read them. If it returns false, nothing is saved and the result is null. external: the content came from a site
   * (StoredFile).
   * Outside tmp/, a file keeps one version per turn (StoredFile turn): when another turn (or an upload, copy or restore,
   * which have no turn) writes different bytes, the content as it was is kept as a version first, in the same
   * transaction, and the file's versions are pruned (pruneVersions). how: the turn writing, and the change line for a
   * new file (created) and for a new version of an existing one (changed); draft: that line is provisional (StoredFile draft).
   * @param {string} path @param {ArrayBuffer} bytes @param {string} [type] @param {string | null} [session]
   * @param {((get: (id: string) => Promise<SessionMeta | undefined>) => Promise<boolean>) | null} [check]
   * @param {boolean} [external]
   * @param {{turn?: string, created?: string, changed?: string, draft?: boolean}} [how]
   * @returns {Promise<StoredFile | null>}
   */
  async put(path, bytes, type = "", session = this.sessionId, check = null, external = false, how = {}) {
    const files = session ? this.cache.get(session) : null;
    if (!session || !files) throw new Error("No session is open.");
    const tx = this.db.transaction(["sessions", "files", "versions"], "readwrite");
    if (!(await this.#stillKept(tx, session))) throw new Error("This session was deleted.");
    if (check && !(await check((id) => done(tx.objectStore("sessions").get(id))))) return null;
    /** @type {(StoredFile & {session: string}) | undefined} */
    const existing = await done(tx.objectStore("files").get([session, path]));
    /** @type {StoredFile} */
    const file = { path, type: type || typeOf(path), size: bytes.byteLength, bytes, modified: Date.now(), fileId: existing?.fileId ?? newKey() };
    if (external || existing?.external) file.external = true;
    let kept = false;
    if (!path.startsWith("tmp/")) {
      const turn = how.turn ?? newKey();
      if (!existing) {
        file.turn = turn;
        file.changes = [how.created ?? "Created"];
      } else if (how.turn !== undefined && existing.turn === how.turn) { // the same turn: replaced in place
        file.turn = how.turn;
        file.changes = existing.changes ?? [how.changed ?? "Updated"];
        if (existing.draft !== undefined) file.draft = existing.draft;
      } else if (sameBytes(existing.bytes, bytes)) { // no change: no version (and not this turn's content, so that its next
        // change in this turn keeps the content as a version first)
        file.turn = existing.turn ?? newKey();
        file.changes = existing.changes ?? [];
        if (existing.draft !== undefined) file.draft = existing.draft;
      } else {
        const { session: _, bytes: was, note: __, ...rest } = existing;
        this.#keep(tx, { ...rest, session, fileId: /** @type {string} */ (file.fileId), blob: new Blob([was]) });
        file.turn = turn;
        file.changes = [how.changed ?? "Updated"];
        if (how.draft) file.draft = 0;
        const carry = await this.#prune(tx, session, /** @type {string} */ (file.fileId));
        if (carry.length) file.changes = [...carry, ...file.changes];
        kept = true;
      }
    }
    tx.objectStore("files").put({ session, ...file });
    await committed(tx); // committed, not only requested, before the file is added to this tab's list
    files.set(path, file);
    if (kept) await this.#readExtras(session);
    if (session === this.sessionId) this.onFiles();
    this.#post(session, path, kept ? "versions" : undefined);
    return file;
  }

  /**
   * Adds a version in a transaction that writes the versions store.
   * @param {IDBTransaction} tx @param {Omit<Version, "id">} version
   */
  #keep(tx, version) {
    const { session, fileId, path, blob, type, size, modified, turn, changes, draft, external } = version;
    tx.objectStore("versions").add({ session, fileId, path, blob, type, size, modified, ...(turn ? { turn } : {}),
      changes: changes ?? [], ...(draft !== undefined ? { draft } : {}), ...(external ? { external } : {}) });
  }

  /**
   * Prunes a file's versions (pruneVersions) in a transaction that writes the versions store. Returns the change lines
   * that go to the current file.
   * @param {IDBTransaction} tx @param {string} session @param {string} fileId @returns {Promise<string[]>}
   */
  async #prune(tx, session, fileId) {
    const store = tx.objectStore("versions");
    const all = /** @type {Version[]} */ (await done(store.index("file").getAll([session, fileId])));
    const { drop, changes, carry } = pruneVersions(all, Date.now());
    for (const id of drop) store.delete(id);
    for (const version of all) {
      const lines = changes.get(version.id);
      if (lines) store.put({ ...version, changes: lines });
    }
    return carry;
  }

  /**
   * Stores a note for the model on a file. The note is written to the file's record as currently stored in the
   * database, so that a file or session deleted in another tab in the meantime stays deleted.
   * @param {string} path @param {string} note @param {string | null} [session]
   */
  async annotate(path, note, session = this.sessionId) {
    const file = session ? this.cache.get(session)?.get(path) : null;
    if (!session || !file) return;
    const tx = this.db.transaction(["sessions", "files"], "readwrite");
    if (!(await this.#stillKept(tx, session))) return;
    const kept = await done(tx.objectStore("files").get([session, path]));
    if (kept) {
      tx.objectStore("files").put({ ...kept, note });
      await committed(tx);
      file.note = note; // committed; now also set in this tab's copy
      this.#post(session, path);
    }
    else if (this.cache.get(session)?.get(path) === file) { // deleted in another tab; removed from this tab's list too
      this.cache.get(session)?.delete(path);
      if (session === this.sessionId) this.onFiles();
    }
  }

  /**
   * Deletes a file at once, without /trash (a working file in tmp/, or a file attached to a message not sent). Its
   * versions, if any, stay with its fileId until the session is deleted; a file with versions goes to /trash instead
   * (trashFile).
   * @param {string} path @param {string | null} [session]
   */
  async remove(path, session = this.sessionId) {
    if (!session) return;
    this.#files(session).delete(path);
    if (session === this.sessionId) this.onFiles();
    const tx = this.db.transaction(["sessions", "files", "trash"], "readwrite");
    tx.objectStore("files").delete([session, path]);
    const trashed = /** @type {Trashed[]} */ (await done(tx.objectStore("trash").index("session").getAll(session)));
    const apps = await this.#dropApps(tx, session, trashed.some((one) => one.path === path) ? [] : [path]);
    await committed(tx);
    this.#post(session, path, apps ? "apps" : undefined);
  }

  /**
   * Removes the stored localStorage of apps (SessionMeta apps) whose path no file has any more, in a transaction that
   * writes the sessions store, so that a later file with the same path starts with an empty storage. Returns whether
   * the session's record changed.
   * @param {IDBTransaction} tx @param {string} session @param {string[]} paths paths that no file of the session or in
   *   /trash has
   */
  async #dropApps(tx, session, paths) {
    const sessions = tx.objectStore("sessions");
    /** @type {SessionMeta | undefined} */
    const saved = paths.length ? await done(sessions.get(session)) : undefined;
    const drop = paths.filter((path) => saved?.apps && path in saved.apps);
    if (!saved || !drop.length) return false;
    const without = (/** @type {Record<string, Record<string, string>>} */ apps) => Object.fromEntries(Object.entries(apps).filter(([path]) => !drop.includes(path)));
    sessions.put({ ...saved, apps: without(saved.apps ?? {}) });
    const mine = this.sessions.get(session);
    if (mine) this.sessions.set(session, { ...mine, apps: without(mine.apps ?? {}) });
    return true;
  }

  /**
   * Deletes a file: a working file (tmp/) at once; any other file goes to /trash with its versions, from where it can
   * be restored (restoreTrashed, restoreVersion) or deleted permanently. Returns whether the file existed.
   * @param {string} path @param {string | null} [session]
   */
  async trashFile(path, session = this.sessionId) {
    if (!session || !this.#files(session).has(path)) return false;
    if (path.startsWith("tmp/")) {
      await this.remove(path, session);
      return true;
    }
    const tx = this.db.transaction(["files", "trash"], "readwrite");
    /** @type {(StoredFile & {session: string}) | undefined} */
    const kept = await done(tx.objectStore("files").get([session, path]));
    if (kept) {
      const { bytes, ...rest } = kept;
      tx.objectStore("trash").put({ ...rest, session, fileId: kept.fileId ?? newKey(), blob: new Blob([bytes]), deletedAt: Date.now() });
      tx.objectStore("files").delete([session, path]);
    }
    await committed(tx);
    this.#files(session).delete(path);
    await this.#readExtras(session);
    if (session === this.sessionId) this.onFiles();
    this.#post(session, path, "trash");
    return Boolean(kept);
  }

  /**
   * A free path for a file restored from /trash, checked in the transaction that writes it: its own path, else a
   * numbered variant ("data (2).csv").
   * @param {IDBTransaction} tx @param {string} session @param {string} path @returns {Promise<string>}
   */
  async #freeIn(tx, session, path) {
    const files = tx.objectStore("files");
    const dot = path.lastIndexOf(".");
    const [stem, ext] = dot > path.lastIndexOf("/") + 1 ? [path.slice(0, dot), path.slice(dot)] : [path, ""];
    for (let n = 1; ; n++) {
      const one = n === 1 ? path : `${stem} (${n})${ext}`;
      if (!(await done(files.get([session, one])))) return one;
    }
  }

  /**
   * Restores a file from /trash as it was deleted, at its path (or a numbered variant when that path is taken). Returns
   * the file, or null if it is no longer in /trash as it was read here (restored, or restored and deleted again, meanwhile).
   * @param {string} fileId @param {string | null} [session] @returns {Promise<StoredFile | null>}
   */
  async restoreTrashed(fileId, session = this.sessionId) {
    if (!session) return null;
    const head = /** @type {Trashed | undefined} */ (await done(this.db.transaction("trash").objectStore("trash").get([session, fileId])));
    if (!head) return null;
    return this.#restore(session, fileId, head, await head.blob.arrayBuffer(), "Restored from /trash");
  }

  /**
   * Restores an earlier version of a file as its current content. A file in /trash comes back from /trash (at its path,
   * or a numbered variant when that path is taken). The content it had is kept as a version first, so a restore can be
   * undone. Returns the file, or null if the version or the file no longer exists.
   * @param {string} fileId @param {number} id the version @param {string | null} [session] @returns {Promise<StoredFile | null>}
   */
  async restoreVersion(fileId, id, session = this.sessionId) {
    if (!session) return null;
    const version = await this.getVersion(id);
    if (!version || version.session !== session || version.fileId !== fileId) return null;
    return this.#restore(session, fileId, version, await version.blob.arrayBuffer(), "Restored earlier version");
  }

  /**
   * Writes restored bytes as a file's current content (restoreTrashed, restoreVersion). The current content (or the
   * content in /trash, unless that is what is restored) is kept as a version first.
   * @param {string} session @param {string} fileId @param {Version | Trashed} from @param {ArrayBuffer} bytes
   * @param {string} change @returns {Promise<StoredFile | null>}
   */
  async #restore(session, fileId, from, bytes, change) {
    const live = [...this.#files(session).values()].find((file) => file.fileId === fileId);
    const tx = this.db.transaction(["sessions", "files", "versions", "trash"], "readwrite");
    if (!(await this.#stillKept(tx, session))) return null;
    /** @type {(StoredFile & {session: string}) | undefined} */
    const current = live ? await done(tx.objectStore("files").get([session, live.path])) : undefined;
    /** @type {Trashed | undefined} */
    const trashed = current ? undefined : await done(tx.objectStore("trash").get([session, fileId]));
    if (current?.fileId !== fileId && !trashed) return null; // changed or deleted meanwhile
    const head = !("id" in from); // the file in /trash as it was deleted (restoreTrashed); else a version
    // its bytes were read before this transaction: they are those of the same deletion only (a file restored and deleted
    // again meanwhile may have other bytes)
    if (head && trashed?.deletedAt !== /** @type {Trashed} */ (from).deletedAt) return null;
    // as read in this transaction, so that a change line written meanwhile (setChange) is kept
    const source = head ? /** @type {Trashed} */ (trashed) : from;
    if (current && sameBytes(current.bytes, bytes)) return this.#files(session).get(current.path) ?? null; // nothing to restore
    const path = current ? current.path : await this.#freeIn(tx, session, /** @type {Trashed} */ (trashed).path);
    if (current) {
      const { session: _, bytes: was, note: __, ...rest } = current;
      this.#keep(tx, { ...rest, session, fileId, blob: new Blob([was]) });
    } else if (trashed && "id" in from) { // an earlier version of a file in /trash: its last content stays as a version
      const { deletedAt: _, note: __, ...head } = trashed;
      this.#keep(tx, { ...head, session, fileId });
    }
    if (trashed) tx.objectStore("trash").delete([session, fileId]);
    // a file restored from /trash as it was deleted is the same content: it keeps its turn and change lines (a
    // provisional line stays one, one place further from the end)
    const changes = [...(head ? source.changes ?? [] : []), change];
    /** @type {StoredFile} */
    const file = { path, type: source.type, size: bytes.byteLength, bytes, modified: Date.now(), fileId,
      turn: (head && source.turn) || newKey(), changes };
    if (head && source.draft !== undefined) file.draft = source.draft + 1;
    if (source.external || current?.external) file.external = true;
    const carry = await this.#prune(tx, session, fileId);
    if (carry.length) file.changes = [...carry, ...changes];
    tx.objectStore("files").put({ session, ...file });
    await committed(tx);
    this.#files(session).set(path, file);
    await this.#readExtras(session);
    if (session === this.sessionId) this.onFiles();
    this.#post(session, path, trashed ? "trash" : "versions");
    return file;
  }

  /**
   * Replaces the provisional change line (StoredFile draft) of the content a turn wrote with a description of the
   * change, wherever that content is now: the current file, a version, or the file in /trash. Nothing happens if it no
   * longer exists or its line was already replaced.
   * @param {string} session @param {string} fileId @param {string} turn @param {string} line
   */
  async setChange(session, fileId, turn, line) {
    const tx = this.db.transaction(["files", "versions", "trash"], "readwrite");
    /**
     * The record with its provisional line replaced and draft removed, or null when it has none.
     * @template {{changes?: string[], draft?: number}} T @param {T | undefined} record
     */
    const described = (record) => {
      if (record?.draft === undefined) return null;
      const { draft, ...rest } = record;
      const lines = record.changes ?? [];
      const at = lines.length - 1 - draft;
      return at >= 0 ? { ...rest, changes: lines.with(at, line) } : null;
    };
    const current = await this.#current(tx, session, fileId);
    /** @type {Trashed | undefined} */
    const trashed = current ? undefined : await done(tx.objectStore("trash").get([session, fileId]));
    /** @type {string[] | null} */
    let changes = null;
    /** @type {"versions" | "trash"} */
    let kind = "versions";
    if (current?.turn === turn) {
      const next = described(current);
      if (next) tx.objectStore("files").put(next);
      changes = next?.changes ?? null;
    } else if (trashed?.turn === turn) {
      const next = described(trashed);
      if (next) tx.objectStore("trash").put(next);
      changes = next?.changes ?? null;
      kind = "trash";
    } else {
      const versions = /** @type {Version[]} */ (await done(tx.objectStore("versions").index("file").getAll([session, fileId])));
      const next = described(versions.find((one) => one.turn === turn));
      if (next) tx.objectStore("versions").put(next);
      changes = next?.changes ?? null;
    }
    if (!changes) return;
    await committed(tx);
    const path = current?.turn === turn ? current.path : null;
    const mine = path ? this.#files(session).get(path) : null;
    if (mine && mine.fileId === fileId && mine.turn === turn) {
      mine.changes = changes;
      delete mine.draft;
    }
    if (kind === "trash") await this.#readExtras(session);
    if (session === this.sessionId) this.onFiles();
    this.#post(session, path, kind);
  }

  /**
   * A file's record in the files store, by its id, read in a transaction that includes that store: at the path this tab
   * knows it by, otherwise among the session's files (another tab may have restored it from /trash at another path
   * before this tab read the change). Undefined if it is not a current file.
   * @param {IDBTransaction} tx @param {string} session @param {string} fileId
   * @returns {Promise<(StoredFile & {session: string}) | undefined>}
   */
  async #current(tx, session, fileId) {
    const files = tx.objectStore("files");
    const known = [...this.#files(session).values()].find((file) => file.fileId === fileId);
    /** @type {(StoredFile & {session: string}) | undefined} */
    const at = known ? await done(files.get([session, known.path])) : undefined;
    if (at?.fileId === fileId) return at;
    return new Promise((resolve, reject) => {
      const request = files.index("session").openCursor(session);
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor || cursor.value.fileId === fileId) resolve(cursor?.value);
        else cursor.continue();
      };
      request.onerror = () => reject(request.error);
    });
  }

  /**
   * The content a turn wrote to a file, wherever it is now (the current file, the file in /trash, or a version), or null.
   * @param {string} session @param {string} fileId @param {string} turn @returns {Promise<ArrayBuffer | null>}
   */
  async turnContent(session, fileId, turn) {
    const live = [...this.#files(session).values()].find((file) => file.fileId === fileId);
    if (live?.turn === turn) return live.bytes;
    const tx = this.db.transaction(["files", "trash", "versions"]);
    const current = await this.#current(tx, session, fileId);
    if (current?.turn === turn) return current.bytes;
    /** @type {Trashed | undefined} */
    const trashed = await done(tx.objectStore("trash").get([session, fileId]));
    const versions = /** @type {Version[]} */ (await done(tx.objectStore("versions").index("file").getAll([session, fileId])));
    const blob = trashed?.turn === turn ? trashed.blob : versions.find((one) => one.turn === turn)?.blob;
    return blob ? blob.arrayBuffer() : null;
  }

  /** A file's versions, newest first, without their bytes. @param {string} session @param {string} fileId
   * @returns {Promise<Omit<Version, "blob">[]>} */
  async listVersions(session, fileId) {
    const all = /** @type {Version[]} */ (await done(this.db.transaction("versions").objectStore("versions").index("file").getAll([session, fileId])));
    return all.sort((a, b) => b.modified - a.modified || b.id - a.id).map(({ blob: _, ...version }) => version);
  }

  /** A version with its bytes (in a Blob), or null. @param {number} id @returns {Promise<Version | null>} */
  async getVersion(id) {
    if (!Number.isInteger(id) || id < 1) return null;
    return (await done(this.db.transaction("versions").objectStore("versions").get(id))) ?? null;
  }

  /** How many versions a file has (none for a file not held in this tab). @param {string | null} session @param {string | undefined} fileId */
  versionCount(session, fileId) {
    return (session && fileId && this.extras.get(session)?.counts.get(fileId)) || 0;
  }

  /** Whether a version still exists (true while the session's versions are not held in this tab).
   * @param {string | null} session @param {number} id */
  hasVersion(session, id) {
    const extras = session ? this.extras.get(session) : null;
    return extras ? extras.ids.has(id) : true;
  }

  /** A session's /trash, most recently deleted first. @param {string | null} [session] @returns {Trashed[]} */
  listTrash(session = this.sessionId) {
    return (session && this.extras.get(session)?.trash) || [];
  }

  /** Deletes a file in /trash and all its versions. Returns whether it was still in /trash.
   * @param {string} fileId @param {string | null} [session] */
  async deleteTrashedPermanently(fileId, session = this.sessionId) {
    return session ? this.#purge(session, fileId) : false;
  }

  /** Deletes every file in a session's /trash and all their versions. Returns whether /trash held any.
   * @param {string | null} [session] */
  async emptyTrash(session = this.sessionId) {
    return session ? this.#purge(session, null) : false;
  }

  /**
   * Deletes one file in /trash (fileId) or all of them (null) with their versions. What /trash holds is read in the
   * same transaction, so a file restored in another tab meanwhile, and its versions, stay. The stored localStorage of
   * an app (SessionMeta apps) goes with the last file that had its path (#dropApps).
   * @param {string} session @param {string | null} fileId @returns {Promise<boolean>} whether anything was deleted
   */
  async #purge(session, fileId) {
    const tx = this.db.transaction(["sessions", "files", "trash", "versions"], "readwrite");
    if (!(await this.#stillKept(tx, session))) return false;
    const trash = tx.objectStore("trash");
    const versions = tx.objectStore("versions");
    const all = /** @type {Trashed[]} */ (await done(trash.index("session").getAll(session)));
    const gone = all.filter((one) => fileId === null || one.fileId === fileId);
    if (!gone.length) return false;
    for (const one of gone) {
      trash.delete([session, one.fileId]);
      for (const key of await done(versions.index("file").getAllKeys([session, one.fileId]))) versions.delete(key);
    }
    const kept = new Set(all.filter((one) => !gone.includes(one)).map((one) => one.path));
    /** @type {string[]} */
    const orphaned = [];
    for (const path of new Set(gone.map((one) => one.path))) {
      if (!kept.has(path) && (await done(tx.objectStore("files").getKey([session, path]))) === undefined) orphaned.push(path);
    }
    const apps = await this.#dropApps(tx, session, orphaned);
    await committed(tx);
    if (apps) this.onSessions();
    await this.#readExtras(session);
    if (session === this.sessionId) this.onFiles();
    this.#post(session, null, "trash");
    return true;
  }
}

const TYPES = /** @type {Record<string, string>} */ ({
  html: "text/html", htm: "text/html", css: "text/css", js: "text/javascript", json: "application/json",
  csv: "text/csv", tsv: "text/tab-separated-values", txt: "text/plain", md: "text/markdown", svg: "image/svg+xml",
  xml: "application/xml", pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
  gif: "image/gif", webp: "image/webp", bmp: "image/bmp", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
});

/** @param {string} path */
export function typeOf(path) {
  return TYPES[path.split(".").pop()?.toLowerCase() ?? ""] ?? "application/octet-stream";
}

/**
 * Whether a file is text (read and edited as text), decided by its name or by the MIME type it came with (a page
 * saved from the web as "notes.rst" is text/plain).
 * @param {string} path @param {string} [type]
 */
export function isText(path, type = "") {
  return /\.(html?|css|m?js|json|csv|tsv|txt|md|svg|xml|py|sql|ya?ml|toml|ini|log)$/i.test(path)
    || /^(text\/|application\/(json|xml|javascript|x-ndjson|[\w.+-]+\+(json|xml))\b)/i.test(type);
}
