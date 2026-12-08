// The folder of the installation's own files (models.json, site.json, search.json): CONFIG_DIR from the environment,
// else config/ in the repository.

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** @returns {string} */
export function configDir() {
  return process.env.CONFIG_DIR ? resolve(process.env.CONFIG_DIR) : fileURLToPath(new URL("../config", import.meta.url));
}

/** A file in the config folder. @param {string} name @returns {string} */
export function configPath(name) {
  return resolve(configDir(), name);
}
