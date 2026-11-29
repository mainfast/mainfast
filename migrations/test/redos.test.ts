// M3: the Migrations parsers run on files from any PR, forks included, so each must stay linear
// in its input. These lines took seconds to minutes with the regexes they replace.
import { afterAll, describe, expect, it, vi } from 'vitest';
import { analyze } from '../src/engine.js';
import { git, MAX_FILE_BYTES, oversizedBlobs, Tree } from '../src/git.js';
import { parseAlembic } from '../src/frameworks/alembic.js';
import { parseDjango } from '../src/frameworks/django.js';
import { migrationName } from '../src/frameworks/typeorm.js';
import { alembicRev, cleanup, djangoMig, race } from './helpers.js';

afterAll(cleanup);

const N = 20_000;
const time = (f: () => unknown): number => {
  const t = performance.now();
  f();
  return performance.now() - t;
};

const alembicAttacks: Record<string, string> = {
  'revision annotation without =': `revision:${' '.repeat(N)}`,
  'revision annotation of words': `revision: ${'a '.repeat(N / 2)}`,
  'down_revision annotation without =': `revision = 'a'\ndown_revision:${' '.repeat(N)}`,
  'branch_labels annotation without =': `revision = 'a'\ndown_revision = None\nbranch_labels:${' \t'.repeat(N / 2)}`,
  'many revision lines': `${'revision:  x\n'.repeat(N / 12)}`,
  'Revision ID with spaces': `Revision ID:${' '.repeat(N)}`,
  'unclosed quotes': `revision = 'a'\ndown_revision = (${`'${'x'.repeat(10)}`.repeat(N / 11)}`,
};

const typeormAttacks: Record<string, string> = {
  'class keywords without a brace': 'class a '.repeat(N / 8),
  'one long class name without a brace': `class ${'a'.repeat(N)}`,
  'class with many implements': `export class X ${'implements '.repeat(N / 11)}{}`,
  'many tiny classes': 'export class a{}'.repeat(N / 16),
  'many slashes after code': 'a/'.repeat(N / 2),
  'many regex-looking slashes': '(/'.repeat(N / 2),
  'name followed by whitespace': `export class X implements MigrationInterface {${' name   '.repeat(N / 8)}}`,
  'run of modifiers': `export class X implements MigrationInterface {${'public '.repeat(N / 7)}}`,
};

describe('parsers stay linear on a 20 KB adversarial line (M3)', () => {
  for (const [name, text] of Object.entries(alembicAttacks))
    it(`alembic: ${name}`, () => {
      expect(text.length).toBeGreaterThanOrEqual(N - 20);
      expect(time(() => parseAlembic('v/x.py', text))).toBeLessThan(100);
    });
  for (const [name, text] of Object.entries(typeormAttacks))
    it(`typeorm: ${name}`, () => {
      expect(text.length).toBeGreaterThanOrEqual(N - 20);
      expect(time(() => migrationName(text, '1700000000000-X.ts'))).toBeLessThan(100);
    });
  it('django: blank lines and a tuple with trailing whitespace', () => {
    const text = `${'\n'.repeat(N)}dependencies = [("a", "b"${' '.repeat(N)}x]`;
    expect(time(() => parseDjango('app/migrations/0002_x.py', text, 'app'))).toBeLessThan(100);
  });
});

// The regexes the scanners replaced, kept here as the reference the scanners must agree with.
const old = {
  alembic(text: string) {
    const rev =
      text.match(/^revision(?:\s*:\s*[^=\n]+)?\s*=\s*['"]([^'"]+)['"]/m)?.[1] ?? text.match(/^Revision ID:\s*(\S+)/m)?.[1];
    if (!rev) return undefined;
    const downLine = text.match(/^down_revision(?:\s*:\s*[^=\n]+)?\s*=\s*(.+)$/m);
    if (!downLine) return undefined;
    let fragment = downLine[1]!;
    if (/^[([]/.test(fragment.trim()) && !/[)\]]/.test(fragment)) {
      const start = text.indexOf(downLine[0]);
      const close = text.slice(start).search(/[)\]]/);
      fragment = text.slice(start, start + close + 1);
    }
    const parents = /^\s*None\b/.test(fragment) ? [] : [...fragment.matchAll(/(['"])((?:(?!\1).)*)\1/g)].map((m) => m[2]!);
    const branchLabels = /^branch_labels(?:\s*:\s*[^=\n]+)?\s*=\s*(?!None)\S/m.test(text);
    return { path: 'v/x.py', revision: rev, parents, branchLabels };
  },
};

describe('the linear parsers read the same as the regexes they replace', () => {
  const alembicCases = [
    alembicRev('a1', null),
    alembicRev('b1', 'a1'),
    alembicRev('m', ['a', 'b']),
    alembicRev('x', 'a1', 'branch_labels = ("feature",)'),
    `"""x\n\nRevision ID: abc\n"""\ndown_revision = (\n    "p1",\n    "p2",\n)\n`,
    `revision = "abc"\ndown_revision: Union[str, None] = "p"\nbranch_labels: Union[str, Sequence[str], None] = None\n`,
    `revision: str = 'r1'\ndown_revision: Union[str, Sequence[str], None] = ('p1', 'p2')\nbranch_labels = ('x',)\n`,
    `revision='r2'\ndown_revision=None\n`,
    `    revision = 'indented'\nrevision = 'r3'\ndown_revision = 'p'\n`,
    `revisions = 'no'\nrevision = 'r4'\ndown_revision = ['p1',\n  'p2']\n`,
    `Revision ID: hdr\nrevision = 1\ndown_revision = 'p'\n`,
    `revision := 'walrus'\nRevision ID: w\ndown_revision = None\n`,
    `revision: str = 'a=b'\ndown_revision = 'p'\n`,
    `revision = 'r5'\ndown_revision =\n`,
    `revision = 'r6'\n`,
    '',
  ];
  it.each(alembicCases.map((t, i) => [i, t]))('alembic case %i', (_i, text) => {
    expect(parseAlembic('v/x.py', text)).toEqual(old.alembic(text));
  });

  const mig = (cls: string, body = '', heritage = ' implements MigrationInterface') =>
    `import { MigrationInterface, QueryRunner } from 'typeorm';\n\nexport class ${cls}${heritage} {\n${body}  public async up(q: QueryRunner): Promise<void> {\n    await q.query(\`ALTER TABLE x\`);\n  }\n  public async down(): Promise<void> {}\n}\n`;
  const typeormCases: Array<[string, string]> = [
    [mig('AddEmail1700000000500'), 'AddEmail1700000000500'],
    [mig('AddEmail', "  name = 'AddEmail1700000000500';\n"), 'AddEmail1700000000500'],
    [mig('AddEmail', "  public readonly name: string = 'Ro1700000000001';\n"), 'Ro1700000000001'],
    [mig('AddEmail', "  override name? = 'Opt1700000000002';\n"), 'Opt1700000000002'],
    [mig('AddEmail', "  static name ! : string = 'Bang1700000000003';\n"), 'Bang1700000000003'],
    [`class Helper {}\n${mig('Real1700000000004')}`, 'Real1700000000004'],
    [`class Helper {}\nexport default class Def1700000000005 extends Base {}\n`, 'Def1700000000005'],
    [`class Helper {}\nclass Other1700000000006 {}\n`, 'Helper'],
    [`const c = class {};\nexport   class Spaced1700000000007 {}\n`, 'Spaced1700000000007'],
    [`// class Commented {}\n${mig('Live1700000000008', '', '\n  implements\n  MigrationInterface\n')}`, 'Live1700000000008'],
    [`const x = a / b / c;\n${mig('Div1700000000009')}`, 'Div1700000000009'],
    [`const r = /class X {/;\n${mig('Rx1700000000010')}`, 'Rx1700000000010'],
    [`export const nothing = 1;\n`, '1700000000000-Fallback'],
  ];
  it.each(typeormCases)('typeorm %#', (text, name) => {
    expect(migrationName(text, '1700000000000-Fallback.ts')).toBe(name);
  });

  it('django dependencies and replaces are read as before', () => {
    const t = `${djangoMig([['core', '0001_a'], ['auth', '0002_b']])}\nreplaces = [('core', '0003_c') , ("core", "0004_d"),\n]\n`;
    const m = parseDjango('core/migrations/0005_e.py', t, 'core');
    expect(m).toMatchObject({ name: '0005_e' });
    expect(JSON.stringify(m)).toContain('0001_a');
    expect(JSON.stringify(m)).toContain('0004_d');
  });
});

describe('file size cap (M3)', () => {
  const V = 'alembic/versions';
  const base = { 'alembic/env.py': '', [`${V}/a1.py`]: alembicRev('a1', null) };
  const huge = (rev: string, down: string) => alembicRev(rev, down, `# ${'x'.repeat(MAX_FILE_BYTES)}`);
  const codes = (r: ReturnType<typeof analyze>) => r.findings.map((f) => `${f.framework}:${f.code}:${f.severity}`);

  it('a migration over 256 KB in the PR is an error finding, not read and not passed', () => {
    const r = race(base, {}, { [`${V}/b1.py`]: huge('b1', 'a1') });
    const rep = analyze({ repo: r.dir, mainRef: 'main', headRef: 'feature' });
    expect(rep.ok).toBe(false);
    expect(codes(rep)).toEqual(['alembic:file-too-large:error']);
    expect(rep.findings[0]!.files).toEqual([`${V}/b1.py`]);
    expect(rep.findings[0]!.message).toMatch(/^b1\.py is 25\d KB, over the 256 KB limit/);
  });

  it('a large file main already has is trusted and read', () => {
    const r = race({ ...base, [`${V}/big.py`]: huge('big', 'a1') }, {}, { [`${V}/b1.py`]: alembicRev('b1', 'big') });
    const rep = analyze({ repo: r.dir, mainRef: 'main', headRef: 'feature' });
    expect(rep.findings).toEqual([]);
  });

  it('a lone oversized TypeORM migration that detection could not read is still reported', () => {
    const big = `import { MigrationInterface } from 'typeorm';\nexport class Big1700000000000 implements MigrationInterface {}\n// ${'y'.repeat(MAX_FILE_BYTES)}`;
    const r = race({ 'README.md': 'x' }, {}, { 'src/migrations/1700000000000-Big.ts': big });
    const rep = analyze({ repo: r.dir, mainRef: 'main', headRef: 'feature' });
    expect(codes(rep)).toEqual(['typeorm:file-too-large:error']);
    expect(rep.findings[0]!.root).toBe('src/migrations');
  });

  it('checks the size first: an oversized blob is never loaded, and is refused by its sha under any path or tree', () => {
    const big = huge('b9', 'a1');
    const r = race(base, {}, { [`${V}/b9.py`]: big, [`${V}/copy.py`]: big });
    const listed = Tree.atRef(r.dir, 'feature');
    const blob = listed.entries.get(`${V}/b9.py`) as { sha: string; size?: number };
    expect(blob.size).toBe(Buffer.byteLength(big)); // from ls-tree -l
    oversizedBlobs.delete(blob.sha);
    const readBlob = vi.fn((sha: string) => git(r.dir, ['cat-file', 'blob', sha]));
    const blobSize = vi.fn((): number | undefined => undefined);

    const t = new Tree(r.dir, listed.entries, 'feature', readBlob, blobSize);
    expect(t.read(`${V}/b9.py`)).toBeUndefined();
    expect(t.read(`${V}/copy.py`)).toBeUndefined(); // the same blob under another path
    expect(t.refused).toEqual(new Map([[`${V}/b9.py`, blob.size], [`${V}/copy.py`, blob.size]]));
    expect(oversizedBlobs.get(blob.sha)).toBe(blob.size);

    // another tree, no size in its listing: refused from the shared cache, git is not even asked the size
    const other = new Tree(r.dir, new Map([['elsewhere/x.py', { sha: blob.sha }]]), 'other', readBlob, blobSize);
    expect(other.read('elsewhere/x.py')).toBeUndefined();
    expect(other.refused.get('elsewhere/x.py')).toBe(blob.size);
    expect(readBlob).not.toHaveBeenCalled();
    expect(blobSize).not.toHaveBeenCalled();
    // a small file still reads
    expect(t.read(`${V}/a1.py`)).toContain("revision: str = 'a1'");
    expect(readBlob).toHaveBeenCalledTimes(1);
  });

  it('a blob with no listed size is sized with git cat-file -s, never read, when oversized', () => {
    const big = huge('b8', 'a1');
    const r = race(base, {}, { [`${V}/b8.py`]: big });
    const sha = (Tree.atRef(r.dir, 'feature').entries.get(`${V}/b8.py`) as { sha: string }).sha;
    oversizedBlobs.delete(sha);
    const t = new Tree(r.dir, new Map([[`${V}/b8.py`, { sha }]]), 'no sizes');
    const readBlob = vi.spyOn(t, 'readBlob');
    expect(t.read(`${V}/b8.py`)).toBeUndefined();
    expect(readBlob).not.toHaveBeenCalled();
    expect(oversizedBlobs.get(sha)).toBe(Buffer.byteLength(big));
  });

  it('the analysis stops with a TimeBudgetError once past its deadline', () => {
    const r = race(base, {}, { [`${V}/b1.py`]: alembicRev('b1', 'a1') });
    expect(() => analyze({ repo: r.dir, mainRef: 'main', headRef: 'feature', deadline: Date.now() - 1 })).toThrow(/time budget exceeded/);
  });
});
