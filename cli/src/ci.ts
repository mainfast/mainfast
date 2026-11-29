// `mainfast ci <check>`: one check, in the pipeline it runs in (GitLab CI, Bitbucket Pipelines, or
// GitHub Actions), with the result posted the way that host shows it:
//
//   GitLab     commit status `mainfast/<check>` in the pipeline, one sticky MR note, a Code Quality
//              report file (`--codequality`) for the MR widget, and the job's exit code
//   Bitbucket  build status `mainfast-<check>`, one sticky PR comment, a Code Insights report with
//              annotations, and the step's exit code
//   GitHub     commit status and one sticky PR comment (the Actions remain the GitHub way; this is
//              for running the same command everywhere)
//
// The engines are the same ones the Actions run. Everything the check reads comes from git at the
// change's target branch (policy, CODEOWNERS) and its head; the host API is used to post, to read
// MR/PR metadata and statuses (Evidence), and to check owners and settings (Owners, Rollcall).
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { SUITE, product, type ProductSlug } from "@mainfast/shared/brand";
import { resolveConfig } from "@mainfast/shared/config";
import {
  BitbucketHost,
  CHANGE_NOUN,
  CHANGE_PREFIX,
  detectCi,
  GitLabHost,
  hostFor,
  hostToken,
  markerFor,
  PLATFORM_NAMES,
  type ChangeInfo,
  type CiContext,
  type Host,
  type InsightAnnotation,
  type Platform,
  type StatusState,
} from "@mainfast/shared/hosts";
import type { FetchLike } from "@mainfast/shared/github";
import { GitHub } from "@mainfast/shared/github";
import { exitCodeFor, runCheck as runIntact } from "../../intact/src/check.ts";
import { LEVELS, type Level } from "../../intact/src/config.ts";
import { loadConfigAtRev } from "../../intact/src/extends.ts";
import { Git } from "../../intact/src/git.ts";
import { formatMarkdown as intactMarkdown } from "../../intact/src/report.ts";
import { parseConfig as migrationsConfig } from "../../migrations/src/config.ts";
import { analyze as analyzeMigrations, type MigrationsReport } from "../../migrations/src/engine.ts";
import { toMarkdown as migrationsMarkdown } from "../../migrations/src/report.ts";
import { auditOwners, type OwnerVerifier } from "../../owners/src/audit.ts";
import { LOCATIONS, type Dialect } from "../../owners/src/codeowners.ts";
import { configFromDoc as ownersConfigFromDoc, reaches as ownersReaches, level as ownersLevel } from "../../owners/src/config.ts";
import { bitbucketVerifier, gitlabVerifier } from "../../owners/src/hosts.ts";
import type { PrFile } from "../../owners/src/api.ts";
import { toMarkdown as ownersMarkdown } from "../../owners/src/report.ts";
import type { OwnersReport } from "../../owners/src/types.ts";
import { parsePolicy } from "../../evidence/src/config.ts";
import { evaluate as evaluateEvidence, type EvidenceReport } from "../../evidence/src/evaluate.ts";
import { localSnapshot } from "../../evidence/src/local.ts";
import { checkTitle as evidenceTitle, renderCard } from "../../evidence/src/render.ts";
import { auditBitbucket, auditGitLab, hostAuditMarkdown, type HostAuditReport } from "../../rollcall/src/hosts.ts";
import { CliError, repoRoot, SCHEMA, VERSION, type Result } from "./common.ts";

export const CI_CHECKS: readonly ProductSlug[] = ["intact", "migrations", "rollcall", "owners", "evidence"];

export interface CiOptions {
  check: string;
  dir: string;
  env?: Record<string, string | undefined>;
  /** Refuse to run unless the detected CI is this platform. */
  platform?: string;
  failOn?: string;
  /** Post the sticky note / comment (default true). */
  comment?: boolean;
  /** Post the commit / build status (default true). */
  status?: boolean;
  /** GitLab Code Quality report path (written on every run when set). */
  codequality?: string;
  /** Injected for tests. */
  fetch?: FetchLike;
}

/** What one check produced, before it is posted. */
interface Outcome {
  check: ProductSlug;
  /** The job should fail. */
  failed: boolean;
  /** The posted status should fail, when that differs from the job (a re-checked change). */
  statusFailed?: boolean;
  /** Something to say on the change (a finding of any level). */
  hasFindings: boolean;
  /** Short line for the status description. */
  title: string;
  /** The note / comment body (without marker). */
  markdown: string;
  resolved: string;
  annotations: InsightAnnotation[];
  report: unknown;
  /** Commit the status and report belong to. */
  sha?: string;
  /** Skip posting a status (nothing was checked on this commit). */
  noStatus?: boolean;
  /** Extra lines for the job log. */
  log: string[];
}

const ZERO = /^0+$/;
const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

function gitOut(root: string, args: string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 256 * 1024 * 1024 });
}
function gitTry(root: string, args: string[]): string | undefined {
  try {
    return gitOut(root, args);
  } catch {
    return undefined;
  }
}
const resolves = (root: string, rev: string) => Boolean(gitTry(root, ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`])?.trim());

/** A branch name from the CI environment, before it reaches git as an argument. */
function safeBranch(name: string): string {
  if (!name || name.startsWith("-") || /[\s~^:?*[\\]|\.\.|@\{/.test(name)) throw new CliError(`not a usable branch name: ${JSON.stringify(name)}`);
  return name;
}

/** Full history and `origin/<branch>` for each branch, so merge bases and old commits resolve. */
function prepareGit(root: string, branches: string[], log: string[]): void {
  if (gitTry(root, ["rev-parse", "--is-shallow-repository"])?.trim() === "true") {
    log.push("shallow clone: fetching full history (set GIT_DEPTH: 0, or clone: depth: full on Bitbucket, to skip this)");
    gitTry(root, ["fetch", "--unshallow", "--no-tags", "--quiet", "origin"]);
  }
  for (const b of new Set(branches.filter(Boolean))) {
    if (gitTry(root, ["fetch", "--no-tags", "--quiet", "origin", `+refs/heads/${safeBranch(b)}:refs/remotes/origin/${b}`]) === undefined && !resolves(root, `origin/${b}`))
      log.push(`could not fetch ${b} from origin`);
  }
}

const showAt = (root: string, rev: string, path: string) => gitTry(root, ["show", `${rev}:${path}`]);
const configTextAt = (root: string, rev: string) => showAt(root, rev, SUITE.configFile) ?? showAt(root, rev, SUITE.configFileAlt);

/** `extends:` of another repository is read from GitHub (public, or with GITHUB_TOKEN); `./path` at the same commit. */
function fetcherAt(root: string, rev: string, env: Record<string, string | undefined>) {
  const gh = new GitHub({ token: env.GITHUB_TOKEN || env.GH_TOKEN || undefined, userAgent: `mainfast/${VERSION}` });
  return {
    localFile: async (p: string) => showAt(root, rev, p.replace(/^\.\//, "")),
    repoFile: (o: string, r: string, p: string, ref?: string) => gh.getFileText(o, r, p, ref),
  };
}

// --- per check ---------------------------------------------------------------------------------

interface Ctx {
  root: string;
  ci: CiContext;
  host: Host;
  env: Record<string, string | undefined>;
  failOn?: string;
  main: string;
  change?: ChangeInfo;
  log: string[];
  options: CiOptions;
}

async function intact(c: Ctx): Promise<Outcome> {
  const { root, ci } = c;
  const git = new Git(root);
  let range: string | undefined;
  let base: string | undefined;
  if (ci.change) {
    base = `origin/${ci.change.targetBranch}`;
    range = `${base}..${ci.change.headSha}`;
  } else if (ci.beforeSha && !ZERO.test(ci.beforeSha) && resolves(root, ci.beforeSha)) {
    range = `${ci.beforeSha}..${ci.sha}`;
    base = ci.branch === c.main ? ci.beforeSha : `origin/${c.main}`;
  } else if (ci.branch && ci.branch !== c.main) {
    base = `origin/${c.main}`;
    range = `${base}..${ci.sha}`;
  } else if (ci.platform === "bitbucket" && ci.branch === c.main && resolves(root, `${ci.sha}^1`)) {
    // Bitbucket names no "before" commit: check what the head commit brought in along its first parent
    // (a pull request's merge commit and the branch behind it).
    base = `${ci.sha}^1`;
    range = `${base}..${ci.sha}`;
  }
  const failOn = (c.failOn ?? "off") as Level;
  if (!LEVELS.includes(failOn)) throw new CliError(`--fail-on: expected error, warning, notice or off`);
  if (!range) {
    return { check: "intact", failed: false, hasFindings: false, title: "No merge commits to check here", markdown: "", resolved: "", annotations: [], report: { skipped: "no range" }, noStatus: true, log: ["nothing to check: no change, no earlier commit and on the default branch"] };
  }
  // The config comes from the target branch. If that cannot be read, stop: falling back to the
  // change's own .mainfast.yml would let it loosen its own check.
  if (base && !resolves(root, base)) throw new CliError(`cannot read ${base} to load .mainfast.yml from it; fetch the target branch (GIT_DEPTH: 0)`);
  const config = await loadConfigAtRev(git, root, base ?? ci.sha, undefined);
  const report = runIntact({ cwd: root, range, mainBranch: c.main, config });
  const code = exitCodeFor(report, failOn === "off" ? "error" : failOn);
  const failed = failOn !== "off" && code !== 0;
  const s = report.summary;
  const reportable = s.findings.error + s.findings.warning;
  const annotations: InsightAnnotation[] = report.merges.flatMap((m) =>
    m.findings.filter((f) => f.level !== "off").map((f) => ({ path: f.path, line: f.mergeLines?.start, summary: `${m.merge.short}: ${f.message}`, severity: f.level === "error" ? "HIGH" : f.level === "warning" ? "MEDIUM" : "LOW" }) as InsightAnnotation),
  );
  const enforcement = !failed && reportable ? `**Report-only:** these findings did not fail the job. Set \`fail_on: error\` (template input) or \`--fail-on error\` to block on them.` : "";
  return {
    check: "intact",
    failed: failed || code === 2,
    hasFindings: reportable > 0 || s.errors > 0 || s.unsupported > 0,
    title: s.errors + s.unsupported > 0 ? `${plural(s.errors + s.unsupported, "merge commit")} not checked` : reportable ? `${plural(s.findings.error, "error")}, ${plural(s.findings.warning, "warning")} in ${plural(s.withFindings, "merge commit")}` : s.merges ? `${plural(s.merges, "merge commit")} intact` : "No merge commits, nothing to check",
    markdown: intactMarkdown(report) + (enforcement ? `\n\n${enforcement}\n` : ""),
    resolved: `### ${product("intact").productName}\n\nResolved: no merge commit in this ${CHANGE_NOUN[ci.platform]} drops or adds changes.`,
    annotations,
    report,
    sha: ci.change?.headSha ?? ci.sha,
    log: [],
  };
}

function migrationsOutcome(report: MigrationsReport, platform: Platform, failOn: string, preface?: string): Outcome {
  const errors = report.findings.filter((f) => f.severity === "error").length;
  const failed = failOn === "error" ? !report.ok : failOn === "warning" ? report.findings.length > 0 : false;
  return {
    check: "migrations",
    failed,
    hasFindings: report.findings.length > 0,
    title: !report.ok ? `${plural(errors, "migration error")} against ${report.main.ref}` : report.roots.length ? `Migrations consistent with ${report.main.ref}` : "No migrations found for a supported framework: nothing checked",
    markdown: [report.ok ? undefined : preface, migrationsMarkdown(report)].filter(Boolean).join("\n\n"),
    resolved: `### ${product("migrations").productName}\n\nResolved: migrations are consistent with \`${report.main.ref}\` at ${report.main.sha.slice(0, 7)}.`,
    annotations: report.findings.map((f) => ({ path: f.files[0], summary: `${f.framework} ${f.code}: ${f.message}`, details: f.hint, severity: f.severity === "error" ? "HIGH" : "MEDIUM" })),
    report,
    sha: report.head.sha,
    log: [],
  };
}

const MAIN_REF = "refs/mainfast/main";

/**
 * Why a re-check on main must post nothing: main's tip on origin is no longer this pipeline's
 * commit, or it cannot be read (a failed ls-remote counts as moved). Undefined when it is unchanged.
 */
function mainMoved(c: Ctx): string | undefined {
  const live = gitTry(c.root, ["ls-remote", "origin", `refs/heads/${c.main}`])?.split("\t")[0];
  if (live === c.ci.sha) return undefined;
  return `${live ? `${c.main} moved to ${live.slice(0, 7)}` : `could not read ${c.main}'s tip on origin`} during this re-check: nothing is posted, the pipeline for that commit re-checks every ${CHANGE_NOUN[c.ci.platform]}`;
}

async function migrations(c: Ctx): Promise<Outcome[]> {
  const { root, ci } = c;
  const failOn = c.failOn ?? "error";
  if (ci.change) {
    const target = ci.change.targetBranch;
    gitOut(root, ["update-ref", MAIN_REF, gitOut(root, ["rev-parse", `origin/${target}^{commit}`]).trim()]);
    const policy = migrationsConfig(configTextAt(root, MAIN_REF));
    const report = analyzeMigrations({ repo: root, mainRef: MAIN_REF, headRef: ci.change.headSha, config: policy });
    report.main.ref = target;
    report.head.ref = `${CHANGE_PREFIX[ci.platform]}${ci.change.id}`;
    return [migrationsOutcome(report, ci.platform, failOn)];
  }
  // A push to the default branch: every open change against it is judged again (GitHub: the Action's recheck-open-prs).
  if (ci.branch !== c.main) return [{ check: "migrations", failed: false, hasFindings: false, title: "", markdown: "", resolved: "", annotations: [], report: { skipped: `push to ${ci.branch}, not ${c.main}` }, noStatus: true, log: [`push to ${ci.branch ?? "?"}, not ${c.main}: nothing to re-check`] }];
  if (!c.host.canWrite) {
    c.log.push(`open ${CHANGE_NOUN[ci.platform]}s were not re-checked against ${c.main}: listing them needs a token. Set ${tokenHint(ci.platform)}.`);
    return [];
  }
  gitOut(root, ["update-ref", MAIN_REF, ci.sha]);
  const policy = migrationsConfig(configTextAt(root, MAIN_REF));
  // Every open change: no 50 cap (the host client still stops at its maxPages).
  const open = await c.host.listChanges({ state: "open", target: c.main, max: Infinity });
  const out: Outcome[] = [];
  // A change that could not be checked gets a failing status, so it never keeps an older success.
  const notChecked = (ch: ChangeInfo, why: string): Outcome & { change: ChangeInfo } => ({
    check: "migrations", failed: false, statusFailed: true, hasFindings: false, title: `Not checked: ${why}`.slice(0, 140), markdown: "", resolved: "", annotations: [], report: { error: why }, sha: ch.headSha, log: [], change: ch,
  });
  for (const ch of open) {
    const ref = `refs/mainfast/change/${ch.id}`;
    if (!ch.sameRepo && ci.platform === "bitbucket") {
      c.log.push(`#${ch.id}: from a fork; Bitbucket has no ref for it here, skipped`);
      continue;
    }
    // main moved since this pipeline's commit: the pipeline for the newer commit re-checks every change.
    const moved = mainMoved(c);
    if (moved) {
      c.log.push(moved);
      out.length = 0;
      break;
    }
    if (gitTry(root, ["fetch", "--no-tags", "--quiet", "origin", `+${ch.fetchRef}:${ref}`]) === undefined) {
      c.log.push(`${CHANGE_PREFIX[ci.platform]}${ch.id}: could not fetch ${ch.fetchRef}`);
      out.push(notChecked(ch, `could not fetch ${ch.fetchRef}`));
      continue;
    }
    try {
      const report = analyzeMigrations({ repo: root, mainRef: MAIN_REF, headRef: ref, config: policy, deadline: Date.now() + 120_000 });
      report.main.ref = c.main;
      report.head.ref = `${CHANGE_PREFIX[ci.platform]}${ch.id}`;
      const o = migrationsOutcome(report, ci.platform, failOn, `\`${c.main}\` moved to ${ci.sha.slice(0, 7)}; this ${CHANGE_NOUN[ci.platform]}'s migrations no longer line up with it.`);
      o.statusFailed = o.failed; // honours fail-on: warning, as a change pipeline does
      o.failed = false; // a stale MR is that MR's problem: its status blocks it, this push job stays green
      (o as Outcome & { change: ChangeInfo }).change = ch;
      out.push(o);
    } catch (e) {
      c.log.push(`${CHANGE_PREFIX[ci.platform]}${ch.id}: ${e instanceof Error ? e.message : e}`);
      out.push(notChecked(ch, (e instanceof Error ? e.message : String(e)).split("\n")[0]!));
    }
  }
  c.log.push(`${plural(open.length, `open ${CHANGE_NOUN[ci.platform]}`)} re-checked against ${c.main} at ${ci.sha.slice(0, 7)}, ${out.filter((o) => o.hasFindings && !(o.report as MigrationsReport).ok).length} stale`);
  return out;
}

function changedFiles(root: string, base: string, head: string): PrFile[] {
  const mb = gitOut(root, ["merge-base", base, head]).trim();
  const out: PrFile[] = [];
  const parts = gitOut(root, ["diff", "--name-status", "-z", "-M", mb, head]).split("\0").filter(Boolean);
  for (let i = 0; i < parts.length; ) {
    const st = parts[i++]!;
    if (st.startsWith("R") || st.startsWith("C")) {
      const from = parts[i++]!;
      const to = parts[i++]!;
      out.push({ filename: to, status: st.startsWith("R") ? "renamed" : "copied", previous_filename: from });
    } else out.push({ filename: parts[i++]!, status: st === "A" ? "added" : st === "D" ? "removed" : "modified" });
  }
  return out;
}
const treeFiles = (root: string, rev: string) => gitOut(root, ["ls-tree", "-r", "--name-only", "-z", rev]).split("\0").filter(Boolean);
function codeownersAt(root: string, rev: string, dialect: Dialect) {
  for (const p of LOCATIONS[dialect]) {
    const text = showAt(root, rev, p);
    if (text !== undefined) return { path: p, text, size: Buffer.byteLength(text) };
  }
  return undefined;
}

async function owners(c: Ctx): Promise<Outcome> {
  const { root, ci } = c;
  const dialect: Dialect = ci.platform;
  const baseRev = ci.change ? `origin/${ci.change.targetBranch}` : ci.sha;
  const resolved = await resolveConfig(configTextAt(root, baseRev), fetcherAt(root, baseRev, c.env));
  const cfg = ownersConfigFromDoc(resolved.doc);
  const failOn = ownersLevel("fail-on", c.failOn || cfg.failOn);
  let verify: OwnerVerifier | undefined;
  if (c.host.canWrite) {
    if (c.host instanceof GitLabHost) verify = gitlabVerifier(c.host);
    if (c.host instanceof BitbucketHost) verify = bitbucketVerifier(c.host);
  }
  const notes: string[] = [];
  if (!verify && ci.platform !== "github") notes.push(`Owners were not checked against ${PLATFORM_NAMES[ci.platform]} (no token): only the file itself and coverage were checked. Set ${tokenHint(ci.platform)} to check them.`);
  let report: OwnersReport;
  const teamsAt = (rev: string) => (dialect === "bitbucket" ? showAt(root, rev, ".bitbucket/teams.yaml") : undefined);
  if (ci.change) {
    const head = ci.change.headSha;
    const files = changedFiles(root, baseRev, head);
    const touches = files.some((f) => LOCATIONS[dialect].includes(f.filename) || (f.previous_filename !== undefined && LOCATIONS[dialect].includes(f.previous_filename)) || f.filename === ".bitbucket/teams.yaml");
    report = await auditOwners({
      repository: ci.repo,
      ref: ci.change.targetBranch,
      codeowners: codeownersAt(root, baseRev, dialect),
      files: [],
      pr: { number: ci.change.id, files, trusted: ci.change.sameRepo, proposed: touches ? { ref: head, codeowners: codeownersAt(root, head, dialect), files: treeFiles(root, head), teamsYaml: teamsAt(head) } : undefined },
      config: cfg,
      dialect,
      teamsYaml: teamsAt(baseRev),
      verify,
      notes,
    });
  } else {
    report = await auditOwners({ repository: ci.repo, ref: ci.branch ?? c.main, codeowners: codeownersAt(root, ci.sha, dialect), files: treeFiles(root, ci.sha), config: { ...cfg, dormantDays: 0 }, dialect, teamsYaml: teamsAt(ci.sha), verify, notes });
  }
  const failed = ownersReaches(report.findings, failOn);
  const e = report.findings.filter((f) => f.severity === "error").length;
  return {
    check: "owners",
    failed,
    hasFindings: report.findings.length > 0,
    title: report.findings.length ? `${plural(e, "error")}, ${plural(report.findings.length - e, "warning")}` : ci.change ? "Every changed file has a code owner" : "CODEOWNERS is in order",
    markdown: ownersMarkdown(report),
    resolved: `### ${product("owners").productName}\n\nResolved: every changed file has a code owner and this ${CHANGE_NOUN[ci.platform]}'s CODEOWNERS (if it edits one) has no problems.`,
    annotations: report.findings.map((f) => ({ path: f.line !== undefined ? (f.scope === "proposed" ? report.proposed?.path : report.codeownersPath) : undefined, line: f.line, summary: f.message.replace(/`/g, ""), details: f.hint, severity: f.severity === "error" ? "HIGH" : "MEDIUM" })),
    report,
    sha: ci.change?.headSha ?? ci.sha,
    noStatus: !ci.change,
    log: [],
  };
}

async function evidence(c: Ctx): Promise<Outcome> {
  const { root, ci } = c;
  if (!ci.change) return { check: "evidence", failed: false, hasFindings: false, title: "", markdown: "", resolved: "", annotations: [], report: { skipped: "not a change pipeline" }, noStatus: true, log: [`Evidence checks ${CHANGE_NOUN[ci.platform]}s; this pipeline is not for one.`] };
  const ch = ci.change;
  const base = `origin/${ch.targetBranch}`;
  const { policy, warnings } = parsePolicy(configTextAt(root, base));
  let meta: ChangeInfo | undefined = c.change;
  const notes: string[] = [];
  if (!meta) notes.push(`${CHANGE_NOUN[ci.platform]} details (description, labels, author) could not be read without a token; agent detection used the branch, commits and title only.`);
  const snap = localSnapshot(root, {
    base: gitOut(root, ["merge-base", base, ch.headSha]).trim(),
    head: ch.headSha,
    title: meta?.title ?? ch.title,
    body: meta?.body ?? "",
    branch: ch.sourceBranch,
    labels: meta?.labels ?? [],
    author: meta?.author ?? c.env.GITLAB_USER_LOGIN ?? "",
  });
  snap.repo = ci.repo;
  // GitLab and Bitbucket have no required status checks to read: what is required is what the policy lists.
  if (ci.platform !== "github") snap.required = { contexts: [], sources: [`${PLATFORM_NAMES[ci.platform]} has none; evidence.required_checks`] };
  snap.pr.number = ch.id;
  snap.pr.baseRef = ch.targetBranch;
  if (meta?.authorIsBot) snap.pr.authorType = "Bot";
  if (!c.host.canWrite) notes.push(`Which jobs ran on this commit could not be read without a token; set ${tokenHint(ci.platform)}.`);
  else try {
    const own = c.env.CI_JOB_NAME ?? c.env.BITBUCKET_STEP_NAME;
    const statuses = (await c.host.commitStatuses(ch.headSha)).filter((s) => !/^mainfast\b/i.test(s.context) && s.context !== own && !/^mainfast/i.test(s.key ?? ""));
    // Each job (GitLab) or step (Bitbucket) is a check run on the head commit, so a skipped test job reads as skipped.
    snap.headChecks = {
      sha: ch.headSha,
      checkRuns: statuses.map((s) => ({
        name: s.context,
        headSha: ch.headSha,
        status: s.state === "pending" ? "in_progress" : "completed",
        conclusion: s.state === "success" ? "success" : s.state === "pending" ? null : s.state === "skipped" ? "skipped" : s.state === "canceled" ? "cancelled" : "failure",
        detailsUrl: s.url,
        outputSummary: s.description ?? null,
      })),
      statuses: [],
    };
  } catch (e) {
    notes.push(`Test results on this commit could not be read (${e instanceof Error ? e.message.split(":")[0] : e}); set ${tokenHint(ci.platform)} so Evidence can see which jobs ran.`);
  }
  const report: EvidenceReport = evaluateEvidence(snap, policy, warnings);
  const failed = report.conclusion === "failure";
  const card = renderCard(report, { marker: false }) + (notes.length ? `\n\n${notes.map((n) => `- ${n}`).join("\n")}` : "");
  return {
    check: "evidence",
    failed,
    hasFindings: report.applies && (report.flags.length > 0 || report.conclusion !== "success"),
    title: evidenceTitle(report),
    markdown: card,
    resolved: `### ${product("evidence").productName}\n\nResolved: the evidence on the head commit is in order.`,
    annotations: report.flags.flatMap((f) => (f.locations?.length ? f.locations.map((l) => ({ path: l.path, line: l.line, summary: `${f.title}: ${l.message}`, severity: f.severity === "fail" ? "HIGH" : "MEDIUM" }) as InsightAnnotation) : [{ summary: `${f.title}: ${f.detail}`, severity: f.severity === "fail" ? "HIGH" : "MEDIUM" } as InsightAnnotation])),
    report,
    sha: ch.headSha,
    log: [],
  };
}

async function rollcall(c: Ctx): Promise<Outcome> {
  const { ci, host } = c;
  let report: HostAuditReport;
  if (host instanceof GitLabHost) {
    if (!host.canWrite) throw new CliError("Rollcall reads project settings and merged merge requests: set MAINFAST_GITLAB_ROLLCALL_TOKEN as a protected, masked CI/CD variable (read_api is enough; the tracking issue needs api with the Reporter role)");
    report = await auditGitLab(host);
  } else if (host instanceof BitbucketHost) {
    if (!host.canWrite) throw new CliError("Rollcall reads branch restrictions and merged pull requests: set MAINFAST_BITBUCKET_ROLLCALL_TOKEN (repository admin) as a deployment variable of the mainfast-rollcall environment");
    report = await auditBitbucket(host);
  }
  else throw new CliError("on GitHub, Rollcall runs as the mainfast/rollcall Action, which reads rulesets and branch protection");
  const failOn = c.failOn ?? "error";
  const failed = failOn === "off" ? false : failOn === "warning" ? report.findings.length > 0 : !report.ok;
  return {
    check: "rollcall",
    failed,
    hasFindings: report.findings.length > 0,
    title: report.findings.length ? `${plural(report.findings.filter((f) => f.severity === "error").length, "error")}, ${plural(report.findings.filter((f) => f.severity === "warning").length, "warning")}` : "Merges wait for their checks",
    markdown: hostAuditMarkdown(report, { runUrl: ci.pipelineUrl }),
    resolved: "",
    annotations: [],
    report,
    noStatus: true,
    log: [],
  };
}

function tokenHint(p: Platform): string {
  return p === "gitlab"
    ? "MAINFAST_GITLAB_TOKEN (a project access token with the api scope, Developer role) as a protected, masked CI/CD variable; merge request pipelines from unprotected branches run without it"
    : p === "bitbucket"
      ? "MAINFAST_BITBUCKET_TOKEN (a repository access token: Repositories read and Pull requests read; Pull requests write to comment) as a secured variable"
      : "GITHUB_TOKEN";
}

// --- posting ------------------------------------------------------------------------------------

const STATE = (o: Outcome): StatusState => ((o.statusFailed ?? o.failed) ? "failure" : "success");

async function post(c: Ctx, o: Outcome, change: ChangeInfo | { id: number } | undefined, posted: string[]): Promise<void> {
  const p = product(o.check);
  const { host, ci } = c;
  const sha = o.sha;
  if (c.options.status !== false && sha && !o.noStatus && host.canWrite) {
    try {
      const full = host instanceof BitbucketHost ? await host.fullSha(sha) : sha;
      // Another change's head (a re-check): on GitLab its MR pipeline's ref, so the status lands in the pipeline that gates the merge.
      const ref = change && "fetchRef" in change && sha !== ci.sha ? (ci.platform === "gitlab" ? change.fetchRef : change.sourceBranch) : undefined;
      await host.setStatus(full, { key: `${SUITE.githubOrg}/${o.check}`, name: p.checkName, state: STATE(o), description: o.title || p.checkName, url: ci.pipelineUrl, ref });
      posted.push(`status ${SUITE.githubOrg}/${o.check}: ${STATE(o)} on ${sha.slice(0, 7)}`);
    } catch (e) {
      posted.push(`could not post the status: ${e instanceof Error ? e.message : e}`);
    }
  }
  if (c.options.status !== false && sha && !o.noStatus && host.canReport) {
    try {
      const full = host instanceof BitbucketHost && host.canWrite ? await host.fullSha(sha) : sha;
      const result = (o.statusFailed ?? o.failed) || o.hasFindings ? "FAILED" : "PASSED";
      if (await host.publishReport(full, { id: `mainfast-${o.check}`, title: p.checkName, details: o.title || p.checkName, result, annotations: o.annotations, url: ci.pipelineUrl, data: [{ title: "Findings", type: "NUMBER", value: o.annotations.length }] }))
        posted.push(`Code Insights report mainfast-${o.check} with ${plural(Math.min(o.annotations.length, 1000), "annotation")}`);
    } catch (e) {
      posted.push(`could not post the Code Insights report: ${e instanceof Error ? e.message : e}`);
    }
  }
  if (c.options.comment !== false && change && host.canWrite) {
    const marker = markerFor(ci.platform, p.commentMarker);
    try {
      const what = `${CHANGE_NOUN[ci.platform]} ${ci.platform === "gitlab" ? "note" : "comment"}`;
      if (o.hasFindings) posted.push(`${what} ${await host.upsertNote(change.id, marker, o.markdown)}`);
      else if (o.resolved) {
        const mine = await host.findNote(change.id, marker);
        if (mine && !mine.body.includes("Resolved:")) {
          await host.upsertNote(change.id, marker, o.resolved);
          posted.push(`${what} resolved`);
        }
      }
    } catch (e) {
      posted.push(`could not post the ${CHANGE_NOUN[ci.platform]} ${ci.platform === "gitlab" ? "note" : "comment"}: ${e instanceof Error ? e.message : e}`);
    }
  }
}

/** GitLab Code Quality JSON (shown in the MR widget, Free tier included). */
function codequality(outcomes: Outcome[]): string {
  const sev = { HIGH: "major", MEDIUM: "minor", LOW: "info" } as const;
  const rows = outcomes.flatMap((o) =>
    o.annotations.map((a, i) => ({
      description: `${product(o.check).productName}: ${a.summary}`,
      check_name: `mainfast-${o.check}`,
      fingerprint: Buffer.from(`${o.check}:${a.path ?? ""}:${a.line ?? 0}:${a.summary}:${i}`).toString("base64").slice(0, 64),
      severity: sev[a.severity],
      location: { path: a.path ?? SUITE.configFile, lines: { begin: a.line && a.line > 0 ? a.line : 1 } },
    })),
  );
  return JSON.stringify(rows, null, 2);
}

export async function runCi(o: CiOptions): Promise<Result> {
  const env = o.env ?? process.env;
  if (!CI_CHECKS.includes(o.check as ProductSlug)) throw new CliError(`ci needs a check name: ${CI_CHECKS.join(", ")}`);
  const check = o.check as ProductSlug;
  const ci = detectCi(env);
  if (!ci) throw new CliError("mainfast ci runs inside a pipeline: GitLab CI, Bitbucket Pipelines or GitHub Actions (none detected). Locally, use mainfast check or mainfast audit.");
  if (o.platform && o.platform !== ci.platform) throw new CliError(`--platform ${o.platform}, but this is ${PLATFORM_NAMES[ci.platform]}`);
  const log: string[] = [];
  // Rollcall's token reads settings (Bitbucket: repository admin). It is its own variable, kept out of
  // merge request / pull request pipelines, which run the change's code; Rollcall never runs there.
  const rollcallName = ci.platform === "gitlab" ? "MAINFAST_GITLAB_ROLLCALL_TOKEN" : ci.platform === "bitbucket" ? "MAINFAST_BITBUCKET_ROLLCALL_TOKEN" : undefined;
  if (check === "rollcall" && ci.change) throw new CliError(`Rollcall runs on schedules and by hand, never in a ${CHANGE_NOUN[ci.platform]} pipeline: that pipeline runs the change's own code.`);
  if (ci.change && rollcallName && env[rollcallName])
    log.push(`WARNING: ${rollcallName} is visible to this ${CHANGE_NOUN[ci.platform]} pipeline, which runs the change's code. Make it a ${ci.platform === "gitlab" ? "protected variable" : "deployment variable of the mainfast-rollcall environment, restricted to the main branch"}.`);
  const hostEnv = check === "rollcall" && rollcallName && env[rollcallName] ? { ...env, [ci.platform === "gitlab" ? "MAINFAST_GITLAB_TOKEN" : "MAINFAST_BITBUCKET_TOKEN"]: env[rollcallName] } : env;
  const host = hostFor(ci, hostEnv, { fetch: o.fetch, userAgent: `mainfast/${VERSION}` });
  const root = repoRoot(o.dir);
  const main = ci.defaultBranch ?? (await host.defaultBranch().catch(() => undefined)) ?? (gitTry(root, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])?.trim().replace(/^origin\//, "") || "main");
  prepareGit(root, [ci.change?.targetBranch ?? "", main], log);
  let change: ChangeInfo | undefined;
  if (ci.change && host.canWrite) {
    try {
      change = await host.getChange(ci.change.id);
    } catch (e) {
      log.push(`could not read ${CHANGE_PREFIX[ci.platform]}${ci.change.id}: ${e instanceof Error ? e.message : e}`);
    }
  }
  const c: Ctx = { root, ci, host, env, failOn: o.failOn || undefined, main, change, log, options: o };
  const outcomes: Outcome[] =
    check === "intact" ? [await intact(c)] : check === "migrations" ? await migrations(c) : check === "owners" ? [await owners(c)] : check === "evidence" ? [await evidence(c)] : [await rollcall(c)];

  const posted: string[] = [];
  if (!host.canWrite)
    posted.push(
      `${host.canReport ? "only the Code Insights report was posted (through the Pipelines proxy)" : `nothing posted to ${PLATFORM_NAMES[ci.platform]}`}: no token. Set ${tokenHint(ci.platform)} for the ${ci.platform === "bitbucket" ? "build" : "commit"} status and the ${CHANGE_NOUN[ci.platform]} ${ci.platform === "gitlab" ? "note" : "comment"}; the job's exit code and log stand without it.`,
    );
  for (const out of outcomes) {
    const target = (out as Outcome & { change?: ChangeInfo }).change ?? (ci.change && out.sha === ci.change.headSha ? ci.change : undefined);
    // A migrations re-check posts each verdict only while main is still the commit it was judged against.
    if (check === "migrations" && !ci.change && target && host.canWrite) {
      const moved = mainMoved(c);
      if (moved) {
        posted.push(moved);
        break;
      }
    }
    await post(c, out, target, posted);
  }
  if (check === "rollcall" && host instanceof GitLabHost && host.canWrite) posted.push(...(await trackingIssue(host, outcomes[0]!)));
  if (o.codequality) {
    const path = isAbsolute(o.codequality) ? o.codequality : join(root, o.codequality);
    writeFileSync(path, codequality(outcomes));
    posted.push(`code quality report: ${o.codequality}`);
  }

  const failed = outcomes.some((x) => x.failed);
  const json = {
    schema: SCHEMA,
    command: "ci",
    ok: !failed,
    check,
    platform: ci.platform,
    repo: ci.repo,
    change: ci.change ? { id: ci.change.id, target: ci.change.targetBranch, head: ci.change.headSha } : null,
    event: ci.event,
    token: (hostEnv !== env ? rollcallName : hostToken(ci.platform, env)?.name) ?? (host instanceof BitbucketHost && host.viaProxy ? "pipelines-proxy" : null),
    results: outcomes.map((x) => ({ failed: x.failed, title: x.title, sha: x.sha ?? null, report: x.report })),
    posted,
    log: [...log, ...outcomes.flatMap((x) => x.log)],
  };
  const text = [
    `${product(check).productName} on ${PLATFORM_NAMES[ci.platform]} ${ci.repo}${ci.change ? ` ${CHANGE_PREFIX[ci.platform]}${ci.change.id}` : ""}`,
    ...json.log.map((l) => `- ${l}`),
    "",
    ...outcomes.map((x) => x.markdown || x.title).filter(Boolean),
    "",
    ...posted.map((l) => `posted: ${l}`),
    failed ? `\nresult: FAILED` : `\nresult: passed`,
  ].join("\n");
  return { exitCode: failed ? 1 : 0, json, text };
}

/** GitLab: one open issue while Rollcall finds problems, updated each run, closed when clean. */
async function trackingIssue(host: GitLabHost, o: Outcome): Promise<string[]> {
  const marker = product("rollcall").commentMarker;
  const title = `${product("rollcall").productName}: merges that skip their checks`;
  try {
    const me = await host.rest.get<{ username?: string }>("/user").then((u) => u.username?.toLowerCase(), () => undefined);
    const open = await host.rest.pagesByLink<{ iid: number; description?: string | null; author?: { username?: string } }>(`${host.project}/issues?state=opened&per_page=100&search=${encodeURIComponent(product("rollcall").productName)}&in=title`);
    const mine = open.find((i) => (i.description ?? "").startsWith(marker) && (!me || i.author?.username?.toLowerCase() === me));
    const body = `${marker}\n${o.markdown}`;
    if (o.hasFindings) {
      if (mine) {
        if (mine.description !== body) await host.rest.send("PUT", `${host.project}/issues/${mine.iid}`, { description: body });
        return [`tracking issue #${mine.iid} updated`];
      }
      const created = await host.rest.send<{ iid: number }>("POST", `${host.project}/issues`, { title, description: body });
      return [`tracking issue #${created.iid} opened`];
    }
    if (mine) {
      await host.rest.send("PUT", `${host.project}/issues/${mine.iid}`, { description: `${marker}\n### ${product("rollcall").productName}\n\nResolved: nothing lets a merge skip its checks any more.`, state_event: "close" });
      return [`tracking issue #${mine.iid} closed`];
    }
  } catch (e) {
    return [`could not update the tracking issue: ${e instanceof Error ? e.message : e}`];
  }
  return [];
}
