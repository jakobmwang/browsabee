// @ts-check
/** Formats a date and time in the browser's language and time zone. */
const DATE_TIME = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" });
const DATE = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });
const TIME = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });

/** Every text the interface shows, in one place so that the interface can be translated. */
export const text = Object.freeze({
  // the page's name (from site.json, else the default in server/serve.mjs, which sets it on <html>)
  appName: document.documentElement.dataset.name ?? "",

  // The rail
  sessions: "Sessions",
  newSession: "New session",
  noSessions: "No sessions yet",
  searchSessions: "Search sessions",
  searching: "Searching…",
  /** @param {number} pct */
  searchDownloading: (pct) => `Downloading search model (${pct}%)…`,
  searchStarting: "Starting search model…",
  retry: "Retry",
  /** @param {import("../search/sessions.js").Progress | null} progress */
  searchIndexing: (progress) => {
    if (!progress) return "Indexing files…";
    const { file, done, total, queued } = progress;
    return (total > 1 ? `Indexing ${file} (${done} / ${total})…` : `Indexing ${file}…`)
      + (queued > 0 ? ` · ${queued} more ${queued === 1 ? "file" : "files"}` : "");
  },
  noHits: "Nothing found",
  inMessage: "Message",
  clearSearch: "Clear search",
  /** @param {number} n */
  searchHitsCount: (n) => (n === 1 ? "1 match" : `${n} matches`),
  periodToday: "Today",
  periodYesterday: "Yesterday",
  periodWeek: "Previous 7 days",
  periodOlder: "Older",
  untitled: "New session",
  /** @param {string} when */
  sessionStarted: (when) => `Started: ${when}`,
  /** @param {string} when */
  sessionUpdated: (when) => `Updated: ${when}`,
  sessionActions: "Session actions",
  rename: "Rename",
  renameLabel: "New name for the session",
  export: "Export",
  exportSession: "Full session (JSON)",
  exportContext: "Context only (text)",
  delete: "Delete",
  cancel: "Cancel",

  // The session
  emptyTitle: "Ready?",
  jumpToLatest: "Jump to latest",
  copyAnswer: "Copy answer",
  /** @param {number} seconds */
  thoughtFor: (seconds) => `Thought for ${seconds} s`,
  thought: "Thought",
  messagePlaceholder: "Ask a question or give a task…",
  messageLabel: "Message",
  send: "Send",
  stop: "Stop",
  stopping: "Stopping…",
  you: "You",
  assistant: "Agent",
  thinkingNow: "Thinking…",
  /** The name shown for each tool on its card. @type {Record<string, string>} */
  toolNames: { run_js: "JavaScript", read_file: "read_file", write_file: "write_file", edit_file: "edit_file", run_app: "run_app",
    view_image: "view_image", fetch_url: "fetch_url", read_url: "read_url", show_file: "show_file", open_page: "open_page", sessions: "sessions" },
  /** @param {string} name */
  toolWriting: (name) => `Writing ${name}…`,
  /** @param {string} name */
  toolQueued: (name) => `Waiting to run ${name}…`,
  /** @param {string} name */
  toolRunning: (name) => `Running ${name}…`,
  /** @param {string} name @param {number | undefined} seconds */
  toolRan: (name, seconds) => (seconds === undefined ? `Ran ${name}`
    : `Ran ${name} · ${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)} s`),
  /** @param {string} name */
  toolFailed: (name) => `${name} failed`,
  openPageFailed: (target) => (target ? `Could not open ${target}` : "Could not open the page"),
  toolStopped: "Stopped",
  /** @param {string} name */
  toolNotRun: (name) => `${name} has not run yet`,
  /**
   * Consecutive calls collapsed into one line: the count, the headline (of the running call, else the latest), and the
   * numbers of failed and stopped calls (each omitted when 0).
   * @param {number} count @param {string} latest @param {number} failed @param {number} stopped
   */
  toolGroup: (count, latest, failed, stopped) => `${count} calls · ${latest}${failed ? ` · ${failed} failed` : ""}${stopped ? ` · ${stopped} stopped` : ""}`,
  toolCode: "Code",
  toolValue: "Returned",
  toolConsole: "Console",
  toolError: "Error",
  toolNote: "Note",
  chartAlt: "Chart drawn by the code",
  stopped: "Stopped.",
  table: "Table",
  imageLink: (alt) => `Image: ${alt || "untitled"}`,
  copy: "Copy",
  copied: "Copied",
  /** @param {number} ms since 1970 */
  dateTime: (ms) => DATE_TIME.format(ms),
  /** @param {number} ms since 1970 */
  date: (ms) => DATE.format(ms),
  /** @param {number} ms since 1970 */
  time: (ms) => TIME.format(ms),
  /**
   * How long before `now` a time was (ms since 1970), in whole minutes, hours, days (under 30), months of 30 days
   * (under 12) or years of 365 days. @param {number} ms @param {number} now
   */
  relativeTime: (ms, now) => {
    const s = Math.floor((now - ms) / 1000);
    if (!(s >= 60)) return "just now"; // also for a time later than now
    const m = Math.floor(s / 60);
    if (m < 60) return m === 1 ? "1 min" : `${m} mins`;
    const h = Math.floor(m / 60);
    if (h < 24) return h === 1 ? "1 hour" : `${h} hours`;
    const d = Math.floor(h / 24);
    if (d < 30) return d === 1 ? "1 day" : `${d} days`;
    const mo = Math.floor(d / 30);
    if (mo < 12) return mo === 1 ? "1 month" : `${mo} months`;
    const y = Math.max(1, Math.floor(d / 365));
    return y === 1 ? "1 year" : `${y} years`;
  },
  writing: "The agent is writing…",
  askScripts: "Allow page scripts in this session?",
  askScriptsNote: "Interactive pages follow Web access, but can still contact external sites via browser navigation. Keep Off for sensitive data — static reports and agent calculations still work.",
  permissionsAgent: "Agent",
  permissionsPages: "Interactive pages",
  webAccessNote: "Choose when the agent must ask before contacting a website.",
  othersNote: "Let the agent read messages and files from your other sessions.",
  scriptsNote: "Run interactive HTML and web pages. Page loads follow Web access, but browser navigation can still contact external sites — keep Off for sensitive data.",
  scriptsAllowed: "Page scripts is set to On.",

  // Files a call read or wrote
  toolFiles: "Files",
  /** @param {string} name */
  wroteFile: (name) => `Wrote ${name}`,
  /** @param {string} name */
  readFile: (name) => `Read ${name}`,
  /** @param {number} count */
  moreFiles: (count) => `and ${count} more`,
  // Web pages (fetch_url)
  fetchWriting: "Writing a web address…",
  fetchQueued: "Waiting to fetch…",
  /** @param {string} host */
  fetching: (host) => (host ? `Fetching from ${host}…` : "Fetching…"),
  /** @param {string} host @param {number | undefined} status */
  fetched: (host, status) => `${host ? `Fetched from ${host}` : "Fetched"}${status && status >= 400 ? ` (${status})` : ""}`,
  /** @param {string} host */
  fetchRedirected: (host) => (host ? `${host} redirected` : "Redirected"),
  /** @param {string} host */
  /** @param {string} host @param {number} [status] */
  fetchFailed: (host, status) => `${host ? `Could not fetch from ${host}` : "Could not fetch the URL"}${status ? ` (${status})` : ""}`,
  fetchNotRun: "Not fetched yet",
  fetchAddress: "Address",
  fetchFrom: "Fetched from",
  fetchGot: "Returned text",
  fetchNothing: "(no text)",
  fetchSentOn: "Redirected to",
  fetchStyles: "Loaded stylesheets",
  fetchStylesMissed: "Stylesheets unavailable",

  // The document panel
  docReading: "Reading document…",
  docVisualUnavailable: "Visual cannot be shown here.",
  /** @param {number} n */
  docPage: (n) => `Page ${n}`,
  /** @param {number} n */
  docSlide: (n) => `Slide ${n}`,
  /** @param {string} path @param {string} msg */
  docError: (path, msg) => `${path} could not be shown: ${msg}`,
  docSheets: "Sheets",
  docSlideNav: "Slide navigation",
  docSlidePrevious: "Previous slide",
  docSlideNext: "Next slide",
  docSlidePick: "Slide",
  /** @param {number} at @param {number} all */
  docSlideAt: (at, all) => `${at} / ${all}`,
  /** @param {number} n @param {string} title @param {boolean} hidden */
  docSlideOption: (n, title, hidden) => (title ? `${n}. ${title}` : hidden ? `Slide ${n} (hidden)` : `Slide ${n}`),
  docNoSlides: "This presentation has no slides.",
  docUnreadableSlides: "Could not read this presentation.",
  docUnreadableSheets: "Could not read this spreadsheet.",
  docUnreadable: "Could not read this document.",
  /** @param {string} path */
  citeMissing: (path) => `${path} is not in this session.`,

  // Files
  attachFiles: "Attach files",
  /** @param {string | null} name */
  attachedFiles: "Attached files",
  /** @param {string} name */
  removeFile: (name) => `Remove ${name}`,
  uploading: "Uploading…",
  uploadFailed: "Could not upload.",
  sendWaits: "Send (waiting for files)",
  // File history
  /** @param {number} bytes */
  size: (bytes) => (bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KiB`
    : `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, "")} MiB`),
  notSaved: "Not saved",
  /** @param {string} code */
  failed: (code) => ({
    bad_response: "Unreadable reply from the model.",
    internal: "Server error.",
    not_found: "This session no longer exists.",
    unknown_files: "An attached file no longer exists. Remove it and send again.",
    max_tokens: "Output limit reached.",
    refusal: "Stopped by the model's API.",
  })[code] || "Something went wrong.",
});
