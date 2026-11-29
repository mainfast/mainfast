// The GitLab CI/CD components and the Bitbucket Pipelines steps, generated from one place so the
// files in gitlab/ and bitbucket/ (what users include or copy) and what `init --platform` writes
// never drift. Each job runs `npx mainfast@<version> ci <check>`, the version being this CLI's own:
// a template at release X runs the X engines. `test/platform-templates.test.ts` keeps the
// committed files equal to this output (`UPDATE_TEMPLATES=1 npx vitest run test/platform-templates.test.ts` rewrites them).
import { createHash } from "node:crypto";
import { product, PRODUCT_SLUGS, SUITE, type ProductSlug } from "@mainfast/shared/brand";
import pkg from "../package.json" with { type: "json" };
import pins from "./pins.json" with { type: "json" };

export const CLI_VERSION: string = pkg.version;
/** node:22-bookworm (has git), by digest. */
export const NODE_IMAGE = "node:22-bookworm@sha256:7c400d78797d8cbe3f6bb21d2227b86af4cd24b0014cc9f62ff989cc16de988e";
/** Where the GitLab CI/CD Catalog project lives: gitlab.com/mainfast-ci/mainfast. */
export const GITLAB_GROUP = "mainfast-ci";
export const GITLAB_CATALOG_PROJECT = `${GITLAB_GROUP}/${SUITE.githubRepo}`;
/**
 * The component prefix, with gitlab.com spelled out. Never `$CI_SERVER_FQDN`: on any other GitLab
 * that resolves to a project of the same name there, which anyone may have created.
 */
export const GITLAB_COMPONENT_PROJECT = `gitlab.com/${GITLAB_CATALOG_PROJECT}`;
export const GITLAB_CATALOG_URL = `https://gitlab.com/explore/catalog/${GITLAB_CATALOG_PROJECT}`;
/** The Catalog release init includes: the commit of its X.Y.Z tag, so a moved tag changes nothing. */
export const GITLAB_PIN: { version: string; commit: string } = pins.gitlab;
/** `component: gitlab.com/mainfast-ci/mainfast/<check>@<commit> # X.Y.Z`. */
export function gitlabComponentRef(slug: ProductSlug, pin = GITLAB_PIN): string {
  if (!/^[0-9a-f]{40}$/.test(pin.commit)) throw new Error("pins.json: gitlab.commit is not a full commit SHA");
  return `${GITLAB_COMPONENT_PROJECT}/${slug}@${pin.commit} # ${pin.version}`;
}
/** The same files, as plain `include: remote:` from the GitHub repository at the release tag. */
export const rawTemplateUrl = (slug: ProductSlug, version = CLI_VERSION) => `https://raw.githubusercontent.com/${SUITE.githubOrg}/${SUITE.githubRepo}/v${version}/gitlab/templates/${slug}.yml`;

interface Spec {
  /** GitLab `rules:` lines (each `- if: ...`). */
  gitlabRules: string[];
  stage: string;
  failOn: string;
  failOnHelp: string;
  /** What the job does, one comment line. */
  about: string;
  /** Allowed to fail by default (report-only checks that should never block by surprise). */
  needsToken: string;
}

const MR = `$CI_PIPELINE_SOURCE == "merge_request_event"`;
const PUSH_DEFAULT = `$CI_PIPELINE_SOURCE == "push" && $CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH`;
const SCHEDULE = `$CI_PIPELINE_SOURCE == "schedule"`;

const SPECS: Record<ProductSlug, Spec> = {
  intact: {
    gitlabRules: [MR, PUSH_DEFAULT],
    stage: "test",
    failOn: "off",
    failOnHelp: "off (report only), error, warning or notice: the lowest finding level that fails the job and the status",
    about: "merge commits in the merge request (or the push) that silently dropped main's changes or added unrelated ones",
    needsToken: "posts the mainfast/intact status and the MR note",
  },
  migrations: {
    gitlabRules: [MR, PUSH_DEFAULT],
    stage: "test",
    failOn: "error",
    failOnHelp: "error (default), warning or off",
    about: "migrations that would fork or reorder the migration history once merged; a push to the default branch re-checks every open MR",
    needsToken: "posts the mainfast/migrations status and note; re-checking open MRs needs it",
  },
  owners: {
    gitlabRules: [MR, SCHEDULE],
    stage: "test",
    failOn: "",
    failOnHelp: "error, warning or never (default: owners.failOn in .mainfast.yml, else error)",
    about: "changed files no CODEOWNERS section owns, mistakes in the MR's own CODEOWNERS edit, owners who cannot approve; a scheduled pipeline audits the whole file",
    needsToken: "checks each owner is a Developer+ member and posts the mainfast/owners status and note",
  },
  evidence: {
    gitlabRules: [MR],
    stage: ".post",
    failOn: "",
    failOnHelp: "set in .mainfast.yml (evidence.flags); the job fails when a flag at fail level is raised",
    about: "agent-written MRs without proof: tests not run or skipped on the head commit, deleted or weakened tests, unbacked claims; runs after your test jobs (.post)",
    needsToken: "reads the MR (author, labels, description) and its jobs, and posts the mainfast/evidence status and note",
  },
  rollcall: {
    gitlabRules: [SCHEDULE, `$CI_PIPELINE_SOURCE == "web"`],
    stage: "test",
    failOn: "error",
    failOnHelp: "error (default), warning or off",
    about: "settings and recent merges that let a merge skip its checks: pipelines need not succeed, skipped pipelines pass, the branch is not protected, MRs merged with Mainfast failing or missing",
    needsToken: "is NOT used here: Rollcall reads MAINFAST_GITLAB_ROLLCALL_TOKEN, a protected and masked variable that merge request pipelines never see (read_api; api with the Reporter role for its tracking issue). It reads project settings and merged MRs and keeps one tracking issue open while it finds problems",
  },
};

/** One GitLab CI/CD component (also usable as `include: remote:`). */
export function gitlabTemplate(slug: ProductSlug, version = CLI_VERSION): string {
  const s = SPECS[slug];
  const p = product(slug);
  const job = `${SUITE.githubOrg}-${slug}`;
  const report = `${job}.codequality.json`;
  const failOnArg = s.failOn || slug === "owners" ? `--fail-on "$[[ inputs.fail_on ]]"` : "";
  const lines = [
    `# ${p.productName}: ${s.about}.`,
    `# On gitlab.com, from the CI/CD Catalog: include: [{ component: ${GITLAB_COMPONENT_PROJECT}/${slug}@<commit of the ${version} tag> }] (npx mainfast init --platform gitlab writes it)`,
    `# Elsewhere: include: [{ remote: ${rawTemplateUrl(slug, version)}, integrity: sha256-… }] (the hash: npx mainfast init --platform gitlab --include remote)`,
    `# Token: MAINFAST_GITLAB_TOKEN (PROTECTED and masked CI/CD variable, a project access token with the api scope, Developer role) ${s.needsToken}.`,
    `#        Protected, so merge request pipelines (which run the branch's own .gitlab-ci.yml) never see it.`,
    `#        Without it (merge requests from unprotected branches) the job's exit code, its log and the Code Quality report still work.`,
    `# Docs: ${SUITE.homepageUrl}/blob/main/docs/gitlab.md`,
    `spec:`,
    `  inputs:`,
    `    stage:`,
    `      default: ${JSON.stringify(s.stage)}`,
    `      description: ${JSON.stringify(`Stage of the ${job} job.`)}`,
    ...(s.failOn || slug === "owners"
      ? [`    fail_on:`, `      default: ${JSON.stringify(s.failOn)}`, `      description: ${JSON.stringify(`${s.failOnHelp}.`)}`]
      : []),
    `    version:`,
    `      default: ${JSON.stringify(version)}`,
    `      description: "The mainfast npm version the job runs."`,
    `    image:`,
    `      default: ${JSON.stringify(NODE_IMAGE)}`,
    `      description: "A Node 20+ image with git."`,
    `---`,
    `${job}:`,
    `  stage: $[[ inputs.stage ]]`,
    `  image: $[[ inputs.image ]]`,
    `  variables:`,
    `    GIT_DEPTH: "0"`,
    `  rules:`,
    ...s.gitlabRules.map((r) => `    - if: ${r}`),
    `  script:`,
    `    - npx --yes "mainfast@$[[ inputs.version ]]" ci ${slug}${failOnArg ? ` ${failOnArg}` : ""} --codequality ${report}`,
    `  artifacts:`,
    `    when: always`,
    `    reports:`,
    `      codequality: ${report}`,
    "",
  ];
  return lines.join("\n");
}

/** Step definitions for bitbucket-pipelines.yml (anchors), one per check. */
export function bitbucketStep(slug: ProductSlug, version = CLI_VERSION): string[] {
  const p = product(slug);
  return [
    `    - step: &${SUITE.githubOrg}-${slug}`,
    `        name: ${p.checkName}`,
    // Rollcall's admin token is a deployment variable of this environment only.
    ...(slug === "rollcall" ? [`        deployment: ${SUITE.githubOrg}-rollcall`] : []),
    `        image: ${NODE_IMAGE}`,
    `        clone:`,
    `          depth: full`,
    `        script:`,
    `          - npx --yes mainfast@${version} ci ${slug}`,
  ];
}

/** A complete bitbucket-pipelines.yml with the chosen checks (init writes it when there is none). */
export function bitbucketPipelines(slugs: readonly ProductSlug[], version = CLI_VERSION, main = "main"): string {
  const on = (s: ProductSlug) => slugs.includes(s);
  const ref = (s: ProductSlug) => `      - step: *${SUITE.githubOrg}-${s}`;
  // Bitbucket stops a pipeline at the first failed step: your build and tests go first, so a Mainfast
  // finding never keeps them from running, then every pull request check side by side. Evidence
  // reads the earlier steps' results.
  const prSteps = (["intact", "migrations", "owners", "evidence"] as ProductSlug[]).filter(on);
  const lines = [
    `# Mainfast checks for Bitbucket Pipelines (mainfast ${version}). Docs: ${SUITE.homepageUrl}/blob/main/docs/bitbucket.md`,
    `# Tokens (docs/bitbucket.md):`,
    `# - MAINFAST_BITBUCKET_TOKEN, secured repository variable: a repository access token with`,
    `#   Repositories read and Pull requests read, which cannot approve. Pull request pipelines run the`,
    `#   PR's code, so anyone who can push a branch can read it: never give it more. Pull requests write`,
    `#   (for the PR comment) can approve and push. Without a token, each step posts only its Code`,
    `#   Insights report (through the Pipelines proxy) and fails on findings.`,
    `# - MAINFAST_BITBUCKET_ROLLCALL_TOKEN (repository admin, for branch restrictions): a deployment`,
    `#   variable of the "mainfast-rollcall" environment ONLY, restricted to the main branch (Premium).`,
    `#   Without deployment permissions any branch's pipeline can use that environment: then keep the`,
    `#   admin token out of Bitbucket and run "npx mainfast audit rollcall" yourself.`,
    `# To block merges on a failing check: a "passing builds" merge check, enforced (Premium). It counts`,
    `# builds, not which ones: a PR that deletes these steps still passes. Count the mainfast-<check>`,
    `# builds in the minimum and review changes to this file (docs/bitbucket.md#blocking-merges).`,
    `definitions:`,
    `  steps:`,
    ...PRODUCT_SLUGS.filter(on).flatMap((s) => bitbucketStep(s, version)),
    `pipelines:`,
  ];
  if (prSteps.length) {
    lines.push(`  pull-requests:`, `    "**":`, `      # Your build and test steps go here, before the Mainfast steps.`);
    if (prSteps.length > 1) lines.push(`      - parallel:`, ...prSteps.map((s) => `    ${ref(s)}`));
    else lines.push(...prSteps.map(ref));
  }
  if (on("intact") || on("migrations")) {
    lines.push(`  branches:`, `    ${JSON.stringify(main)}:`);
    lines.push(...(["intact", "migrations"] as ProductSlug[]).filter(on).map(ref));
  }
  const schedule = [`      - variables:`, `          - name: MAINFAST_EVENT`, `            default: schedule`];
  if (on("rollcall") || on("owners")) lines.push(`  custom:`);
  if (on("owners")) lines.push(`    # Run on a schedule: Repository settings > Pipelines > Schedules.`, `    mainfast-audit:`, ...schedule, ref("owners"));
  if (on("rollcall"))
    lines.push(`    # Its own pipeline and deployment environment, so the admin token reaches no other step.`, `    mainfast-rollcall:`, ...schedule, ref("rollcall"));
  lines.push("");
  return lines.join("\n");
}

/** GitLab's `integrity:` for a remote include (17.9+): the file at the tag must hash to this. */
export const templateIntegrity = (slug: ProductSlug, version = CLI_VERSION) => `sha256-${createHash("sha256").update(gitlabTemplate(slug, version)).digest("base64")}`;

/**
 * `.gitlab-ci.yml` include lines for init. `component`: the CI/CD component from the GitLab CI/CD
 * Catalog on gitlab.com, pinned to the commit of its release tag (pins.json). `remote` (default):
 * the same file from the release tag on GitHub, pinned by its hash, for any GitLab.
 */
export function gitlabInclude(slugs: readonly ProductSlug[], how: "component" | "remote" = "remote", version = CLI_VERSION): string {
  const lines = [
    `# Mainfast checks (mainfast ${how === "component" ? `${GITLAB_PIN.version}, GitLab CI/CD Catalog` : version}). Docs: ${SUITE.homepageUrl}/blob/main/docs/gitlab.md`,
    `# MAINFAST_GITLAB_TOKEN: a PROTECTED and masked CI/CD variable (docs/gitlab.md#the-tokens). Merge request`,
    `# pipelines run without it: jobs fail on findings and write Code Quality reports, but post nothing.`,
    `# A passing pipeline does not prove these jobs ran: see docs/gitlab.md#blocking-merges.`,
    `include:`,
  ];
  for (const s of slugs)
    lines.push(...(how === "component" ? [`  - component: ${gitlabComponentRef(s)}`] : [`  - remote: ${rawTemplateUrl(s, version)}`, `    integrity: ${templateIntegrity(s, version)}`]));
  lines.push("");
  return lines.join("\n");
}
