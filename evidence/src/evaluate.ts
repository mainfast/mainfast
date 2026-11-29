// One PR snapshot + policy -> one evidence report. Pure: no I/O.
import type { EvidencePolicy } from "./config.ts";
import { evaluateChecks, type ChecksEval } from "./analyze/checks.ts";
import { evaluateClaims, type Claim } from "./analyze/claims.ts";
import { evaluateCoverage, type CoverageEval } from "./analyze/coverage.ts";
import type { Finding } from "./analyze/finding.ts";
import { detectProvenance, type Provenance } from "./analyze/provenance.ts";
import { scanSecrets, type SecretHit } from "./analyze/secrets.ts";
import { evaluateSize, type SizeEval } from "./analyze/size.ts";
import { evaluateTamper, type TamperEval } from "./analyze/tamper.ts";
import type { Flag, PrSnapshot } from "./types.ts";

export type Conclusion = "success" | "failure" | "neutral" | "pending";

export interface EvidenceReport {
  repo: string;
  pr: PrSnapshot["pr"];
  applies: boolean;
  appliesReason: string;
  provenance: Provenance;
  checks: ChecksEval;
  tamper: TamperEval;
  coverage: CoverageEval;
  claims: Claim[];
  size: SizeEval;
  secrets: SecretHit[];
  /** Findings that policy kept, with their severity. Ordered: fail first. */
  flags: Flag[];
  conclusion: Conclusion;
  policyWarnings: string[];
}

/** GitHub lists at most 250 commits and 3,000 files per PR: what was not listed was not inspected. */
export function incompleteFindings(snap: PrSnapshot): Finding[] {
  const t = snap.totals;
  if (!t) return [];
  const parts: string[] = [];
  if (t.commits !== undefined && t.commits > snap.commits.length)
    parts.push(`${t.commits} commits, of which GitHub listed ${snap.commits.length}: agent signals in the others were not read`);
  if (t.files !== undefined && t.files > snap.files.length)
    parts.push(`${t.files} changed files, of which ${snap.files.length} were listed: the others were not checked for tampering, tests or secrets`);
  return parts.length ? [{ id: "pr_not_fully_inspected", title: "PR too large to inspect fully", detail: `${parts.join("; ")}.` }] : [];
}

export function evaluate(snap: PrSnapshot, policy: EvidencePolicy, policyWarnings: string[] = []): EvidenceReport {
  const provenance = detectProvenance(snap, policy.agents);
  const incomplete = incompleteFindings(snap);
  // Fail closed: commits GitHub did not list were not inspected for agent signals, so "not an agent
  // PR" cannot be concluded; the PR is judged as if it were one.
  const commitsUnread = (snap.totals?.commits ?? 0) > snap.commits.length;
  const applies = policy.applyTo === "all" || provenance.isAgent || commitsUnread;
  const appliesReason =
    policy.applyTo === "all"
      ? "policy applies to every PR"
      : provenance.isAgent
        ? `agent PR (${provenance.agents.join(", ")})`
        : commitsUnread
          ? `${snap.totals!.commits} commits, only ${snap.commits.length} could be read for agent signals: judged as an agent PR`
          : "no agent signal found";

  const checks = evaluateChecks(snap, policy);
  const tamper = evaluateTamper(snap.files, policy, snap.manifests);
  const coverage = evaluateCoverage(snap.files, snap.coverage, policy, snap.coverageUnavailable);
  const { claims, findings: claimFindings } = evaluateClaims(snap.pr.title, snap.pr.body, tamper, checks);
  const size = evaluateSize(snap.files, policy);
  const secrets = scanSecrets(snap.files, policy);

  const findings: Finding[] = [...incomplete, ...checks.findings, ...tamper.findings, ...coverage.findings, ...claimFindings, ...size.findings, ...secrets.findings];
  const flags: Flag[] = [];
  if (applies)
    for (const f of findings) {
      const sev = policy.flags[f.id];
      if (sev === "off") continue;
      flags.push({ ...f, severity: sev });
    }
  flags.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "fail" ? -1 : 1));

  let conclusion: Conclusion = "success";
  if (applies) {
    if (flags.some((f) => f.severity === "fail")) conclusion = "failure";
    else if (checks.pending) conclusion = "pending";
    else if (flags.length) conclusion = policy.warnConclusion;
  }
  return {
    repo: snap.repo,
    pr: snap.pr,
    applies,
    appliesReason,
    provenance,
    checks,
    tamper,
    coverage,
    claims,
    size,
    secrets: secrets.hits,
    flags,
    conclusion,
    policyWarnings,
  };
}
