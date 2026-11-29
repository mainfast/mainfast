// Turns a report into PR feedback: one marker comment, a stale label and the
// commit status (on by default; the status is what blocks a merge once required). Works with the plain GITHUB_TOKEN (pull-requests: write,
// issues: write, statuses: write).
import { COMMENT_MARKER, PRODUCT, STATUS_CONTEXT } from './brand.js';
import type { MigrationsReport } from './engine.js';
import { toMarkdown } from './report.js';
import { findOwnComment, GitHub, GitHubError, resolveCommentAuthor, upsertSticky } from '@mainfast/shared/github';
import { mdCode } from '@mainfast/shared/markdown';

/** `mainMovedTo` when main's tip could not be read: treated as moved. */
export const UNKNOWN_TIP = 'unknown';

const plural = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? "" : "s"}`;

export interface PublishOptions {
  gh: GitHub;
  owner: string;
  repo: string;
  pr: number;
  /** Labels the PR already has, when known (saves a request). */
  currentLabels?: string[];
  label: string;
  comment: boolean;
  status: boolean;
  targetUrl?: string;
  /** Extra line at the top of the comment, e.g. which main commit triggered the recheck. Trusted Markdown: escape any untrusted part. */
  preface?: string;
  /**
   * Login the token posts as; only a marker comment by this login is ever updated. Default:
   * `GET /user`, else github-actions[bot] (see resolveCommentAuthor).
   */
  commentAuthor?: string;
  /**
   * `fail-on` of the run: `warning` makes any finding fail the commit status, the same as the step's
   * exit code. `error` (default) and `never` fail it on errors only.
   */
  failOn?: string;
  /**
   * The main commit the PR was checked against is no longer main's tip (main moved during the
   * run, or its tip could not be read: UNKNOWN_TIP): a passing result is posted as `pending`, never
   * `success`, so it cannot overwrite the newer verdict.
   */
  mainMovedTo?: string;
}

export interface PublishResult {
  comment: 'created' | 'updated' | 'unchanged' | 'resolved' | 'none';
  label: 'added' | 'removed' | 'kept' | 'none';
  status?: 'success' | 'failure' | 'pending' | 'error';
}

export async function publish(report: MigrationsReport, o: PublishOptions): Promise<PublishResult> {
  const stale = !report.ok;
  const base = `/repos/${o.owner}/${o.repo}`;
  const result: PublishResult = { comment: 'none', label: 'none' };

  if (o.comment) {
    const author = o.commentAuthor ?? (await resolveCommentAuthor(o.gh));
    if (stale) {
      const body = [o.preface, toMarkdown(report)].filter(Boolean).join('\n\n');
      result.comment = await upsertSticky(o.gh, o.owner, o.repo, o.pr, COMMENT_MARKER, body, author);
    } else {
      const existing = await findOwnComment(o.gh, o.owner, o.repo, o.pr, COMMENT_MARKER, author);
      if (existing && !existing.body?.includes('Resolved:')) {
        await o.gh.request('PATCH', `${base}/issues/comments/${existing.id}`, {
          body: `${COMMENT_MARKER}\n### ${PRODUCT}\n\nResolved: migrations are consistent with ${mdCode(report.main.ref)} at ${report.main.sha.slice(0, 7)}.`,
        });
        result.comment = 'resolved';
      }
    }
  }

  const labels = o.currentLabels ?? (await o.gh.paginate<{ name: string }>(`${base}/issues/${o.pr}/labels?per_page=100`)).map((l) => l.name);
  const has = labels.includes(o.label);
  if (stale && !has) {
    await o.gh.request('POST', `${base}/issues/${o.pr}/labels`, { labels: [o.label] });
    result.label = 'added';
  } else if (!stale && has) {
    try {
      await o.gh.request('DELETE', `${base}/issues/${o.pr}/labels/${encodeURIComponent(o.label)}`);
    } catch (e) {
      if (!(e instanceof GitHubError && e.status === 404)) throw e;
    }
    result.label = 'removed';
  } else if (has) result.label = 'kept';

  if (o.status) {
    const errors = report.findings.filter((f) => f.severity === 'error').length;
    const warnings = report.findings.length - errors;
    const failed = stale || (o.failOn === 'warning' && warnings > 0);
    const state = failed ? 'failure' : o.mainMovedTo ? 'pending' : 'success';
    await postStatus(o, report.head.sha, state, (
      stale
        ? `${plural(errors, "migration error")} against ${report.main.ref}`
        : failed
          ? `${plural(warnings, "migration warning")} against ${report.main.ref} (fail-on: warning)`
          : o.mainMovedTo === UNKNOWN_TIP
            ? `Could not confirm ${report.main.ref}'s tip after the check; re-run it`
            : o.mainMovedTo
              ? `${report.main.ref} moved to ${o.mainMovedTo.slice(0, 7)} during the check; re-run it`
            : report.roots.length
              ? `Migrations consistent with ${report.main.ref}`
              : 'No migrations found for a supported framework: nothing checked'
    ));
    result.status = state;
  }
  return result;
}

type StatusTarget = Pick<PublishOptions, 'gh' | 'owner' | 'repo' | 'targetUrl'>;

async function postStatus(o: StatusTarget, sha: string, state: NonNullable<PublishResult['status']>, description: string): Promise<void> {
  await o.gh.request('POST', `/repos/${o.owner}/${o.repo}/statuses/${sha}`, {
    state,
    context: STATUS_CONTEXT,
    description: description.slice(0, 140),
    target_url: o.targetUrl,
  });
}

/**
 * The commit status for a PR that could not be checked (its head could not be fetched, the
 * analysis threw, or it ran out of time): `error`, which blocks a required check like `failure`,
 * so an unchecked PR never keeps an older `success`.
 */
export async function publishError(o: StatusTarget & { sha: string; message: string }): Promise<'error'> {
  await postStatus(o, o.sha, 'error', `Not checked: ${o.message}`);
  return 'error';
}
