// The server is one Node process that uses only the standard library and contains no code specific to a model. It
// serves the page (web/) with a CSP for each frame, and passes each /api/ request to a relay in relays/. The relays
// forward requests and store nothing: the model relay forwards to the API the user connected in their browser, the web
// relay to the internet, and a relay for a new tool is added as a file in relays/ that exports {paths, maxBody, handle}.
// Everything the user creates and configures, including their model and its API key, is stored in their own browser.
//
//   node server/serve.mjs            HOST (default 127.0.0.1), PORT (default 8080) and CONFIG_DIR (default config/)
//                                    from the environment

import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync, createReadStream } from "node:fs";
import http from "node:http";
import { extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { configPath } from "./config.mjs";
import { publicPresets } from "./presets.mjs";

const WEB = resolve(fileURLToPath(new URL("../web/", import.meta.url)));
const HOST = process.env.HOST || "127.0.0.1";
const PORT = Number(process.env.PORT || 8080);

// The relays, by the paths they handle.
const RELAYS = new Map();
const here = fileURLToPath(new URL("./relays/", import.meta.url));
for (const name of readdirSync(here).filter((n) => n.endsWith(".mjs")).sort()) {
  const relay = (await import(new URL(`./relays/${name}`, import.meta.url).href)).default;
  for (const path of relay.paths) RELAYS.set(path, relay);
}

const TYPES = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json", ".wasm": "application/wasm",
  ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".txt": "text/plain; charset=utf-8",
};

// The SHA-256 hashes of each frame's inline scripts, which its CSP allows by hash. They are recomputed when the frame's
// file changes, so a changed frame needs no restart.
const hashCache = new Map();
function hashesOf(name) {
  const full = join(WEB, "frames", name);
  let mtime;
  try {
    mtime = statSync(full).mtimeMs;
  } catch {
    return "";
  }
  const cached = hashCache.get(name);
  if (cached && cached.mtime === mtime) return cached.hashes;
  const html = readFileSync(full, "utf8");
  const hashes = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)]
    .map((m) => `'sha256-${createHash("sha256").update(m[1]).digest("base64")}'`).join(" ");
  hashCache.set(name, { mtime, hashes });
  return hashes;
}

// The report stylesheet's hash. A page in a session without apps (web/js/core/report.js) is shown through srcdoc, which
// inherits the page's CSP, so the page allows that one stylesheet inline (hashed with LF line endings, as the HTML
// parser produces it).
let reportStyle = { mtime: -1, hash: "" };
function reportHash() {
  const full = join(WEB, "css", "report.css");
  try {
    const mtime = statSync(full).mtimeMs;
    if (mtime !== reportStyle.mtime) {
      const css = readFileSync(full, "utf8").replace(/\r\n?/g, "\n");
      reportStyle = { mtime, hash: `'sha256-${createHash("sha256").update(css).digest("base64")}'` };
    }
  } catch {
    return "";
  }
  return reportStyle.hash;
}

/** The page's CSP. The page may embed only its own frames (/frames/), so an app can never navigate its frame to the
 *  page itself or anywhere else. */
function pageCsp(host, logo = "") {
  const frames = ["http", "https"].map((scheme) => `${scheme}://${host}/frames/`).join(" ");
  return ["default-src 'none'", "script-src 'self'", `style-src 'self' ${reportHash()}`, `img-src 'self' data: blob:${logo ? ` ${logo}` : ""}`,
    "font-src 'self'", "connect-src 'self'", `frame-src ${frames}`, "object-src 'none'", "base-uri 'none'",
    "form-action 'none'", "frame-ancestors 'none'"].join("; ");
}
const FRAME_COMMON = ["default-src 'none'", "img-src 'none'", "style-src 'none'", "font-src 'none'", "media-src 'none'",
  "object-src 'none'", "form-action 'none'", "base-uri 'none'", "frame-ancestors 'self'", "worker-src blob:"];

/**
 * A frame's CSP. The tool frames have an opaque origin, so 'self' matches nothing there, and the files they may load
 * are listed by absolute URL (with both schemes, so a TLS proxy in front makes no difference).
 * - code: runs the model's JavaScript; it cannot load or send anything directly (its requests go to the page via
 *   postMessage).
 * - doc: digpdf, which starts its engine with new Function; loads only digpdf's files.
 * - duckdb: loads only DuckDB's files.
 * - embed: the embedding model for search (wllama); loads only wllama's files, and receives the model file from the
 *   page.
 * - app: runs the HTML the agent created, including its scripts; it cannot load or send anything directly (its web
 *   requests go to the page via postMessage, and the page passes them to the web relay), and the page's frame-src
 *   prevents it from navigating anywhere outside /frames/.
 */
function frameCsp(name, host) {
  const bases = ["http", "https"].map((scheme) => `${scheme}://${host}`);
  const at = (path) => bases.map((base) => base + path).join(" ");
  const inline = hashesOf(name);
  // eval in the code frame's worker (d3.csv builds its row objects with new Function) and WebAssembly. The worker
  // already runs any code the model writes, so these give it no further access.
  if (name === "code.html") return [...FRAME_COMMON, `script-src ${inline} blob: 'unsafe-eval' 'wasm-unsafe-eval'`, "connect-src blob: data:"].join("; ");
  if (name === "doc.html") {
    return [...FRAME_COMMON, `script-src ${at("/vendor/digpdf/digpdf.mjs")} ${inline} blob: 'unsafe-eval'`,
      `connect-src ${at("/vendor/digpdf/digpdf.wasm")} ${at("/vendor/digpdf/pdfium.wasm")} ${at("/vendor/digpdf/pdfium.js")}`].join("; ");
  }
  if (name === "duckdb.html") {
    return [...FRAME_COMMON, `script-src ${at("/frames/duckdb-boot.js")} ${at("/frames/arrow.js")} ${at("/vendor/duckdb/")} `
      + `${at("/vendor/arrow/")} ${inline} 'wasm-unsafe-eval'`, `connect-src ${at("/vendor/duckdb/")} ${at("/vendor/duckdb-ext/")}`].join("; ");
  }
  if (name === "embed.html") {
    return [...FRAME_COMMON, `script-src ${at("/frames/embed-boot.js")} ${at("/vendor/wllama/index.js")} ${inline} blob: 'wasm-unsafe-eval'`,
      `connect-src ${at("/vendor/wllama/wllama.wasm")} ${at("/vendor/wllama-compat/wllama.wasm")} blob:`].join("; ");
  }
  if (name === "app.html") {
    return ["default-src 'none'", "script-src 'unsafe-inline' 'unsafe-eval' blob:", "style-src 'unsafe-inline' blob:",
      "img-src data: blob:", "font-src data: blob:", "media-src data: blob:", "connect-src blob: data:", "frame-src 'none'",
      // base-uri: a saved web page that is shown sets its site as its base URL (core/fetched.js withBase); resources it
      // loads by relative URL still arrive only as blob: and data: URLs, through the relay
      "worker-src blob:", "object-src 'none'", "base-uri http: https:", "form-action 'none'", "frame-ancestors 'self'"].join("; ");
  }
  return [...FRAME_COMMON, "script-src 'none'", "connect-src 'none'"].join("; ");
}

/** A file in web/, or null for paths with dot segments, hidden files, and anything outside web/. */
function fileOf(pathname) {
  let path;
  try {
    path = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (path === "/") path = "/index.html";
  if (path.split("/").some((part) => part.startsWith("."))) return null;
  const full = normalize(join(WEB, path));
  if (!full.startsWith(WEB + sep)) return null;
  try {
    const stat = statSync(full);
    return stat.isFile() ? { full, stat } : null;
  } catch {
    return null;
  }
}

// An app that navigates to a relative URL (location.href = "about.html") ends up at /frames/about.html, which is not a
// file here. This response's script posts the URL to the parent page, so the parent can show that file of the session.
const ARRIVED = 'parent.postMessage({ frameApp: 1, type: "arrived", url: location.href }, "*");';
const ARRIVED_CSP = ["default-src 'none'", `script-src 'sha256-${createHash("sha256").update(ARRIVED).digest("base64")}'`,
  "base-uri 'none'", "form-action 'none'", "frame-ancestors 'self'"].join("; ");

// The page's name and logo, from the optional site.json in the config folder, read on each request:
//   {"name": "...", "logo": "https://... or a path", "show_name": 1, "show_logo": 1}
// The name goes into <title>; name and logo are set on <html> (data-* attributes) for the corner above New
// (web/js/ui/rail.js).
const DEFAULT_NAME = "agent-limited";
function site() {
  let given = {};
  try {
    given = JSON.parse(readFileSync(configPath("site.json"), "utf8")) ?? {};
  } catch { /* no file: the defaults apply */ }
  const name = typeof given.name === "string" && given.name.trim() ? given.name.trim().slice(0, 80) : DEFAULT_NAME;
  let logo = "";
  if (typeof given.logo === "string" && given.logo.trim()) {
    try {
      if (/^https?:$/.test(new URL(given.logo.trim(), "http://localhost/").protocol)) logo = given.logo.trim();
    } catch { /* not a URL */ }
  }
  const on = (/** @type {unknown} */ value) => (value === 0 || value === "0" || value === false ? "0" : "1");
  return { name, logo, showName: on(given.show_name), showLogo: on(given.show_logo) };
}
/**
 * The logo's URL as a source for the page's CSP, when the logo is on another site. It allows that URL only (a CSP
 * source does not include a query). A URL without a scheme ("//host/logo.png") stays without one, so it uses the
 * page's own scheme.
 * @param {string} logo
 */
function logoSource(logo) {
  if (!/^(https?:)?\/\//i.test(logo)) return "";
  try {
    const url = new URL(logo, "http://localhost/");
    const path = url.pathname.replace(/;/g, "%3B").replace(/,/g, "%2C"); // separators in CSP syntax
    return `${logo.startsWith("//") ? "" : `${url.protocol}//`}${url.host}${path}`;
  } catch {
    return "";
  }
}
const escapeHtml = (text) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function serveFile(request, response, url) {
  // An app runs at /frames/app/<its path in the session>, served as the app frame, so its relative URLs resolve within
  // its folder.
  const asApp = url.pathname.startsWith("/frames/app/");
  const file = fileOf(asApp ? "/frames/app.html" : url.pathname);
  if (!file && url.pathname.startsWith("/frames/")) {
    response.writeHead(404, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store",
      "content-security-policy": ARRIVED_CSP });
    return response.end(`<!doctype html><meta charset="utf-8"><title>Not found</title><script>${ARRIVED}</script>`);
  }
  if (!file) return plain(response, 404, "Not found.");
  const etag = `"${file.stat.size.toString(36)}-${Math.floor(file.stat.mtimeMs).toString(36)}"`;
  const headers = {
    "content-type": TYPES[extname(file.full)] || "application/octet-stream",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "x-dns-prefetch-control": "off", // no DNS prefetch for host names that a frame only mentions
    "cache-control": url.pathname.startsWith("/vendor/") ? "public, max-age=86400" : "no-cache",
    etag,
  };
  // The tool frames have an opaque origin, so the files they load (modules, WebAssembly) need CORS headers.
  if (/^\/(vendor|frames)\//.test(url.pathname) && !url.pathname.endsWith(".html")) headers["access-control-allow-origin"] = "*";
  const name = asApp ? "app.html" : url.pathname.startsWith("/frames/") && url.pathname.endsWith(".html") ? url.pathname.slice(8) : null;
  if (name) headers["content-security-policy"] = frameCsp(name, request.headers.host || `${HOST}:${PORT}`);
  const index = file.full === join(WEB, "index.html");
  const given = index ? site() : null;
  if (!name && file.full.endsWith(".html")) {
    headers["content-security-policy"] = pageCsp(request.headers.host || `${HOST}:${PORT}`, given ? logoSource(given.logo) : "");
  }
  if (given) headers.etag = `"${etag.slice(1, -1)}-${createHash("sha256").update(JSON.stringify(given)).digest("hex").slice(0, 8)}"`;
  if (request.headers["if-none-match"] === headers.etag) {
    response.writeHead(304, headers);
    return response.end();
  }
  if (given) { // the page itself: its name in <title>, name and logo on <html> for the corner
    const page = Buffer.from(readFileSync(file.full, "utf8")
      .replace("<title></title>", () => `<title>${escapeHtml(given.name)}</title>`) // a function, so "$" in a name stays "$"
      .replace('<html lang="en">', () => `<html lang="en" data-name="${escapeHtml(given.name)}" data-logo="${escapeHtml(given.logo)}" `
        + `data-show-name="${given.showName}" data-show-logo="${given.showLogo}">`));
    headers["content-length"] = page.length;
    response.writeHead(200, headers);
    return response.end(request.method === "HEAD" ? undefined : page);
  }
  headers["content-length"] = file.stat.size;
  response.writeHead(200, headers);
  if (request.method === "HEAD") return response.end();
  createReadStream(file.full).pipe(response);
}

function plain(response, status, text) {
  response.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
  response.end(text);
}

function json(response, status, value) {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(value));
}

/** The request's body, up to max bytes, or null if it is larger or the client disconnected. */
function readBody(request, max) {
  return new Promise((done) => {
    const chunks = [];
    let size = 0;
    // A body that is too large is still read to the end (and discarded), so the response can report the error; closing
    // the connection midway would leave the page with only a lost connection.
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > max) chunks.length = 0;
      else chunks.push(chunk);
    });
    request.on("end", () => done(size > max ? null : Buffer.concat(chunks)));
    request.on("error", () => done(null));
    request.on("close", () => {
      if (!request.complete) done(null); // the client disconnected before the body ended
    });
  });
}

/** A POST must come from this page (a JSON request from another site would need CORS, which the server never grants). */
function fromThisPage(request) {
  const origin = request.headers.origin;
  try {
    if (!origin || new URL(origin).host !== request.headers.host) return false;
  } catch {
    return false;
  }
  return String(request.headers["content-type"] || "").startsWith("application/json");
}

const server = http.createServer(async (request, response) => {
  try {
    const url = new URL(request.url || "/", "http://local");
    if (url.pathname === "/api/presets" && request.method === "GET") return json(response, 200, publicPresets());
    if (url.pathname.startsWith("/api/")) {
      const relay = RELAYS.get(url.pathname);
      if (!relay) return plain(response, 404, "Not found.");
      if (request.method !== "POST") return plain(response, 405, "Method not allowed.");
      if (!fromThisPage(request)) return plain(response, 403, "Only this site's page may call this.");
      const body = await readBody(request, relay.maxBody);
      if (!body) return json(response, 413, { error: { message: "The request is too large." } });
      return await relay.handle(request, response, body);
    }
    if (request.method !== "GET" && request.method !== "HEAD") return plain(response, 405, "Method not allowed.");
    serveFile(request, response, url);
  } catch (error) {
    console.error(error);
    if (!response.headersSent) plain(response, 500, "Something went wrong.");
    else response.destroy();
  }
});
server.requestTimeout = 0; // a model call may stream for many minutes
server.listen(PORT, HOST, () => console.log(`listening on http://${HOST}:${PORT}`));
