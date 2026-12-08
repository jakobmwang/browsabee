// Fetches the browser libraries listed in vendor.json into web/vendor/ and checks each file's SHA-256. Uses only Node's
// standard library. A file is written to its path only after its digest matches, and every path must be inside
// web/vendor/.
//
//   node scripts/fetch-vendor.mjs           fetch missing or changed files; stop at the first mismatch
//   node scripts/fetch-vendor.mjs --check   only check the existing files

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const DEST = resolve(ROOT, "web", "vendor");
const check = process.argv.includes("--check");
const manifest = JSON.parse(readFileSync(resolve(ROOT, "vendor.json"), "utf8"));

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

let fetched = 0;
let ok = 0;
for (const library of manifest.libraries) {
  for (const file of library.files) {
    const target = resolve(DEST, file.path);
    if (!target.startsWith(DEST + sep)) throw new Error(`${file.path} is not inside web/vendor/.`);
    if (existsSync(target) && digest(readFileSync(target)) === file.sha256) {
      ok++;
      continue;
    }
    if (check) {
      console.error(`missing or changed: ${file.path}`);
      process.exitCode = 1;
      continue;
    }
    if (!file.url.startsWith("https://")) throw new Error(`${file.url} is not an https address.`);
    const response = await fetch(file.url, { redirect: "follow" });
    if (!response.ok) throw new Error(`${file.url} answered ${response.status}.`);
    const bytes = Buffer.from(await response.arrayBuffer());
    const got = digest(bytes);
    if (got !== file.sha256) throw new Error(`${file.path}: the digest is ${got}, vendor.json says ${file.sha256}.`);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(`${target}.part`, bytes);
    renameSync(`${target}.part`, target);
    fetched++;
    console.log(`fetched ${file.path} (${library.name} ${library.version})`);
  }
}
console.log(check ? `${ok} files as vendor.json says${process.exitCode ? "; some are missing or changed" : ""}.`
  : `${fetched} fetched, ${ok} already there.`);
