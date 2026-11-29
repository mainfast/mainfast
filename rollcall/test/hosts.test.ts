// Rollcall on GitLab and Bitbucket, on fixtures shaped like their REST answers.
import { describe, expect, it } from 'vitest';
import { BitbucketHost, detectCi, GitLabHost } from '@mainfast/shared/hosts';
import { mockFetch } from '@mainfast/shared/mockfetch';
import { auditBitbucket, auditGitLab, hostAuditMarkdown } from '../src/hosts.js';

const sha = (c: string) => c.repeat(40);

describe('auditGitLab', () => {
  const ctx = detectCi({ GITLAB_CI: 'true', CI_PROJECT_ID: '42', CI_PROJECT_PATH: 'acme/app', CI_PIPELINE_SOURCE: 'schedule', CI_DEFAULT_BRANCH: 'main' })!;
  const mr = (iid: number, s: string) => ({ iid, title: `mr ${iid}`, source_branch: `b${iid}`, target_branch: 'main', sha: s, state: 'merged', source_project_id: 42, target_project_id: 42 });
  const routes = (project: Record<string, unknown>, protectedBranch: unknown) => ({
    'GET /projects/42': project,
    'GET /projects/42/protected_branches/main': protectedBranch,
    'GET /projects/42/merge_requests': [mr(1, sha('1')), mr(2, sha('2')), mr(3, sha('3'))],
    [`GET /projects/42/repository/commits/${sha('1')}/statuses`]: [{ name: 'mainfast/intact', status: 'success' }, { name: 'test', status: 'success' }],
    [`GET /projects/42/repository/commits/${sha('2')}/statuses`]: [{ name: 'mainfast/intact', status: 'failed' }, { name: 'test', status: 'failed' }],
    [`GET /projects/42/repository/commits/${sha('3')}/statuses`]: [{ name: 'test', status: 'success' }],
  });

  it('finds settings that let a merge skip its checks, and merges that did', async () => {
    const f = mockFetch(routes({ default_branch: 'main', only_allow_merge_if_pipeline_succeeds: false, allow_merge_on_skipped_pipeline: true }, { status: 404, body: { message: '404 Not found' } }), { baseUrl: 'https://gitlab.com/api/v4', rawBodies: true });
    const r = await auditGitLab(new GitLabHost(ctx, 't', { fetch: f }));
    expect(r.findings.map((x) => x.code)).toEqual(['pipeline-not-required', 'skipped-counts-as-passing', 'branch-unprotected', 'missing-on-merge', 'merged-while-failing', 'merged-with-failed-jobs']);
    expect(r.expected).toEqual(['mainfast/intact']);
    expect(r.findings.find((x) => x.code === 'merged-while-failing')!.changes).toEqual([2]);
    expect(r.findings.find((x) => x.code === 'missing-on-merge')!.message).toContain('!3');
    expect(r.ok).toBe(false);
    expect(hostAuditMarkdown(r)).toContain('Pipelines must succeed');
    expect(hostAuditMarkdown(r)).toContain('for `mainfast/intact`.');
  });

  it('flags a merged MR with no Mainfast result at all between merges that had one (the include was removed)', async () => {
    const f = mockFetch(
      {
        ...routes({ default_branch: 'main', only_allow_merge_if_pipeline_succeeds: true, allow_merge_on_skipped_pipeline: false }, { allow_force_push: false, push_access_levels: [{ access_level: 0 }] }),
        // newest first: !4 ran Mainfast (a no-token job), !3 has only `test`, !1 ran Mainfast; !5 predates Mainfast
        'GET /projects/42/merge_requests': [mr(4, sha('4')), mr(3, sha('3')), mr(1, sha('1')), mr(5, sha('5'))],
        [`GET /projects/42/repository/commits/${sha('4')}/statuses`]: [{ name: 'mainfast-intact', status: 'success' }, { name: 'test', status: 'success' }],
        [`GET /projects/42/repository/commits/${sha('5')}/statuses`]: [{ name: 'test', status: 'success' }],
      },
      { baseUrl: 'https://gitlab.com/api/v4', rawBodies: true },
    );
    const r = await auditGitLab(new GitLabHost(ctx, 't', { fetch: f }));
    // !5, older than every Mainfast result, stays a per-check warning (as before) and is not called removed
    expect(r.findings.map((x) => x.code)).toEqual(['merged-without-mainfast', 'missing-on-merge']);
    expect(r.findings[1]!.changes).toEqual([5]);
    const w = r.findings[0]!;
    expect(w.severity).toBe('error');
    expect(w.changes).toEqual([3]);
    expect(w.message).toContain('.gitlab-ci.yml');
    expect(w.hint).toContain('pipeline execution policy');
    expect(r.notes.join(' ')).toContain('1 older merged change');
    expect(r.ok).toBe(false);
  });

  it('is clean when merges must pass and do', async () => {
    const f = mockFetch(
      {
        ...routes({ default_branch: 'main', only_allow_merge_if_pipeline_succeeds: true, allow_merge_on_skipped_pipeline: false }, { allow_force_push: false, push_access_levels: [{ access_level: 0 }] }),
        'GET /projects/42/merge_requests': [mr(1, sha('1'))],
      },
      { baseUrl: 'https://gitlab.com/api/v4', rawBodies: true },
    );
    const r = await auditGitLab(new GitLabHost(ctx, 't', { fetch: f }));
    expect(r.findings).toEqual([]);
    expect(r.ok).toBe(true);
  });
});

describe('auditBitbucket', () => {
  const ctx = detectCi({ BITBUCKET_BUILD_NUMBER: '1', BITBUCKET_REPO_FULL_NAME: 'ws/app', BITBUCKET_BRANCH: 'main', MAINFAST_EVENT: 'schedule' })!;
  const pr = (id: number, h: string) => ({ id, title: `pr ${id}`, state: 'MERGED', source: { branch: { name: `b${id}` }, commit: { hash: h } }, destination: { branch: { name: 'main' } } });

  it('needs passing builds required and enforced, and reads merged PRs', async () => {
    const f = mockFetch(
      {
        'GET /repositories/ws/app': { mainbranch: { name: 'main' } },
        'GET /repositories/ws/app/branch-restrictions': { values: [{ kind: 'require_passing_builds_to_merge', pattern: 'main', branch_match_kind: 'glob', value: 1 }, { kind: 'force', pattern: '*', branch_match_kind: 'glob' }] },
        'GET /repositories/ws/app/pullrequests': { values: [pr(1, '111111111111'), pr(2, '222222222222')] },
        'GET /repositories/ws/app/commit/111111111111/statuses': { values: [{ key: 'mainfast-owners', name: 'Mainfast Owners', state: 'SUCCESSFUL' }] },
        'GET /repositories/ws/app/commit/222222222222/statuses': { values: [{ key: 'mainfast-owners', name: 'Mainfast Owners', state: 'INPROGRESS' }] },
      },
      { baseUrl: 'https://api.bitbucket.org/2.0', rawBodies: true },
    );
    const r = await auditBitbucket(new BitbucketHost(ctx, 't', { fetch: f }));
    expect(r.findings.map((x) => x.code)).toEqual(['merge-checks-not-enforced', 'direct-push-allowed', 'merged-while-pending']);
    expect(r.expected).toEqual(['mainfast/owners']);
    expect(f.calls.find((c) => c.path.startsWith('/repositories/ws/app/pullrequests'))!.path).toContain(encodeURIComponent('state = "MERGED"'));
  });

  it('flags a merged PR with neither a Mainfast build status nor a Mainfast Code Insights report', async () => {
    const full = (c: string) => c.repeat(40);
    const f = mockFetch(
      {
        'GET /repositories/ws/app': { mainbranch: { name: 'main' } },
        'GET /repositories/ws/app/branch-restrictions': { values: [{ kind: 'require_passing_builds_to_merge', pattern: 'main', branch_match_kind: 'glob', value: 1 }, { kind: 'enforce_merge_checks', pattern: 'main', branch_match_kind: 'glob' }, { kind: 'force', pattern: '*', branch_match_kind: 'glob' }, { kind: 'push', pattern: 'main', branch_match_kind: 'glob' }] },
        'GET /repositories/ws/app/pullrequests': { values: [pr(4, '444444444444'), pr(3, '333333333333'), pr(1, '111111111111')] },
        'GET /repositories/ws/app/commit/444444444444/statuses': { values: [{ key: 'pipeline-1', name: 'Pipeline #1', state: 'SUCCESSFUL' }] },
        'GET /repositories/ws/app/commit/333333333333/statuses': { values: [{ key: 'pipeline-2', name: 'Pipeline #2', state: 'SUCCESSFUL' }] },
        'GET /repositories/ws/app/commit/111111111111/statuses': { values: [{ key: 'mainfast-owners', name: 'Mainfast Owners', state: 'SUCCESSFUL' }] },
        'GET /repositories/ws/app/commit/444444444444': { hash: full('4') },
        'GET /repositories/ws/app/commit/333333333333': { hash: full('3') },
        [`GET /repositories/ws/app/commit/${full('4')}/reports`]: { values: [{ external_id: 'mainfast-owners', result: 'PASSED' }] },
        [`GET /repositories/ws/app/commit/${full('3')}/reports`]: { values: [{ external_id: 'sonar', result: 'PASSED' }] },
      },
      { baseUrl: 'https://api.bitbucket.org/2.0', rawBodies: true },
    );
    const r = await auditBitbucket(new BitbucketHost(ctx, 't', { fetch: f }));
    // #4 ran without a token (only its report); #3 ran no Mainfast step at all
    expect(r.findings.map((x) => x.code)).toEqual(['merged-without-mainfast', 'missing-on-merge']);
    expect(r.findings[0]!.changes).toEqual([3]);
    expect(r.findings[0]!.message).toContain('bitbucket-pipelines.yml');
    expect(r.findings[1]!.changes).toEqual([4]);
    expect(r.ok).toBe(false);
  });

  it('says so when restrictions cannot be read, instead of reporting them missing', async () => {
    const f = mockFetch({ 'GET /repositories/ws/app': { mainbranch: { name: 'main' } }, 'GET /repositories/ws/app/branch-restrictions': { status: 403, body: { error: { message: 'Forbidden' } } }, 'GET /repositories/ws/app/pullrequests': { values: [] } }, { baseUrl: 'https://api.bitbucket.org/2.0', rawBodies: true });
    const r = await auditBitbucket(new BitbucketHost(ctx, 't', { fetch: f }));
    expect(r.findings).toEqual([]);
    expect(r.notes[0]).toContain('repository admin');
  });
});
