// Network access for code that runs in a sandbox (the code frame's worker, an app's page). Code there cannot make
// network requests directly, because each frame's CSP forbids it. This file is passed to the frames as text. It
// replaces the APIs that code normally uses for network requests with versions built on one function, ask(request),
// which sends a request to the page. The page passes the request to the server's web relay if the session may reach
// the site, and refuses it otherwise.
//
//   __installNet(scope, ask)          fetch, XMLHttpRequest, navigator.sendBeacon, __import (for import()), and a
//                                     clear error for WebSocket and EventSource
//   __installPage(window, net, note)  an app's page: resources loaded by URL (script, link, img, audio, video,
//                                     source, Image, Audio, FontFace, Worker, CSS url() and @import), whether set in
//                                     the page or added later, are loaded through the relay and set as blob: URLs
//   __rewritePage(html, net)          before an app's HTML is written: the same for the resources the HTML names,
//                                     so that its scripts still run in order
//
// ask({url, method, headers, body}) resolves to {status, statusText, url, headers, bytes}. It rejects with the
// reason (the session may not reach the site, the address is not public, or the site cannot be reached). This file
// requires scan.js (__scan) to be loaded first.

/* eslint-disable no-var */
var __installNet = (scope, ask, baseAddress) => {
  const NativeResponse = scope.Response;
  const NativeHeaders = scope.Headers;
  const NativeRequest = scope.Request;
  const nativeFetch = scope.fetch ? scope.fetch.bind(scope) : null;
  const base = () => baseAddress || (scope.document && scope.document.baseURI) || scope.location.href;
  const aborted = () => new DOMException("The operation was aborted.", "AbortError");

  /** A request body as bytes, and the content type that the body's type implies. */
  const bodyOf = async (body) => {
    if (body === undefined || body === null) return { bytes: null, type: null };
    if (typeof body === "string") return { bytes: new TextEncoder().encode(body).buffer, type: "text/plain;charset=UTF-8" };
    if (body instanceof ArrayBuffer) return { bytes: body.slice(0), type: null };
    if (ArrayBuffer.isView(body)) return { bytes: body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength), type: null };
    if (body instanceof scope.Blob) return { bytes: await body.arrayBuffer(), type: body.type || null };
    if (body instanceof scope.URLSearchParams) {
      return { bytes: new TextEncoder().encode(body.toString()).buffer, type: "application/x-www-form-urlencoded;charset=UTF-8" };
    }
    if (scope.FormData && body instanceof scope.FormData) { // multipart with a boundary, as a browser encodes it
      const encoded = new NativeResponse(body);
      return { bytes: await encoded.arrayBuffer(), type: encoded.headers.get("content-type") };
    }
    if (scope.ReadableStream && body instanceof scope.ReadableStream) {
      return { bytes: await new NativeResponse(body).arrayBuffer(), type: null };
    }
    return { bytes: new TextEncoder().encode(String(body)).buffer, type: "text/plain;charset=UTF-8" };
  };

  /** Sets url and redirected on a response as a browser does, and makes clone() return clones that keep both. */
  const dressed = (response, url, redirected) => {
    Object.defineProperty(response, "url", { value: url });
    Object.defineProperty(response, "redirected", { value: redirected });
    const clone = response.clone.bind(response);
    Object.defineProperty(response, "clone", { value: () => dressed(clone(), url, redirected) });
    return response;
  };

  /** fetch() through the relay. blob: and data: URLs belong to the page and are read with the native fetch. */
  const fetch = async (input, init) => {
    const request = input instanceof NativeRequest ? input : null;
    const options = init || {};
    const signal = options.signal || (request && request.signal) || null;
    let url = String(request ? request.url : input);
    try {
      url = new URL(url, base()).href;
    } catch {
      throw new TypeError("fetch() requires an absolute HTTP(S) URL. Use fs.readFile(path) for session files.");
    }
    if (/^(blob|data):/i.test(url) && nativeFetch) return nativeFetch(request || url, init);
    if (signal && signal.aborted) throw signal.reason !== undefined ? signal.reason : aborted();
    const method = String(options.method || (request && request.method) || "GET").toUpperCase();
    const headers = {};
    new NativeHeaders(options.headers || (request && request.headers) || {}).forEach((value, key) => { headers[key] = value; });
    const raw = options.body !== undefined ? options.body
      : request && method !== "GET" && method !== "HEAD" ? await request.arrayBuffer() : null;
    const { bytes, type } = await bodyOf(raw);
    if (type && !headers["content-type"]) headers["content-type"] = type;
    let got;
    try {
      const asked = ask({ url, method, headers, body: bytes });
      got = await (signal ? new Promise((resolve, reject) => {
        const stop = () => reject(signal.reason !== undefined ? signal.reason : aborted());
        signal.addEventListener("abort", stop, { once: true });
        asked.then((value) => { signal.removeEventListener("abort", stop); resolve(value); },
          (error) => { signal.removeEventListener("abort", stop); reject(error); });
      }) : asked);
    } catch (error) {
      if (signal && signal.aborted && error === signal.reason) throw error; // AbortError, TimeoutError, or the abort() reason
      if (error && error.name === "AbortError") throw error;
      throw new TypeError("Failed to fetch " + url + ": " + (error && error.message ? error.message : String(error)));
    }
    const empty = method === "HEAD" || got.status === 204 || got.status === 205 || got.status === 304 || got.status < 200;
    const response = new NativeResponse(empty ? null : got.bytes, {
      status: got.status >= 200 && got.status <= 599 ? got.status : 502, statusText: got.statusText || "",
      headers: got.headers || {} });
    return dressed(response, got.url || url, Boolean(got.url && got.url !== url));
  };

  /** XMLHttpRequest, asynchronous only, built on fetch. open() with async false throws an error that says so. */
  const EVENTS = ["readystatechange", "load", "error", "abort", "loadend", "loadstart", "progress", "timeout"];
  class XMLHttpRequest extends EventTarget {
    constructor() {
      super();
      this.readyState = 0; this.status = 0; this.statusText = ""; this.response = null; this.responseText = "";
      this.responseType = ""; this.responseURL = ""; this.responseXML = null; this.timeout = 0; this.withCredentials = false;
      this.upload = new EventTarget();
      this._headers = {}; this._answer = null; this._aborted = false; this._stop = null; this._sent = 0;
      for (const type of EVENTS) {
        this["on" + type] = null;
        this.addEventListener(type, (event) => { const handler = this["on" + type]; if (typeof handler === "function") handler.call(this, event); });
      }
    }
    _fire(type, loaded = 0, total = 0) {
      this.dispatchEvent(type === "readystatechange" ? new Event(type)
        : new ProgressEvent(type, { lengthComputable: total > 0, loaded, total }));
    }
    _state(n) {
      this.readyState = n;
      this._fire("readystatechange");
    }
    open(method, url, async = true) {
      if (async === false) throw new Error("A synchronous XMLHttpRequest cannot be made here: use async (the default) or fetch().");
      this._sent++; // ends a request still in progress; its response is discarded
      if (this._stop) this._stop.abort();
      this._stop = null;
      this._answer = null; this.status = 0; this.statusText = ""; this.response = null; this.responseText = ""; this.responseURL = "";
      this._method = String(method || "GET").toUpperCase();
      this._url = new URL(String(url), base()).href;
      this._headers = {};
      this._aborted = false;
      this._state(1);
    }
    setRequestHeader(name, value) {
      const key = String(name).toLowerCase();
      this._headers[key] = this._headers[key] !== undefined ? this._headers[key] + ", " + String(value) : String(value);
    }
    overrideMimeType() {}
    getResponseHeader(name) {
      const value = this._answer && this._answer.headers.get(String(name));
      return value === undefined ? null : value;
    }
    getAllResponseHeaders() {
      if (!this._answer) return "";
      let text = "";
      this._answer.headers.forEach((value, key) => { text += key + ": " + value + "\r\n"; });
      return text;
    }
    _end(type) {
      this._aborted = true;
      if (this._stop) this._stop.abort();
      if (this.readyState > 0 && this.readyState < 4) {
        this.status = 0;
        this.readyState = 4;
        this._fire("readystatechange");
        this._fire(type);
        this._fire("loadend");
      }
      if (type === "abort") this.readyState = 0; // after a timeout, readyState stays DONE, as in a browser
    }
    abort() { this._end("abort"); }
    send(body) {
      const sent = ++this._sent;
      const current = () => sent === this._sent && !this._aborted;
      const timer = this.timeout > 0 ? setTimeout(() => current() && this._end("timeout"), this.timeout) : 0;
      this._stop = new AbortController();
      this._fire("loadstart");
      fetch(this._url, { method: this._method, headers: this._headers, signal: this._stop.signal,
        body: this._method === "GET" || this._method === "HEAD" ? undefined : body }).then(async (response) => {
        if (!current()) return;
        this._answer = response;
        this.status = response.status;
        this.statusText = response.statusText;
        this.responseURL = response.url;
        this._state(2);
        this._state(3);
        const bytes = await response.arrayBuffer();
        if (!current()) return;
        const total = bytes.byteLength;
        this._fire("progress", total, total);
        const type = this.responseType;
        const contentType = response.headers.get("content-type") || "";
        if (type === "arraybuffer") this.response = bytes;
        else if (type === "blob") this.response = new scope.Blob([bytes], { type: contentType });
        else {
          const text = new TextDecoder().decode(bytes);
          if (type === "json") {
            try { this.response = JSON.parse(text); } catch { this.response = null; }
          } else if (type === "document" && scope.DOMParser) {
            this.response = new scope.DOMParser().parseFromString(text, contentType.includes("xml") ? "application/xml" : "text/html");
          } else {
            this.responseText = text;
            this.response = text;
            if (/xml/.test(contentType) && scope.DOMParser) {
              try { this.responseXML = new scope.DOMParser().parseFromString(text, "application/xml"); } catch {}
            }
          }
          if (type === "document") this.responseXML = this.response;
        }
        clearTimeout(timer);
        this._state(4);
        this._fire("load", total, total);
        this._fire("loadend", total, total);
      }, () => {
        if (!current()) return;
        clearTimeout(timer);
        this.status = 0;
        this._state(4);
        this._fire("error");
        this._fire("loadend");
      });
    }
  }
  for (const [name, value] of Object.entries({ UNSENT: 0, OPENED: 1, HEADERS_RECEIVED: 2, LOADING: 3, DONE: 4 })) {
    Object.defineProperty(XMLHttpRequest, name, { value });
    Object.defineProperty(XMLHttpRequest.prototype, name, { value });
  }

  // Modules by URL (import("https://…") and the modules it imports). Each module is fetched through the relay, and
  // its import specifiers (found with __scan, scan.js) are rewritten to the blob: URLs of the modules it imports,
  // loaded depth first. Its import() calls load lazily, resolved against its own URL, and import.meta.url is its own
  // URL. An import map in the page resolves bare specifiers. When a module imports a module that is still loading (a
  // cycle), the specifier keeps that module's URL, and an import map added to the page maps it. A worker has no
  // import maps, so a cycle there fails with an error that says so.
  const modules = new Map(); // URL -> Promise<blob: URL>
  const texts = new Map(); // URL -> Promise<{code, from}>, fetched in advance
  const blobs = new Map(); // URL -> blob: URL, once created
  const cyclic = new Set();
  const mapped = new Set();
  const pending = new Set(); // modules still loading
  const waitsOn = new Map(); // module -> the modules it currently waits for
  const reaches = (from, to, seen = new Set()) => {
    if (from === to) return true;
    if (seen.has(from)) return false;
    seen.add(from);
    for (const next of waitsOn.get(from) || []) if (reaches(next, to, seen)) return true;
    return false;
  };
  let given = { imports: {}, scopes: {} };
  const mapOf = () => {
    const map = { imports: { ...given.imports }, scopes: { ...given.scopes } };
    if (scope.document) {
      for (const script of scope.document.querySelectorAll('script[type="importmap"]:not([data-shim])')) {
        try {
          const one = JSON.parse(script.textContent);
          Object.assign(map.imports, one.imports || {});
          for (const [key, value] of Object.entries(one.scopes || {})) map.scopes[key] = { ...(map.scopes[key] || {}), ...value };
        } catch {}
      }
    }
    return map;
  };
  /** Resolves a specifier with one table of an import map (exact match, or the longest prefix ending in /), or null. */
  const through = (table, spec) => {
    if (Object.hasOwn(table, spec)) return new URL(table[spec], base()).href;
    for (const key of Object.keys(table).sort((a, b) => b.length - a.length)) {
      if (key.endsWith("/") && spec.startsWith(key)) return new URL(table[key] + spec.slice(key.length), base()).href;
    }
    return null;
  };
  const resolve = (spec, from) => {
    const map = mapOf();
    // the scopes that contain the importing module, narrowest first; then the map's imports
    for (const key of Object.keys(map.scopes).sort((a, b) => b.length - a.length)) {
      let prefix = key;
      try { prefix = new URL(key, base()).href; } catch {}
      if (!String(from).startsWith(prefix)) continue;
      const found = through(map.scopes[key], spec);
      if (found) return found;
    }
    const found = through(map.imports, spec);
    if (found) return found;
    if (/^(https?|blob|data):/i.test(spec) || /^\.{0,2}\//.test(spec)) {
      try {
        return new URL(spec, from).href;
      } catch {
        return null; // relative to a blob: URL, which cannot serve as a base URL
      }
    }
    // a bare specifier without a mapping ("lodash", "d3@7", "@scope/name/sub") resolves to the npm package of that
    // name on esm.sh
    return /^(@[\w.-]+\/)?[\w.-]+(@[\w.^~<>=-]+)?(\/[\w./@-]*)?$/.test(spec) ? "https://esm.sh/" + spec : null;
  };
  const textOf = (url) => {
    let promise = texts.get(url);
    if (!promise) {
      promise = (async () => {
        const response = await fetch(url);
        if (!response.ok) throw new Error("Failed to fetch dynamically imported module " + url + " (" + response.status + ")");
        return { code: await response.text(), from: response.url || url, type: (response.headers.get("content-type") || "").toLowerCase() };
      })();
      texts.set(url, promise);
      promise.catch(() => texts.delete(url));
    }
    return promise;
  };
  /** A module's source with its imports loaded and its specifiers, import() calls and import.meta.url rewritten. */
  const rewrite = async (code, from, chain, forWorker = false) => {
    const found = __scan(code);
    const targets = found.specs.map((spec) => ({ ...spec, target: /^(blob|data):/i.test(spec.value) ? null : resolve(spec.value, from) }));
    for (const one of targets) if (one.target && !modules.has(one.target)) textOf(one.target).catch(() => {}); // all at once
    const loaded = new Map();
    const self = chain[chain.length - 1];
    for (const one of targets) {
      if (!one.target || loaded.has(one.target)) continue;
      if (self) {
        if (!waitsOn.has(self)) waitsOn.set(self, new Set());
        waitsOn.get(self).add(one.target);
      }
      try {
        loaded.set(one.target, await load(one.target, chain, forWorker));
      } finally {
        if (self) waitsOn.get(self).delete(one.target);
      }
    }
    const edits = [];
    for (const one of targets) if (one.target) edits.push([one.start, one.end, JSON.stringify(loaded.get(one.target))]);
    for (const at of found.dynamic) edits.push([at, at + 6, "__importFrom(" + JSON.stringify(from) + ")"]);
    for (const meta of found.meta) edits.push([meta.start, meta.end, "__importMeta(" + JSON.stringify(from) + ")"]);
    edits.sort((a, b) => b[0] - a[0]);
    let out = code;
    for (const [start, end, text] of edits) out = out.slice(0, start) + text + out.slice(end);
    return out;
  };
  // final URL (after redirects) -> Promise<blob: URL>, so that a module requested by several URLs loads once
  const finals = new Map();
  const load = (url, chain = [], forWorker = false) => {
    const requester = chain[chain.length - 1];
    if (chain.includes(url) || (requester && pending.has(url) && reaches(url, requester))) {
      const circle = [...chain.slice(chain.indexOf(url)), url].join(" -> ");
      if (!scope.document || forWorker) return Promise.reject(new Error("The module " + url + " imports itself in a circle (" + circle
        + "), which cannot be loaded in a worker here: use a bundled build (esm.sh, or jsdelivr's +esm)."));
      cyclic.add(url);
      return Promise.resolve(url); // the specifier keeps the module's URL; the page's import map maps it (mapCycles)
    }
    let promise = modules.get(url);
    if (promise) return promise;
    pending.add(url);
    promise = (async () => {
      const { code, from, type } = await textOf(url);
      if (from !== url && finals.has(from)) return finals.get(from); // the same module, requested by another URL
      if (from !== url) finals.set(from, promise);
      if (/json/.test(type) || /css/.test(type)) { // a JSON or CSS module (import … with { type: "json" }), unchanged
        return URL.createObjectURL(new Blob([code], { type: /json/.test(type) ? "application/json" : "text/css" }));
      }
      const out = await rewrite(code, from, [...chain, url], forWorker);
      const blob = URL.createObjectURL(new Blob([out + "\n//# sourceURL=" + from], { type: "text/javascript" }));
      blobs.set(url, blob);
      return blob;
    })();
    modules.set(url, promise);
    promise.then(() => pending.delete(url), () => { pending.delete(url); modules.delete(url); });
    return promise;
  };
  /** The modules that close a cycle, as import map entries {URL: blob: URL} for the page's own import map. */
  const cycleImports = () => {
    const imports = {};
    for (const url of cyclic) if (blobs.has(url) && !mapped.has(url)) imports[url] = blobs.get(url);
    return imports;
  };
  const mapCycles = () => {
    const imports = cycleImports();
    if (!scope.document || !Object.keys(imports).length) return;
    for (const url of Object.keys(imports)) mapped.add(url);
    const script = scope.document.createElement("script");
    script.type = "importmap";
    script.setAttribute("data-shim", "");
    script.textContent = JSON.stringify({ imports });
    (scope.document.head || scope.document.documentElement).appendChild(script);
  };
  const importModule = async (spec, from = base()) => {
    const target = resolve(String(spec), from) || String(spec);
    if (/^(blob|data):/i.test(target)) return import(target);
    const blob = await load(target);
    mapCycles();
    return import(blob);
  };
  /** The source of an inline module script, with its imports loaded and rewritten. */
  const moduleSource = (code) => rewrite(code, base(), []);

  const sendBeacon = (url, data) => {
    fetch(url, { method: "POST", body: data }).catch(() => {});
    return true;
  };
  const unsupported = (name) => function () {
    throw new Error(name + " is not available here. Use fetch().");
  };

  scope.fetch = fetch;
  scope.XMLHttpRequest = XMLHttpRequest;
  scope.WebSocket = unsupported("WebSocket");
  scope.EventSource = unsupported("EventSource");
  if (scope.WebTransport) scope.WebTransport = unsupported("WebTransport");
  if (scope.navigator) {
    try { Object.defineProperty(scope.navigator, "sendBeacon", { value: sendBeacon, configurable: true }); } catch {}
  }
  scope.__import = (spec, options) => importModule(spec);
  const metas = new Map(); // import.meta per module: its url, and resolve() relative to that URL
  scope.__importMeta = (from) => {
    if (!metas.has(from)) metas.set(from, { url: from, resolve: (spec) => resolve(String(spec), from) || new URL(String(spec), from).href });
    return metas.get(from);
  };
  scope.__importFrom = (from) => (spec, options) => importModule(spec, from);
  return { ask, fetch, XMLHttpRequest, importModule, moduleSource, load, cycleImports, mapCycles,
    setImportMap: (map) => { given = { imports: (map && map.imports) || {}, scopes: (map && map.scopes) || {} }; } };
};

/**
 * CSS with its url() and @import targets (fonts, images, more CSS) loaded through the relay, resolved relative to
 * `from`. A url() becomes "blob:…#<original URL>". The browser loads the blob: URL, and code that reads the URL back
 * from the style to find its directory (Leaflet's marker icons) finds the original URL after the # (see __meant).
 */
var __cssLoaded = async (css, from, blobOf, note = () => {}) => {
  const urls = new Set();
  for (const match of css.matchAll(/url\(\s*(["']?)([^"')]+)\1\s*\)|@import\s+(["'])([^"']+)\3/g)) {
    const raw = match[2] || match[4];
    if (raw && !/^(data|blob|#)/i.test(raw)) urls.add(raw);
  }
  const done = new Map();
  for (const raw of urls) {
    try {
      const target = new URL(raw, from).href;
      const isCss = new RegExp("@import\\s+[\"']" + raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "[\"']").test(css)
        || /\.css(\?|$)/i.test(target);
      note(target);
      const hash = new URL(target).hash; // a sprite's #id is kept; otherwise the original URL follows the #
      done.set(raw, (await blobOf(target, isCss ? "css" : "")) + (isCss ? "" : hash || "#" + target));
    } catch { /* left unchanged; it fails as a blocked load */ }
  }
  return css.replace(/url\(\s*(["']?)([^"')]+)\1\s*\)/g, (whole, quote, raw) => (done.has(raw) ? "url(" + quote + done.get(raw) + quote + ")" : whole))
    .replace(/@import\s+(["'])([^"']+)\1/g, (whole, quote, raw) => (done.has(raw) ? "@import " + quote + done.get(raw) + quote : whole));
};

/** The blob: URL for a resource URL, loaded through the relay only once (CSS rewritten as above). */
var __blobber = (net, base, note = () => {}) => {
  const cache = new Map();
  const blobOf = (url, kind = "", chain = []) => {
    const key = kind + " " + url;
    if (kind === "css" && chain.includes(url)) { // a stylesheet that imports itself gets an empty @import, as in a browser
      return Promise.resolve(URL.createObjectURL(new Blob([""], { type: "text/css" })));
    }
    let promise = cache.get(key);
    if (!promise) {
      promise = (async () => {
        if (kind === "module") return net.load(url).then((blob) => { if (net.mapCycles) net.mapCycles(); return blob; });
        const response = await net.fetch(url);
        if (!response.ok) throw new Error("HTTP " + response.status + " from " + url);
        const type = (response.headers.get("content-type") || "").split(";")[0].trim();
        if (kind === "css" || type === "text/css") {
          const css = await __cssLoaded(await response.text(), response.url || url,
            (target, sort) => blobOf(target, sort, [...chain, url]), note);
          return URL.createObjectURL(new Blob([css], { type: "text/css" }));
        }
        if (kind === "script") { // import() in a classic script resolves against the script's own URL
          const code = await response.text();
          const own = __mayImport(code) ? __rewriteImports(code, "__importFrom(" + JSON.stringify(response.url || url) + ")") : code;
          return URL.createObjectURL(new Blob([own + "\n//# sourceURL=" + (response.url || url)], { type: "text/javascript" }));
        }
        const bytes = await response.arrayBuffer();
        return URL.createObjectURL(new Blob([bytes], { type: type || "application/octet-stream" }));
      })();
      cache.set(key, promise);
      promise.catch(() => cache.delete(key));
    }
    return promise;
  };
  return blobOf;
};

/**
 * The first script of a worker that an app starts (see __installPage). It holds back messages from the app until the
 * app's worker script runs, receives the port for its requests and the script to run, calls __installNet (with the
 * script's URL as the base for relative URLs), and runs the script.
 */
var __workerBoot = function workerBoot() {
  const queue = [];
  let started = false;
  let begun = false;
  self.addEventListener("message", (event) => {
    if (started) return; // the app's own listeners receive it
    event.stopImmediatePropagation();
    if (!begun && event.data && event.data.__shimWorker === 1 && event.ports.length === 1) begin(event);
    else queue.push(event);
  });
  const begin = (event) => {
    begun = true;
    const { kind, url, preloaded, from } = event.data;
    const port = event.ports[0];
    const waiting = new Map();
    let asked = 0;
    port.onmessage = ({ data }) => {
      const waiter = waiting.get(data.id);
      if (!waiter) return;
      waiting.delete(data.id);
      if (data.answer) waiter.resolve(data.answer);
      else waiter.reject(new Error(String(data.error || "The request failed.")));
    };
    const ask = (request) => new Promise((resolve, reject) => {
      asked += 1;
      waiting.set(asked, { resolve, reject });
      port.postMessage({ id: asked, request }, request.body ? [request.body] : []);
    });
    __installNet(self, ask, from);
    const importScripts = self.importScripts.bind(self);
    self.importScripts = (...urls) => {
      for (const one of urls) {
        const target = new URL(String(one), from).href;
        if (preloaded[target]) importScripts(preloaded[target]);
        else if (/^(blob|data):/i.test(target)) importScripts(target);
        else throw new Error("importScripts(" + JSON.stringify(String(one)) + ") cannot load here: an address that is "
          + "not written in quotes in the worker's script cannot be fetched at once. Load it with fetch() or import().");
      }
    };
    const release = () => {
      started = true;
      for (const held of queue.splice(0)) self.dispatchEvent(new MessageEvent("message", { data: held.data, ports: [...held.ports] }));
    };
    if (kind === "module") {
      import(url).then(release, (error) => { release(); setTimeout(() => { throw error; }); });
    } else {
      try {
        importScripts(url);
      } finally {
        release();
      }
    }
  };
};

/** The original URL in a "blob:…#https://…" URL made by __cssLoaded (null for any other value). */
var __meant = (value) => {
  const match = /^blob:[^#]+#(https?:\/\/.+)$/i.exec(String(value || "").trim());
  return match ? match[1] : null;
};

/**
 * What a <link> loads, determined by its rel tokens (and by as, for preload). Used by the rewrite before the page is
 * written and by every later path (property, setAttribute, observer), so that all of them decide the same way.
 *   "css"     a stylesheet (not an alternate one, which a browser does not apply by default), or a preload as=style
 *   "module"  a modulepreload
 *   ""        an icon (icon, shortcut icon, apple-touch-icon)
 *   "hint"    prefetch, dns-prefetch, preconnect, or a preload of anything else. Nothing is loaded; the resource it
 *             names loads when the page uses it.
 *   null      anything else (alternate, canonical, manifest, no rel). Nothing is loaded.
 * A link that loads nothing also has no off-page URL in its href, because the browser would request that URL (a
 * manifest, or after a later change of rel or as) and report it as blocked. The URL is stored in data-shim-href
 * (__installPage reads it from there), so the link loads if the page later makes it a stylesheet.
 */
var __linkLoad = (link) => {
  const rel = String(link.getAttribute("rel") || "").toLowerCase().split(/\s+/).filter(Boolean);
  if (rel.includes("stylesheet")) return rel.includes("alternate") ? null : "css";
  if (rel.includes("modulepreload")) return "module";
  if (rel.includes("preload")) return String(link.getAttribute("as") || "").trim().toLowerCase() === "style" ? "css" : "hint";
  if (rel.includes("prefetch") || rel.includes("dns-prefetch") || rel.includes("preconnect")) return "hint";
  if (rel.includes("icon") || rel.includes("apple-touch-icon")) return "";
  return null;
};

/** Whether a value is a URL off the page (an http(s) URL, not a blob:, data: or #fragment). */
var __offPage = (value, base) => {
  if (!value || /^(blob|data|javascript|about|#|%23)/i.test(String(value).trim())) return false;
  try {
    return /^https?:$/.test(new URL(String(value), base).protocol);
  } catch {
    return false;
  }
};

/**
 * Runs before an app's HTML is written. The resources it names by URL (scripts, modules, styles, images, media,
 * icons, inline CSS) are loaded through the relay and replaced with blob: URLs, so that they load and scripts keep
 * their order. Returns the HTML unchanged if nothing was replaced.
 */
var __rewritePage = async (html, net, base) => {
  const page = new DOMParser().parseFromString(html, "text/html");
  // The page's own <base href> (a site's page saved with the URL it came from) is the base for its relative URLs, as
  // in a browser.
  const own = page.querySelector("base[href]");
  if (own) {
    try {
      base = new URL(own.getAttribute("href"), base).href;
    } catch {}
  }
  const blobOf = __blobber(net, base);
  const maps = [...page.querySelectorAll('script[type="importmap"]')];
  const map = maps[0] || null;
  const merged = { imports: {}, scopes: {} };
  for (const one of maps) {
    try {
      const parsed = JSON.parse(one.textContent);
      Object.assign(merged.imports, parsed.imports || {});
      for (const [key, value] of Object.entries(parsed.scopes || {})) merged.scopes[key] = { ...(merged.scopes[key] || {}), ...value };
    } catch {}
  }
  net.setImportMap(merged);
  const JS = /^(|module|text\/javascript|application\/javascript|text\/ecmascript|application\/ecmascript|text\/jscript|text\/livescript|application\/x-javascript|text\/x-javascript)$/;
  let changed = false;
  const swap = async (element, attribute, kind) => {
    const value = element.getAttribute(attribute);
    if (!__offPage(value, base)) return;
    try {
      const url = new URL(value, base).href;
      // a script stores its original URL, which its src property returns (__installPage) instead of the blob: URL;
      // code that derives URLs from its own location (webpack's chunks, from document.currentScript.src) needs it
      if (element.localName === "script") element.setAttribute("data-shim-src", url);
      // the integrity hash covers what the site sent, not the copy that runs here (a script gets its own URL
      // appended and its import() calls rewritten), so the check would reject it
      element.removeAttribute("integrity");
      element.setAttribute(attribute, await blobOf(url, kind));
      changed = true;
    } catch { /* left unchanged; it fails as a blocked load, and the report lists it */ }
  };
  for (const script of page.querySelectorAll("script")) {
    const type = (script.getAttribute("type") || "").trim().toLowerCase();
    if (type === "importmap" || !JS.test(type)) continue; // data (JSON, templates, text), not code
    if (script.hasAttribute("src")) await swap(script, "src", type === "module" ? "module" : "script");
    else if (type === "module") {
      const before = script.textContent;
      try {
        script.textContent = await net.moduleSource(before);
      } catch { /* left unchanged; it fails when it runs, and the report shows the error */ }
      if (script.textContent !== before) changed = true;
    } else {
      let text = script.textContent || "";
      // document.write of a script element with src="https://…": the named script is loaded first, so the written
      // script runs at the place where it is written, in order
      if (/document\s*\.\s*write/.test(text)) {
        for (const match of [...text.matchAll(/src\s*=\s*\\?["']?(https?:\/\/[^"'\\\s>]+)/gi)]) {
          try {
            text = text.split(match[1]).join(await blobOf(match[1], "script"));
          } catch {}
        }
      }
      if (__mayImport(text)) text = __rewriteImports(text);
      if (text !== (script.textContent || "")) {
        script.textContent = text;
        changed = true;
      }
    }
  }
  // The remaining resources (styles, images, audio, video, icons) load in parallel. Each changes only its own
  // element, and the page's order depends only on its scripts, which are loaded one by one above. The page sends at
  // most a few requests to the relay at a time; the others wait in the page's queue.
  const tasks = [];
  const XLINK = "http://www.w3.org/1999/xlink";
  for (const image of page.querySelectorAll("image")) {
    for (const [ns, name] of [[null, "href"], [XLINK, "href"]]) {
      const value = ns ? image.getAttributeNS(ns, name) : image.getAttribute(name);
      if (!__offPage(value, base)) continue;
      tasks.push(blobOf(new URL(value, base).href, "").then((blob) => {
        if (ns) image.setAttributeNS(ns, "xlink:href", blob);
        else image.setAttribute(name, blob);
        changed = true;
      }, () => {}));
    }
  }
  for (const link of page.querySelectorAll('link[href]')) {
    const kind = __linkLoad(link);
    if (kind === "module") await swap(link, "href", "module"); // modules load one by one, as above
    else if (kind === "hint" || kind === null) {
      const value = link.getAttribute("href");
      if (kind === null && !__offPage(value, base)) continue; // a URL on the page itself is left unchanged
      if (__offPage(value, base)) link.setAttribute("data-shim-href", new URL(value, base).href);
      link.removeAttribute("href");
      link.removeAttribute("imagesrcset");
      changed = true;
    } else tasks.push(swap(link, "href", kind));
  }
  for (const element of page.querySelectorAll("img[src], audio[src], video[src], source[src], track[src], input[type=image][src], embed[src], object[data]")) {
    if (element.hasAttribute("srcset")) continue; // the browser shows the srcset image (handled below)
    tasks.push(swap(element, element.hasAttribute("src") ? "src" : "data", ""));
  }
  for (const element of page.querySelectorAll("video[poster]")) tasks.push(swap(element, "poster", ""));
  // An image offered in several sizes (srcset): only the candidate a browser would choose at a laptop's width loads.
  for (const element of page.querySelectorAll("img[srcset], source[srcset]")) {
    const offers = element.getAttribute("srcset").split(/,\s+(?=\S)/).map((part) => part.trim().split(/\s+/))
      .filter(([url]) => url).map(([url, size = "1x"]) => ({ url, size, w: /w$/.test(size) ? parseFloat(size) : 0, x: /x$/.test(size) ? parseFloat(size) : 0 }));
    const widths = offers.filter((one) => one.w).sort((a, b) => a.w - b.w);
    const pick = widths.length ? widths.find((one) => one.w >= 1000) || widths[widths.length - 1]
      : offers.find((one) => one.x === 1) || offers[0];
    if (!pick || !__offPage(pick.url, base)) continue;
    tasks.push(blobOf(new URL(pick.url, base).href, "").then((blob) => {
      element.setAttribute("srcset", blob);
      changed = true;
    }, () => {}));
  }
  for (const style of page.querySelectorAll("style")) {
    const css = style.textContent || "";
    if (/url\(|@import/.test(css)) {
      tasks.push(__cssLoaded(css, base, blobOf).then((done) => {
        style.textContent = done;
        changed = changed || done !== css;
      }, () => {}));
    }
  }
  for (const element of page.querySelectorAll("[style]")) {
    const css = element.getAttribute("style");
    if (/url\(/.test(css)) {
      tasks.push(__cssLoaded(css, base, blobOf).then((done) => {
        if (done !== css) {
          element.setAttribute("style", done);
          changed = true;
        }
      }, () => {}));
    }
  }
  await Promise.all(tasks);
  if (__noRtc(globalThis, true)(page)) changed = true; // prerender, javascript: frames, srcdoc pages
  // Modules that import each other in a cycle are mapped in the page's import map (see __installNet)
  const cycles = net.cycleImports();
  if (Object.keys(cycles).length) {
    let own = map;
    if (!own) {
      own = page.createElement("script");
      own.setAttribute("type", "importmap");
      own.textContent = "{}";
      (page.head || page.documentElement).prepend(own);
    }
    let parsed = {};
    try { parsed = JSON.parse(own.textContent || "{}"); } catch {}
    own.textContent = JSON.stringify({ ...parsed, imports: { ...(parsed.imports || {}), ...cycles } });
    changed = true;
  }
  if (!changed) return html;
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html);
  return (doctype ? doctype[0] + "\n" : "<!doctype html>\n") + page.documentElement.outerHTML;
};

/**
 * Runs in an app's page while it is open. Every resource the page sets to load by URL at runtime (an element's src
 * or href, a new Image or Audio, a FontFace, a Worker, an element added with innerHTML, CSS put in a <style>) is
 * loaded through the relay and set to its blob: URL. note(url) records which URLs were sent to the relay, so that a
 * blocked load of such a URL, which the browser reports first, is not counted as blocked.
 */
var __installPage = (win, net, note, shim) => {
  const base = () => win.document.baseURI;
  const blobOf = __blobber(net, base(), note);
  /** The URL to load through the relay for a value set by the app, or null (the value is used unchanged). */
  const wanted = (value) => {
    const meant = __meant(value);
    const target = meant || value;
    return __offPage(target, base()) ? new URL(target, base()).href : null;
  };
  // kind is "script" | "module" | "css" | "", or a function of the element, called in a microtask after the code
  // that set the URL (a script's type may be set after its src). Links are handled separately (linkGiven, below).
  const later = (element, url, kind, set) => {
    if (element.localName === "script") element.__shimSrc = url; // returned by its src getter (below)
    if (element.hasAttribute && element.hasAttribute("integrity")) element.removeAttribute("integrity"); // as in __rewritePage
    Promise.resolve().then(() => {
      const as = typeof kind === "function" ? kind(element) : kind;
      note(url);
      return blobOf(url, as);
    }).then((blob) => set.call(element, blob), () => { element.dispatchEvent(new Event("error")); });
  };
  const hook = (proto, property, kind) => {
    const descriptor = proto && Object.getOwnPropertyDescriptor(proto, property);
    if (!descriptor || !descriptor.set) return;
    Object.defineProperty(proto, property, { ...descriptor, set(value) {
      const url = wanted(value);
      if (url) later(this, url, kind, descriptor.set);
      else descriptor.set.call(this, value);
    } });
  };
  const scriptKind = (element) => ((element.type || "").trim().toLowerCase() === "module" ? "module" : "script");
  hook(win.HTMLImageElement && win.HTMLImageElement.prototype, "src", "");
  hook(win.HTMLScriptElement && win.HTMLScriptElement.prototype, "src", scriptKind);
  // A script's src returns the URL it was loaded from, not the blob: URL it runs from.
  const scriptSrc = win.HTMLScriptElement && Object.getOwnPropertyDescriptor(win.HTMLScriptElement.prototype, "src");
  if (scriptSrc && scriptSrc.get) {
    Object.defineProperty(win.HTMLScriptElement.prototype, "src", { ...scriptSrc, get() {
      return this.__shimSrc || this.getAttribute("data-shim-src") || scriptSrc.get.call(this);
    } });
  }
  hook(win.HTMLMediaElement && win.HTMLMediaElement.prototype, "src", "");
  hook(win.HTMLSourceElement && win.HTMLSourceElement.prototype, "src", "");
  hook(win.HTMLTrackElement && win.HTMLTrackElement.prototype, "src", "");
  hook(win.HTMLVideoElement && win.HTMLVideoElement.prototype, "poster", "");
  hook(win.HTMLInputElement && win.HTMLInputElement.prototype, "src", "");
  // Links. The URL the page sets on a link is stored in addresses, separate from its href attribute, which holds
  // the blob: URL it loads from, or nothing while it loads or when it loads nothing (__linkLoad). What it loads is
  // decided in a microtask after the code that set the URL (that code may set rel and as after href), and again
  // whenever its href, rel or as change in any way (a property, setAttribute, setAttributeNS, relList; the observer
  // below). A load for a URL or kind the link no longer has is discarded, and its failure is not reported. Removing
  // href clears the stored URL. The href property returns the URL the page set.
  const setNative = win.Element.prototype.setAttribute;
  const removeNative = win.Element.prototype.removeAttribute;
  const addresses = new WeakMap(); // link -> the off-page URL the page set on it
  const loaded = new WeakMap(); // link -> {url, kind, blob}: the blob: URL that this code set in its href
  const loading = new WeakMap(); // link -> "kind url" of the load in progress
  const linkAddress = (link) => addresses.get(link) || wanted(link.getAttribute("href")) || wanted(link.getAttribute("data-shim-href"));
  /** Whether a load of `url` as `kind` still matches the link's current URL and kind. */
  const linkWants = (link, url, kind) => linkAddress(link) === url && __linkLoad(link) === kind;
  const linkSettle = (link) => {
    const url = linkAddress(link);
    if (!url) return;
    addresses.set(link, url);
    const kind = __linkLoad(link);
    const now = loaded.get(link);
    const holds = now && now.url === url && link.getAttribute("href") === now.blob;
    if (kind === "hint" || kind === null) { // loads nothing: no URL in its href and no load in progress
      loading.delete(link);
      if (link.hasAttribute("href") && (holds || wanted(link.getAttribute("href")))) removeNative.call(link, "href");
      loaded.delete(link);
      return;
    }
    if (holds && now.kind === kind) return;
    const key = `${kind} ${url}`;
    if (loading.get(link) === key) return;
    loading.set(link, key);
    if (link.hasAttribute("integrity")) link.removeAttribute("integrity"); // as in __rewritePage
    note(url);
    blobOf(url, kind).then((blob) => {
      if (loading.get(link) !== key) return; // another load for this link started since, or this load was discarded
      loading.delete(link);
      if (!linkWants(link, url, kind)) return; // the link changed in the meantime
      loaded.set(link, { url, kind, blob });
      setNative.call(link, "href", blob);
    }, () => {
      if (loading.get(link) !== key) return;
      loading.delete(link);
      if (linkWants(link, url, kind)) link.dispatchEvent(new Event("error"));
    });
  };
  /** Called when the page removes a link's URL. Clears the stored URL and any load in progress. */
  const linkForget = (link) => {
    addresses.delete(link);
    loading.delete(link);
    loaded.delete(link);
    removeNative.call(link, "data-shim-href");
  };
  /** Called when the page sets a link's URL (its href property, setAttribute). */
  const linkGiven = (link, value) => {
    const url = wanted(value);
    if (!url) { // a URL on the page itself, or none: set unchanged
      linkForget(link);
      return setNative.call(link, "href", value);
    }
    addresses.set(link, url);
    Promise.resolve().then(() => linkSettle(link));
  };
  const linkHref = win.HTMLLinkElement && Object.getOwnPropertyDescriptor(win.HTMLLinkElement.prototype, "href");
  if (linkHref && linkHref.set) {
    Object.defineProperty(win.HTMLLinkElement.prototype, "href", { ...linkHref, get() {
      return linkAddress(this) || linkHref.get.call(this);
    }, set(value) {
      linkGiven(this, value);
    } });
  }
  win.Element.prototype.removeAttribute = function (name) {
    if (this.localName === "link" && String(name).toLowerCase() === "href") linkForget(this);
    return removeNative.call(this, name);
  };
  const removeNativeNS = win.Element.prototype.removeAttributeNS;
  win.Element.prototype.removeAttributeNS = function (ns, name) {
    if (this.localName === "link" && (ns === null || ns === "") && String(name) === "href") linkForget(this);
    return removeNativeNS.call(this, ns, name);
  };
  // toggleAttribute("href") on a link: the href the page sees (its stored URL, also while the native href is empty)
  // is removed the same way as by removeAttribute; adding one adds an empty href, as the browser does
  const toggleNative = win.Element.prototype.toggleAttribute;
  win.Element.prototype.toggleAttribute = function (name, ...force) {
    if (this.localName !== "link" || String(name).toLowerCase() !== "href") return toggleNative.call(this, name, ...force);
    const has = this.hasAttribute("href") || Boolean(linkAddress(this));
    if (has && force[0] !== true) {
      this.removeAttribute("href");
      return false;
    }
    return has ? true : toggleNative.call(this, name, ...force);
  };
  // srcset: the URL of each candidate
  const srcsetWanted = (value) => String(value).split(",").some((part) => wanted(part.trim().split(/\s+/)[0]));
  const srcsetLater = (element, value, set) => {
    Promise.all(String(value).split(",").map(async (part) => {
      const [address, size] = part.trim().split(/\s+/);
      const url = wanted(address);
      if (!url) return part.trim();
      note(url);
      return [await blobOf(url, ""), size].filter(Boolean).join(" ");
    })).then((list) => set.call(element, list.join(", ")), () => {});
  };
  for (const proto of [win.HTMLImageElement && win.HTMLImageElement.prototype, win.HTMLSourceElement && win.HTMLSourceElement.prototype]) {
    const descriptor = proto && Object.getOwnPropertyDescriptor(proto, "srcset");
    if (!descriptor || !descriptor.set) continue;
    Object.defineProperty(proto, "srcset", { ...descriptor, set(value) {
      if (srcsetWanted(value)) srcsetLater(this, value, descriptor.set);
      else descriptor.set.call(this, value);
    } });
  }
  // CSS set from code: the url() targets of a declaration are loaded first, then the declaration is set
  const cssLater = (css, apply) => {
    __cssLoaded(String(css), base(), blobOf, note).then(apply, () => {});
  };
  const offCss = (value) => typeof value === "string" && /url\(|@import/i.test(value)
    && /url\(\s*["']?(https?:|\/\/|[^"'):#\s][^"'):]*["')])|@import/i.test(value);
  const declaration = win.CSSStyleDeclaration && win.CSSStyleDeclaration.prototype;
  if (declaration) {
    const setProperty = declaration.setProperty;
    declaration.setProperty = function (name, value, priority) {
      if (offCss(value)) return void cssLater(value, (css) => setProperty.call(this, name, css, priority));
      return setProperty.call(this, name, value, priority);
    };
    for (const property of ["cssText", "background", "backgroundImage", "background-image", "borderImage", "border-image",
      "borderImageSource", "border-image-source", "listStyle", "list-style", "listStyleImage", "list-style-image", "cursor",
      "content", "mask", "maskImage", "mask-image", "webkitMaskImage", "-webkit-mask-image", "shapeOutside", "shape-outside"]) {
      const descriptor = Object.getOwnPropertyDescriptor(declaration, property);
      if (!descriptor || !descriptor.set) continue;
      Object.defineProperty(declaration, property, { ...descriptor, set(value) {
        if (!offCss(value)) return descriptor.set.call(this, value);
        if (property === "cssText") descriptor.set.call(this, value); // sets the other declarations immediately
        cssLater(value, (css) => descriptor.set.call(this, css));
      } });
    }
  }
  const sheet = win.CSSStyleSheet && win.CSSStyleSheet.prototype;
  if (sheet && sheet.insertRule) {
    const insertRule = sheet.insertRule;
    const deleteRule = sheet.deleteRule;
    sheet.insertRule = function (rule, index) {
      const at = insertRule.call(this, rule, index);
      if (offCss(rule)) {
        const inserted = this.cssRules[at];
        cssLater(rule, (css) => {
          const now = [...this.cssRules].indexOf(inserted);
          if (now < 0) return;
          deleteRule.call(this, now);
          insertRule.call(this, css, now);
        });
      }
      return at;
    };
  }
  if (sheet && sheet.replaceSync) {
    const replaceSync = sheet.replaceSync;
    const replace = sheet.replace;
    sheet.replaceSync = function (text) {
      replaceSync.call(this, text);
      if (offCss(text)) cssLater(text, (css) => replaceSync.call(this, css));
    };
    sheet.replace = function (text) {
      return offCss(text) ? __cssLoaded(String(text), base(), blobOf, note).then((css) => replace.call(this, css)) : replace.call(this, text);
    };
  }
  const setAttribute = win.Element.prototype.setAttribute;
  const XLINK = "http://www.w3.org/1999/xlink";
  win.Element.prototype.setAttribute = function (name, value) {
    const attribute = String(name).toLowerCase();
    const tag = this.localName;
    if ((attribute === "src" || attribute === "href" || attribute === "poster")
      && /^(img|script|link|audio|video|source|track|embed|input|image)$/i.test(tag)) {
      if (tag === "link" && attribute === "href") return linkGiven(this, value);
      const url = wanted(value);
      if (url) return later(this, url, tag === "script" ? scriptKind : "", function (blob) { setAttribute.call(this, name, blob); });
    }
    if (attribute === "srcset" && (tag === "img" || tag === "source") && srcsetWanted(value)) {
      return srcsetLater(this, value, function (list) { setAttribute.call(this, name, list); });
    }
    if (attribute === "style" && offCss(value)) {
      setAttribute.call(this, name, value);
      return cssLater(value, (css) => setAttribute.call(this, name, css));
    }
    return setAttribute.call(this, name, value);
  };
  const setAttributeNS = win.Element.prototype.setAttributeNS;
  win.Element.prototype.setAttributeNS = function (ns, name, value) {
    // no namespace and a lower-case name without a prefix: the same attribute that setAttribute sets, so it goes
    // through the same hooks
    if ((ns === null || ns === "") && /^[a-z][a-z0-9-]*$/.test(String(name))) return win.Element.prototype.setAttribute.call(this, name, value);
    if (ns === XLINK && /(^|:)href$/i.test(String(name)) && this.localName === "image") {
      const url = wanted(value);
      if (url) return later(this, url, "", function (blob) { setAttributeNS.call(this, ns, name, blob); });
    }
    return setAttributeNS.call(this, ns, name, value);
  };
  // Elements added later with a URL in them (innerHTML, document.write): the browser has already blocked their
  // loads, so they are loaded again from a blob: URL. A script the page writes while it is loading (document.write
  // of a script element with a src) is replaced by a new script element, which runs after the scripts already there.
  const restyle = (style) => {
    if (style.__shimCss === style.textContent) return;
    const css = style.textContent || "";
    if (!offCss(css)) return;
    cssLater(css, (done) => {
      style.__shimCss = done;
      if (style.textContent === css) style.textContent = done;
    });
  };
  new win.MutationObserver((changes) => {
    for (const change of changes) {
      if (change.type === "attributes") { // a link's href, rel or as (attributeFilter), changed through any API
        const link = change.target;
        if (link.localName !== "link") continue;
        if (change.attributeName === "href") {
          const value = link.getAttribute("href");
          const now = loaded.get(link);
          // null: removed by this code (a link that loads nothing) or by the page (removeAttribute cleared it);
          // now.blob: set by this code
          if (value === null || (now && value === now.blob)) continue;
          const url = wanted(value);
          if (!url) { // a URL on the page itself
            linkForget(link);
            continue;
          }
          addresses.set(link, url);
        }
        linkSettle(link);
        continue;
      }
      if (change.type === "characterData") {
        const parent = change.target.parentNode;
        if (parent && parent.localName === "style") restyle(parent);
        continue;
      }
      if (change.target && change.target.localName === "style") restyle(change.target);
      for (const node of change.addedNodes) {
        if (node.nodeType !== 1) continue;
        for (const element of [node, ...node.querySelectorAll("img, audio, video, source, track, link, script, image, [style], style")]) {
          if (element.localName === "style") { restyle(element); continue; }
          if (element.hasAttribute("style") && offCss(element.getAttribute("style"))) element.setAttribute("style", element.getAttribute("style"));
          if (element.hasAttribute("srcset") && srcsetWanted(element.getAttribute("srcset"))) element.setAttribute("srcset", element.getAttribute("srcset"));
          if (element.localName === "link") {
            linkSettle(element);
            continue;
          }
          const attribute = element.localName === "image" ? "href" : "src";
          const value = element.getAttribute(attribute) || (element.localName === "image" ? element.getAttributeNS(XLINK, "href") : null);
          if (!wanted(value)) continue;
          if (element.localName === "script" && win.document.readyState === "loading" && !element.__shimFresh) {
            const fresh = win.document.createElement("script");
            for (const one of element.attributes) if (one.name !== "src") setAttribute.call(fresh, one.name, one.value);
            fresh.__shimFresh = true;
            fresh.async = false;
            fresh.src = value; // through the hook
            element.replaceWith(fresh);
            continue;
          }
          element.setAttribute(attribute, value); // through the hook above
        }
      }
    }
  }).observe(win.document.documentElement, { childList: true, subtree: true, characterData: true, attributes: true,
    attributeFilter: ["href", "rel", "as"] });
  const NativeAudio = win.Audio;
  if (NativeAudio) {
    win.Audio = function Audio(src) {
      const audio = new NativeAudio();
      if (src !== undefined) audio.src = src; // through the hook
      return audio;
    };
    win.Audio.prototype = NativeAudio.prototype;
  }
  // new FontFace(family, "url(https://…)") returns a real FontFace immediately; load() and document.fonts.add() use
  // the FontFace created from the loaded font once it exists.
  const NativeFontFace = win.FontFace;
  if (NativeFontFace) {
    const real = new WeakMap(); // the face returned to the app -> Promise of the face that loads
    win.FontFace = function FontFace(family, source, descriptors) {
      if (typeof source !== "string" || !offCss(source)) return new NativeFontFace(family, source, descriptors);
      const face = new NativeFontFace(family, "local(\"shim pending font\")", descriptors);
      const loaded = new Promise((resolve, reject) => cssLater(source, (css) => {
        const done = new NativeFontFace(family, css, descriptors);
        done.load().then(() => resolve(done), reject);
      }));
      real.set(face, loaded);
      let status = "unloaded"; // the status of the face that loads
      loaded.then(() => { status = "loaded"; }, () => { status = "error"; });
      Object.defineProperty(face, "status", { get: () => status });
      Object.defineProperty(face, "load", { value: () => { status = status === "unloaded" ? "loading" : status; return loaded.then(() => face); } });
      Object.defineProperty(face, "loaded", { get: () => loaded.then(() => face) });
      return face;
    };
    win.FontFace.prototype = NativeFontFace.prototype;
    const fonts = win.document.fonts;
    if (fonts) {
      const add = fonts.add.bind(fonts);
      const has = fonts.has.bind(fonts);
      const added = new WeakSet();
      fonts.add = (face) => {
        const pending = real.get(face);
        if (!pending) return add(face);
        added.add(face);
        pending.then((done) => add(done), () => {});
        return fonts;
      };
      fonts.has = (face) => added.has(face) || has(face);
      const remove = fonts.delete.bind(fonts);
      fonts.delete = (face) => {
        const pending = real.get(face);
        if (!pending || !added.has(face)) return remove(face);
        added.delete(face);
        pending.then((done) => remove(done), () => {});
        return true;
      };
    }
  }
  // Workers: each worker the app starts first runs a small classic script (this file, which sends its requests to
  // this page over its own port), then the app's script. For a classic script, the URLs it passes to importScripts
  // in quotes are loaded in advance; a module goes through the same loader as the page's modules. The app gets a
  // real Worker.
  const NativeWorker = win.Worker;
  if (NativeWorker && typeof shim === "string" && shim) {
    let boot = null;
    const bootUrl = () => boot || (boot = URL.createObjectURL(new Blob([shim + "\n;(" + __workerBoot.toString() + ")();"], { type: "text/javascript" })));
    win.Worker = function Worker(url, options) {
      if (!new.target) throw new TypeError("Failed to construct 'Worker': Please use the 'new' operator.");
      const isModule = Boolean(options && options.type === "module");
      const address = new URL(String(url), base()).href;
      const worker = new NativeWorker(bootUrl(), { name: (options && options.name) || "" });
      const channel = new MessageChannel();
      channel.port1.onmessage = ({ data }) => {
        net.ask(data.request).then((answer) => channel.port1.postMessage({ id: data.id, answer }, answer.bytes ? [answer.bytes] : []),
          (error) => channel.port1.postMessage({ id: data.id, error: error && error.message ? error.message : String(error) }));
      };
      (async () => {
        if (isModule) return { kind: "module", url: await net.load(address, [], true), preloaded: {}, from: address };
        const response = await net.fetch(address);
        if (!response.ok) throw new Error("HTTP " + response.status + " from worker script " + address);
        const from = response.url || address; // after redirects: the base for its relative URLs
        const code = await response.text();
        const preloaded = {};
        // importScripts("…") with quoted URLs, in the script and in the scripts it imports, loaded in advance
        const preload = async (text, base) => {
          for (const call of text.matchAll(/\bimportScripts\s*\(([^)]*)\)/g)) {
            for (const literal of call[1].matchAll(/(["'])([^"'\n]+)\1/g)) {
              try {
                const target = new URL(literal[2], base).href;
                if (/^(blob|data):/i.test(target) || preloaded[target]) continue;
                const answer = await net.fetch(target);
                if (!answer.ok) continue;
                const final = answer.url || target;
                const source = await answer.text();
                const own = __mayImport(source) ? __rewriteImports(source, "__importFrom(" + JSON.stringify(final) + ")") : source;
                preloaded[target] = URL.createObjectURL(new Blob([own + "\n//# sourceURL=" + final], { type: "text/javascript" }));
                await preload(source, final);
              } catch {}
            }
          }
        };
        await preload(code, from);
        const own = __mayImport(code) ? __rewriteImports(code, "__importFrom(" + JSON.stringify(from) + ")") : code;
        return { kind: "classic", url: URL.createObjectURL(new Blob([own], { type: "text/javascript" })), preloaded, from };
      })().then((start) => {
        worker.postMessage({ __shimWorker: 1, ...start }, [channel.port2]);
      }, (error) => {
        worker.terminate();
        worker.dispatchEvent(new ErrorEvent("error", { message: "The worker could not start: " + (error && error.message ? error.message : error) }));
      });
      return worker;
    };
    win.Worker.prototype = NativeWorker.prototype;
  }
};

/**
 * WebRTC (RTCPeerConnection) opens its own connections, which no CSP of the frame can forbid (Chromium has no CSP
 * directive for it) and which the relay cannot carry, so it is removed. A frame that the app creates inside its page
 * has its own origin, which the app cannot access. Of those frames, only a srcdoc page can run scripts (the CSP
 * blocks frames loaded by URL, and javascript: into another origin does not run), so this function is inserted at
 * the start of each srcdoc page.
 */
var __noRtc = function noRtc(win, justTidy) {
  const NAMES = ["RTCPeerConnection", "webkitRTCPeerConnection", "RTCDataChannel", "RTCIceTransport",
    "RTCDtlsTransport", "RTCSctpTransport", "RTCIceCandidate", "RTCSessionDescription"];
  const SAY = "WebRTC (RTCPeerConnection) is not available here.";
  for (const name of NAMES) {
    try {
      Object.defineProperty(win, name, { configurable: false, enumerable: false, get() { throw new win.Error(SAY); }, set() {} });
    } catch {}
  }
  const PATCH = "<" + "script>(" + noRtc.toString() + ")(window)<" + "/script>";
  const setAttribute = win.Element.prototype.setAttribute;
  const isScript = (url) => /^\s*javascript:/i.test(String(url || ""));
  // a frame loaded by URL: the CSP blocks it, but Chromium connects to the URL first, so no such URL is set
  const framed = (url) => { const text = String(url || "").trim(); return Boolean(text) && !/^about:(blank|srcdoc)$/i.test(text); };
  // Removes what would bypass the frame's CSP: a prerender (Chromium sends it regardless), a frame running
  // javascript:, and a srcdoc page that does not start with this function; also inside <template> (declarative
  // shadow roots). Returns whether it changed anything.
  const tidy = (root) => {
    let changed = false;
    for (const link of root.querySelectorAll("link[rel]")) {
      if (/\bprerender\b/i.test(link.getAttribute("rel"))) {
        link.remove();
        changed = true;
      }
    }
    for (const frame of root.querySelectorAll("iframe, frame")) {
      if (framed(frame.getAttribute("src"))) {
        setAttribute.call(frame, "src", "about:blank");
        changed = true;
      }
      const doc = frame.getAttribute("srcdoc");
      if (doc !== null && !doc.startsWith(PATCH)) {
        setAttribute.call(frame, "srcdoc", patched(doc)); // reloads, with this function first
        changed = true;
      }
    }
    for (const template of root.querySelectorAll("template")) if (tidy(template.content)) changed = true;
    return changed;
  };
  const patched = (html) => {
    if (String(html).startsWith(PATCH)) return String(html);
    const page = new win.DOMParser().parseFromString(String(html), "text/html");
    return PATCH + (tidy(page) ? page.documentElement.outerHTML : String(html));
  };
  if (justTidy) return tidy;
  const sweep = (root) => {
    try {
      tidy(root);
    } catch {}
  };
  const both = (node) => {
    sweep(win.document);
    if (node && node !== win.document && typeof node.querySelectorAll === "function") sweep(node);
    const root = node && typeof node.getRootNode === "function" ? node.getRootNode() : null;
    if (root && root !== win.document && typeof root.querySelectorAll === "function") sweep(root);
  };
  const after = (proto, name) => {
    const original = proto && proto[name];
    if (typeof original !== "function") return;
    proto[name] = function (...args) {
      const result = original.apply(this, args);
      both(this);
      return result;
    };
  };
  for (const name of ["appendChild", "insertBefore", "replaceChild"]) after(win.Node && win.Node.prototype, name);
  for (const name of ["append", "prepend", "before", "after", "replaceWith", "replaceChildren", "insertAdjacentElement",
    "insertAdjacentHTML", "setHTMLUnsafe"]) after(win.Element && win.Element.prototype, name);
  for (const name of ["append", "prepend", "replaceChildren", "write", "writeln", "close"]) after(win.Document && win.Document.prototype, name);
  for (const name of ["append", "prepend", "replaceChildren"]) after(win.DocumentFragment && win.DocumentFragment.prototype, name);
  after(win.Range && win.Range.prototype, "insertNode");
  after(win.ShadowRoot && win.ShadowRoot.prototype, "setHTMLUnsafe");
  for (const [proto, property] of [[win.Element && win.Element.prototype, "innerHTML"],
    [win.Element && win.Element.prototype, "outerHTML"], [win.ShadowRoot && win.ShadowRoot.prototype, "innerHTML"]]) {
    const descriptor = proto && Object.getOwnPropertyDescriptor(proto, property);
    if (!descriptor || !descriptor.set) continue;
    Object.defineProperty(proto, property, { ...descriptor, set(value) {
      descriptor.set.call(this, value);
      both(this);
    } });
  }
  // srcdoc set on a frame, through any API
  const frame = win.HTMLIFrameElement && win.HTMLIFrameElement.prototype;
  const srcdoc = frame && Object.getOwnPropertyDescriptor(frame, "srcdoc");
  if (srcdoc && srcdoc.set) {
    Object.defineProperty(frame, "srcdoc", { ...srcdoc, set(value) { srcdoc.set.call(this, patched(value)); } });
  }
  win.Element.prototype.setAttribute = function (name, value) {
    const attribute = String(name).toLowerCase();
    if (this.localName === "iframe" && attribute === "srcdoc") value = patched(value);
    if ((this.localName === "iframe" || this.localName === "frame") && attribute === "src" && framed(value)) value = "about:blank";
    if (this.localName === "link" && attribute === "rel") value = String(value).replace(/\bprerender\b/gi, "");
    return setAttribute.call(this, name, value);
  };
  for (const [proto, property, fix] of [
    [frame, "src", (value) => (framed(value) ? "about:blank" : value)],
    [win.HTMLFrameElement && win.HTMLFrameElement.prototype, "src", (value) => (framed(value) ? "about:blank" : value)],
    [win.HTMLLinkElement && win.HTMLLinkElement.prototype, "rel", (value) => String(value).replace(/\bprerender\b/gi, "")],
  ]) {
    const descriptor = proto && Object.getOwnPropertyDescriptor(proto, property);
    if (!descriptor || !descriptor.set) continue;
    Object.defineProperty(proto, property, { ...descriptor, set(value) { descriptor.set.call(this, fix(value)); } });
  }
  const setAttributeNS = win.Element.prototype.setAttributeNS;
  win.Element.prototype.setAttributeNS = function (ns, name, value) {
    if (this.localName === "iframe" && String(name).toLowerCase() === "srcdoc") value = patched(value);
    return setAttributeNS.call(this, ns, name, value);
  };
  for (const property of ["value", "nodeValue", "textContent"]) {
    const proto = win.Attr && win.Attr.prototype;
    const descriptor = proto && (Object.getOwnPropertyDescriptor(proto, property)
      || Object.getOwnPropertyDescriptor(win.Node.prototype, property));
    if (!descriptor || !descriptor.set) continue;
    Object.defineProperty(proto, property, { ...descriptor, set(value) {
      const owner = this.ownerElement;
      descriptor.set.call(this, owner && owner.localName === "iframe" && this.name.toLowerCase() === "srcdoc" ? patched(value) : value);
    } });
  }
  for (const name of ["setAttributeNode", "setAttributeNodeNS"]) after(win.Element && win.Element.prototype, name);
  after(win.NamedNodeMap && win.NamedNodeMap.prototype, "setNamedItem");
  after(win.NamedNodeMap && win.NamedNodeMap.prototype, "setNamedItemNS");
  // Frames that the parser creates from the page's own HTML, handled before any later script of the page runs.
  new win.MutationObserver(() => sweep(win.document)).observe(win.document, { childList: true, subtree: true,
    attributes: true, attributeFilter: ["srcdoc", "src", "rel"] });
};
