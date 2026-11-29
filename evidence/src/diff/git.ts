// Local git access for offline mode (CLI `local`) and for the Action when the workspace is a full
// checkout: diff, commits and git-ai notes (refs/notes/ai) without any API call.
import { execFileSync } from "node:child_process";
import type { CommitInfo, FileChange } from "../types.ts";
import { isBinaryFormat, parseGitDiff } from "./patch.ts";

export const GIT_AI_NOTES_REF = "refs/notes/ai";

/** Git's well-known empty tree: as the attributes source it means "no .gitattributes anywhere". */
export const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
/** `--attr-source` (and GIT_ATTR_SOURCE) are needed to ignore the checkout's .gitattributes. */
export const MIN_GIT: readonly [number, number] = [2, 42];

/**
 * Options in front of every git command. The repository being judged must not decide how its own
 * diff looks: a PR that adds `*.test.ts -diff` (or `binary`, a textconv or filter driver) would
 * otherwise turn a removed assertion into "Binary files differ". So attributes come from the empty
 * tree (not the checkout's .gitattributes), no global attributes file is read, and no external diff
 * runs. Diffs add `--no-textconv --no-ext-diff` on top (see diffFiles).
 */
export const HARDENED_GIT_ARGS: readonly string[] = ["-c", "core.attributesFile=/dev/null", "-c", "diff.external=", `--attr-source=${EMPTY_TREE}`];

export class GitTooOldError extends Error {
  constructor(version: string) {
    super(
      `git ${version || "(unknown version)"} cannot ignore the repository's .gitattributes (needs git ${MIN_GIT.join(".")} or later for --attr-source); ` +
        "a PR could hide its own diff. Upgrade git, or use the diff from the GitHub API.",
    );
    this.name = "GitTooOldError";
  }
}

/** Parses `git version 2.54.0 (Apple Git-157)` -> [2, 54]. */
export function parseGitVersion(out: string): [number, number] | undefined {
  const m = /git version (\d+)\.(\d+)/.exec(out);
  return m ? [Number(m[1]), Number(m[2])] : undefined;
}

export function gitVersionOk(v: [number, number] | undefined): boolean {
  return !!v && (v[0] > MIN_GIT[0] || (v[0] === MIN_GIT[0] && v[1] >= MIN_GIT[1]));
}

let checkedVersion: string | undefined;
/** Fails closed (GitTooOldError) when the installed git cannot ignore the repository's attributes. */
export function assertGitCanIgnoreAttributes(versionText?: string): void {
  if (versionText === undefined && checkedVersion !== undefined) return;
  const out = versionText ?? execFileSync("git", ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (!gitVersionOk(parseGitVersion(out))) throw new GitTooOldError(out.trim().replace(/^git version /, ""));
  if (versionText === undefined) checkedVersion = out;
}

export function git(cwd: string, args: string[], opts: { allowFail?: boolean } = {}): string {
  try {
    assertGitCanIgnoreAttributes();
  } catch (err) {
    if (opts.allowFail) return "";
    throw err;
  }
  try {
    return execFileSync("git", [...HARDENED_GIT_ARGS, ...args], {
      cwd,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C", GIT_ATTR_SOURCE: EMPTY_TREE, GIT_EXTERNAL_DIFF: "" },
    });
  } catch (err) {
    if (opts.allowFail) return "";
    const e = err as { stderr?: Buffer | string; message: string };
    throw new Error(`git ${args.join(" ")} failed: ${String(e.stderr ?? e.message).trim()}`);
  }
}

export function revParse(cwd: string, ref: string): string {
  return git(cwd, ["rev-parse", "--verify", `${ref}^{commit}`]).trim();
}

export function hasCommit(cwd: string, sha: string): boolean {
  try {
    execFileSync("git", ["cat-file", "-e", `${sha}^{commit}`], { cwd, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const DIFF_ARGS = ["diff", "-M", "--no-color", "--no-ext-diff", "--no-textconv", "--unified=3"];

/**
 * Three-dot diff (merge-base..head), which is what a GitHub PR shows, with the repository's
 * attributes ignored. A file git still calls binary (by content: a NUL byte) and that is not a
 * known binary format is diffed again with `--text`, so a test file cannot hide its changes by
 * carrying a NUL byte; it is marked `binaryText` so the tamper check raises it.
 */
export function diffFiles(cwd: string, base: string, head: string): FileChange[] {
  const range = `${base}...${head}`;
  const files = parseGitDiff(git(cwd, [...DIFF_ARGS, range]));
  const suspicious = files.filter((f) => f.binary && !isBinaryFormat(f.path));
  if (!suspicious.length) return files;
  const paths = [...new Set(suspicious.flatMap((f) => [f.path, ...(f.previousPath ? [f.previousPath] : [])]))];
  const asText = new Map(parseGitDiff(git(cwd, [...DIFF_ARGS, "--text", range, "--", ...paths])).map((f) => [f.path, f]));
  return files.map((f) => {
    const t = asText.get(f.path);
    return t && suspicious.includes(f) ? { ...t, binary: true, binaryText: true } : f;
  });
}

export function listCommits(cwd: string, base: string, head: string): CommitInfo[] {
  const sep = "\x1e";
  const fs = "\x1f";
  const out = git(cwd, ["log", "--reverse", `--format=%H${fs}%an${fs}%ae${fs}%cn${fs}%ce${fs}%B${sep}`, `${base}..${head}`]);
  return out
    .split(sep)
    .map((s) => s.replace(/^\n/, ""))
    .filter((s) => s.trim())
    .map((s) => {
      const [sha, an, ae, cn, ce, ...rest] = s.split(fs);
      return {
        sha: sha!,
        authorName: an ?? "",
        authorEmail: ae ?? "",
        committerName: cn,
        committerEmail: ce,
        message: rest.join(fs).trim(),
      };
    });
}

/** Best effort: fetch git-ai notes from origin, then read the note for every commit. */
export function readGitAiNotes(cwd: string, shas: string[], opts: { fetch?: boolean } = {}): Record<string, string> {
  if (opts.fetch) git(cwd, ["fetch", "--quiet", "origin", `+${GIT_AI_NOTES_REF}:${GIT_AI_NOTES_REF}`], { allowFail: true });
  const notes: Record<string, string> = {};
  for (const sha of shas) {
    const n = git(cwd, ["notes", `--ref=${GIT_AI_NOTES_REF}`, "show", sha], { allowFail: true });
    if (n.trim()) notes[sha] = n;
  }
  return notes;
}

export function showFile(cwd: string, rev: string, path: string): string | undefined {
  const out = git(cwd, ["show", "--no-textconv", `${rev}:${path}`], { allowFail: true });
  return out === "" ? undefined : out;
}
