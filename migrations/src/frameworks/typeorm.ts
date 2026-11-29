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
  /**
   * The end of the code so far without trailing whitespace, enough of it for `regexBefore`
   * (the longest keyword plus the character before it). Testing the whole prefix at every `/`
   * was quadratic.
   */
  const tail = (code: string) => {
    let k = code.length;
    while (k > 0 && /\s/.test(code[k - 1]!)) k--;
    return code.slice(Math.max(0, k - 12), k);
  };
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
      } else if (c === '/' && regexBefore.test(tail(code))) {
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
interface ClassHead {
  index: number;
  /** Index just past the `{` that opens the body. */
  end: number;
  name: string;
  /** What sits between the name and the `{`: `extends …`, `implements …`. */
  heritage: string;
}

const isWord = (c: string | undefined) => c !== undefined && /[\w$]/.test(c);
const isWs = (c: string | undefined) => c !== undefined && /\s/.test(c);

/**
 * The class declarations in masked code, as /\bclass\s+([A-Za-z_$][\w$]*)([^{]*)\{/g would find
 * them, scanned by hand in linear time (the regex was quadratic on a long line without a `{`).
 */
function classHeads(code: string): ClassHead[] {
  const out: ClassHead[] = [];
  for (let at = code.indexOf('class'); at >= 0; ) {
    // \b before `class`: start of the code, or a character that is not \w
    if (at > 0 && /\w/.test(code[at - 1]!)) {
      at = code.indexOf('class', at + 1);
      continue;
    }
    let i = at + 5;
    const ws = i;
    while (i < code.length && isWs(code[i])) i++;
    const id = i;
    if (i > ws && /[A-Za-z_$]/.test(code[i] ?? '')) {
      while (i < code.length && isWord(code[i])) i++;
      const brace = code.indexOf('{', i);
      // no `{` left: no later class can match either
      if (brace < 0) break;
      out.push({ index: at, end: brace + 1, name: code.slice(id, i), heritage: code.slice(i, brace) });
      at = code.indexOf('class', brace + 1);
      continue;
    }
    at = code.indexOf('class', at + 1);
  }
  return out;
}

/** /\bimplements\b[^{]*\bMigrationInterface\b/ on a heritage clause (which has no `{`), in linear time. */
function implementsMigrationInterface(heritage: string): boolean {
  const impl = heritage.search(/\bimplements\b/);
  return impl >= 0 && /\bMigrationInterface\b/.test(heritage.slice(impl + 'implements'.length));
}

/** /\bexport\s+(?:default\s+)?$/ on the code before `index`, reading backwards from it. */
function exportedAt(code: string, index: number): boolean {
  const wordBefore = (end: number, word: string): number => {
    let i = end;
    if (i === 0 || !isWs(code[i - 1])) return -1;
    while (i > 0 && isWs(code[i - 1])) i--;
    const start = i - word.length;
    return start >= 0 && code.startsWith(word, start) && !/\w/.test(code[start - 1] ?? ' ') ? start : -1;
  };
  if (wordBefore(index, 'export') >= 0) return true;
  const d = wordBefore(index, 'default');
  return d >= 0 && wordBefore(d, 'export') >= 0;
}

export function migrationName(text: string, file: string): string {
  const { code, strings } = mask(text);
  const classes = classHeads(code);
  const cls =
    classes.find((m) => implementsMigrationInterface(m.heritage)) ??
    classes.find((m) => exportedAt(code, m.index)) ??
    classes[0];
  if (!cls) return basename(file).replace(/\.[^.]+$/, '');
  // The class body with everything below its top level blanked.
  let top = '';
  let depth = 1;
  for (let j = cls.end; j < code.length && depth > 0; j++) {
    const ch = code[j]!;
    if (ch === '{' || ch === '(' || ch === '[') depth++;
    else if (ch === '}' || ch === ')' || ch === ']') depth--;
    top += depth === 1 && ch !== '}' && ch !== ')' && ch !== ']' ? ch : ' ';
  }
  // `public`/`readonly`/… before `name` all end in whitespace, so `name` after [;\s] covers them;
  // spelling the modifiers out made the pattern quadratic on a run of them.
  const field = top.match(
    /(?:^|[;\s])name\s*(?:[?!]\s*)?(?::\s*string\s*)?=\s*\u0000(\d+)\u0000/,
  );
  const prop = field ? strings[Number(field[1])] : undefined;
  return prop || cls.name;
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
