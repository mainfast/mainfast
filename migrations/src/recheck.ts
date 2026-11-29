// Push-to-main mode: main just moved, so every open PR's migrations are judged
// against the new main. Lists every open PR (GITHUB_TOKEN is enough), fetches each
// head as refs/pull/<n>/head, re-runs the analysis, and comments/labels the
// stale ones (and clears the label on PRs that became clean). A PR that cannot be
// checked gets an `error` status; nothing is posted for a PR whose head, or for any
// PR once main, moved since the fetch (a newer run owns that verdict).
import type { MigrationsConfig } from './config.js';
import { analyze, loadConfigFromRef, type MigrationsReport } from './engine.js';
import { git, TimeBudgetError, Tree, tryGit } from './git.js';
import { publish, publishError, type PublishResult } from './publish.js';
import { parseNextLink, resolveCommentAuthor, type GitHub } from '@mainfast/shared/github';
import { mdCode, mdText } from '@mainfast/shared/markdown';

const plural = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? "" : "s"}`;

export interface RecheckOptions {
  repoDir: string;
  gh: GitHub;
  owner: string;
  repo: string;
  mainBranch: string;
  remote?: string;
  label?: string;
  comment?: boolean;
  /** Set the blocking commit status on every re-checked head (default true). */
  status?: boolean;
  /** Most open PRs to re-check; 0 or unset re-checks every one. */
  maxPrs?: number;
  /** Time one PR's analysis may take before it gets an `error` status (default 120 s). */
  budgetMs?: number;
  /** `fail-on`: `warning` fails the commit status on warnings too (as in check mode). */
  failOn?: string;
  config?: MigrationsConfig;
  targetUrl?: string;
  /** Login the token posts as (input `comment-author`); default GET /user, else github-actions[bot]. */
  commentAuthor?: string;
  /** Skip `git fetch` (tests that prepared the refs themselves). */
  noFetch?: boolean;
}

export interface RecheckEntry {
  number: number;
  title: string;
  stale: boolean;
  report?: MigrationsReport;
  published?: PublishResult;
  error?: string;
  /** Why nothing was posted: the PR's head or main moved after the fetch. */
  skipped?: string;
}

interface PullSummary {
  number: number;
  title: string;
  draft?: boolean;
  head: { sha: string; ref: string };
  base: { ref: string };
  labels?: Array<{ name: string }>;
}

export const MAIN_REF = 'refs/mainfast/main';
export const prRef = (n: number) => `refs/mainfast/pr/${n}`;

export const DEFAULT_BUDGET_MS = 120_000;

/** Every page of a listing, following `Link: rel="next"` with no page cap. */
async function listAll<T>(gh: GitHub, path: string): Promise<T[]> {
  const out: T[] = [];
  const seen = new Set<string>();
  for (let next: string | undefined = path; next && !seen.has(next); ) {
    seen.add(next);
    const res = await gh.request<unknown>('GET', next);
    if (!Array.isArray(res.data) || !res.data.length) break;
    out.push(...(res.data as T[]));
    next = parseNextLink(res.headers.get('link'));
  }
  return out;
}

const firstLine = (e: unknown) => (e instanceof Error ? e.message : String(e)).split('\n')[0]!;

export async function recheckOpenPrs(o: RecheckOptions): Promise<RecheckEntry[]> {
  const remote = o.remote ?? 'origin';
  const all = await listAll<PullSummary>(
    o.gh,
    `/repos/${o.owner}/${o.repo}/pulls?state=open&base=${encodeURIComponent(o.mainBranch)}&per_page=100`,
  );
  const pulls = o.maxPrs && o.maxPrs > 0 ? all.slice(0, o.maxPrs) : all;
  const budgetMs = o.budgetMs ?? DEFAULT_BUDGET_MS;

  const fetchErrors = new Map<number, string>();
  if (!o.noFetch) {
    const fetch = (specs: string[]) => git(o.repoDir, ['fetch', '--no-tags', '--quiet', remote, ...specs]);
    const mainSpec = `+refs/heads/${o.mainBranch}:${MAIN_REF}`;
    const prSpec = (n: number) => `+refs/pull/${n}/head:${prRef(n)}`;
    try {
      fetch([mainSpec, ...pulls.map((p) => prSpec(p.number))]);
    } catch {
      // one bad ref fails the whole batch; fall back to one fetch per PR so the rest still get checked
      fetch([mainSpec]);
      for (const p of pulls) {
        try {
          fetch([prSpec(p.number)]);
        } catch (e) {
          fetchErrors.set(p.number, `could not fetch refs/pull/${p.number}/head: ${firstLine(e)}`);
        }
      }
    }
  }
  const mainTree = Tree.atRef(o.repoDir, MAIN_REF, o.mainBranch);
  const config = o.config ?? loadConfigFromRef(mainTree);
  const label = o.label ?? config.label;
  const mainSha = git(o.repoDir, ['rev-parse', MAIN_REF]).trim();
  const commentAuthor = (o.comment ?? true) && pulls.length ? await resolveCommentAuthor(o.gh, o.commentAuthor) : undefined;

  /** main's and the PR's tips on the remote now; undefined when they cannot be read (or with noFetch, which has no remote to ask). */
  const live = (n: number): { main?: string; head?: string } | undefined => {
    if (o.noFetch) return undefined;
    try {
      const refs = new Map(
        git(o.repoDir, ['ls-remote', remote, `refs/heads/${o.mainBranch}`, `refs/pull/${n}/head`])
          .split('\n')
          .filter(Boolean)
          .map((l) => l.split('\t') as [string, string])
          .map(([sha, ref]) => [ref, sha]),
      );
      return { main: refs.get(`refs/heads/${o.mainBranch}`), head: refs.get(`refs/pull/${n}/head`) };
    } catch {
      return undefined;
    }
  };

  const out: RecheckEntry[] = [];
  let mainMoved: string | undefined;
  for (const p of pulls) {
    const entry: RecheckEntry = { number: p.number, title: p.title, stale: false };
    out.push(entry);
    if (mainMoved) {
      entry.skipped = mainMoved;
      continue;
    }
    if (fetchErrors.has(p.number)) entry.error = fetchErrors.get(p.number);
    else {
      try {
        const report = analyze({ repo: o.repoDir, mainRef: MAIN_REF, headRef: prRef(p.number), config, deadline: Date.now() + budgetMs });
        report.main.ref = o.mainBranch;
        report.head.ref = `#${p.number}`;
        entry.report = report;
        entry.stale = !report.ok;
      } catch (e) {
        entry.error =
          e instanceof TimeBudgetError
            ? `analysis ran over its ${Math.round(budgetMs / 1000)} s time budget and was stopped; the other PRs were still checked`
            : firstLine(e);
      }
    }

    // Post only what is still true: main and this PR's head as they were analysed.
    const now = live(p.number);
    // the head that was fetched (and analysed); none when the fetch itself failed
    const analysedHead = entry.report?.head.sha ?? (fetchErrors.has(p.number) ? undefined : tryGit(o.repoDir, ['rev-parse', '--verify', '--quiet', `${prRef(p.number)}^{commit}`]));
    // An unreadable tip counts as moved: a verdict is posted only for a main confirmed unchanged.
    if (!o.noFetch && !now?.main) {
      mainMoved = `could not read ${o.mainBranch}'s tip on ${remote} (git ls-remote failed), so nothing more is posted; the next re-check covers this PR`;
      entry.skipped = mainMoved;
      continue;
    }
    if (now?.main && now.main !== mainSha) {
      mainMoved = `${o.mainBranch} moved to ${now.main.slice(0, 7)} during this re-check; the re-check for that push covers this PR`;
      entry.skipped = mainMoved;
      continue;
    }
    if (now?.head && analysedHead && now.head !== analysedHead) {
      entry.skipped = `head moved to ${now.head.slice(0, 7)} after it was fetched; the PR's own run checks the new head`;
      continue;
    }

    if (entry.report) {
      try {
        entry.published = await publish(entry.report, {
          gh: o.gh,
          owner: o.owner,
          repo: o.repo,
          pr: p.number,
          currentLabels: (p.labels ?? []).map((l) => l.name),
          label,
          comment: o.comment ?? true,
          status: o.status ?? true,
          failOn: o.failOn,
          targetUrl: o.targetUrl,
          commentAuthor,
          preface: `${mdCode(o.mainBranch)} moved to ${mainSha.slice(0, 7)}; this PR's migrations no longer line up with it.`,
        });
      } catch (e) {
        entry.error = firstLine(e);
      }
    }
    if (entry.error && (o.status ?? true) && entry.published?.status === undefined) {
      try {
        const status = await publishError({ gh: o.gh, owner: o.owner, repo: o.repo, targetUrl: o.targetUrl, sha: analysedHead ?? now?.head ?? p.head.sha, message: entry.error });
        entry.published = { comment: 'none', label: 'none', ...entry.published, status };
      } catch (e) {
        entry.error += `; the error status could not be posted either: ${firstLine(e)}`;
      }
    }
  }
  return out;
}

export function recheckMarkdown(entries: RecheckEntry[], mainBranch: string): string {
  const stale = entries.filter((e) => e.stale);
  const lines = [
    `### Open PRs re-checked against ${mdCode(mainBranch)}`,
    '',
    `${plural(entries.length, "open PR")} checked, ${stale.length} stale${
      entries.some((e) => e.error) ? `, ${entries.filter((e) => e.error).length} not checked` : ''
    }${entries.some((e) => e.skipped) ? `, ${entries.filter((e) => e.skipped).length} left to a newer run` : ''}.`,
    '',
  ];
  if (entries.length) {
    lines.push('| PR | Result | Findings |', '|---|---|---|');
    for (const e of entries)
      lines.push(
        `| #${e.number} ${mdText(e.title, 200)} | ${e.skipped ? 'skipped' : e.error ? 'error' : e.stale ? 'stale' : 'ok'} | ${
          e.skipped ? mdText(e.skipped, 200) : e.error ? mdText(e.error, 200) : (e.report?.findings ?? []).map((f) => `${f.framework}:${f.code}`).join(', ')
        } |`,
      );
  }
  return lines.join('\n');
}
