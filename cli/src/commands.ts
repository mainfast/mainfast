// `check` and `audit`, thin wrappers over the product CLIs. All of them read only: audit never asks a
// product to comment, label, post a status or write a snapshot.
import { BitbucketHost, GitLabHost, hostToken, type CiContext } from "@mainfast/shared/hosts";
import { readRepoFile } from "@mainfast/shared/repo-file";
import { CliError, githubRepo, githubToken, mainRef, originHost, platformFor, repoRoot, safeRef, SCHEMA, VERSION, type HostPlatform, type Result } from "./common.ts";
import { auditOwners, type OwnerVerifier } from "../../owners/src/audit.ts";
import { localCodeowners, localFiles } from "../../owners/src/load.ts";
import { parseConfig as ownersConfig } from "../../owners/src/config.ts";
import { bitbucketVerifier, gitlabVerifier } from "../../owners/src/hosts.ts";
import { toText as ownersText } from "../../owners/src/report.ts";
import { auditBitbucket, auditGitLab, hostAuditMarkdown } from "../../rollcall/src/hosts.ts";
import { parseReport, runProduct } from "./products.ts";

export const AUDIT_CHECKS = ["rollcall", "owners", "migrations", "evidence"] as const;
export type AuditCheck = (typeof AUDIT_CHECKS)[number];

export const AUDIT_NEEDS: Record<AuditCheck, string> = {
  rollcall: "A GitHub origin remote. A private repository also needs GITHUB_TOKEN or GH_TOKEN. No checkout and no administration permission needed.",
  owners: "Nothing for the offline lint. With a GitHub origin remote and a token it runs the full audit of the default branch's CODEOWNERS on GitHub (not the working tree), which also checks that each owner exists and has write access. --offline lints the working tree.",
  migrations: "A checkout with the main branch fetched. No token needed.",
  evidence: "A checkout with the main branch fetched; this local run skips the evidence that comes from CI checks. To evaluate a pull request: a GitHub origin remote and a token.",
};

export interface CheckOptions {
  dir: string;
  commit?: string;
  range?: string;
  main?: string;
  failOn?: string;
  /** The product's own text output instead of a JSON report. */
  text?: boolean;
}

function assemble(command: string, extra: Record<string, unknown>, r: { code: number; stdout: string; stderr: string }, text: boolean): Result {
  if (text) {
    if (r.code === 2) throw new CliError(r.stderr.trim() || r.stdout.trim() || "exit code 2");
    return { exitCode: r.code, json: {}, text: r.stdout.trimEnd() };
  }
  const { report, error } = parseReport(r);
  if (error !== undefined) throw new CliError(error);
  const failed = r.code !== 0;
  return { exitCode: r.code, json: { schema: SCHEMA, command, ok: !failed, ...extra, exit_code: r.code, report }, text: "" };
}

export async function runCheck(o: CheckOptions): Promise<Result> {
  const root = repoRoot(o.dir);
  const args = o.text ? ["check"] : ["check", "--json"];
  if (o.commit) args.push(safeRef("commit", o.commit));
  if (o.range) args.push("--range", safeRef("range", o.range));
  if (o.main) args.push("--main", safeRef("main", o.main));
  if (o.failOn) args.push("--fail-on", o.failOn);
  return assemble("check", { repo: root }, await runProduct(root, "intact", args), Boolean(o.text));
}

export interface AuditOptions {
  dir: string;
  check: string;
  platform?: string;
  main?: string;
  pr?: number;
  offline?: boolean;
  text?: boolean;
}

function auditArgs(root: string, o: AuditOptions): string[] {
  const repo = githubRepo(root);
  const needRepo = () => {
    if (!repo) throw new CliError(`audit ${o.check}: no GitHub origin remote. Needs: ${AUDIT_NEEDS[o.check as AuditCheck]}`);
    return repo;
  };
  switch (o.check as AuditCheck) {
    case "rollcall":
      return ["audit", "--github-repo", needRepo(), "--format", "json"];
    case "owners":
      if (o.offline || !repo || !githubToken()) return ["lint", "--repo", root, "--format", "json"];
      return ["audit", "--github-repo", repo, "--format", "json"];
    case "migrations":
      return ["check", "--repo", root, "--main", mainRef(root, o.main), "--format", "json"];
    case "evidence":
      if (o.pr !== undefined) {
        if (!Number.isInteger(o.pr) || o.pr <= 0) throw new CliError("--pr: expected a pull request number");
        return ["pr", "--repo", needRepo(), "--pr", String(o.pr), "--json"];
      }
      return ["local", "--base", mainRef(root, o.main), "--repo", root, "--json"];
    default:
      throw new CliError(`unknown check: ${o.check} (expected one of ${AUDIT_CHECKS.join(", ")})`);
  }
}

/** A host adapter for the origin remote, for audits run outside a pipeline. */
function originAdapter(root: string, platform: Exclude<HostPlatform, "github">): GitLabHost | BitbucketHost {
  const origin = originHost(root);
  if (!origin || origin.platform !== platform)
    throw new CliError(
      platform === "gitlab"
        ? "no GitLab origin remote this command will send a token to: gitlab.com, or a self-managed server named by MAINFAST_GITLAB_URL (https://host[:port], the remote's own host)"
        : "no bitbucket.org origin remote (Bitbucket Data Center is not supported)",
    );
  const ctx: CiContext = {
    platform,
    repo: origin.repo,
    apiUrl: platform === "gitlab" ? `${origin.server}/api/v4` : "https://api.bitbucket.org/2.0",
    webUrl: origin.server,
    sha: "",
    event: "manual",
  };
  const token = hostToken(platform)?.value;
  const ua = `mainfast/${VERSION}`;
  return platform === "gitlab" ? new GitLabHost(ctx, token, { userAgent: ua }) : new BitbucketHost(ctx, token, { userAgent: ua, email: process.env.MAINFAST_BITBUCKET_EMAIL || undefined });
}

async function hostAudit(root: string, o: AuditOptions, platform: Exclude<HostPlatform, "github">): Promise<Result | undefined> {
  const needs = AUDIT_NEEDS_HOST[o.check as AuditCheck];
  const extra = { repo: root, check: o.check, platform, needs };
  if (o.check === "rollcall") {
    if (!hostToken(platform)) throw new CliError(`audit rollcall on ${platform}: ${needs}`);
    const host = originAdapter(root, platform);
    const report = host instanceof GitLabHost ? await auditGitLab(host) : await auditBitbucket(host);
    const code = report.ok ? 0 : 1;
    return { exitCode: code, json: { schema: SCHEMA, command: "audit", ok: report.ok, ...extra, exit_code: code, report }, text: hostAuditMarkdown(report) };
  }
  if (o.check === "owners") {
    let verify: OwnerVerifier | undefined;
    if (!o.offline && hostToken(platform)) {
      const host = originAdapter(root, platform);
      verify = host instanceof GitLabHost ? gitlabVerifier(host) : bitbucketVerifier(host);
    }
    const report = await auditOwners({
      repository: root,
      files: localFiles(root),
      codeowners: localCodeowners(root, platform),
      config: ownersConfig(readRepoFile(root, ".mainfast.yml") ?? readRepoFile(root, ".mainfast.yaml")),
      dialect: platform,
      teamsYaml: platform === "bitbucket" ? readRepoFile(root, ".bitbucket/teams.yaml") : undefined,
      verify,
    });
    const code = report.ok ? 0 : 1;
    return { exitCode: code, json: { schema: SCHEMA, command: "audit", ok: report.ok, ...extra, exit_code: code, report }, text: o.text ? ownersText(report) : "" };
  }
  if (o.check === "evidence" && o.pr !== undefined) throw new CliError(`audit evidence --pr reads GitHub pull requests. On ${platform === "gitlab" ? "GitLab" : "Bitbucket"}, Evidence runs in the pipeline: mainfast ci evidence.`);
  return undefined; // migrations and local evidence read git only, the same on every host
}

export const AUDIT_NEEDS_HOST: Record<AuditCheck, string> = {
  rollcall: "A GitLab or Bitbucket origin remote and a token: MAINFAST_GITLAB_TOKEN (read_api) or MAINFAST_BITBUCKET_TOKEN (repository admin, to read branch restrictions).",
  owners: "Nothing for the offline lint of the working tree's CODEOWNERS with the host's rules. With MAINFAST_GITLAB_TOKEN or MAINFAST_BITBUCKET_TOKEN it also checks that each owner can approve.",
  migrations: AUDIT_NEEDS.migrations,
  evidence: "A checkout with the main branch fetched; this local run skips the evidence that comes from CI jobs.",
};

export async function runAudit(o: AuditOptions): Promise<Result> {
  const root = repoRoot(o.dir);
  const platform = platformFor(root, o.platform);
  if (!AUDIT_CHECKS.includes(o.check as AuditCheck)) throw new CliError(`unknown check: ${o.check} (expected one of ${AUDIT_CHECKS.join(", ")})`);
  if (platform !== "github") {
    const r = await hostAudit(root, o, platform);
    if (r) return r;
  }
  const args = auditArgs(root, o);
  const asked = o.text ? args.map((a) => (a === "json" ? "text" : a)).filter((a) => a !== "--json") : args;
  return assemble("audit", { repo: root, check: o.check, needs: AUDIT_NEEDS[o.check as AuditCheck] }, await runProduct(root, o.check, asked), Boolean(o.text));
}
