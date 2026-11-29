// Alembic: each script names its `revision` and its parent(s) in `down_revision`.
// A healthy ledger has exactly one head; two branches that each add a revision on
// top of the same parent produce two heads and `alembic upgrade head` fails with
// "Multiple head revisions are present".
import type { Tree } from '../git.js';
import type { Finding, Framework } from '../types.js';
import { basename, dirname, groupBy, pyStrings, uniq } from './common.js';

export interface AlembicRevision {
  path: string;
  revision: string;
  parents: string[];
  branchLabels: boolean;
}

const isWs = (c: string | undefined) => c !== undefined && /\s/.test(c);

/**
 * Every top-level assignment `name = …` or `name: <annotation> = …` that starts a line, as the
 * index of the line and the index of the value (past `=` and any whitespace). A hand-written
 * scan, linear in the text: the multiline regex it replaces, `^name(?:\s*:\s*[^=\n]+)?\s*=\s*`,
 * has overlapping whitespace runs and took cubic time on one long line.
 */
export function* pyAssignments(text: string, name: string): Generator<{ line: number; value: number }> {
  for (let line = 0; line < text.length; ) {
    const nl = text.indexOf('\n', line);
    const end = nl < 0 ? text.length : nl;
    if (text.startsWith(name, line)) {
      let i = line + name.length;
      while (i < end && isWs(text[i])) i++;
      if (text[i] === ':') {
        // an annotation: at least one character, then the first `=` on the line
        const eq = text.indexOf('=', i + 1);
        i = eq > i + 1 && eq < end ? eq : -1;
      }
      if (i >= 0 && text[i] === '=') {
        let v = i + 1;
        while (v < text.length && isWs(text[v])) v++;
        yield { line, value: v };
      }
    }
    if (nl < 0) break;
    line = nl + 1;
  }
}

/** The quoted string at `i` ('abc' or "abc", at least one character), else undefined. */
function quotedAt(text: string, i: number): string | undefined {
  if (text[i] !== "'" && text[i] !== '"') return undefined;
  let j = i + 1;
  while (j < text.length && text[j] !== "'" && text[j] !== '"') j++;
  return j > i + 1 && j < text.length ? text.slice(i + 1, j) : undefined;
}

function headerRevision(text: string): string | undefined {
  // /^Revision ID:\s*(\S+)/m, scanned by hand
  const tag = 'Revision ID:';
  for (let at = text.indexOf(tag); at >= 0; at = text.indexOf(tag, at + 1)) {
    if (at > 0 && text[at - 1] !== '\n') continue;
    let i = at + tag.length;
    while (i < text.length && isWs(text[i])) i++;
    let j = i;
    while (j < text.length && !isWs(text[j])) j++;
    if (j > i) return text.slice(i, j);
  }
  return undefined;
}

export function parseAlembic(path: string, text: string): AlembicRevision | undefined {
  let rev: string | undefined;
  for (const a of pyAssignments(text, 'revision')) if ((rev = quotedAt(text, a.value)) !== undefined) break;
  rev ??= headerRevision(text);
  if (!rev) return undefined;
  let down: { line: number; value: number } | undefined;
  for (const a of pyAssignments(text, 'down_revision')) {
    if (a.value < text.length && text[a.value] !== '\n') {
      down = a;
      break;
    }
  }
  if (!down) return undefined;
  const eol = text.indexOf('\n', down.value);
  let fragment = text.slice(down.value, eol < 0 ? text.length : eol);
  // tuples may span lines: down_revision = (\n 'a',\n 'b'\n)
  if (/^[([]/.test(fragment.trim()) && !/[)\]]/.test(fragment)) {
    const close = text.slice(down.line).search(/[)\]]/);
    fragment = text.slice(down.line, down.line + close + 1);
  }
  const parents = /^\s*None\b/.test(fragment) ? [] : pyStrings(fragment);
  let branchLabels = false;
  for (const a of pyAssignments(text, 'branch_labels'))
    if (a.value < text.length && !text.startsWith('None', a.value)) branchLabels = true;
  return { path, revision: rev, parents, branchLabels };
}

function revisions(tree: Tree, root: string): AlembicRevision[] {
  const out: AlembicRevision[] = [];
  for (const f of tree.under(root)) {
    if (!f.endsWith('.py') || basename(f) === '__init__.py') continue;
    const r = parseAlembic(f, tree.read(f) ?? '');
    if (r) out.push(r);
  }
  return out;
}

export const alembic: Framework = {
  id: 'alembic',
  detect(files, read) {
    const roots: string[] = [];
    const dirs = uniq(files.filter((f) => /(^|\/)versions\/[^/]+\.py$/.test(f)).map(dirname));
    for (const d of dirs) {
      const parent = dirname(d);
      const hasEnv = files.includes(parent ? `${parent}/env.py` : 'env.py');
      const sample = files.find((f) => dirname(f) === d && f.endsWith('.py') && !f.endsWith('__init__.py'));
      const looksAlembic = sample ? /^down_revision\b/m.test(read(sample) ?? '') : false;
      if (hasEnv || looksAlembic) roots.push(d);
    }
    return roots;
  },
  inspect(tree, root) {
    const revs = revisions(tree, root);
    const findings: Finding[] = [];
    const byId = groupBy(revs, (r) => r.revision);
    for (const [id, list] of byId) {
      if (list.length > 1)
        findings.push({
          framework: 'alembic',
          root,
          code: 'duplicate-revision',
          severity: 'error',
          message: `revision id ${id} is declared by ${list.length} scripts`,
          files: list.map((r) => r.path),
          hint: 'Give one of the scripts a fresh revision id.',
          key: `alembic:${root}:dup:${id}`,
        });
    }
    for (const r of revs) {
      for (const p of r.parents) {
        if (!byId.has(p))
          findings.push({
            framework: 'alembic',
            root,
            code: 'missing-parent',
            severity: 'error',
            message: `${basename(r.path)} (revision ${r.revision}) points at down_revision ${p}, which no script declares`,
            files: [r.path],
            hint: 'The parent was renamed or deleted on one side; point down_revision at an existing revision.',
            key: `alembic:${root}:missing:${r.revision}:${p}`,
          });
      }
    }
    const referenced = new Set(revs.flatMap((r) => r.parents));
    const heads = revs.filter((r) => !referenced.has(r.revision));
    if (heads.length > 1) {
      const labeled = revs.some((r) => r.branchLabels);
      findings.push({
        framework: 'alembic',
        root,
        code: 'multiple-heads',
        severity: labeled ? 'warning' : 'error',
        message:
          `${heads.length} heads: ${heads.map((h) => `${h.revision} (${basename(h.path)})`).join(', ')}. ` +
          '`alembic upgrade head` will refuse to run.' +
          (labeled ? ' Some revisions set branch_labels, so the multiple heads may be intended.' : ''),
        files: heads.map((h) => h.path),
        hint: `alembic merge -m "merge heads" ${heads.map((h) => h.revision).join(' ')}  (or re-parent the branch's revision onto main's head)`,
        // keyed on the count so a PR that adds a third head to a two-head main is still reported
        key: `alembic:${root}:heads:${heads.length}`,
      });
    }
    return findings;
  },
};
