// Offline mode and Action enrichment from a local checkout.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { readRepoFile, repoPathKind, UnsafeRepoPathError } from "@mainfast/shared/repo-file";
import { mergeCoverage, parseCoverage } from "./analyze/coverage.ts";
import { CONFIG_FILE } from "./constants.ts";
import { assertGitCanIgnoreAttributes, diffFiles, GitTooOldError, hasCommit, listCommits, readGitAiNotes, revParse, showFile, git } from "./diff/git.ts";
import type { CoverageReport, FileChange, ManifestTexts, PrSnapshot } from "./types.ts";

/** Coverage reports are routinely over the default cap; this only bounds a hostile file. */
const MAX_COVERAGE_BYTES = 256 * 1024 * 1024;

export interface LoadedCoverage {
  report?: CoverageReport;
  /** Files that do not exist. */
  missing: string[];
  /** Policy paths not read: outside the repository, through a symlink, or too large. */
  refused: Array<{ path: string; reason: string }>;
}

/**
 * `policyPaths` come from a file in the repository, so they are read only from inside it.
 * `explicitPaths` are the caller's own (--coverage, the Action's coverage-files input), read as given.
 */
export function loadCoverage(policyPaths: string[], cwd: string, explicitPaths: string[] = []): LoadedCoverage {
  const reports: CoverageReport[] = [];
  const missing: string[] = [];
  const refused: LoadedCoverage["refused"] = [];
  for (const p of policyPaths) {
    try {
      const text = readRepoFile(cwd, p, MAX_COVERAGE_BYTES);
      if (text === undefined) missing.push(p);
      else reports.push(parseCoverage(text, p));
    } catch (e) {
      if (!(e instanceof UnsafeRepoPathError)) throw e;
      refused.push({ path: p, reason: e.message });
    }
  }
  for (const p of explicitPaths) {
    const abs = resolve(cwd, p);
    if (!existsSync(abs)) missing.push(p);
    else reports.push(parseCoverage(readFileSync(abs, "utf8"), p));
  }
  return { report: mergeCoverage(reports), missing, refused };
}

export type CoverageRefusal = { kind: "changed" | "unsafe"; reason: string };

/**
 * Why the Action must not read a requested coverage file, or undefined when it may. The PR controls
 * the checkout, so a requested path is refused when it leaves the workspace, when it or any parent
 * directory is changed by the PR (`changed`: repository paths the PR adds, edits, renames or
 * deletes), when any component is a symlink, or when its realpath is not the path itself.
 */
export function coverageRefusal(root: string, p: string, changed: ReadonlySet<string>): CoverageRefusal | undefined {
  const rel = relative(root, resolve(root, p));
  if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) return { kind: "unsafe", reason: `${p}: outside the workspace` };
  const parts = rel.split(sep);
  for (let i = 1; i <= parts.length; i++) {
    const prefix = parts.slice(0, i).join("/");
    if (changed.has(prefix)) return { kind: "changed", reason: `${p}: ${i === parts.length ? "the file" : `\`${prefix}\``} is changed by this PR` };
  }
  let kind: ReturnType<typeof repoPathKind>;
  try {
    kind = repoPathKind(root, rel);
  } catch (e) {
    if (e instanceof UnsafeRepoPathError) return { kind: "unsafe", reason: `${p}: ${e.message}` };
    throw e;
  }
  if (kind === undefined) return undefined; // missing: reported as not found
  if (realpathSync(join(root, rel)) !== join(realpathSync(root), rel)) return { kind: "unsafe", reason: `${p}: resolves somewhere else` };
  return undefined;
}

export interface LocalOptions {
  base: string;
  head?: string;
  title?: string;
  body?: string;
  branch?: string;
  labels?: string[];
  author?: string;
  notes?: boolean;
}

/** Both versions of each changed package.json (merge base and head), from git. */
export function localManifests(cwd: string, base: string, head: string, files: FileChange[]): Record<string, ManifestTexts> | undefined {
  const changed = files.filter((f) => f.status !== "added" && f.status !== "removed" && /(^|\/)package\.json$/.test(f.path));
  if (!changed.length) return undefined;
  const mergeBase = git(cwd, ["merge-base", base, head], { allowFail: true }).trim();
  if (!mergeBase) return undefined;
  return Object.fromEntries(changed.map((f) => [f.path, { before: showFile(cwd, mergeBase, f.previousPath ?? f.path), after: showFile(cwd, head, f.path) }]));
}

/** Build a snapshot from git alone. Check results are absent, so check-based flags do not fire. */
export function localSnapshot(cwd: string, o: LocalOptions): PrSnapshot {
  // Fails closed: an old git would let the branch's .gitattributes hide its own diff.
  assertGitCanIgnoreAttributes();
  const headSha = revParse(cwd, o.head ?? "HEAD");
  const baseSha = revParse(cwd, o.base);
  const commits = listCommits(cwd, baseSha, headSha);
  const files = diffFiles(cwd, baseSha, headSha);
  const manifests = localManifests(cwd, baseSha, headSha, files);
  const branch = o.branch ?? (git(cwd, ["rev-parse", "--abbrev-ref", o.head ?? "HEAD"], { allowFail: true }).trim() || "HEAD");
  return {
    repo: "local/local",
    pr: {
      number: 0,
      title: o.title ?? commits[0]?.message.split("\n")[0] ?? "",
      body: o.body ?? "",
      authorLogin: o.author ?? "",
      authorType: "User",
      headRef: branch,
      headSha,
      baseRef: o.base,
      baseSha,
      labels: o.labels ?? [],
    },
    commits,
    files,
    ...(manifests ? { manifests } : {}),
    gitAiNotes: o.notes === false ? undefined : readGitAiNotes(cwd, commits.map((c) => c.sha)),
  };
}

/** Policy text as it is on the base commit, so a PR cannot loosen its own gate. */
export function localPolicyText(cwd: string, baseRev: string): string | undefined {
  return showFile(cwd, baseRev, CONFIG_FILE) ?? showFile(cwd, baseRev, ".mainfast.yaml");
}

/**
 * When the Action runs in a full checkout (fetch-depth: 0) that contains both shas, replace the API
 * file list (whose patches GitHub truncates) with a local diff and read git-ai notes.
 */
export function enrichFromLocal(snap: PrSnapshot, cwd: string): { snap: PrSnapshot; used: boolean; reason?: string } {
  try {
    assertGitCanIgnoreAttributes();
  } catch (e) {
    // Falls back to the API diff (whose hidden patches are reported as diff_hidden) rather than
    // trusting a local diff the checkout's .gitattributes could shape.
    if (e instanceof GitTooOldError) return { snap, used: false, reason: e.message };
    throw e;
  }
  if (!existsSync(resolve(cwd, ".git")) && !git(cwd, ["rev-parse", "--git-dir"], { allowFail: true })) return { snap, used: false };
  if (!hasCommit(cwd, snap.pr.headSha) || !hasCommit(cwd, snap.pr.baseSha)) return { snap, used: false };
  const files = diffFiles(cwd, snap.pr.baseSha, snap.pr.headSha);
  // The API lists at most 250 commits; git lists them all.
  const commits = (snap.totals?.commits ?? 0) > snap.commits.length ? listCommits(cwd, snap.pr.baseSha, snap.pr.headSha) : snap.commits;
  const gitAiNotes = readGitAiNotes(
    cwd,
    commits.map((c) => c.sha),
    { fetch: true },
  );
  const manifests = localManifests(cwd, snap.pr.baseSha, snap.pr.headSha, files);
  // The local diff and commit list are complete: nothing is left unlisted.
  const totals = { commits: Math.min(snap.totals?.commits ?? 0, commits.length) || undefined, files: undefined };
  return { snap: { ...snap, files, commits, ...(manifests ? { manifests } : {}), totals, gitAiNotes: { ...snap.gitAiNotes, ...gitAiNotes } }, used: true };
}
