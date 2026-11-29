import { CONFIG_FILE, CONFIG_FILE_ALT } from './brand.js';
import { parseConfig, type MigrationsConfig } from './config.js';
import { frameworks } from './frameworks/index.js';
import { MAX_FILE_BYTES, mergeBase, mergedTree, revParse, Tree } from './git.js';
import { matchesAny } from '@mainfast/shared/glob';
import { basename, dirname } from './frameworks/common.js';
import { FRAMEWORKS, type Finding, type FrameworkId } from './types.js';

export interface MigrationRoot {
  framework: FrameworkId;
  root: string;
  /** The branch added, changed or removed files under this root. */
  touched: boolean;
}

export interface MigrationsReport {
  ok: boolean;
  main: { ref: string; sha: string };
  head: { ref: string; sha: string };
  mergeBase: string;
  roots: MigrationRoot[];
  /** False when no migration directory of a supported framework was found: nothing was checked. */
  checked: boolean;
  /** Migration tools found in the tree that this check does not read, e.g. "knex (knexfile.js)". */
  unsupported: string[];
  /** Problems this PR would bring to main. */
  findings: Finding[];
  /** Problems main already has; not this PR's fault, reported for context. */
  preExisting: Finding[];
}

export interface AnalyzeOptions {
  repo: string;
  mainRef: string;
  headRef: string;
  /** Config to use; when omitted, `.mainfast.yml` is read from mainRef. */
  config?: MigrationsConfig;
  /** Date.now() after which the analysis stops with a TimeBudgetError. */
  deadline?: number;
}

export function loadConfigFromRef(tree: Tree): MigrationsConfig {
  const text = tree.read(CONFIG_FILE) ?? tree.read(CONFIG_FILE_ALT);
  return parseConfig(text);
}

function touched(base: Tree, head: Tree, root: string): boolean {
  const prefix = `${root}/`;
  for (const [p, blob] of head.entries) {
    if (!p.startsWith(prefix)) continue;
    const b = base.entries.get(p);
    if (!b || ('sha' in b && 'sha' in blob && b.sha !== blob.sha)) return true;
  }
  for (const p of base.under(root)) if (!head.has(p)) return true;
  return false;
}

export function discoverRoots(
  main: Tree,
  head: Tree,
  config: MigrationsConfig,
  /** Filled with the files a framework's detection could not read because they are too large. */
  refusedBy?: Map<string, FrameworkId>,
): Array<{ framework: FrameworkId; root: string }> {
  const ids = config.frameworks === 'auto' ? [...FRAMEWORKS] : config.frameworks;
  const files = [...new Set([...main.files(), ...head.files()])];
  const read = (p: string) => head.read(p) ?? main.read(p);
  const out: Array<{ framework: FrameworkId; root: string }> = [];
  for (const id of ids) {
    const explicit = config.paths[id];
    const roots = explicit?.length ? explicit : frameworks[id].detect(files, read);
    for (const p of head.refused.keys()) if (refusedBy && !refusedBy.has(p)) refusedBy.set(p, id);
    for (const root of roots) if (!matchesAny(root, config.ignore)) out.push({ framework: id, root });
  }
  return out;
}

/** Migration tools this check does not read, recognised by a file they always have. */
const UNSUPPORTED: Array<{ tool: string; test: RegExp }> = [
  { tool: 'knex', test: /(^|\/)knexfile\.[cm]?[jt]s$/ },
  { tool: 'sequelize', test: /(^|\/)\.sequelizerc$/ },
  { tool: 'liquibase', test: /(^|\/)(db\.)?changelog(-master)?\.(xml|ya?ml|json|sql)$/ },
  { tool: 'ecto', test: /(^|\/)priv\/repo\/migrations\/\d+_[^/]+\.exs$/ },
  { tool: 'golang-migrate or dbmate', test: /(^|\/)\d+_[^/]+\.up\.sql$/ },
];

/** Tools from UNSUPPORTED found in the tree, with the first file that gave each away. */
export function unsupportedTools(files: string[]): string[] {
  const out: string[] = [];
  for (const { tool, test } of UNSUPPORTED) {
    const hit = files.find((f) => test.test(f) && !f.includes('node_modules/'));
    if (hit) out.push(`${tool} (${hit})`);
  }
  return out;
}

export function analyze(opts: AnalyzeOptions): MigrationsReport {
  const mainSha = revParse(opts.repo, opts.mainRef);
  const headSha = revParse(opts.repo, opts.headRef);
  const baseSha = mergeBase(opts.repo, mainSha, headSha);
  if (!baseSha)
    throw new Error(
      `no merge-base between ${opts.mainRef} and ${opts.headRef}; fetch full history (actions/checkout with fetch-depth: 0)`,
    );
  const main = Tree.atRef(opts.repo, mainSha, opts.mainRef);
  const head = Tree.atRef(opts.repo, headSha, opts.headRef);
  const base = baseSha === mainSha ? main : Tree.atRef(opts.repo, baseSha, 'merge-base');
  const config = opts.config ?? loadConfigFromRef(main);
  return analyzeTrees({ main, head, base, mainRef: opts.mainRef, headRef: opts.headRef, mainSha, headSha, baseSha, config, deadline: opts.deadline });
}

export interface AnalyzeTreesOptions {
  main: Tree;
  head: Tree;
  base: Tree;
  mainRef: string;
  headRef: string;
  mainSha: string;
  headSha: string;
  baseSha: string;
  config: MigrationsConfig;
  deadline?: number;
}

/** The analysis itself, on trees from any source: `analyze` builds them with git, the hosted App through the API. */
export function analyzeTrees(opts: AnalyzeTreesOptions): MigrationsReport {
  const { main, head, base, mainSha, headSha, baseSha, config } = opts;
  // What main (and so the merge-base) already has is merged code: read at any size. Only the
  // PR's own files are held to MAX_FILE_BYTES.
  const trusted = new Set([...main.shas(), ...base.shas()]);
  for (const t of [main, head, base]) {
    t.trusted = trusted;
    if (opts.deadline !== undefined) t.deadline = opts.deadline;
  }
  const roots: MigrationRoot[] = [];
  const findings: Finding[] = [];
  const preExisting: Finding[] = [];
  const tooLarge = new Map<string, { framework: FrameworkId; root: string; bytes: number }>();
  const refusedBy = new Map<string, FrameworkId>();
  for (const { framework: id, root } of discoverRoots(main, head, config, refusedBy)) {
    const fw = frameworks[id];
    roots.push({ framework: id, root, touched: touched(base, head, root) });
    const merged = mergedTree(base, main, head, root, fw.mergeFile);
    const onMain = fw.inspect(main, root);
    const mainKeys = new Set(onMain.map((f) => f.key));
    const afterMerge = fw.inspect(merged, root);
    findings.push(...afterMerge.filter((f) => !mainKeys.has(f.key)));
    preExisting.push(...onMain);
    if (fw.compare) findings.push(...fw.compare({ root, base, main, head, outOfOrder: config.outOfOrder[id] }));
    for (const t of [merged, head])
      for (const [p, bytes] of t.refused)
        if (p.startsWith(root ? `${root}/` : '') && !tooLarge.has(p)) tooLarge.set(p, { framework: id, root, bytes });
  }
  for (const [p, id] of refusedBy)
    if (!tooLarge.has(p)) tooLarge.set(p, { framework: id, root: dirname(p), bytes: head.refused.get(p) ?? 0 });
  for (const [p, { framework, root, bytes }] of tooLarge)
    findings.push({
      framework,
      root,
      code: 'file-too-large',
      severity: 'error',
      message: `${basename(p)} is ${Math.ceil(bytes / 1024)} KB, over the ${MAX_FILE_BYTES / 1024} KB limit for a migration file this PR adds or changes; it was not read, so its migrations were not checked`,
      files: [p],
      hint: 'Split the migration, or move bulk data out of it into a separate file the migration loads.',
      key: `${framework}:${root}:too-large:${p}`,
    });
  const seen = new Set<string>();
  const unique = findings.filter((f) => (seen.has(f.key) ? false : (seen.add(f.key), true)));
  return {
    ok: !unique.some((f) => f.severity === 'error'),
    main: { ref: opts.mainRef, sha: mainSha },
    head: { ref: opts.headRef, sha: headSha },
    mergeBase: baseSha,
    roots,
    checked: roots.length > 0,
    unsupported: roots.length ? [] : unsupportedTools(head.files()),
    findings: unique,
    preExisting,
  };
}
