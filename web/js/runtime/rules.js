// @ts-check
/**
 * The permissions of a session's agent. The user chooses them for each session; they are stored on the session
 * (runtime/store.js) and held here for the sessions the page has open, where web access (net.js), the tools and the
 * frame (tools.js) read them.
 *
 *   allSites  web access through the relay to every public site; when false, only to the session's sites, and the user
 *             is asked about a request to another site (net.js refusal)
 *   scripts   HTML files and web pages run as apps with their scripts; when false, they are shown as pages
 *             (core/report.js)
 *   sites     the session's sites: those the user wrote in the session's messages (added when the messages are sent),
 *             and those the user added manually; "example.org" also covers www.example.org and every host under it
 *   others    the agent may read the user's other sessions in this browser (the sessions tool); off until the user
 *             allows it (when the agent asks, or in the Permissions menu)
 *   ignored   sites the user declined with Ignore; requests from the agent to them are refused without asking the user
 *             again. No effect while allSites is on. No host is covered by both sites and ignored; allowSite,
 *             ignoreSite and askAgain maintain this whatever the previous rules were.
 *
 * @typedef {{allSites: boolean, scripts: boolean, sites: string[], others: boolean, ignored: string[]}} Rules
 */

/** @type {Rules} */
export const DEFAULT_RULES = Object.freeze({ allSites: false, scripts: false, sites: [], others: false, ignored: [] });

/** @type {Map<string, Rules>} */
const rules = new Map();
/** @type {Set<(session: string, now: Rules, before: Rules) => void>} */
const listeners = new Set();

/** A session's rules (the defaults if the page has not set them). @param {string | null | undefined} session @returns {Rules} */
export function rulesOf(session) {
  return (session && rules.get(session)) || DEFAULT_RULES;
}

/** Sets some or all of a session's rules. @param {string} session @param {Partial<Rules>} change */
export function setRules(session, change) {
  const before = rulesOf(session);
  const now = { ...before, ...change };
  rules.set(session, now);
  for (const listener of listeners) listener(session, now, before);
}

/**
 * Registers a listener called when a session's rules change (net.js aborts requests to sites no longer allowed).
 * @param {(session: string, now: Rules, before: Rules) => void} listener
 */
export function onRules(listener) {
  listeners.add(listener);
}

// Top-level domains for which a bare name in a message is taken as a site ("example.dk", "example.com"). Two-letter
// country domains count too, except those that are much more often file extensions ("data.js", "notes.md").
const GENERIC = new Set(["com", "org", "net", "edu", "gov", "int", "mil", "info", "biz", "io", "ai", "app", "dev",
  "eu", "co", "me", "tv", "cc", "xyz", "online", "site", "tech", "cloud", "news", "blog", "page", "wiki", "museum",
  "aero", "coop", "jobs", "mobi", "name", "pro", "travel", "store", "shop", "agency", "digital", "media", "studio",
  "dk", "se", "no", "fi", "is", "de", "nl", "be", "fr", "uk", "ie", "es", "it", "pt", "at", "ch", "pl", "us", "ca"]);
/** Sites that the tools themselves name, whose top-level domain would otherwise be read as a file extension. */
const KNOWN = new Set(["esm.sh"]);
const FILE_ENDINGS = new Set(["js", "ts", "md", "py", "rb", "sh", "gz", "cs", "go", "rs", "so", "ps", "db", "mp", "gl", "hs", "ml"]);

/** The site for a host name: lower case, without a leading www. @param {string} host */
export function siteOf(host) {
  return String(host).trim().toLowerCase().replace(/\.$/, "").replace(/^www\./, "");
}

/**
 * The sites a user's message names: the hosts of its URLs, and bare names such as example.dk (not an e-mail address,
 * not a file name such as data.csv).
 * @param {string} text @returns {string[]}
 */
export function sitesIn(text) {
  const found = new Set();
  for (const match of String(text).matchAll(/\bhttps?:\/\/([^/\s?#:@]+)/gi)) found.add(siteOf(match[1]));
  for (const match of String(text).matchAll(/(?<![@\w.\-/])((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,24}))(?![\w-]|\.[a-z0-9])/gi)) {
    const ending = match[2].toLowerCase();
    if (GENERIC.has(ending) || (ending.length === 2 && !FILE_ENDINGS.has(ending)) || KNOWN.has(siteOf(match[1]))) {
      found.add(siteOf(match[1]));
    }
  }
  return [...found].filter(isSite);
}

/**
 * Whether a name is a site: at least two dot-separated labels of letters, digits and inner hyphens (at most 63
 * characters each), the last a top-level domain (letters, or xn-- for a name in another script). Not ".co.uk", not
 * "com", not an IP address. @param {string} name
 */
export function isSite(name) {
  const labels = String(name).split(".");
  return name.length <= 253 && labels.length >= 2 && labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
    && /^(?:[a-z]{2,24}|xn--[a-z0-9-]{1,59})$/.test(labels[labels.length - 1]);
}

/** Whether a host belongs to one of the sites (the site itself or a subdomain). @param {string} host @param {string[]} sites */
export function siteAllowed(host, sites) {
  const name = String(host).toLowerCase().replace(/\.$/, "");
  return sites.some((site) => name === site || name.endsWith(`.${site}`));
}

/** Whether one site covers the other (equal, or one a subdomain of the other). @param {string} a @param {string} b */
function related(a, b) {
  return siteAllowed(a, [b]) || siteAllowed(b, [a]);
}

/**
 * The rules with a site allowed. The site is added to sites, and every ignored site that it covers or that covers it
 * is removed from ignored (after allowing sub.example.org while example.org is ignored, the user is asked again for
 * the rest of example.org).
 * @param {Rules} rules @param {string} host a host or a site @returns {Rules}
 */
export function allowSite(rules, host) {
  const site = siteOf(host);
  return { ...rules, sites: [...new Set([...rules.sites, site])], ignored: (rules.ignored ?? []).filter((one) => !related(one, site)) };
}

/**
 * The rules with a site ignored. The site and its subdomains are removed from sites (the later choice takes
 * precedence). A site covered by a wider allowed site is not ignored, and the rules are returned unchanged
 * (example.org allowed, sub.example.org ignored).
 * @param {Rules} rules @param {string} host a host or a site @returns {Rules}
 */
export function ignoreSite(rules, host) {
  const site = siteOf(host);
  if (rules.sites.some((one) => one !== site && siteAllowed(site, [one]))) return rules;
  return { ...rules, sites: rules.sites.filter((one) => !siteAllowed(one, [site])), ignored: [...new Set([...(rules.ignored ?? []), site])] };
}

/**
 * The rules with a host no longer ignored. Every ignored site that covers it is removed, so that the user is asked
 * again on the agent's next request to it. @param {Rules} rules @param {string} host @returns {Rules}
 */
export function askAgain(rules, host) {
  const site = siteOf(host);
  return { ...rules, ignored: (rules.ignored ?? []).filter((one) => !siteAllowed(site, [one])) };
}

/**
 * Whether a site named in a message may be added to the sites automatically. It may not when an ignored site covers
 * it or is a subdomain of it (naming example.org must not allow an ignored sub.example.org).
 * @param {Rules} rules @param {string} site
 */
export function mayAdd(rules, site) {
  return !(rules.ignored ?? []).some((one) => related(one, site));
}
