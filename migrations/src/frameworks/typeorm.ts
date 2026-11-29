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

/**
 * The source with comments blanked and every string, template literal and regex replaced by a
 * placeholder (\u0000<index>\u0000), so the class structure can be matched without reading text
 * that is only data. `strings[i]` is the value of placeholder i (null for a template literal with
 * `${…}` or a regex, whose value is not a plain string).
 */
function mask(text: string): { code: string; strings: (string | null)[] } {
  const strings: (string | null)[] = [];
  const n = text.length;
  // A `/` starts a regex, not a division, at the start or after one of these.
  const regexBefore = /(?:^|[(,=:[!&|?{};+\-*%<>~^]|(?:^|[^\w$])(?:return|typeof|case|do|else|in|of|new|delete|void|throw|yield|await))$/;
  const put = (v: string | null) => {
    strings.push(v);
    return `\u0000${strings.length - 1}\u0000`;
  };
  /** Masks code from i; with `untilBrace`, stops after the `}` that closes a `${`. */
  const scan = (i: number, untilBrace: boolean): [string, number] => {
    let code = '';
    let depth = 0;
    while (i < n) {
      const c = text[i]!;
      const d = text[i + 1];
      if (c === '/' && d === '/') {
        while (i < n && text[i] !== '\n') i++;
        code += ' ';
      } else if (c === '/' && d === '*') {
        const end = text.indexOf('*/', i + 2);
        i = end < 0 ? n : end + 2;
        code += ' ';
      } else if (c === "'" || c === '"') {
        let v = '';
        for (i++; i < n && text[i] !== c && text[i] !== '\n'; i++) {
          if (text[i] === '\\') i++;
          v += text[i] ?? '';
        }
        i++;
        code += put(v);
      } else if (c === '`') {
        let v = '';
        let plain = true;
        for (i++; i < n && text[i] !== '`'; ) {
          if (text[i] === '\\') {
            v += text[i + 1] ?? '';
            i += 2;
          } else if (text[i] === '$' && text[i + 1] === '{') {
            plain = false;
            i = scan(i + 2, true)[1];
          } else v += text[i++];
        }
        i++;
        code += put(plain ? v : null);
      } else if (c === '/' && regexBefore.test(code.trimEnd())) {
        let inClass = false;
        for (i++; i < n && text[i] !== '\n'; i++) {
          if (text[i] === '\\') i++;
          else if (text[i] === '[') inClass = true;
          else if (text[i] === ']') inClass = false;
          else if (text[i] === '/' && !inClass) break;
        }
        i++;
        while (i < n && /[a-z]/i.test(text[i]!)) i++;
        code += put(null);
      } else {
        if (untilBrace && c === '{') depth++;
        if (untilBrace && c === '}' && depth-- === 0) return [code, i + 1];
        code += c;
        i++;
      }
    }
    return [code, i];
  };
  return { code: scan(0, false)[0], strings };
}

/**
 * The name TypeORM uses: `migration.name || migration.constructor.name`, so the migration class's
 * own `name` field, else its class name, else the file name. Only a field declared at the class
 * body's top level counts: a `name = '…'` in a comment, in a string (SQL), or inside up() or down()
 * (a column or a table) is not the migration's name.
 */
export function migrationName(text: string, file: string): string {
  const { code, strings } = mask(text);
  const classes = [...code.matchAll(/\bclass\s+([A-Za-z_$][\w$]*)([^{]*)\{/g)];
  const cls =
    classes.find((m) => /\bimplements\b[^{]*\bMigrationInterface\b/.test(m[2]!)) ??
    classes.find((m) => /\bexport\s+(?:default\s+)?$/.test(code.slice(0, m.index))) ??
    classes[0];
  if (!cls) return basename(file).replace(/\.[^.]+$/, '');
  // The class body with everything below its top level blanked.
  let top = '';
  let depth = 1;
  for (let j = cls.index + cls[0].length; j < code.length && depth > 0; j++) {
    const ch = code[j]!;
    if (ch === '{' || ch === '(' || ch === '[') depth++;
    else if (ch === '}' || ch === ')' || ch === ']') depth--;
    top += depth === 1 && ch !== '}' && ch !== ')' && ch !== ']' ? ch : ' ';
  }
  const field = top.match(
    /(?:^|[;\s])(?:(?:public|readonly|override|declare|static)\s+)*name\s*[?!]?\s*(?::\s*string\s*)?=\s*\u0000(\d+)\u0000/,
  );
  const prop = field ? strings[Number(field[1])] : undefined;
  return prop || cls[1]!;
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
