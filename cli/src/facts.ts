// What `init` and `doctor` look at in the repository to make their advice true for it. Reads only,
// and only from inside the repository (no symlinks out of it).
import { readRepoFile, repoPathKind } from "@mainfast/shared/repo-file";
import { SUITE } from "@mainfast/shared/brand";
import { parseConfig as migrationsConfig } from "../../migrations/src/config.ts";
import { discoverRoots, unsupportedTools } from "../../migrations/src/engine.ts";
import { Tree } from "../../migrations/src/git.ts";
import { FRAMEWORKS } from "../../migrations/src/types.ts";
import { readdirSync } from "node:fs";
import { join } from "node:path";

const kindOf = (root: string, f: string): string | undefined => {
  try {
    return repoPathKind(root, f);
  } catch {
    return "unsafe";
  }
};

/** The CODEOWNERS file GitHub would use, if any. */
export const codeownersIn = (root: string): string | null =>
  [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"].find((f) => kindOf(root, f) === "file") ?? null;

/** `name:` of each workflow in .github/workflows that is not one of ours. */
export function otherWorkflowNames(root: string): string[] {
  const rel = ".github/workflows";
  if (kindOf(root, rel) !== "directory") return [];
  const names: string[] = [];
  for (const f of readdirSync(join(root, rel)).sort()) {
    if (!/\.ya?ml$/.test(f) || f.startsWith(`${SUITE.githubOrg}-`)) continue;
    let text: string | undefined;
    try {
      text = readRepoFile(root, `${rel}/${f}`);
    } catch {
      continue;
    }
    const name = text?.match(/^name:[ \t]*(['"]?)([^'"\n#]+?)\1[ \t]*(#.*)?$/m)?.[2]?.trim();
    names.push(name || f.replace(/\.ya?ml$/, ""));
  }
  return names;
}

export interface MigrationsFacts {
  /** Migration directories the check would read at HEAD. */
  roots: Array<{ framework: string; root: string }>;
  /** Tools it does not read, e.g. "knex (knexfile.js)". */
  unsupported: string[];
}

/** What Migrations would check at HEAD, or undefined when that cannot be told (no commit yet). */
export function migrationsFacts(root: string): MigrationsFacts | undefined {
  let tree: Tree;
  try {
    tree = Tree.atRef(root, "HEAD");
  } catch {
    return undefined;
  }
  let config = migrationsConfig(undefined);
  try {
    const text = readRepoFile(root, SUITE.configFile) ?? readRepoFile(root, SUITE.configFileAlt);
    config = migrationsConfig(text);
  } catch {
    // doctor reports a config it cannot use; defaults are enough to say what would be found
  }
  const roots = discoverRoots(tree, tree, config);
  return { roots, unsupported: roots.length ? [] : unsupportedTools(tree.files()) };
}

export const nothingToMigrate = (m: MigrationsFacts): string =>
  `Migrations found no migrations for a supported framework (${FRAMEWORKS.join(", ")}), so it checks nothing and its status says so` +
  (m.unsupported.length ? `. It does not read ${m.unsupported.join(", ")}` : "") +
  `. If your migrations live elsewhere, set migrations.paths in ${SUITE.configFile}.`;
