// @ts-check
/**
 * Web access for code in the sandboxes: the code frame's fetch() and an app's loads and requests. Code there cannot
 * reach the network directly (each frame's CSP forbids it), so every request is intercepted in the frame and passed
 * to this page. This page forwards it to the server's web relay when the session's permissions allow its agent to
 * reach the site (rules.js), and refuses it otherwise. The relay connects to public addresses only. Credentials the
 * request names ({{name}}) are inserted here on the way out and removed from the response (runtime/credentials.js).
 *
 * @typedef {{url: string, method?: string, headers?: Record<string, string>, body?: ArrayBuffer | null}} NetRequest
 * @typedef {{status: number, statusText: string, url: string, type: string, headers: Record<string, string>,
 *            bytes: ArrayBuffer}} NetAnswer
 * @typedef {{by: "agent" | "page", tool: "run_js" | "read_url" | "open_page" | "app", path?: string, frame?: object}} From
 *   who made a request. by "agent" is a call the agent made (for a refused site, the user is asked to allow it);
 *   "page" is a load a page made (a site's page, or an app the user runs), and the user is not asked. tool: the tool
 *   or the app panel; path: the app's file; frame: the app frame that sent the request (the listener drops a refusal
 *   from a frame that is no longer shown).
 */

import { credentials, scrub, scrubText, withCredentials } from "./credentials.js";
import { onRules, rulesOf, siteAllowed, siteOf } from "./rules.js";

/**
 * The sites a session's agent may reach when the session does not allow all sites: the session's own sites
 * (rules.js), and the sites of the user's credentials (the user named them in each credential).
 * @param {string} session
 */
export function sitesFor(session) {
  return [...new Set([...rulesOf(session).sites, ...credentialSites()])];
}

/** The sites of the user's credentials. They are allowed in every session. */
export function credentialSites() {
  return [...new Set(credentials().flatMap((c) => c.hosts.map((host) => siteOf(host.replace(/^\*\./, "").replace(/:\d+$/, "")))))];
}

/** Listeners notified of each site refused for a session (the page shows the user a prompt to allow it). */
const refusedListeners = new Set();

/**
 * Registers a listener notified of each site refused for a session. declined is true when the user ignored the site
 * (rules.js ignored).
 * @param {(session: string, host: string, from: From, declined: boolean) => void} listener
 */
export function onRefused(listener) {
  refusedListeners.add(listener);
}

/** The error for a request refused because its site is not allowed (refusal). */
export class Refused extends Error {
  /** @param {string} message @param {string} host */
  constructor(message, host) {
    super(message);
    this.name = "Refused";
    this.host = host;
  }
}

/**
 * The reason a request may not be sent, or null when it may. A request is refused when the session does not allow all
 * sites and its site is not one of the session's sites. Every path to the web calls this (relayed below, and read_url
 * and open_page in tools.js), for each redirect too. The listeners are notified of each refusal; what the page shows
 * depends on `from` and `declined`.
 * @param {string} session @param {URL} address @param {From} from
 */
export function refusal(session, address, from) {
  const rules = rulesOf(session);
  const host = address.hostname.toLowerCase();
  if (rules.allSites || siteAllowed(host, sitesFor(session))) return null;
  const declined = siteAllowed(host, rules.ignored ?? []);
  for (const listener of refusedListeners) listener(session, host, from, declined);
  if (from.by === "page") return `${host} is not an allowed site.`;
  return declined ? `The user declined access to ${host} for this session. Do not retry it; they can allow it in Sites if needed.`
    : `${host} is not an allowed site. The user has been asked to allow it. If you need this site, tell the user and stop.`;
}

/**
 * The requests currently at the relay. A request to a site that its session may no longer reach (after all sites
 * were turned off) is aborted immediately.
 * @type {Set<{session: string, address: () => URL, stop: AbortController}>}
 */
const underway = new Set();

onRules((session, now) => {
  if (now.allSites) return;
  for (const one of underway) {
    if (one.session === session && !siteAllowed(one.address().hostname, sitesFor(session))) one.stop.abort();
  }
});

// The relay handles a limited number of requests at once (server/relays/web.mjs MAX_AT_ONCE, shared by all users).
// This page sends at most AT_ONCE, the rest wait in a queue here, and a request the relay rejects as busy is sent
// again shortly after.
const AT_ONCE = 6;
let open = 0;
/** @type {(() => void)[]} */
const turns = [];
/** Waits for a free slot among the requests at the relay. @returns {Promise<void>} */
const turn = () => (open < AT_ONCE ? (open++, Promise.resolve())
  : new Promise((resolve) => turns.push(() => { open++; resolve(); })));
const done = () => {
  open--;
  turns.shift()?.();
};

/**
 * A request's headers, completed with the headers the user's browser would send where the request sets none: its
 * User-Agent, its languages, and for a page (read_url, open_page) a browser's Accept. The relay makes the request on
 * behalf of this browser, so the site receives this browser's User-Agent (server/relays/web.mjs sends only its own
 * name when no User-Agent is given).
 * @param {Record<string, string> | undefined} headers @param {boolean} [page]
 */
export function browserHeaders(headers, page = false) {
  const own = { ...(headers ?? {}) };
  const has = (/** @type {string} */ name) => Object.keys(own).some((key) => key.toLowerCase() === name);
  if (!has("user-agent") && globalThis.navigator?.userAgent) own["user-agent"] = navigator.userAgent;
  if (!has("accept-language") && globalThis.navigator?.languages?.length) {
    own["accept-language"] = navigator.languages.slice(0, 4).map((lang, i) => (i ? `${lang};q=${(1 - i / 10).toFixed(1)}` : lang)).join(",");
  }
  if (page && !has("accept")) own.accept = "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8";
  return own;
}

/** @param {ArrayBuffer} bytes */
function base64(bytes) {
  let text = "";
  const view = new Uint8Array(bytes);
  for (let i = 0; i < view.length; i += 0x8000) text += String.fromCharCode(...view.subarray(i, i + 0x8000));
  return btoa(text);
}

/**
 * Sends one request through the relay as a browser would (following redirects). Throws when the session may not
 * reach the site, the address is not public, or the relay cannot reach the site.
 * @param {NetRequest} asked @param {AbortSignal | undefined} signal @param {string} session the session whose permissions apply
 * @param {From} from who made the request (refusal)
 * @returns {Promise<NetAnswer>}
 */
export async function relayed(asked, signal, session, from) {
  // The session's permissions are checked again after every wait (for a credential, for a queue slot, before a
  // retry), so a request that waited while the user turned all sites off is sent only to one of the session's sites.
  const offNow = (/** @type {string} */ url = asked.url) => {
    let address;
    try {
      address = new URL(url);
    } catch {
      return;
    }
    const why = refusal(session, address, from);
    if (why) throw new Refused(why, address.hostname.toLowerCase());
  };
  offNow();
  try {
    const protocol = new URL(asked.url).protocol;
    if (protocol !== "http:" && protocol !== "https:") throw new Error(`${protocol} addresses cannot be fetched.`);
  } catch (error) {
    if (error instanceof TypeError) throw new Error(`${JSON.stringify(asked.url)} is not a whole web address (https://…).`);
    throw error;
  }
  const { request, used } = await withCredentials(asked);
  offNow();
  let address = new URL(request.url);
  let { method = "GET", headers, body } = request;
  headers = browserHeaders(headers);
  // When all sites are allowed, the relay follows redirects. Otherwise this page follows them here and checks that each
  // step goes to one of the session's sites (the relay does not check that). follow is set at each send, because the
  // user may change the setting while the request waits in the queue.
  let follow = false;
  const sending = () => {
    follow = rulesOf(session).allSites;
    return JSON.stringify({ url: address.href, method, headers, follow, secret: used.length > 0, ...(body?.byteLength ? { body: base64(body) } : {}) });
  };
  await turn();
  const stop = new AbortController();
  const entry = { session, address: () => address, stop };
  underway.add(entry);
  const both = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
  /** @type {Response} */
  let response;
  let bytes;
  try {
    for (let hops = 0; ; hops++) {
      offNow(address.href);
      for (let attempt = 0; ; attempt++) {
        response = await fetch(new URL("../../api/fetch", import.meta.url), {
          method: "POST", headers: { "content-type": "application/json" }, signal: both, body: sending() });
        if (response.status !== 429 || attempt >= 4) break;
        await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)));
        offNow(address.href);
      }
      const location = response.headers.get("x-redirect-location");
      // a redirect to another site is followed here, as a browser would, if that site is allowed too (a request with a
      // credential is not followed to another site at all)
      if (follow || !location || used.length || hops >= 5) break;
      const next = new URL(location, address);
      const status = Number(response.headers.get("x-upstream-status"));
      if (status === 303 || ((status === 301 || status === 302) && method === "POST")) {
        method = "GET";
        body = null;
      }
      if (next.origin !== address.origin) headers = Object.fromEntries(Object.entries(headers ?? {})
        .filter(([key]) => /^(accept|accept-language|content-language|content-type|user-agent)$/i.test(key)));
      await response.arrayBuffer().catch(() => {});
      address = next;
    }
    bytes = await response.arrayBuffer();
  } catch (error) {
    if (stop.signal.aborted) offNow(address.href);
    throw error;
  } finally {
    underway.delete(entry);
    done();
  }
  if (!response.ok) {
    let said = null;
    try {
      said = JSON.parse(new TextDecoder().decode(bytes));
    } catch { /* not JSON */ }
    throw new Error(scrubText(said?.error || `${response.status} ${response.statusText}`.trim(), used));
  }
  /** @type {Record<string, string>} */
  let kept = {};
  try {
    kept = JSON.parse(response.headers.get("x-upstream-headers") || "{}");
  } catch { /* none */ }
  offNow(response.headers.get("x-final-url") || address.href); // all sites turned off while the relay followed redirects
  const type = response.headers.get("x-upstream-type") || "";
  if (type && !kept["content-type"]) kept["content-type"] = type;
  const answer = scrub({ status: Number(response.headers.get("x-upstream-status")) || 502,
    statusText: response.headers.get("x-upstream-status-text") || "",
    url: response.headers.get("x-final-url") || address.href, type, headers: kept, bytes }, used);
  answer.headers["content-length"] = String(answer.bytes.byteLength); // the body's length after scrub
  return answer;
}
