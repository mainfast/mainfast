// Rollcall on GitLab and Bitbucket. Neither has GitHub's "required status checks", so the question
// "does a required check protect anything?" becomes: is anything in the host's settings making the
// Mainfast results (and the rest of the pipeline) block a merge, and did recent merges actually
// wait for them?
//
// GitLab     project settings (pipelines must succeed, skipped pipelines count as passing), the
//            default branch's protection (force push, who may push, code owner approval), and the
//            last merged MRs: did each have the Mainfast statuses, did its pipeline pass.
// Bitbucket  branch restrictions on the default branch (passing builds required, merge checks
//            enforced, force push, direct pushes), and the last merged PRs' build statuses.
import type { BitbucketHost, ChangeInfo, CommitStatus, GitLabHost, Host } from '@mainfast/shared/hosts';
import { mdCode, mdText } from '@mainfast/shared/markdown';
import { PRODUCT } from './brand.js';

export interface HostFinding {
  code: string;
  severity: 'error' | 'warning';
  message: string;
  hint: string;
  /** Change ids (MR iids, PR ids) the finding is about. */
  changes?: number[];
}

export interface HostAuditReport {
  platform: 'gitlab' | 'bitbucket';
  repository: string;
  branch: string;
  /** Status keys that recent merged changes were checked for. */
  expected: string[];
  sampled: number[];
  findings: HostFinding[];
  notes: string[];
  ok: boolean;
}

export interface HostAuditOptions {
  /** Status keys Mainfast posts here (e.g. mainfast/intact); defaults to those seen on recent changes. */
  expect?: string[];
  /** Merged changes to sample (default 20). */
  sample?: number;
}

const isMainfast = (s: CommitStatus) => /^mainfast[/-]/i.test(s.key ?? s.context) || /^mainfast[/-]/i.test(s.context);
const keyOf = (s: CommitStatus) => (s.key ?? s.context).replace(/^mainfast-/, 'mainfast/');

async function sampleMerged(host: Host, branch: string, n: number, notes: string[]): Promise<Array<{ c: ChangeInfo; statuses: CommitStatus[] }>> {
  const merged = await host.listChanges({ state: 'merged', target: branch, max: n });
  const out: Array<{ c: ChangeInfo; statuses: CommitStatus[] }> = [];
  for (const c of merged) {
    try {
      out.push({ c, statuses: await host.commitStatuses(c.headSha) });
    } catch (e) {
      notes.push(`statuses of ${c.id} could not be read: ${e instanceof Error ? e.message : e}`);
    }
  }
  return out;
}

/** Findings from the merged changes: Mainfast missing, failing or still running when they merged. */
function mergedFindings(prefix: string, rows: Array<{ c: ChangeInfo; statuses: CommitStatus[] }>, expected: string[]): HostFinding[] {
  const out: HostFinding[] = [];
  for (const key of expected) {
    const missing: number[] = [];
    const failing: number[] = [];
    const pending: number[] = [];
    for (const { c, statuses } of rows) {
      const s = statuses.find((x) => isMainfast(x) && keyOf(x) === key);
      if (!s) missing.push(c.id);
      else if (s.state === 'failure' || s.state === 'error') failing.push(c.id);
      else if (s.state === 'pending') pending.push(c.id);
    }
    const refs = (ns: number[]) => ns.map((n) => `${prefix}${n}`).join(', ');
    if (missing.length === rows.length && rows.length)
      out.push({ code: 'never-ran', severity: 'error', message: `${mdCode(key)} never reported on the last ${rows.length} merged changes`, hint: 'Check that the Mainfast job runs on merge request / pull request pipelines (rules, path filters, `only:`), and that it has a token to post its status.', changes: missing });
    else if (missing.length)
      out.push({ code: 'missing-on-merge', severity: 'warning', message: `${mdCode(key)} did not report on ${missing.length} of ${rows.length} merged changes (${refs(missing)}): those merged without it`, hint: 'A path filter or a rule skipped the job, or the pipeline did not run. Run Mainfast on every change.', changes: missing });
    if (failing.length)
      out.push({ code: 'merged-while-failing', severity: 'error', message: `${refs(failing)} merged with ${mdCode(key)} failing`, hint: 'Nothing made the failure block the merge: require a passing pipeline (GitLab) or passing builds with enforced merge checks (Bitbucket).', changes: failing });
    if (pending.length)
      out.push({ code: 'merged-while-pending', severity: 'warning', message: `${refs(pending)} merged while ${mdCode(key)} was still running`, hint: 'The merge did not wait for the result.', changes: pending });
  }
  return out;
}

function expectedKeys(rows: Array<{ statuses: CommitStatus[] }>, given?: string[]): string[] {
  if (given?.length) return given;
  return [...new Set(rows.flatMap((r) => r.statuses.filter(isMainfast).map(keyOf)))].sort();
}

export async function auditGitLab(host: GitLabHost, o: HostAuditOptions = {}): Promise<HostAuditReport> {
  const findings: HostFinding[] = [];
  const notes: string[] = [];
  const project = await host.rest.get<{
    default_branch?: string;
    only_allow_merge_if_pipeline_succeeds?: boolean;
    allow_merge_on_skipped_pipeline?: boolean | null;
    merge_method?: string;
    path_with_namespace?: string;
  }>(host.project);
  const branch = project.default_branch ?? (await host.defaultBranch());
  if (!project.only_allow_merge_if_pipeline_succeeds)
    findings.push({
      code: 'pipeline-not-required',
      severity: 'error',
      message: '"Pipelines must succeed" is off: a failing Mainfast job (or any failing job) does not block a merge',
      hint: 'Settings > Merge requests > Merge checks: turn on "Pipelines must succeed".',
    });
  if (project.allow_merge_on_skipped_pipeline)
    findings.push({
      code: 'skipped-counts-as-passing',
      severity: 'error',
      message: '"Skipped pipelines are considered successful" is on: a pipeline whose jobs were all skipped (for example by `rules: changes`) lets a merge through with nothing checked',
      hint: 'Settings > Merge requests > Merge checks: turn off "Skipped pipelines are considered successful".',
    });
  const pb = await host.rest.getOptional<{
    allow_force_push?: boolean;
    code_owner_approval_required?: boolean;
    push_access_levels?: Array<{ access_level?: number; access_level_description?: string; user_id?: number | null; group_id?: number | null }>;
  }>(`${host.project}/protected_branches/${encodeURIComponent(branch)}`);
  if (!pb)
    findings.push({ code: 'branch-unprotected', severity: 'error', message: `${mdCode(branch)} is not a protected branch: anyone with Developer can push to it directly, past every merge request check`, hint: `Settings > Repository > Protected branches: protect ${branch} with "Allowed to push and merge: No one" (or Maintainers).` });
  else {
    if (pb.allow_force_push) findings.push({ code: 'force-push-allowed', severity: 'warning', message: `force push is allowed on ${mdCode(branch)}: a checked history can be replaced`, hint: 'Protected branches: turn off "Allowed to force push".' });
    if ((pb.push_access_levels ?? []).some((l) => l.access_level === 30))
      findings.push({ code: 'developers-can-push', severity: 'warning', message: `Developers may push to ${mdCode(branch)} directly, so changes can skip merge requests and every Mainfast check on them`, hint: 'Protected branches: set "Allowed to push and merge" to "No one" or Maintainers.' });
    if (pb.code_owner_approval_required === false) notes.push(`Code owner approval is not required on ${branch} (Premium): CODEOWNERS only suggests approvers.`);
  }
  const rows = await sampleMerged(host, branch, o.sample ?? 20, notes);
  const expected = expectedKeys(rows, o.expect);
  if (!expected.length && rows.length) notes.push(`No Mainfast status on the last ${rows.length} merged merge requests: nothing to audit there yet.`);
  findings.push(...mergedFindings('!', rows, expected));
  // A merged MR whose own pipeline failed is the clearest sign nothing blocks.
  const red = rows.filter((r) => r.statuses.some((s) => s.state === 'failure' && !isMainfast(s))).map((r) => r.c.id);
  if (red.length) findings.push({ code: 'merged-with-failed-jobs', severity: 'warning', message: `${red.map((n) => `!${n}`).join(', ')} merged with failed jobs on their head commit`, hint: 'Turn on "Pipelines must succeed"; mark jobs that may fail with `allow_failure: true` instead.', changes: red });
  return finish('gitlab', host.ctx.repo || project.path_with_namespace || '', branch, expected, rows, findings, notes);
}

export async function auditBitbucket(host: BitbucketHost, o: HostAuditOptions = {}): Promise<HostAuditReport> {
  const findings: HostFinding[] = [];
  const notes: string[] = [];
  const branch = await host.defaultBranch();
  let restrictions: Awaited<ReturnType<BitbucketHost['branchRestrictions']>> = [];
  try {
    restrictions = await host.branchRestrictions();
  } catch (e) {
    notes.push(`Branch restrictions could not be read (${e instanceof Error ? e.message : e}); the token needs repository admin to see them.`);
  }
  const applies = (r: (typeof restrictions)[number]) =>
    r.branch_match_kind === 'branching_model' ? r.branch_type === 'production' || r.branch_type === 'development' : globMatch(r.pattern ?? '', branch);
  const on = (kind: string) => restrictions.filter((r) => r.kind === kind && applies(r));
  if (!notes.length) {
    if (!on('require_passing_builds_to_merge').length)
      findings.push({ code: 'builds-not-required', severity: 'error', message: `no "require passing builds" merge check on ${mdCode(branch)}: a failing Mainfast build status does not stop a merge`, hint: `Repository settings > Branch restrictions (or Merge checks): add "Minimum number of successful builds for the last commit with no failed builds and no in progress builds" for ${branch}.` });
    if (!on('enforce_merge_checks').length)
      findings.push({ code: 'merge-checks-not-enforced', severity: 'error', message: `merge checks are not enforced on ${mdCode(branch)}: without "Prevent a merge with unresolved merge checks" (Premium), a failing check is only a warning on the merge button`, hint: 'Branch restrictions: turn on "Prevent a merge with unresolved merge checks" (needs the Premium plan).' });
    if (!on('force').length) findings.push({ code: 'force-push-allowed', severity: 'warning', message: `nothing prevents rewriting history on ${mdCode(branch)}`, hint: 'Branch restrictions: add "Prevent rewriting history".' });
    if (!on('push').length) findings.push({ code: 'direct-push-allowed', severity: 'warning', message: `anyone with write access can push to ${mdCode(branch)} directly, past every pull request check`, hint: 'Branch restrictions: limit "Write access" to the people or groups who merge.' });
  }
  const rows = await sampleMerged(host, branch, o.sample ?? 20, notes);
  const expected = expectedKeys(rows, o.expect);
  if (!expected.length && rows.length) notes.push(`No Mainfast build status on the last ${rows.length} merged pull requests: nothing to audit there yet.`);
  findings.push(...mergedFindings('#', rows, expected));
  return finish('bitbucket', host.ctx.repo, branch, expected, rows, findings, notes);
}

function finish(platform: 'gitlab' | 'bitbucket', repository: string, branch: string, expected: string[], rows: Array<{ c: ChangeInfo }>, findings: HostFinding[], notes: string[]): HostAuditReport {
  return { platform, repository, branch, expected, sampled: rows.map((r) => r.c.id), findings, notes, ok: !findings.some((f) => f.severity === 'error') };
}

/** Bitbucket branch patterns: `*` matches anything (including `/`). */
function globMatch(pattern: string, name: string): boolean {
  const re = new RegExp(`^${pattern.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
  return re.test(name);
}

export function hostAuditMarkdown(r: HostAuditReport, o: { runUrl?: string } = {}): string {
  const noun = r.platform === 'gitlab' ? 'merge requests' : 'pull requests';
  const e = r.findings.filter((f) => f.severity === 'error').length;
  const lines = [
    `### ${PRODUCT}`,
    '',
    r.findings.length
      ? `${e} error${e === 1 ? '' : 's'}, ${r.findings.length - e} warning${r.findings.length - e === 1 ? '' : 's'} on ${mdCode(r.branch)} of ${mdText(r.repository, 200)}.`
      : `Nothing lets a merge into ${mdCode(r.branch)} skip its checks.`,
    '',
  ];
  if (r.findings.length) {
    lines.push('| | Finding | Fix |', '|---|---|---|');
    for (const f of r.findings) lines.push(`| ${f.severity} | ${f.message.replace(/\|/g, '\\|')} | ${f.hint.replace(/\|/g, '\\|')} |`);
    lines.push('');
  }
  lines.push(`Checked: the settings of ${mdCode(r.branch)} and the last ${r.sampled.length} merged ${noun}${r.expected.length ? ` for ${r.expected.map((k) => mdCode(k)).join(', ')}` : ''}.`);
  for (const n of r.notes) lines.push('', `- ${mdText(n, 500)}`);
  if (o.runUrl) lines.push('', `[Pipeline](${o.runUrl})`);
  return lines.join('\n');
}
