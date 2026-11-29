// Regression tests for the 29 Nov 2026 security review: PRs with more than 1,000 changed files
// (M11), the example workflows' tokens (M5), and PR-supplied CODEOWNERS patterns (L18).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { GitHub } from '@mainfast/shared/github';
import { mockFetch } from '@mainfast/shared/mockfetch';
import { OwnersApi } from '../src/api.js';
import { auditOwners } from '../src/audit.js';
import { parseCodeowners, patternToRegExp } from '../src/codeowners.js';
import { loadPr } from '../src/load.js';
import { headline } from '../src/report.js';
import { acmeRoutes, file } from './fixtures/api.js';

const R = '/repos/acme/app';
const ROOT = join(import.meta.dirname, '..');

/** A PR's files endpoint serving `n` files, 100 per page, with GitHub's Link header; `oddOne` is unowned. */
function filesRoute(n: number, oddOne?: number) {
  const name = (i: number) => (i === oddOne ? 'secret/unowned.ts' : `src/f${i}.ts`);
  return ({ path }: { path: string }) => {
    const page = Number(new URL(`http://x${path}`).searchParams.get('page') ?? '1');
    const from = (page - 1) * 100 + 1;
    const body = Array.from({ length: Math.max(0, Math.min(100, n - from + 1)) }, (_, k) => ({ filename: name(from + k), status: 'modified' }));
    const last = Math.ceil(n / 100);
    return { body, link: page < last ? `<https://api.github.com${R}/pulls/5/files?per_page=100&page=${page + 1}>; rel="next"` : undefined };
  };
}

async function prReport(n: number, o: { oddOne?: number; changedFiles?: number } = {}) {
  const fetch = mockFetch(acmeRoutes({ [`GET ${R}/pulls/5/files`]: filesRoute(n, o.oddOne), [`GET ${R}/contents/.github/CODEOWNERS?ref=main`]: file('/src/ @alice\n') }));
  const gh = new GitHub({ token: 't', userAgent: 'test', fetch });
  const api = new OwnersApi(gh, 'acme', 'app', { ownerType: 'Organization' });
  const loaded = await loadPr(api, { number: 5, baseRef: 'main', headSha: 'a'.repeat(40), trusted: true, changedFiles: o.changedFiles });
  return { report: await auditOwners({ repository: 'acme/app', ...loaded, api }), fetch };
}

describe('M11: every changed file up to GitHub maximum, and fail closed past it', () => {
  it('PoC: a 1,200-file PR whose unowned file is number 1,100 is caught', async () => {
    const { report, fetch } = await prReport(1200, { oddOne: 1100, changedFiles: 1200 });
    expect(fetch.calls.filter((c) => c.path.includes('/pulls/5/files')).length).toBe(12);
    expect(report.checkedFiles).toBe(1200);
    expect(report.unowned).toEqual(['secret/unowned.ts']);
    expect(report.filesNotChecked).toBeUndefined();
    expect(headline(report)).toBe('1 of 1200 changed files has no code owner');
    expect(report.ok).toBe(false);
  });

  it('more than 3,000 files: an error that says so, never "every changed file has a code owner"', async () => {
    const { report, fetch } = await prReport(3500, { changedFiles: 3500 });
    expect(fetch.calls.filter((c) => c.path.includes('/pulls/5/files')).length).toBe(30);
    expect(report.unowned).toEqual([]); // every listed file is owned...
    expect(report.ok).toBe(false); // ...but the rest were not checked
    expect(report.findings.find((f) => f.code === 'too-many-files')).toMatchObject({ severity: 'error', message: 'PR changes 3,500 files (GitHub listed 3,000); Owners cannot check all of them' });
    expect(headline(report)).toBe('PR changes 3,500 files (GitHub listed 3,000); Owners cannot check all of them');
    expect(headline(report)).not.toMatch(/every changed file/);
  });

  it('truncated without a total (the list went on past 30 pages, or stops at exactly 3,000)', async () => {
    const past = (await prReport(3100)).report;
    expect(headline(past)).toBe('PR changes more than 3,000 files; Owners cannot check all of them');
    expect(past.ok).toBe(false);
    const exact = (await prReport(3000)).report;
    expect(exact.findings.some((f) => f.code === 'too-many-files')).toBe(true);
  });

  it('changed_files larger than the list is enough on its own', async () => {
    const { report } = await prReport(10, { changedFiles: 11 });
    expect(headline(report)).toBe('PR changes 11 files (GitHub listed 10); Owners cannot check all of them');
  });
});

describe('M5: the example workflows keep the org token out of PR runs, which run the default branch file', () => {
  for (const name of ['owners.yml', 'owners-app-token.yml']) {
    it(name, () => {
      const text = readFileSync(join(ROOT, 'examples', name), 'utf8');
      const wf = parse(text) as { on: Record<string, unknown>; jobs: Record<string, { if?: string; environment?: string; steps: Array<{ uses?: string; with?: Record<string, string> }> }> };
      const pr = wf.jobs.pr!;
      expect(pr.if).toBe("github.event_name == 'pull_request_target'");
      expect(Object.keys(wf.on)).not.toContain('pull_request'); // the PR could edit that job
      expect(JSON.stringify(pr.steps)).not.toMatch(/checkout/);
      expect(JSON.stringify(pr)).not.toMatch(/secrets\.|org-token|create-github-app-token/);
      const audit = wf.jobs.audit!;
      expect(audit.if).not.toMatch(/pull_request/);
      expect(audit.if).toMatch(/schedule/);
      expect(audit.environment).toBe('mainfast-owners-audit');
      expect(audit.steps.at(-1)!.with!['org-token']).toBeTruthy();
      // nothing else in the file passes a secret
      expect(Object.keys(wf.jobs).sort()).toEqual(['audit', 'pr']);
    });
  }
});

describe('L18: PR-supplied CODEOWNERS patterns', () => {
  it('a GitLab range out of order ([z-a]) is a clear syntax problem, not a crash', () => {
    const co = parseCodeowners('/src/[z-a].ts @dev\n/docs/ @writer\n', 'CODEOWNERS', 'gitlab');
    expect(co.problems).toEqual([expect.objectContaining({ line: 1, message: expect.stringMatching(/range `z-a` is out of order.*GitLab ignores this line/) })]);
    expect(co.rules.map((r) => r.pattern)).toEqual(['/docs/']);
    expect(patternToRegExp('/src/[a-c].ts', 'gitlab').test('src/b.ts')).toBe(true);
  });

  it('nested `**/` matches in linear time on a deep path', () => {
    const m = patternToRegExp('a/**/b/**/c/**/d/**/e/**/f');
    // The old RegExp took ~5 s on 100 repetitions of this path and ~80 s on 200.
    const deep = `a/${'b/c/d/e/'.repeat(1000)}g`;
    const t0 = performance.now();
    expect(m.test(deep)).toBe(false);
    expect(m.test(`a/${'x/'.repeat(4000)}g`)).toBe(false);
    expect(performance.now() - t0).toBeLessThan(500);
    expect(m.test('a/b/c/d/e/f')).toBe(true);
    expect(m.test('a/1/b/2/3/c/d/e/4/f/deeper')).toBe(true);
    expect(m.test('a/b/c/d/e/fx')).toBe(false);
  });

  it('the linear matcher agrees with the RegExp it replaces', () => {
    const patterns = ['**/x/**/y', '/a/**/b/**', 'a/**/*.ts/**/z', '**/logs/**/*.log', 'src/**/test/**/', '**/[ab]/**/c'];
    const paths = ['x/y', 'q/x/r/y', 'a/b', 'a/q/b/r', 'a/q/b', 'a/k.ts/z', 'a/m/k.ts/n/z', 'logs/x/y.log', 'v/logs/y.log', 'src/test/a', 'src/p/test/q/r', 'src/test', 'a/c', 'b/x/c', 'q/c'];
    for (const dialect of ['github', 'gitlab'] as const)
      for (const p of patterns) {
        const m = patternToRegExp(p, dialect);
        const re = new RegExp(m.source);
        for (const path of paths) expect(m.test(path), `${dialect} ${p} ${path}`).toBe(re.test(path));
      }
  });
});
