// CODEOWNERS as GitLab and Bitbucket read it, and the owner checks through their adapters.
import { describe, expect, it } from 'vitest';
import { detectCi, GitLabHost, BitbucketHost } from '@mainfast/shared/hosts';
import { mockFetch } from '@mainfast/shared/mockfetch';
import { auditOwners } from '../src/audit.js';
import { ownersOf, parseCodeowners, patternToRegExp, rulesFor } from '../src/codeowners.js';
import { bitbucketVerifier, gitlabVerifier } from '../src/hosts.js';

const raws = (o: Array<{ raw: string }>) => o.map((x) => x.raw);

const GITLAB = `# GitLab CODEOWNERS
* @acme/maintainers

[Docs] @acme/docs
/docs/
README.md @ann

^[Frontend][2] @acme/web
/web/
!/web/generated/

[Security]
/auth/ @sec-team @@maintainer
/config/ # @hidden
`;

describe('GitLab dialect', () => {
  const co = parseCodeowners(GITLAB, 'CODEOWNERS', 'gitlab');

  it('reads sections, optional sections, approvals and default owners', () => {
    expect(co.sections.map((s) => [s.name, s.optional, s.approvals ?? null, raws(s.defaults)])).toEqual([
      ['Docs', false, null, ['@acme/docs']],
      ['Frontend', true, 2, ['@acme/web']],
      ['Security', false, null, []],
    ]);
    expect(co.rules.find((r) => r.pattern === '/docs/')!.owners.map((o) => o.raw)).toEqual(['@acme/docs']);
  });

  it('applies the last match in EVERY section', () => {
    expect(raws(ownersOf(co, 'docs/a.md'))).toEqual(['@acme/maintainers', '@acme/docs']);
    expect(raws(ownersOf(co, 'pkg/README.md'))).toEqual(['@acme/maintainers', '@ann']);
    expect(raws(ownersOf(co, 'auth/login.ts'))).toEqual(['@acme/maintainers', '@sec-team', '@@maintainer']);
  });

  it('takes excluded paths out of their section only', () => {
    expect(raws(ownersOf(co, 'web/app.ts'))).toEqual(['@acme/maintainers', '@acme/web']);
    expect(raws(ownersOf(co, 'web/generated/schema.ts'))).toEqual(['@acme/maintainers']);
  });

  it('parses groups, subgroups and roles as owners, and says what an inline # does', () => {
    const auth = co.rules.find((r) => r.pattern === '/auth/')!;
    expect(auth.owners.map((o) => o.kind)).toEqual(['user', 'role']);
    expect(parseCodeowners('* @a/b/c\n', 'CODEOWNERS', 'gitlab').rules[0]!.owners[0]).toEqual({ kind: 'group', raw: '@a/b/c', path: 'a/b/c' });
    const p = co.problems.find((x) => x.message.includes('inline comments'))!;
    expect(p.message).toContain('`@hidden`');
    expect(raws(co.rules.find((r) => r.pattern === '/config/')!.owners)).toEqual(['@hidden']);
  });

  it('flags entries with no owner in a section without defaults, and unknown roles', () => {
    const c = parseCodeowners('[S]\n/x/\n/y/ @@reporter\n', 'CODEOWNERS', 'gitlab');
    expect(c.problems.map((p) => p.line)).toEqual([2, 3]);
  });

  it('matches paths the GitLab way', () => {
    expect(patternToRegExp('internal/README.md', 'gitlab').test('a/internal/README.md')).toBe(true);
    expect(patternToRegExp('internal/README.md', 'github').test('a/internal/README.md')).toBe(false);
    expect(patternToRegExp('/docs/**', 'gitlab').test('docs/index.md')).toBe(true);
    expect(patternToRegExp('/docs/**', 'gitlab').test('docs/api/index.md')).toBe(false);
    expect(patternToRegExp('/docs/**/*', 'gitlab').test('docs/api/index.md')).toBe(true);
    expect(patternToRegExp('/src/[ab].ts', 'gitlab').test('src/a.ts')).toBe(true);
  });

  it('keeps GitHub flagging GitLab syntax as invalid', () => {
    const gh = parseCodeowners(GITLAB);
    expect(gh.problems.some((p) => p.message.includes('[Section] headers are not supported by GitHub'))).toBe(true);
    expect(gh.problems.some((p) => p.message.includes('negation'))).toBe(true);
  });

  it('PR mode: a changed file owned by any section is owned; the report says GitLab', async () => {
    const r = await auditOwners({
      repository: 'acme/app',
      ref: 'main',
      codeowners: { path: 'CODEOWNERS', text: '[Docs]\n/docs/ @ann\n' },
      files: [],
      pr: { number: 4, files: [{ filename: 'docs/a.md', status: 'modified' }, { filename: 'src/x.ts', status: 'added' }], trusted: true },
      dialect: 'gitlab',
    });
    expect(r.unowned).toEqual(['src/x.ts']);
    expect(r.findings[0]!.message).toContain('the file GitLab uses to request reviews');
  });

  it('shadowed lines are judged within their section', async () => {
    const r = await auditOwners({ repository: 'a', files: ['docs/a.md'], codeowners: { path: 'CODEOWNERS', text: '/docs/ @a\n[S]\n/docs/ @b\n' }, dialect: 'gitlab' });
    expect(r.findings.filter((f) => f.code === 'shadowed-rule')).toEqual([]);
    const r2 = await auditOwners({ repository: 'a', files: ['docs/a.md'], codeowners: { path: 'CODEOWNERS', text: '[S]\n/docs/ @a\n/docs/ @b\n' }, dialect: 'gitlab' });
    expect(r2.findings.find((f) => f.code === 'shadowed-rule')!.message).toContain('in section [S]');
  });

  it('checks owners through GitLab: members below Developer, unknown users, groups not on the project', async () => {
    const ctx = detectCi({ GITLAB_CI: 'true', CI_PROJECT_ID: '42', CI_PROJECT_PATH: 'acme/app', CI_PIPELINE_SOURCE: 'schedule' })!;
    const f = mockFetch(
      {
        'GET /users?username=dev': [{ id: 1, username: 'dev', state: 'active' }],
        'GET /users?username=guest': [{ id: 2, username: 'guest', state: 'active' }],
        'GET /users?username=ghost': [],
        'GET /users?username=acme': [],
        'GET /projects/42/members/all/1': { access_level: 30 },
        'GET /projects/42/members/all/2': { access_level: 10 },
        'GET /groups/acme?with_projects=false': { id: 9 },
        'GET /groups/other%2Fteam?with_projects=false': { id: 10 },
        'GET /projects/42': { namespace: { full_path: 'acme', kind: 'group' }, shared_with_groups: [] },
      },
      { baseUrl: 'https://gitlab.com/api/v4', rawBodies: true },
    );
    const host = new GitLabHost(ctx, 't', { fetch: f });
    const r = await auditOwners({
      repository: 'acme/app',
      files: ['a', 'b', 'c', 'd', 'e'],
      codeowners: { path: 'CODEOWNERS', text: '/a @dev\n/b @guest\n/c @ghost\n/d @acme\n/e @other/team\n' },
      dialect: 'gitlab',
      verify: gitlabVerifier(host),
    });
    const by = Object.fromEntries(r.owners.map((o) => [o.owner, o.code ?? 'ok']));
    expect(by).toEqual({ '@dev': 'ok', '@guest': 'owner-no-write', '@ghost': 'unknown-user', '@acme': 'ok', '@other/team': 'team-no-write' });
    expect(r.unowned.sort()).toEqual(['b', 'c', 'e']);
    expect(r.findings.filter((x) => x.code === 'rule-without-valid-owner').map((x) => x.line)).toEqual([2, 3, 5]);
  });
});

describe('Bitbucket dialect', () => {
  it('reads .bitbucket/CODEOWNERS owners with reviewer strategies, and nothing GitHub-only', () => {
    const co = parseCodeowners('*.py @ws/backend:least_busy(3) dev@acme.io\n/src/ @teams/seniors:all @ann\n/x/ @a:sometimes\n!/y @b\n', '.bitbucket/CODEOWNERS', 'bitbucket');
    expect(co.rules.map((r) => r.owners.map((o) => o.kind))).toEqual([['team', 'email'], ['team', 'user'], []]);
    expect(co.problems.map((p) => p.line)).toEqual([3, 4]);
  });

  it('needs teams.yaml to define every @teams/ owner', async () => {
    const r = await auditOwners({ repository: 'ws/app', files: ['src/a.py'], codeowners: { path: '.bitbucket/CODEOWNERS', text: '* @teams/devs @teams/ops\n' }, dialect: 'bitbucket', teamsYaml: 'devs:\n  - "@ann"\n' });
    expect(r.findings.filter((f) => f.code === 'team-not-found').map((f) => f.owner)).toEqual(['@teams/ops']);
    const none = await auditOwners({ repository: 'ws/app', files: ['a'], codeowners: { path: '.bitbucket/CODEOWNERS', text: '* @teams/devs\n' }, dialect: 'bitbucket' });
    expect(none.findings.find((f) => f.code === 'team-not-found')!.message).toContain('no `.bitbucket/teams.yaml`');
  });

  it('looks only in .bitbucket/CODEOWNERS', async () => {
    const r = await auditOwners({ repository: 'ws/app', files: ['a'], dialect: 'bitbucket' });
    expect(r.findings[0]!.message).toContain('`.bitbucket/CODEOWNERS`');
  });

  it('checks groups against the workspace; users it cannot resolve stay unverified, never flagged', async () => {
    const ctx = detectCi({ BITBUCKET_BUILD_NUMBER: '1', BITBUCKET_REPO_FULL_NAME: 'ws/app', BITBUCKET_BRANCH: 'main' })!;
    const f = mockFetch({ 'GET /workspaces/ws/members': { values: [{ user: { nickname: 'ann' } }] } }, { baseUrl: 'https://api.bitbucket.org/2.0', rawBodies: true });
    const r = await auditOwners({
      repository: 'ws/app',
      files: ['a', 'b', 'c'],
      codeowners: { path: '.bitbucket/CODEOWNERS', text: '/a @ann\n/b @bob\n/c @elsewhere/devs\n' },
      dialect: 'bitbucket',
      verify: bitbucketVerifier(new BitbucketHost(ctx, 't', { fetch: f })),
    });
    expect(Object.fromEntries(r.owners.map((o) => [o.owner, [o.code ?? 'ok', o.verified]]))).toEqual({ '@ann': ['ok', true], '@bob': ['ok', false], '@elsewhere/devs': ['team-wrong-org', true] });
    expect(r.notes.join(' ')).toContain('does not look accounts up by username');
    expect(rulesFor(parseCodeowners('/a @x\n/a @y\n', undefined, 'bitbucket'), 'a').map((x) => x.line)).toEqual([2]);
  });
});
