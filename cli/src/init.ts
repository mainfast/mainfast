// `init`: write the workflows and a starter config. Touches only fixed paths inside the repository,
// never overwrites without force, never pushes and never changes branch protection.
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { readRepoFile, repoPathKind } from "@mainfast/shared/repo-file";
import { PRODUCT_SLUGS, product, SUITE, type ProductSlug } from "@mainfast/shared/brand";
import { CliError, platformFor, repoRoot, SCHEMA, type HostPlatform, type Result } from "./common.ts";
import { bitbucketPipelines, CLI_VERSION, GITLAB_CATALOG_URL, gitlabInclude, GITLAB_COMPONENT_PROJECT } from "./platform-templates.ts";
import { codeownersIn, migrationsFacts, nothingToMigrate, otherWorkflowNames } from "./facts.ts";
import { PINS, STARTER_CONFIG, WORKFLOWS, workflowPath } from "./templates.ts";

export interface InitOptions {
  dir: string;
  checks?: readonly string[];
  dryRun?: boolean;
  force?: boolean;
  /** github (default from the origin remote), gitlab or bitbucket. */
  platform?: string;
  /** GitLab: include the CI/CD components (default) or the same files as remote includes. */
  include?: string;
}

/** Where each platform's checks are set up. */
export const PIPELINE_FILE: Record<Exclude<HostPlatform, "github">, string> = { gitlab: ".gitlab-ci.yml", bitbucket: "bitbucket-pipelines.yml" };

/** Whether a GitLab or Bitbucket pipeline file sets up this check. */
export function installedInPipeline(root: string, platform: Exclude<HostPlatform, "github">, slug: ProductSlug): string[] {
  const rel = PIPELINE_FILE[platform];
  let text: string | undefined;
  try {
    text = readRepoFile(root, rel);
  } catch {
    return [];
  }
  if (!text) return [];
  const markers = platform === "gitlab" ? [`/${slug}@`, `/templates/${slug}.yml`, ` ci ${slug}`] : [` ci ${slug}`];
  return markers.some((m) => text!.includes(m)) ? [rel] : [];
}

/** The origin remote is on a code host other than gitlab.com, github.com or bitbucket.org: a self-managed GitLab. */
export function selfManagedGitlab(root: string): boolean {
  let url: string;
  try {
    url = execFileSync("git", ["remote", "get-url", "origin"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return false;
  }
  const host = /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([^/:]+)/i.exec(url)?.[1]?.toLowerCase();
  return Boolean(host) && !["gitlab.com", "github.com", "bitbucket.org"].includes(host!) && !url.startsWith("/") && !url.startsWith(".");
}

/** Next steps on GitLab and Bitbucket. */
export function platformSteps(platform: Exclude<HostPlatform, "github">, slugs: readonly ProductSlug[], root: string, merge?: string, how?: "component" | "remote"): string[] {
  const steps = [merge ?? "Review the new files, commit them and open a merge request. Nothing has been pushed."];
  if (platform === "gitlab") {
    if (how === "remote") steps.push("The checks are included as remote files from the release tag on GitHub, each pinned by its integrity hash (GitLab 17.9+), because the CI/CD Catalog components live on gitlab.com. On gitlab.com, --include component uses the Catalog instead.");
    else if (how === "component") steps.push(`The checks are CI/CD components from the GitLab CI/CD Catalog (${GITLAB_CATALOG_URL}), pinned to this version. On a self-managed GitLab, use --include remote.`);
    steps.push("Add a masked CI/CD variable MAINFAST_GITLAB_TOKEN: a project access token with the api scope and the Developer role (Settings > Access tokens). Without it the jobs still run and fail on findings, but post no status or MR note.");
    if (slugs.includes("rollcall")) steps.push("Rollcall reads its own MAINFAST_GITLAB_ROLLCALL_TOKEN: make it protected and masked, so merge request pipelines (which run branch code) never see it (read_api, or api with the Reporter role for its tracking issue).");
    steps.push('To block merges on findings: Settings > Merge requests > "Pipelines must succeed" on, and "Skipped pipelines are considered successful" off. The failing job (and its mainfast/<check> status) then blocks the merge.');
    if (slugs.includes("intact")) steps.push("Intact is report-only as installed: on a finding its status stays green. To block, include it with inputs: { fail_on: error }.");
    if (slugs.includes("rollcall") || slugs.includes("owners")) steps.push(`Rollcall${slugs.includes("owners") ? " and the full Owners audit" : ""} run on a schedule: Build > Pipeline schedules > New schedule (weekly) on the default branch.`);
    if (slugs.includes("evidence")) steps.push("Evidence runs in the .post stage, after your test jobs; it reads their results from the MR's head commit (job names matching test, spec, jest, pytest, …; set evidence.test_checks in .mainfast.yml for others).");
    if (slugs.includes("owners")) steps.push("Owners reads CODEOWNERS (root, docs/ or .gitlab/) with GitLab's rules: [Sections], ^[Optional] sections, default owners and !exclusions. Code owner approval itself needs GitLab Premium.");
  } else {
    steps.push("Add a secured repository variable MAINFAST_BITBUCKET_TOKEN: a repository access token with Repositories read and Pull requests read (Pull requests write for the PR comment; never more, pull request pipelines run the PR's code). Without it each step posts only its Code Insights report and fails on findings.");
    if (slugs.includes("rollcall")) steps.push('Rollcall runs in the custom pipeline "mainfast-rollcall", in the deployment environment mainfast-rollcall: create it (Repository settings > Deployments), restrict it to the main branch (Premium) and put MAINFAST_BITBUCKET_ROLLCALL_TOKEN (Repository admin) there as its only variable. Without deployment permissions, keep the admin token out of Bitbucket and run "npx mainfast audit rollcall" yourself.');
    steps.push('To block merges on findings: Repository settings > Branch restrictions on your main branch: "Minimum number of successful builds" with no failed builds, and "Prevent a merge with unresolved merge checks" (Premium).');
    if (slugs.includes("intact")) steps.push("Intact is report-only as installed: add --fail-on error to its script line to block on findings.");
    if (slugs.includes("rollcall") || slugs.includes("owners")) steps.push('Schedule the custom pipelines weekly (Repository settings > Pipelines > Schedules): "mainfast-audit" (the Owners audit) and "mainfast-rollcall".');
    if (slugs.includes("evidence")) steps.push("Evidence is the last step of the pull-requests pipeline: put your build and test steps before it.");
    if (slugs.includes("owners")) steps.push("Owners reads .bitbucket/CODEOWNERS with Bitbucket's rules, and .bitbucket/teams.yaml for @teams/ owners.");
  }
  void root;
  return steps;
}

function defaultBranchOf(root: string): string {
  try {
    const head = execFileSync("git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (head) return head.replace(/^origin\//, "");
  } catch {
    /* no origin HEAD */
  }
  try {
    return execFileSync("git", ["symbolic-ref", "--short", "HEAD"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || "main";
  } catch {
    return "main";
  }
}

export const hostedAppUrl = () => `https://github.com/apps/${SUITE.githubOrg}`;

/** Workflow files in the repository that already use this check's action. */
export function installedIn(root: string, slug: ProductSlug): string[] {
  const rel = ".github/workflows";
  // Throws on a symlink: .github/workflows must be a real directory inside the repository.
  if (repoPathKind(root, rel) !== "directory") return [];
  const action = product(slug).actionRef.split("@")[0]!;
  return readdirSync(join(root, rel))
    .filter((f) => /\.ya?ml$/.test(f))
    .filter((f) => {
      try {
        return readRepoFile(root, `${rel}/${f}`)?.includes(`uses: ${action}@`) ?? false;
      } catch {
        return false; // a symlink, a directory or an oversized file is not an installed check
      }
    })
    .map((f) => `${rel}/${f}`);
}

/** Next steps that hold for this repository: only names that will exist, only advice that applies. */
export function nextSteps(root: string, slugs: readonly ProductSlug[]): string[] {
  const steps = ["Review the new files, commit them and open a pull request. Nothing has been pushed."];
  // Each of these is posted on every pull request, so requiring it never leaves a PR waiting.
  const required: string[] = [];
  if (slugs.includes("owners")) required.push(`"${product("owners").checkName}" (or the job "owners")`);
  if (slugs.includes("evidence")) required.push(`"${product("evidence").checkName}"`);
  if (slugs.includes("migrations")) required.push(`"${product("migrations").statusContext ?? "mainfast/migrations"}"`);
  if (required.length) steps.push(`To block merges on findings, make ${required.join(", ")} required in branch protection or a ruleset.`);
  if (slugs.includes("intact"))
    steps.push(
      `Intact is report-only as installed: on a finding its check run is neutral, which GitHub counts as passing. To block on dropped changes, set fail-on: error in ${workflowPath("intact")}, then make "${product("intact").checkName}" required too (it is posted on every pull request).`,
    );
  if (slugs.includes("evidence")) {
    const names = otherWorkflowNames(root);
    if (!names.includes("CI"))
      steps.push(`Evidence: set workflows: [CI] in ${workflowPath("evidence")} to the name of your test workflow${names.length ? ` (this repository has ${names.map((n) => `"${n}"`).join(", ")})` : ""}.`);
  }
  if (slugs.includes("rollcall")) steps.push("Rollcall runs weekly and keeps one tracking issue open while it finds problems. After you change a ruleset, run it by hand from the Actions tab.");
  if (slugs.includes("owners") && !codeownersIn(root)) steps.push("Owners needs a CODEOWNERS file; until you add one, every run reports it as missing.");
  if (slugs.includes("migrations")) {
    const m = migrationsFacts(root);
    if (m && !m.roots.length) steps.push(nothingToMigrate(m));
  }
  steps.push(`Each workflow pins its ${SUITE.name} action to the commit of the v${PINS.version} release. To follow every v0 release instead, change that ref to v0 (for example ${product("intact").actionRef}).`);
  return steps;
}

export function runInit(opts: InitOptions): Result {
  const root = repoRoot(opts.dir);
  const platform = platformFor(root, opts.platform);
  const wanted = opts.checks?.length ? opts.checks : PRODUCT_SLUGS;
  for (const c of wanted) if (!PRODUCT_SLUGS.includes(c as ProductSlug)) throw new CliError(`unknown check: ${c} (expected one of ${PRODUCT_SLUGS.join(", ")})`);
  const slugs = [...new Set(wanted)] as ProductSlug[];

  const written: string[] = [];
  const overwritten: string[] = [];
  const unchanged: string[] = [];
  const skipped: Array<{ path: string; reason: string }> = [];

  const place = (rel: string, content: string): void => {
    const current = readRepoFile(root, rel);
    const abs = join(root, rel);
    const exists = current !== undefined;
    if (current === content) return void unchanged.push(rel);
    if (exists && !opts.force) return void skipped.push({ path: rel, reason: "exists with different content; use --force to replace it" });
    if (!opts.dryRun) {
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content);
    }
    (exists ? overwritten : written).push(rel);
  };

  let mergeNote: string | undefined;
  let gitlabHow: "component" | "remote" | undefined;
  if (platform === "github") {
    for (const slug of slugs) {
      const rel = workflowPath(slug);
      const others = installedIn(root, slug).filter((f) => f !== rel);
      if (others.length) skipped.push({ path: rel, reason: `already installed in ${others.join(", ")}` });
      else place(rel, WORKFLOWS[slug]);
    }
  } else {
    if (opts.include && !["component", "remote"].includes(opts.include)) throw new CliError("--include: expected component or remote");
    // The Catalog components live on gitlab.com: a self-managed GitLab gets the remote includes.
    const how = (gitlabHow = (opts.include as "component" | "remote" | undefined) ?? (selfManagedGitlab(root) ? "remote" : "component"));
    const rel = PIPELINE_FILE[platform];
    const missing = slugs.filter((s) => !installedInPipeline(root, platform, s).length);
    const content = platform === "gitlab" ? gitlabInclude(slugs, how) : bitbucketPipelines(slugs, CLI_VERSION, defaultBranchOf(root));
    const current = readRepoFile(root, rel);
    if (current === undefined || opts.force) place(rel, content);
    else if (!missing.length) unchanged.push(rel);
    else {
      // Never edit someone's pipeline: say exactly what to add.
      const part = platform === "gitlab" ? gitlabInclude(missing, how).split("\n").filter((l) => l.startsWith("  - ")).join("\n") : bitbucketPipelines(missing, CLI_VERSION, defaultBranchOf(root));
      skipped.push({ path: rel, reason: `exists; add the ${missing.join(", ")} check${missing.length === 1 ? "" : "s"} yourself (below)` });
      mergeNote = platform === "gitlab"
        ? `Add to the include: list of ${rel}:\n${part}`
        : `Merge the steps and pipelines below into ${rel} (anchors under definitions: steps:, the step references under pipelines:):\n${part}`;
    }
  }
  if (repoPathKind(root, SUITE.configFileAlt)) skipped.push({ path: SUITE.configFile, reason: `${SUITE.configFileAlt} already exists` });
  else place(SUITE.configFile, STARTER_CONFIG);

  const steps = platform === "github" ? nextSteps(root, slugs) : platformSteps(platform, slugs, root, mergeNote, gitlabHow);
  // A dry run lists files under would_write / would_overwrite: nothing is under written.
  const files = opts.dryRun ? { written: [], overwritten: [], would_write: written, would_overwrite: overwritten } : { written, overwritten };
  const pinned = platform === "github" ? { version: PINS.version, actions: Object.fromEntries(slugs.map((s) => [s, PINS.actions[s]])) } : { version: CLI_VERSION, component: platform === "gitlab" ? GITLAB_COMPONENT_PROJECT : undefined, include: platform === "gitlab" ? gitlabHow : undefined };
  const json = { schema: SCHEMA, command: "init", ok: true, repo: root, platform, dry_run: Boolean(opts.dryRun), checks: slugs, ...files, unchanged, skipped, next_steps: steps, pinned, hosted_app: platform === "github" ? hostedAppUrl() : null };
  const verb = opts.dryRun ? "would write" : "wrote";
  const lines = [
    ...written.map((f) => `${verb}  ${f}`),
    ...overwritten.map((f) => `${opts.dryRun ? "would replace" : "replaced"}  ${f}`),
    ...unchanged.map((f) => `unchanged  ${f}`),
    ...skipped.map((s) => `skipped  ${s.path}: ${s.reason}`),
    "",
    "Next:",
    ...steps.map((s) => `- ${s}`),
    ...(platform === "github" ? [`- Optional, for organizations: ${SUITE.name} Enterprise, the hosted GitHub App, runs these without workflow files and adds a dashboard and alerts: ${SUITE.pricingUrl}`] : []),
  ];
  return { exitCode: 0, json, text: lines.join("\n") };
}
