// @ts-check
/**
 * Secrets: the API keys of the models the user connected, and the credentials the agent's requests use. They are
 * stored in this page's memory only, never in localStorage or anywhere else this page writes. The user types each
 * into a password field, where the browser's password manager can store it and fill it in again. After a reload, the
 * user is asked for a secret again when something needs it (the page registers the prompt with onAsk).
 *
 * @typedef {{id: string, title: string, lead: string, username: string, label: string}} Ask
 *   id: "model:<connection id>" or "credential:<name>"; username: the name the password manager stores it under
 *   (the model's API URL, or the credential's name); label: the field's label ("API key", "Value")
 */

/** @type {Map<string, string>} */
const values = new Map();
/** @type {Map<string, Promise<string>>} */
const asking = new Map();
/** @type {((ask: Ask) => Promise<string | null>) | null} */
let asker = null;

/** The secret if this page currently holds it, else "". @param {string} id */
export function secret(id) {
  return values.get(id) ?? "";
}

/** Stores a secret in this page's memory ("" deletes it). @param {string} id @param {string} value */
export function setSecret(id, value) {
  if (value) values.set(id, value);
  else values.delete(id);
}

/** Sets the prompt that asks the user for a secret (a dialog with a password field). @param {(ask: Ask) => Promise<string | null>} how */
export function onAsk(how) {
  asker = how;
}

/**
 * The secret. The user is asked for it if this page does not have it ("" if the user does not enter it). Only one
 * prompt per secret is open at a time; requests that need the secret meanwhile wait for the result of that prompt.
 * @param {Ask} ask @returns {Promise<string>}
 */
export function needSecret(ask) {
  const have = values.get(ask.id);
  if (have) return Promise.resolve(have);
  if (!asker) return Promise.resolve("");
  let pending = asking.get(ask.id);
  if (!pending) {
    pending = asker(ask).then((value) => {
      if (value) values.set(ask.id, value);
      return value ?? "";
    }, () => "").finally(() => asking.delete(ask.id));
    asking.set(ask.id, pending);
  }
  return pending;
}
