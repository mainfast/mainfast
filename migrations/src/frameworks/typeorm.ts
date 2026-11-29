// TypeORM: <dir>/<13-digit ms timestamp>-<Name>.ts (or .js), each a class that implements
// MigrationInterface. TypeORM identifies a migration by its `name` property, else its class name
// (`AddUsers1700000000000`), and takes its order from the last 13 digits of that name. It throws
// "Duplicate migrations" when two share a name, and runs a pending migration even when it is
// older than the newest one a database already ran.
import type { Tree } from '../git.js';
import type { Finding, Framework } from '../types.js';
import { basename, compareDigits, dirname, groupBy, outOfOrder, uniq, type Versioned } from './common.js';

const FILE = /(^|\/)\d{13}-[^/]+\.[cm]?[jt]s$/;
const isMigrationFile = (f: string) => FILE.test(f) && !/\.d\.[cm]?ts$/.test(f);
const isTypeorm = (text: string | undefined) => text !== undefined && /\bMigrationInterface\b/.test(text);

interface Migration extends Versioned {
  name: string;
}

/** The name TypeORM uses: the `name` property, else the class name, else the file name. */
export function migrationName(text: string, file: string): string {
  // Only the class body before up(): a `name = '…'` inside up() or down() is a column or a table.
  const head = text.split(/\bup\s*\(/)[0]!;
  const prop = head.match(/\bname\s*=\s*(['"`])([^'"`]+)\1/)?.[2];
  const cls = text.match(/\bclass\s+([A-Za-z_$][\w$]*)/)?.[1];
  return prop ?? cls ?? basename(file).replace(/\.[^.]+$/, '');
}

function list(tree: Tree, root: string): Migration[] {
  const out: Migration[] = [];
  for (const f of tree.under(root)) {
    if (dirname(f) !== root || !isMigrationFile(f)) continue;
    const text = tree.read(f);
    if (!isTypeorm(text)) continue;
    const name = migrationName(text!, f);
    out.push({ name, version: name.match(/(\d{13})$/)?.[1] ?? basename(f).slice(0, 13), path: f });
  }
  return out;
}

export const typeorm: Framework = {
  id: 'typeorm',
  detect(files, read) {
    return uniq(files.filter((f) => isMigrationFile(f) && isTypeorm(read(f))).map(dirname));
  },
  inspect(tree, root) {
    const findings: Finding[] = [];
    const migs = list(tree, root);
    for (const [n, l] of groupBy(migs, (m) => m.name)) {
      if (l.length > 1)
        findings.push({
          framework: 'typeorm',
          root,
          code: 'duplicate-name',
          severity: 'error',
          message: `${l.length} migrations are named ${n} (${l.map((m) => basename(m.path)).join(', ')}); TypeORM throws "Duplicate migrations"`,
          files: l.map((m) => m.path),
          hint: 'Regenerate the branch migration on top of main (typeorm migration:generate gives it a fresh timestamp and class name).',
          key: `typeorm:${root}:dupname:${n}`,
        });
    }
    for (const [v, l] of groupBy(migs, (m) => m.version)) {
      if (l.length > 1 && new Set(l.map((m) => m.name)).size === l.length)
        findings.push({
          framework: 'typeorm',
          root,
          code: 'duplicate-timestamp',
          severity: 'warning',
          message: `${l.length} migrations share timestamp ${v} (${l.map((m) => basename(m.path)).join(', ')}); the order TypeORM runs them in is not defined`,
          files: l.map((m) => m.path),
          hint: 'Give the branch migration a newer timestamp, in its file name and its class name.',
          key: `typeorm:${root}:dupts:${v}`,
        });
    }
    for (const m of migs) {
      if (!/\d{13}$/.test(m.name))
        findings.push({
          framework: 'typeorm',
          root,
          code: 'name-without-timestamp',
          severity: 'error',
          message: `${basename(m.path)}: the migration name ${m.name} does not end in a 13-digit timestamp; TypeORM refuses to load it`,
          files: [m.path],
          hint: 'End the class name (and the `name` property, if set) with the timestamp from the file name.',
          key: `typeorm:${root}:nots:${m.path}`,
        });
    }
    return findings;
  },
  compare(ctx) {
    return outOfOrder(
      'typeorm',
      ctx,
      list,
      compareDigits,
      'TypeORM still runs it on databases that already ran the newer one, so environments apply migrations in different orders.',
      'Regenerate the branch migration on top of main so its timestamp is newer.',
    );
  },
};
