// @ts-check
/**
 * Groups the session list by when each session was last updated: Today, Yesterday, Previous 7 days, Older.
 * Dates follow the user's local calendar (local midnight), not the server's time zone.
 *
 * @typedef {import("./protocol.js").Session} Session
 * @typedef {"today" | "yesterday" | "week" | "older"} Period
 */

/**
 * @param {Session[]} sessions newest first
 * @param {Date} now
 * @returns {{period: Period, sessions: Session[]}[]} only the groups that contain sessions, newest group first
 */
export function groupByDate(sessions, now) {
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  /** @type {Record<Period, Session[]>} */
  const groups = { today: [], yesterday: [], week: [], older: [] };
  for (const session of [...sessions].sort((a, b) => b.updated_at - a.updated_at)) {
    const at = session.updated_at * 1000;
    // Midnight a number of calendar days back, so a day that is 23 or 25 hours long (DST change) still counts as one.
    const startOf = (/** @type {number} */ daysBack) =>
      new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysBack).getTime();
    const period = at >= midnight ? "today" : at >= startOf(1) ? "yesterday" : at >= startOf(7) ? "week" : "older";
    groups[period].push(session);
  }
  return /** @type {Period[]} */ (["today", "yesterday", "week", "older"])
    .filter((period) => groups[period].length)
    .map((period) => ({ period, sessions: groups[period] }));
}
