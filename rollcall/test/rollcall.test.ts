import { readFileSync } from 'node:fs';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { audit, similarity } from '../src/audit.js';
import { CHECK_NAME } from '../src/brand.js';
import { main as cli } from '../src/cli.js';
import { collect } from '../src/collect.js';
import { parseConfig } from '../src/config.js';
import { createCheckRun } from '../src/publish.js';
import { codeBlock, toMarkdown, toText } from '../src/report.js';
import { FIXES } from '../src/audit.js';
import { issueBody } from '../src/publish.js';
import { ISSUE_MARKER } from '../src/brand.js';
import { GitHub } from '@mainfast/shared/github';
import { mockFetch, type MockRoute } from '@mainfast/shared/mockfetch';
import type { Snapshot } from '../src/types.js';
import { conditionOnPr, parseWorkflow, producersOf } from '../src/workflows.js';

const fixture = (name: string) => new URL(`./fixtures/${name}`, import.meta.url);
const routesJson = JSON.parse(readFileSync(fixture('acme-web.routes.json'), 'utf8')) as Record<string, unknown>;
const routes = (extra: Record<string, MockRoute> = {}) => ({
  ...Object.fromEntries(Object.entries(routesJson).map(([k, body]) => [k, { body }])),
  ...extra,
});
const gh = (fetch: ReturnType<typeof mockFetch>) => new GitHub({ token: 't', userAgent: 'test', fetch });
const now = () => new Date('2026-10-27T00:00:00Z');

async function acme(extra: Record<string, MockRoute> = {}) {
  const fetch = mockFetch(routes(extra));
  const snap = await collect({ gh: gh(fetch), owner: 'acme', repo: 'web', now });
  return { fetch, snap, report: audit(snap) };
}

const summary = (r: ReturnType<typeof audit>) => r.findings.map((f) => `${f.severity} ${f.code}${f.context ? ` ${f.context}` : ''}`).sort();

describe('collect + audit against fixture API responses', () => {
  it('finds every planted problem', async () => {
    const { fetch, report } = await acme();
    expect(fetch.calls.filter((c) => !c.matched)).toEqual([]);
    expect(report.branch).toBe('main');
    expect(report.sampledPulls).toEqual([108, 107, 106, 105, 104, 103, 102, 101]);
    expect(report.required.map((r) => r.context).sort()).toEqual(['build', 'ci/circleci: build', 'e2e', 'lint', 'test', 'typecheck']);
    expect(summary(report)).toEqual([
      'error matrix-name-mismatch test',
      'error never-ran ci/circleci: build',
      'error path-filtered e2e',
      'error renamed lint',
      'error skipped-as-success typecheck',
      'warning conditional-job typecheck',
      'warning merged-without e2e',
      'warning protection-drift',
      'warning protection-drift ci/circleci: build',
      'warning protection-drift e2e',
      'warning protection-drift lint',
      'warning protection-drift typecheck',
      'warning ruleset-not-enforced',
      'warning skips-when-needs-fail typecheck',
    ]);
    expect(report.ok).toBe(false);
  });

  it('explains each finding with evidence and a fix', async () => {
    const { report } = await acme();
    const f = (code: string) => report.findings.find((x) => x.code === code)!;
    expect(f('renamed').message).toContain('`eslint` first appears on exactly those PRs');
    expect(f('renamed').evidence).toEqual([108, 107, 106]);
    expect(f('skipped-as-success').evidence).toEqual([105]);
    expect(f('matrix-name-mismatch').message).toContain('`test (20)`');
    expect(f('path-filtered').message).toContain('web/**');
    expect(f('never-ran').message).toContain('No job in .github/workflows produces this name');
    expect(f('ruleset-not-enforced').message).toContain('`codeql`');
    expect(f('merged-without').evidence).toEqual([107, 105, 103, 101]);
    const typecheck = report.tallies.find((t) => t.context === 'typecheck')!;
    expect(typecheck).toMatchObject({ sampled: 8, passed: 7, skipped: 1, missing: 0, sources: ['ruleset "main protection"'] });
  });

  it('renders a check-run summary and a JSON-safe report', async () => {
    const { report } = await acme();
    const md = toMarkdown(report);
    expect(md).toContain('| `typecheck` | ruleset "main protection" | 7/8 | 1 |');
    expect(md).toContain('5 errors, 9 warnings in 6 required checks');
    expect(JSON.parse(JSON.stringify(report)).findings).toHaveLength(14);
  });

  it('keeps going with notes when the token cannot read rulesets or protection', async () => {
    const { report } = await acme({
      'GET /repos/acme/web/rules/branches/main': { status: 403, body: { message: 'Resource not accessible by integration' } },
      'GET /repos/acme/web/rulesets': { status: 403, body: { message: 'Resource not accessible by integration' } },
    });
    expect(report.notes.some((n) => n.includes('rules/branches/main: 403'))).toBe(true);
    expect(report.required.map((r) => r.context)).not.toContain('typecheck');
    expect(report.findings.some((f) => f.code === 'protection-drift')).toBe(false);
  });

  it('says a free-plan private repository was not audited, and does not blame the token', async () => {
    const upgrade = { status: 403, body: { message: 'Upgrade to GitHub Pro or make this repository public to enable this feature.' } };
    const { report } = await acme({ 'GET /repos/acme/web/rules/branches/main': upgrade, 'GET /repos/acme/web/rulesets': upgrade });
    const note = report.notes.find((n) => n.includes('rules/branches/main: 403'));
    expect(note).toContain('not available on this GitHub plan');
    expect(note).not.toContain('token lacks permission');
    const md = toMarkdown({ ...report, required: [], tallies: [], findings: [] }); // the fixture also has classic protection
    expect(md).toContain('**Not audited:**');
    expect(md).not.toContain('No required status checks found');
    expect(md).not.toContain('report as intended');
  });

  it('falls back to the protection endpoint when "Get a branch" omits the checks', async () => {
    const { report, fetch } = await acme({
      'GET /repos/acme/web/branches/main': { body: { name: 'main', protected: true, protection: { enabled: true } } },
      'GET /repos/acme/web/branches/main/protection/required_status_checks': {
        body: { url: 'x', strict: true, contexts: ['build'], checks: [{ context: 'build', app_id: 15368 }], contexts_url: 'x' },
      },
    });
    expect(fetch.calls.some((c) => c.path.endsWith('/protection/required_status_checks'))).toBe(true);
    expect(report.required.find((r) => r.context === 'build')!.sources.map((s) => s.kind)).toEqual(['classic', 'ruleset']);
  });

  it('follows Link pagination for check runs', async () => {
    const sha = (108).toString(16).padStart(40, '0');
    const page1 = routesJson[`GET /repos/acme/web/commits/${sha}/check-runs`] as { check_runs: unknown[] };
    const { snap } = await acme({
      [`GET /repos/acme/web/commits/${sha}/check-runs?filter=latest&per_page=100`]: {
        body: { total_count: 99, check_runs: page1.check_runs.slice(0, 2) },
        headers: { link: `<https://api.github.com/repos/acme/web/commits/${sha}/check-runs?filter=latest&per_page=100&page=2>; rel="next"` },
      },
      [`GET /repos/acme/web/commits/${sha}/check-runs?filter=latest&per_page=100&page=2`]: { body: { total_count: 99, check_runs: page1.check_runs.slice(2) } },
    });
    expect(snap.pulls[0]!.checkRuns).toHaveLength(page1.check_runs.length);
  });

  it('posts a completed check run with the summary', async () => {
    const { report } = await acme();
    const fetch = mockFetch({ 'POST /repos/acme/web/check-runs': { status: 201, body: { id: 7 } } });
    const id = await createCheckRun(gh(fetch), 'acme', 'web', 'abc', report, 'error');
    expect(id).toBe(7);
    const body = fetch.calls[0]!.body;
    expect(body).toMatchObject({ name: CHECK_NAME, head_sha: 'abc', status: 'completed', conclusion: 'failure' });
    expect(body.output.summary.length).toBeLessThanOrEqual(65535);
    const neutral = await createCheckRun(gh(fetch), 'acme', 'web', 'abc', report, 'never');
    expect(neutral).toBe(7);
    expect(fetch.calls[1]!.body.conclusion).toBe('neutral');
  });
});

function snapshot(partial: Partial<Snapshot>): Snapshot {
  return { repository: 'o/r', branch: 'main', collectedAt: 'now', classic: null, branchRules: [], rulesets: [], pulls: [], workflows: [], ...partial };
}
const run = (name: string, conclusion: any = 'success', appId = 15368) => ({ id: 1, name, head_sha: 's', status: 'completed' as const, conclusion, app: { id: appId, slug: appId === 15368 ? 'github-actions' : 'other-ci' } });

describe('audit rules in isolation', () => {
  it('flags a required check pinned to another app', () => {
    const r = audit(
      snapshot({
        classic: { contexts: ['build'], checks: [{ context: 'build', app_id: 15368 }] },
        pulls: [{ number: 1, title: '', headSha: 's', checkRuns: [run('build', 'success', 4242)], statuses: [] }],
      }),
    );
    expect(summary(r)).toEqual(['error app-mismatch build']);
  });

  it('flags a required Mainfast check with no expected source, and not one pinned to an app', () => {
    const pulls = [{ number: 1, title: '', headSha: 's', checkRuns: [run('Mainfast Intact')], statuses: [{ context: 'mainfast/migrations', state: 'success' as const }] }];
    const any = audit(
      snapshot({
        branchRules: [{ type: 'required_status_checks', ruleset_id: 9, parameters: { required_status_checks: [{ context: 'Mainfast Intact' }, { context: 'mainfast/migrations', integration_id: null }, { context: 'build' }] } }] as any,
        pulls,
      }),
    );
    const unpinned = any.findings.filter((f) => f.code === 'unpinned-source');
    expect(unpinned.map((f) => f.context)).toEqual(['Mainfast Intact', 'mainfast/migrations']);
    expect(unpinned[0]!.severity).toBe('warning');
    expect(unpinned[0]!.hint).toContain('15368');
    expect(unpinned[0]!.hint).toContain('5655650');
    const pinned = audit(
      snapshot({
        branchRules: [{ type: 'required_status_checks', ruleset_id: 9, parameters: { required_status_checks: [{ context: 'Mainfast Intact', integration_id: 15368 }, { context: 'mainfast/migrations', integration_id: 15368 }] } }] as any,
        pulls,
      }),
    );
    expect(pinned.findings.filter((f) => f.code === 'unpinned-source')).toEqual([]);
  });

  describe('a path-filtered required check', () => {
    const docs = { path: '.github/workflows/docs.yml', text: 'on: {pull_request: {paths: ["docs/**"]}}\njobs:\n  docs-check:\n    runs-on: x\n' };
    const pr = (number: number, names: string[]) => ({ number, title: '', headSha: 's', state: 'merged' as const, mergedAt: `2026-01-0${number}T00:00:00Z`, checkRuns: names.map((n) => run(n)), statuses: [] });
    const pulls = [pr(3, ['other']), pr(2, ['other']), pr(1, ['docs-check', 'other'])];
    const base = { classic: { contexts: ['docs-check'], checks: [] }, pulls };

    it('is explained by the filter, not reported as stopped', () => {
      expect(summary(audit(snapshot({ ...base, workflows: [docs] })))).toEqual(['error path-filtered docs-check', 'warning merged-without docs-check']);
    });

    it('is still reported as stopped when no workflow produces it any more', () => {
      expect(summary(audit(snapshot({ ...base, workflows: [] })))).toEqual(['error stopped-reporting docs-check']);
    });

    it('is still reported as stopped when the workflow has no path filter', () => {
      const plain = { ...docs, text: 'on: pull_request\njobs:\n  docs-check:\n    runs-on: x\n' };
      expect(summary(audit(snapshot({ ...base, workflows: [plain] })))).toEqual(['error stopped-reporting docs-check']);
    });

    it('is still reported as renamed when a similar name took over', () => {
      const renamed = [pr(3, ['docs-checks']), pr(2, ['docs-checks']), pr(1, ['docs-check'])];
      const r = audit(snapshot({ ...base, pulls: renamed, workflows: [docs] }));
      expect(summary(r)).toContain('error renamed docs-check');
      expect(summary(r)).not.toContain('error stopped-reporting docs-check');
    });
  });

  describe('app pins across branch protection and rulesets', () => {
    const both = (classicPin: number | undefined, rulesetPin: number | undefined) =>
      snapshot({
        classic: { contexts: ['build'], checks: [classicPin === undefined ? { context: 'build' } : { context: 'build', app_id: classicPin }] } as any,
        branchRules: [{ type: 'required_status_checks', ruleset_id: 9, parameters: { required_status_checks: [rulesetPin === undefined ? { context: 'build' } : { context: 'build', integration_id: rulesetPin }] } }] as any,
        rulesets: [{ id: 9, name: 'r', enforcement: 'active', rules: [] }] as any,
        pulls: [{ number: 1, title: '', headSha: 's', checkRuns: [run('build')], statuses: [] }],
      });

    it('does not call the pin GitHub adds to a classic check drift', () => {
      expect(summary(audit(both(15368, undefined)))).toEqual([]);
    });

    it('does not call a ruleset pin with no classic pin drift', () => {
      expect(summary(audit(both(undefined, 15368)))).toEqual([]);
    });

    it('reports two pins that disagree', () => {
      const r = audit(both(15368, 4242));
      expect(summary(r)).toContain('warning protection-drift build');
      expect(r.findings.find((f) => f.code === 'protection-drift')!.message).toContain('pinned to different apps');
    });
  });

  it('flags a required job whose workflow only runs on push, or not for PRs into this branch', () => {
    const wf = (on: string) => ({ path: '.github/workflows/x.yml', text: `on: ${on}\njobs:\n  build:\n    runs-on: x\n` });
    const base = { classic: { contexts: ['build'], checks: [] }, pulls: [{ number: 1, title: '', headSha: 's', checkRuns: [run('build')], statuses: [] }] };
    expect(summary(audit(snapshot({ ...base, workflows: [wf('push')] })))).toEqual(['error not-on-pull-request build']);
    expect(summary(audit(snapshot({ ...base, workflows: [wf('{pull_request: {branches: [release/*]}}')] })))).toEqual(['error branch-filtered build']);
    expect(summary(audit(snapshot({ ...base, workflows: [wf('{pull_request: {branches: [main, release/*]}}')] })))).toEqual([]);
  });

  it('accepts a gate job with if: always()', () => {
    const text = `on: pull_request\njobs:\n  a:\n    runs-on: x\n  gate:\n    needs: [a]\n    if: always()\n    runs-on: x\n`;
    const r = audit(
      snapshot({
        classic: { contexts: ['gate'], checks: [] },
        workflows: [{ path: '.github/workflows/g.yml', text }],
        pulls: [{ number: 1, title: '', headSha: 's', checkRuns: [run('gate')], statuses: [] }],
      }),
    );
    expect(r.findings).toEqual([]);
  });

  it('counts commit statuses, and both must pass when a status and a check share a name', () => {
    const r = audit(
      snapshot({
        classic: { contexts: ['ci'], checks: [] },
        pulls: [
          { number: 2, title: '', headSha: 's', checkRuns: [run('ci')], statuses: [{ context: 'ci', state: 'failure' }] },
          { number: 1, title: '', headSha: 's', checkRuns: [], statuses: [{ context: 'ci', state: 'success' }] },
        ],
      }),
    );
    expect(r.tallies[0]).toMatchObject({ passed: 1, failed: 1 });
    expect(summary(r)).toEqual(['warning merged-with-failure ci']);
  });

  it('ignores its own check and configured contexts; with no PRs only static checks run', () => {
    const r = audit(snapshot({ classic: { contexts: [CHECK_NAME, 'legacy'], checks: [] } }), { ignore: ['legacy'] });
    expect(r.required).toEqual([]);
    expect(r.notes).toContain('no merged or open PRs into this branch were found; only static checks ran');
  });

  it('parses workflow job names into check-run patterns', () => {
    const w = parseWorkflow({
      path: 'w.yml',
      text: `on: [pull_request, push]\njobs:\n  t:\n    name: Test on \${{ matrix.os }}\n    strategy: {matrix: {os: [a, b]}}\n  m:\n    strategy: {matrix: {v: [1]}}\n  call:\n    name: Deploy\n    uses: ./.github/workflows/deploy.yml\n`,
    });
    expect(w.prTriggers).toEqual([{ event: 'pull_request' }]);
    expect(w.jobs.map((j) => j.display)).toEqual(['Test on …', 'm (…)', 'Deploy / …']);
    expect(producersOf('Test on a', [w]).map((j) => j.id)).toEqual(['t']);
    expect(producersOf('Test on ubuntu', [w])).toEqual([]);
    expect(producersOf('m (1)', [w]).map((j) => j.id)).toEqual(['m']);
    expect(producersOf('Deploy / prod', [w]).map((j) => j.id)).toEqual(['call']);
    expect(producersOf('m', [w])).toEqual([]);
    expect(similarity('lint', 'eslint')).toBeGreaterThan(0.6);
  });

  it('validates config', () => {
    expect(parseConfig('rollcall:\n  pulls: 5\n  ignore: [x]\n')).toMatchObject({ pulls: 5, ignore: ['x'] });
    expect(() => parseConfig('rollcall:\n  pulls: 500\n')).toThrow(/1..100/);
  });
});

describe('cli', () => {
  it('audits a saved snapshot offline and exits 1 on errors', async () => {
    const { snap } = await acme();
    const dir = mkdtempSync(join(tmpdir(), 'rollcall-'));
    const file = join(dir, 'snap.json');
    writeFileSync(file, JSON.stringify(snap));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const code = await cli(['audit', '--snapshot', file, '--format', 'json']);
    const out = JSON.parse(String(log.mock.calls[0]![0]));
    log.mockRestore();
    expect(code).toBe(1);
    expect(out.findings).toHaveLength(14);
  });
});

const pr = (number: number, checkRuns: any[], extra: Record<string, unknown> = {}) => ({ number, title: '', headSha: 's', checkRuns, statuses: [], ...extra });
const pendingRun = (name: string, status = 'in_progress') => ({ id: 2, name, head_sha: 's', status, conclusion: null, app: { id: 15368, slug: 'github-actions' } });

describe('merged and open PRs', () => {
  it('samples open PRs too, newest first; skipped on an open PR counts, a failing open PR is not a bypass', async () => {
    const sha = (n: number) => n.toString(16).padStart(40, '0');
    const runs = (n: number, list: Array<[string, string]>) => ({ total_count: list.length, check_runs: list.map(([name, conclusion], i) => ({ id: n * 10 + i, name, head_sha: sha(n), status: 'completed', conclusion, app: { id: 15368, slug: 'github-actions' } })) });
    const open = [
      { number: 120, title: 'Open 120', state: 'open', head: { sha: sha(120) }, merged_at: null, updated_at: '2026-10-20T00:00:00Z' },
      { number: 121, title: 'Open 121', state: 'open', head: { sha: sha(121) }, merged_at: null, updated_at: '2026-10-21T00:00:00Z' },
      { number: 122, title: 'Open 122 (CI not started)', state: 'open', head: { sha: sha(122) }, merged_at: null, updated_at: '2026-10-22T00:00:00Z' },
    ];
    const ok: Array<[string, string]> = [['build', 'success'], ['test (20)', 'success'], ['eslint', 'success'], ['typecheck', 'success']];
    const { snap, report } = await acme({
      'GET /repos/acme/web/pulls?state=open&base=main&sort=updated&direction=desc': { body: open },
      [`GET /repos/acme/web/commits/${sha(120)}/check-runs`]: { body: runs(120, [['build', 'failure'], ['test (20)', 'success'], ['eslint', 'success'], ['typecheck', 'skipped']]) },
      [`GET /repos/acme/web/commits/${sha(121)}/check-runs`]: { body: runs(121, ok) },
      [`GET /repos/acme/web/commits/${sha(122)}/check-runs`]: { body: { total_count: 0, check_runs: [] } },
      [`GET /repos/acme/web/commits/${sha(120)}/status`]: { body: { statuses: [] } },
      [`GET /repos/acme/web/commits/${sha(121)}/status`]: { body: { statuses: [] } },
      [`GET /repos/acme/web/commits/${sha(122)}/status`]: { body: { statuses: [] } },
    });
    expect(snap.pulls.map((p) => p.number)).toEqual([121, 120, 108, 107, 106, 105, 104, 103, 102, 101]);
    expect(report.sampledOpen).toEqual([121, 120]);
    expect(report.sampledPulls).toEqual([108, 107, 106, 105, 104, 103, 102, 101]);
    expect(report.notes).toContain('1 open PR had no check runs or statuses on its head yet and was not counted');
    const f = (code: string, ctx: string) => report.findings.find((x) => x.code === code && x.context === ctx);
    expect(f('skipped-as-success', 'typecheck')!.evidence).toEqual([120, 105]);
    expect(f('merged-with-failure', 'build')).toBeUndefined();
    expect(f('renamed', 'lint')!.evidence).toEqual([108, 107, 106]);
    expect(report.tallies.find((t) => t.context === 'build')).toMatchObject({ sampled: 10, open: 2, failed: 1 });
  });

  it('a check that finished after the merge counts as merged-while-pending; a re-run after the merge does not', () => {
    const timed = (conclusion: string, started: string, completed: string) => ({ ...run('build', conclusion), started_at: `2026-01-01T${started}Z`, completed_at: `2026-01-01T${completed}Z` });
    const mergedAt = '2026-01-01T10:00:00Z';
    const r = audit(
      snapshot({
        classic: { contexts: ['build'], checks: [] },
        pulls: [
          pr(4, [timed('success', '09:59:00', '10:02:00')], { mergedAt }),
          pr(3, [timed('failure', '09:59:00', '10:02:00')], { mergedAt }),
          pr(2, [timed('success', '10:30:00', '10:32:00')], { mergedAt }),
          pr(1, [timed('success', '09:50:00', '10:00:00')], { mergedAt }),
        ],
      }),
    );
    expect(summary(r)).toEqual(['warning merged-while-pending build']);
    expect(r.findings[0]?.evidence).toEqual([4, 3]);
  });

  it('a check still pending (or stale) at merge time is merged-while-pending, not merged-with-failure', () => {
    const r = audit(
      snapshot({
        classic: { contexts: ['build'], checks: [] },
        pulls: [
          pr(4, [pendingRun('build')]),
          pr(3, [{ ...run('build'), conclusion: 'stale' }]),
          pr(2, [run('build', 'failure')]),
          pr(1, [], { statuses: [{ context: 'build', state: 'pending' }] }),
          pr(5, [pendingRun('build', 'queued')], { state: 'open' }),
        ],
      }),
    );
    expect(summary(r)).toEqual(['warning merged-while-pending build', 'warning merged-with-failure build']);
    const f = (code: string) => r.findings.find((x) => x.code === code)!;
    expect(f('merged-while-pending').evidence).toEqual([4, 3, 1]);
    expect(f('merged-with-failure').evidence).toEqual([2]);
    expect(r.tallies[0]).toMatchObject({ pending: 4, failed: 1, open: 1 });
  });

  it('a check run for another commit is stale evidence and does not count for the head', () => {
    const r = audit(snapshot({ classic: { contexts: ['build'], checks: [] }, pulls: [pr(1, [{ ...run('build'), head_sha: 'other' }])] }));
    expect(r.tallies[0]).toMatchObject({ missing: 1, passed: 0 });
  });

  it('every finding carries a one-line fix', async () => {
    const { report } = await acme();
    for (const f of report.findings) expect(f.hint, f.code).toBeTruthy();
    for (const code of ['never-ran', 'renamed', 'stopped-reporting', 'matrix-name-mismatch', 'skipped-as-success', 'path-filtered', 'branch-filtered', 'not-on-pull-request', 'app-mismatch', 'required-workflow-missing', 'conditional-job', 'skips-when-needs-fail', 'neutral-as-success', 'merged-without', 'merged-with-failure', 'merged-while-pending', 'protection-drift', 'ruleset-not-enforced', 'unpinned-source', 'ambiguous-name', 'workflow-unparsable'])
      expect(FIXES[code], code).toBeTruthy();
  });
});

describe('untrusted text is escaped everywhere it is rendered', () => {
  const evil = 'ci --> <!-- mainfast-rollcall:sticky --> @acme/admins | [x](https://evil.example) `rm`';
  const hostile = () =>
    audit(
      snapshot({
        repository: 'acme/web',
        branch: 'main<img src=x>@root',
        classic: { contexts: [evil, 'lint'], checks: [] },
        branchRules: [{ type: 'required_status_checks', ruleset_id: 9, parameters: { required_status_checks: [{ context: evil }] } }],
        rulesets: [
          { id: 9, name: 'r <!-- @acme/sec', enforcement: 'active' },
          { id: 10, name: '@acme/team trial', enforcement: 'evaluate', rules: [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: '<script>@bob' }] } }] },
        ],
        workflows: [{ path: '.github/workflows/w.yml', text: `on: push\njobs:\n  x:\n    name: "${evil.replace(/"/g, '')}"\n    if: github.actor != '@eve|x'\n    runs-on: x\n` }],
        pulls: [pr(1, [run('elint @carol <b>')])],
        notes: ['GET /x: 403 <!-- @dave'],
      }),
    );

  // Code spans are inert on GitHub (no HTML, no mentions, no links inside), so look at the rest.
  const outsideCode = (md: string) => md.replace(/(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g, '');
  const check = (md: string) => {
    const text = outsideCode(md.replace(new RegExp(`^${ISSUE_MARKER}\\n`), ''));
    // the only HTML comment is our own marker at the very start of the issue body
    expect(text).not.toContain('<!--');
    expect(text).not.toMatch(/<(img|script|b)\b/);
    expect(text).not.toMatch(/@(acme|root|bob|carol|dave|eve)/);
    expect(text).not.toMatch(/(?<!\\)\[x\]\(https/);
  };

  it('in the job / check-run summary and the tracking issue', () => {
    const r = hostile();
    expect(r.findings.length).toBeGreaterThan(0);
    check(toMarkdown(r, { runUrl: 'https://github.com/acme/web/actions/runs/1' }));
    check(issueBody(r));
    const rows = toMarkdown(r).split('\n').filter((l) => l.startsWith('| error') || l.startsWith('| warning'));
    for (const row of rows) expect(row.replace(/\\\|/g, '').split('|').length).toBe(6);
  });

  it('in the check-run JSON block and plain text', () => {
    const block = codeBlock('{"name":"a ```` b"}', 'json');
    expect(block.startsWith('`````json\n')).toBe(true);
    expect(toText(hostile())).not.toMatch(/[\u0000-\u0008\u001b]/);
  });

  it('an unsafe run URL is dropped', () => {
    expect(toMarkdown(hostile(), { runUrl: 'javascript:alert(1)' })).not.toContain('javascript:');
  });
});

// Regressions from the public-repo benchmark of 7 Nov 2026.
describe('false positives found on real repositories', () => {
  const at = '2026-11-07T00:00:00Z';
  const checkRun = (name: string) => ({ id: 1, name, head_sha: 's', status: 'completed' as const, conclusion: 'success' as const, started_at: at, completed_at: at, app: { id: 15368, slug: 'github-actions' } });
  const merged = (number: number, names: string[], mergedAt = `2026-11-0${number}T00:00:00Z`) => ({ number, title: '', headSha: 's', state: 'merged' as const, mergedAt, checkRuns: names.map(checkRun), statuses: [] });
  const open = (number: number, names: string[], updatedAt = '2026-11-07T00:00:00Z') => ({ number, title: '', headSha: 's', state: 'open' as const, mergedAt: null, updatedAt, checkRuns: names.map(checkRun), statuses: [] });
  const snap = (over: Partial<Snapshot>): Snapshot => ({ repository: 'a/b', branch: 'main', collectedAt: at, classic: undefined, branchRules: [], rulesets: [], pulls: [], workflows: [], notes: [], ...over } as Snapshot);
  const codes = (r: ReturnType<typeof audit>, ctx?: string) => r.findings.filter((f) => !ctx || f.context === ctx).map((f) => `${f.severity} ${f.code}`);

  describe('a job named only by an expression (PostHog terragrunt, cpython jit)', () => {
    const wf = { path: '.github/workflows/jit.yml', text: 'on: {pull_request: {paths: ["jit/**"]}}\njobs:\n  jit:\n    name: ${{ matrix.target }}\n    needs: [setup]\n    if: needs.setup.outputs.go == "true"\n    strategy: {matrix: "${{ fromJson(needs.setup.outputs.t) }}"}\n    runs-on: x\n  setup:\n    runs-on: x\n' };

    it('produces no required check, so it is blamed for none', () => {
      expect(producersOf('Semgrep Checks Pass', [parseWorkflow(wf)])).toEqual([]);
      const r = audit(snap({ classic: { contexts: ['Semgrep Checks Pass'], checks: [] }, workflows: [wf], pulls: [merged(1, ['Semgrep Checks Pass'])] }));
      expect(r.findings).toEqual([]);
    });

    it('treats an expression with only punctuation around it the same way', () => {
      const j = parseWorkflow({ path: 'w.yml', text: 'on: pull_request\njobs:\n  a:\n    name: "${{ matrix.a }} / ${{ matrix.b }}"\n    runs-on: x\n' }).jobs[0]!;
      expect(j.opaque).toBe(true);
    });

    it('still matches a name with literal text around the expression', () => {
      const w = parseWorkflow({ path: 'w.yml', text: 'on: pull_request\njobs:\n  a:\n    name: test-${{ matrix.os }}\n    runs-on: x\n' });
      expect(producersOf('test-linux', [w]).map((j) => j.id)).toEqual(['a']);
      expect(producersOf('lint', [w])).toEqual([]);
    });

    it('is named when a required check never ran, because it may be the producer', () => {
      const r = audit(snap({ classic: { contexts: ['Zebra'], checks: [] }, workflows: [wf], pulls: [merged(1, ['other'])] }));
      expect(r.findings.find((f) => f.code === 'never-ran')!.message).toContain('`.github/workflows/jit.yml` job `jit` take their name from an expression');
    });
  });

  describe('open PRs and stopped-reporting (supabase)', () => {
    const base = { classic: { contexts: ['ci'], checks: [] } };

    it('does not read open PRs as stopped while merges keep reporting the check', () => {
      const pulls = [open(9, ['lint']), open(8, ['lint']), merged(3, ['ci']), merged(2, ['ci'])];
      expect(codes(audit(snap({ ...base, pulls })), 'ci')).toEqual([]);
    });

    it('still reports merged PRs that stopped, and names only those', () => {
      const pulls = [open(9, ['lint']), merged(3, ['lint']), merged(2, ['lint']), merged(1, ['ci', 'lint'])];
      const f = audit(snap({ ...base, pulls })).findings.find((x) => x.code === 'stopped-reporting')!;
      expect(f.severity).toBe('error');
      expect(f.evidence).toEqual([3, 2]);
      expect(f.message).toContain('after reporting on 1 older ones');
    });

    it('warns when open PRs lack the check and nothing has merged for a week: it may be blocking them', () => {
      const pulls = [open(9, ['lint']), open(8, ['lint']), merged(1, ['ci'], '2026-10-20T00:00:00Z')];
      const f = audit(snap({ ...base, pulls })).findings.find((x) => x.code === 'stopped-reporting')!;
      expect(f.severity).toBe('warning');
      expect(f.evidence).toEqual([9, 8]);
    });

    it('reports a rename on merged PRs, and open PRs do not hide it', () => {
      const pulls = [open(9, ['other']), merged(3, ['eslint']), merged(2, ['eslint']), merged(1, ['lint'])];
      const r = audit(snap({ classic: { contexts: ['lint'], checks: [] }, pulls }));
      expect(r.findings.find((x) => x.code === 'renamed')!.evidence).toEqual([3, 2]);
    });
  });

  describe('a ruleset not enforced, and the branch it targets (cpython, next.js)', () => {
    const rs = (conditions: unknown, over = {}) => ({ id: 7, name: 'r', target: 'branch', enforcement: 'evaluate', conditions, rules: [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'ci' }] } }], ...over });
    const found = (ruleset: unknown, branch = 'main', defaultBranch: string | undefined = 'main') =>
      audit(snap({ branch, defaultBranch, rulesets: [ruleset] as Snapshot['rulesets'] })).findings.some((f) => f.code === 'ruleset-not-enforced');

    it('ignores a ruleset aimed at another branch', () => {
      expect(found(rs({ ref_name: { include: ['refs/heads/3.10', 'refs/heads/3.15'] } }))).toBe(false);
      expect(found(rs({ ref_name: { include: ['~DEFAULT_BRANCH'] } }), 'release', 'main')).toBe(false);
      expect(found(rs({ ref_name: { include: ['~ALL'], exclude: ['refs/heads/main'] } }))).toBe(false);
      expect(found(rs({ ref_name: { include: ['refs/heads/release/*'] } }))).toBe(false);
      expect(found(rs({ ref_name: { include: ['~ALL'] } }, { target: 'tag' }))).toBe(false);
    });

    it('still reports one that covers the audited branch', () => {
      expect(found(rs({ ref_name: { include: ['refs/heads/main'] } }))).toBe(true);
      expect(found(rs({ ref_name: { include: ['~DEFAULT_BRANCH'] } }))).toBe(true);
      expect(found(rs({ ref_name: { include: ['~ALL'], exclude: ['refs/heads/dev'] } }))).toBe(true);
      expect(found(rs({ ref_name: { include: ['refs/heads/r*'] } }), 'release')).toBe(true);
      expect(found(rs({ ref_name: { include: ['refs/heads/release/**/*'] } }), 'release/a/b')).toBe(true);
      expect(found(rs({ ref_name: { include: ['~DEFAULT_BRANCH'] } }), 'main', undefined)).toBe(true);
      expect(found(rs(undefined))).toBe(true);
    });
  });

  describe('a reusable workflow (workflow_call)', () => {
    const called = { path: '.github/workflows/lib.yml', text: 'on: workflow_call\njobs:\n  build:\n    runs-on: x\n' };
    const caller = { path: '.github/workflows/ci.yml', text: 'on: pull_request\njobs:\n  all:\n    uses: ./.github/workflows/lib.yml\n' };

    it('is not blamed for lacking a pull_request trigger: that lives in the caller', () => {
      const r = audit(snap({ classic: { contexts: ['all / build'], checks: [] }, workflows: [called, caller], pulls: [merged(1, ['all / build'])] }));
      expect(r.findings).toEqual([]);
      expect(r.tallies[0]!.producers).toEqual(['.github/workflows/ci.yml#all']);
    });

    it('does not count as producing a check under its own job name', () => {
      expect(producersOf('build', [parseWorkflow(called)])).toEqual([]);
    });

    it('still reports a workflow with another non-PR trigger', () => {
      const pushed = { path: 'p.yml', text: 'on: {push: {}, workflow_call: {}}\njobs:\n  build:\n    runs-on: x\n' };
      const r = audit(snap({ classic: { contexts: ['build'], checks: [] }, workflows: [pushed], pulls: [merged(1, ['build'])] }));
      expect(codes(r)).toContain('error not-on-pull-request');
    });
  });

  describe('second pass of the benchmark', () => {
    it('reads the listed matrix values, so home-assistant `Check ${{ matrix.file }}` is not `Check all requirements`', () => {
      const w = parseWorkflow({ path: 'ci.yml', text: 'on: pull_request\njobs:\n  hadolint:\n    name: Check ${{ matrix.file }}\n    strategy: {matrix: {file: [Dockerfile, Dockerfile.dev]}}\n    runs-on: x\n' });
      expect(producersOf('Check all requirements', [w])).toEqual([]);
      expect(producersOf('Check Dockerfile.dev', [w]).map((j) => j.id)).toEqual(['hadolint']);
    });

    it('does not trust listed matrix values when include is computed or has odd rows', () => {
      for (const include of ['"${{ fromJson(env.more) }}"', '[unit]', '[null]']) {
        const w = parseWorkflow({ path: 'ci.yml', text: `on: pull_request\njobs:\n  a:\n    name: Check \${{ matrix.n }}\n    strategy: {matrix: {n: [x], include: ${include}}}\n    runs-on: x\n` });
        expect(producersOf('Check y', [w]).map((j) => j.id), include).toEqual(['a']);
      }
    });

    it('a name that is only a listed matrix value is known, not opaque', () => {
      const w = parseWorkflow({ path: 'ci.yml', text: 'on: pull_request\njobs:\n  a:\n    name: ${{ matrix.n }}\n    strategy: {matrix: {include: [{n: unit}, {n: e2e}]}}\n    runs-on: x\n' });
      expect(w.jobs[0]!.opaque).toBe(false);
      expect(producersOf('e2e', [w]).map((j) => j.id)).toEqual(['a']);
      expect(producersOf('lint', [w])).toEqual([]);
    });

    describe('conditions that cannot be false on a PR', () => {
      const yes = (cond: string, events = ['pull_request']) => conditionOnPr(cond, events, 'python/cpython');
      it('knows the event, repository and inputs (prometheus, cpython, mlflow, home-assistant)', () => {
        expect(yes("github.event_name == 'pull_request'")).toBe(true);
        expect(yes("github.repository_owner == 'python'")).toBe(true);
        expect(yes("github.event_name != 'schedule' || github.repository == 'python/cpython'")).toBe(true);
        expect(yes("!(github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v2.')) && !(github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v3.'))")).toBe(true);
        expect(yes("github.event.inputs.pylint-only != 'true'\n&& github.event.inputs.mypy-only != 'true'\n")).toBe(true);
        expect(yes("${{ github.event_name != 'schedule' }}")).toBe(true);
      });

      it('leaves real conditions unknown or false', () => {
        expect(yes("needs.changes.outputs.python == 'true'")).toBeUndefined();
        expect(yes("!contains(github.event.pull_request.labels.*.name, 'ci-ignore')")).toBeUndefined();
        expect(yes("github.event_name == 'workflow_dispatch' || github.event.pull_request.draft == false")).toBeUndefined();
        expect(yes("github.event_name == 'pull_request'", ['pull_request', 'merge_group'])).toBeUndefined();
        expect(yes("github.repository == 'someone/else'")).toBe(false);
      });

      it('drops conditional-job only when the condition always holds', () => {
        const job = (cond: string) => ({ path: 'c.yml', text: `on: pull_request\njobs:\n  ci:\n    if: ${cond}\n    runs-on: x\n` });
        const run = (cond: string) => codes(audit(snap({ repository: 'python/cpython', classic: { contexts: ['ci'], checks: [] }, workflows: [job(cond)], pulls: [merged(1, ['ci'])] })));
        expect(run("github.repository_owner == 'python'")).toEqual([]);
        expect(run("needs.x.outputs.go == 'true'")).toEqual(['warning conditional-job']);
      });
    });

    describe('more than one job produces the check', () => {
      const ctx = { classic: { contexts: ['lint'], checks: [] }, pulls: [merged(1, ['lint'])] };
      const filtered = { path: 'a.yml', text: 'on: {pull_request: {paths: ["a/**"]}}\njobs:\n  lint:\n    runs-on: x\n' };
      const plain = { path: 'b.yml', text: 'on: pull_request\njobs:\n  lint:\n    runs-on: x\n' };

      it('a filter on one does not stop the check reporting when another has none (mastodon)', () => {
        expect(codes(audit(snap({ ...ctx, workflows: [filtered, plain] })))).toEqual(['warning ambiguous-name']);
      });

      it('still reports path-filtered when every producer is filtered', () => {
        expect(codes(audit(snap({ ...ctx, workflows: [filtered] })))).toEqual(['error path-filtered']);
      });

      it('an expression-named job explains a check that reports on most PRs (mlflow lint)', () => {
        const opaque = { path: 'c.yml', text: "on: pull_request\njobs:\n  x:\n    name: ${{ matrix.os == 'm' && 'a' || 'lint' }}\n    runs-on: x\n" };
        const seen = audit(snap({ ...ctx, pulls: [merged(2, ['lint']), merged(1, ['other'])], workflows: [filtered, opaque] }));
        expect(codes(seen)).not.toContain('error path-filtered');
      });

      it('a merge-queue-only job and a PR job never report on one commit', () => {
        const queue = { path: 'q.yml', text: 'on: {merge_group: {}}\njobs:\n  lint:\n    runs-on: x\n' };
        expect(codes(audit(snap({ ...ctx, workflows: [queue, plain] })))).toEqual([]);
      });

      it('still warns when a queue job can also be started by hand on any commit (cal.com)', () => {
        const queue = { path: 'q.yml', text: 'on: {merge_group: {}, workflow_dispatch: {}}\njobs:\n  lint:\n    runs-on: x\n' };
        expect(codes(audit(snap({ ...ctx, workflows: [queue, plain] })))).toEqual(['warning ambiguous-name']);
      });

      it('warns about a push workflow that can report the required name on a PR commit', () => {
        const pushed = { path: 'p.yml', text: 'on: push\njobs:\n  lint:\n    runs-on: x\n' };
        expect(codes(audit(snap({ ...ctx, workflows: [pushed, plain] })))).toEqual(['warning ambiguous-name']);
      });

      it('a job with no PR trigger is not blamed for the trigger, but can still report the name (posthog)', () => {
        const dispatched = { path: 'd.yml', text: 'on: {repository_dispatch: {}}\njobs:\n  lint:\n    runs-on: x\n' };
        expect(codes(audit(snap({ ...ctx, workflows: [dispatched, plain] })))).toEqual(['warning ambiguous-name']);
      });

      describe('the no-op pattern: two filtered workflows with one name (backstage)', () => {
        const noop = { path: 'n.yml', text: 'on: {pull_request: {paths: ["docs/**"]}}\njobs:\n  lint:\n    runs-on: x\n' };
        const real = { path: 'r.yml', text: 'on: {pull_request: {paths: ["**", "!docs/**"]}}\njobs:\n  lint:\n    runs-on: x\n' };
        const all = [5, 4, 3, 2, 1].map((n) => merged(n, ['lint']));

        it('is not path-filtered when the check reports on every sampled PR', () => {
          expect(codes(audit(snap({ ...ctx, pulls: all, workflows: [noop, real] })))).toEqual(['warning ambiguous-name']);
        });

        it('is path-filtered when a sampled PR got no check, or the sample is too small to tell', () => {
          const gap = [merged(5, ['lint']), merged(4, ['other']), ...all.slice(2)];
          expect(codes(audit(snap({ ...ctx, pulls: gap, workflows: [noop, real] })))).toContain('error path-filtered');
          expect(codes(audit(snap({ ...ctx, pulls: all.slice(0, 2), workflows: [noop, real] })))).toContain('error path-filtered');
        });
      });

      it('a producer that does not cover PRs into this branch does not excuse a path filter', () => {
        const otherBranch = { path: 'o.yml', text: 'on: {pull_request: {branches: [release]}}\njobs:\n  lint:\n    runs-on: x\n' };
        const queue = { path: 'q.yml', text: 'on: {merge_group: {}}\njobs:\n  lint:\n    runs-on: x\n' };
        expect(codes(audit(snap({ ...ctx, workflows: [filtered, otherBranch] })))).toContain('error path-filtered');
        expect(codes(audit(snap({ ...ctx, workflows: [filtered, queue] })))).toContain('error path-filtered');
      });

      it('a job with no trigger is still blamed when the other producer misses this branch or runs only in the queue', () => {
        const dispatched = { path: 'd.yml', text: 'on: {repository_dispatch: {}}\njobs:\n  lint:\n    runs-on: x\n' };
        const otherBranch = { path: 'o.yml', text: 'on: {pull_request: {branches: [release]}}\njobs:\n  lint:\n    runs-on: x\n' };
        const queue = { path: 'q.yml', text: 'on: {merge_group: {}}\njobs:\n  lint:\n    runs-on: x\n' };
        expect(codes(audit(snap({ ...ctx, workflows: [dispatched, otherBranch] })))).toContain('error not-on-pull-request');
        expect(codes(audit(snap({ ...ctx, workflows: [dispatched, queue] })))).toContain('error not-on-pull-request');
      });

      it('an expression-named job excuses a path filter only if it covers every PR into this branch', () => {
        const pulls = [merged(2, ['lint']), merged(1, ['other'])];
        for (const on of ['{pull_request: {paths: ["b/**"]}}', '{pull_request: {branches: [release]}}', 'push', '{merge_group: {}}']) {
          const opaque = { path: 'c.yml', text: `on: ${on}\njobs:\n  x:\n    name: \${{ matrix.n }}\n    strategy: {matrix: "\${{ fromJson(env.m) }}"}\n    runs-on: x\n` };
          expect(codes(audit(snap({ ...ctx, pulls, workflows: [filtered, opaque] }))), on).toContain('error path-filtered');
        }
      });
    });

    describe('results that arrived after the merge', () => {
      const failing = (startedAt: string) => ({ ...checkRun('ci'), conclusion: 'failure' as const, started_at: startedAt, completed_at: startedAt });
      const pr = (runs: unknown[], statuses: unknown[] = []) => ({ number: 1, title: '', headSha: 's', state: 'merged' as const, mergedAt: '2026-11-06T12:00:00Z', checkRuns: runs, statuses }) as Snapshot['pulls'][number];
      const ctx = { classic: { contexts: ['ci'], checks: [] } };

      it('a re-run after the merge did not get merged over (mlflow #27563, cpython #161461)', () => {
        expect(codes(audit(snap({ ...ctx, pulls: [pr([failing('2026-11-06T12:00:30Z')])] })))).toEqual([]);
      });

      it('a commit status posted after the merge neither (kubernetes #143624)', () => {
        expect(codes(audit(snap({ ...ctx, pulls: [pr([], [{ context: 'ci', state: 'failure', updated_at: '2026-11-06T12:00:02Z' }])] })))).toEqual([]);
      });

      it('a late failure is surfaced in the notes', () => {
        const r = audit(snap({ ...ctx, pulls: [pr([failing('2026-11-06T12:00:30Z')])] }));
        expect(r.notes.join('\n')).toContain('`ci` failed after the merge on #1');
      });

      it('a status that failed before the merge still counts when a re-run came later', () => {
        const before = { context: 'ci', state: 'failure', updated_at: '2026-11-06T11:55:00Z' };
        const r = audit(snap({ ...ctx, pulls: [pr([failing('2026-11-06T12:00:30Z')], [before])] }));
        expect(codes(r)).toEqual(['warning merged-with-failure']);
      });

      it('a run that failed before the merge still counts when a status failed later', () => {
        const later = { context: 'ci', state: 'failure', updated_at: '2026-11-06T12:00:02Z' };
        const r = audit(snap({ ...ctx, pulls: [pr([failing('2026-11-06T11:50:00Z')], [later])] }));
        expect(codes(r)).toEqual(['warning merged-with-failure']);
      });

      it('a failed status with no time on it still counts', () => {
        const r = audit(snap({ ...ctx, pulls: [pr([], [{ context: 'ci', state: 'failure' }])] }));
        expect(codes(r)).toEqual(['warning merged-with-failure']);
      });

      it('a failure before the merge still counts (uv #23135, rails #59685)', () => {
        expect(codes(audit(snap({ ...ctx, pulls: [pr([failing('2026-11-06T11:50:00Z')])] })))).toEqual(['warning merged-with-failure']);
        expect(codes(audit(snap({ ...ctx, pulls: [pr([], [{ context: 'ci', state: 'failure', updated_at: '2026-11-06T11:55:00Z' }])] })))).toEqual(['warning merged-with-failure']);
      });
    });

    it('a mirror branch still moving is not blocked by open PRs missing a check (vault)', () => {
      const pulls = [open(9, ['lint']), open(8, ['lint']), merged(1, ['ci'], '2026-03-26T00:00:00Z')];
      const r = audit(snap({ classic: { contexts: ['ci'], checks: [] }, pulls, headCommittedAt: '2026-11-06T22:00:00Z' }));
      expect(codes(r)).toEqual([]);
    });
  });
});
