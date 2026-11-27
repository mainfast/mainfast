// The npm tarball must carry the full licence, but cli/LICENSE in git is a one-line pointer to the
// root LICENSE. npm runs this around `npm pack` and `npm publish`:
//   prepack:  node scripts/pack-license.mjs full     put the root LICENSE in cli/LICENSE
//   postpack: node scripts/pack-license.mjs restore  put the pointer back
// The pointer is kept in .LICENSE.pointer meanwhile (git-ignored). If a pack is interrupted,
// `npm run brand:check` at the root flags cli/LICENSE and `restore` repairs it.
import { copyFileSync, existsSync, readFileSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..");
const LICENSE = join(CLI, "LICENSE");
const ROOT_LICENSE = join(CLI, "..", "LICENSE");
const SAVED = join(CLI, ".LICENSE.pointer");

const mode = process.argv[2];
if (mode === "full") {
  const full = readFileSync(ROOT_LICENSE, "utf8");
  if (!full.startsWith("# Functional Source License")) throw new Error(`${ROOT_LICENSE} is not the FSL text`);
  if (readFileSync(LICENSE, "utf8") !== full) {
    if (!existsSync(SAVED)) copyFileSync(LICENSE, SAVED);
    copyFileSync(ROOT_LICENSE, LICENSE);
  }
} else if (mode === "restore") {
  if (existsSync(SAVED)) renameSync(SAVED, LICENSE);
} else {
  console.error("usage: pack-license.mjs full|restore");
  process.exit(2);
}
