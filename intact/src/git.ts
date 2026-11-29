import { spawnSync } from "node:child_process";

export class GitError extends Error {
  constructor(
    message: string,
    readonly args: string[],
    readonly status: number | null,
    readonly stderr: string,
  ) {
    super(message);
    this.name = "GitError";
  }
}

export interface GitResult {
  stdout: string;
  stderr: string;
  status: number;
}

/** The empty tree: an attributes source with no attributes in it. */
export const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/**
 * Commands whose output depends on gitattributes (diff drivers, `-diff`/`binary`, textconv, merge
 * drivers, filters). The repository's own `.gitattributes` is written by whoever wrote the branch
 * under check, so a pull request could mark a file `-diff` or `merge=ours` and hide what a merge
 * dropped. These commands read attributes from the empty tree instead (`--attr-source`, git 2.42+);
 * on older git they run against the git directory alone (`--bare`), which reads no in-tree
 * attributes. `check-attr` is not listed: its callers name the tree to read with `--source`.
 */
const ATTR_SENSITIVE = new Set(["diff", "show", "merge-tree", "blame", "log", "merge", "add", "write-tree"]);

/** Config that keeps git output stable and free of user-specific behavior. */
const BASE_CONFIG = [
  "-c", "core.quotePath=false",
  "-c", "diff.noprefix=false",
  "-c", "diff.mnemonicPrefix=false",
  "-c", "diff.external=",
  "-c", "color.ui=false",
  "-c", "rerere.enabled=false",
  "-c", "core.attributesFile=/dev/null",
];

/** Thin synchronous git runner bound to one repository. */
export class Git {
  private versionCache: [number, number, number] | undefined;
  private readonly firstParentLines = new Map<string, Set<string>>();
  private gitDirCache: string | undefined;

  constructor(readonly cwd: string) {}

  /** Run git; throws GitError unless the exit code is in `okStatus`. */
  run(args: string[], opts: { okStatus?: number[]; input?: string; cwd?: string } = {}): GitResult {
    const ok = opts.okStatus ?? [0];
    const isolation = this.attrIsolation(subcommand(args), opts.cwd);
    const res = spawnSync("git", [...BASE_CONFIG, ...isolation.pre, ...args], {
      cwd: opts.cwd ?? this.cwd,
      encoding: "utf8",
      maxBuffer: 1024 * 1024 * 512,
      input: opts.input,
      env: { ...process.env, GIT_PAGER: "cat", LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", ...isolation.env },
    });
    if (res.error) {
      throw new GitError(`git ${args[0]} failed to start: ${res.error.message}`, args, null, "");
    }
    const status = res.status ?? -1;
    if (!ok.includes(status)) {
      throw new GitError(
        `git ${args.join(" ")} exited ${status}: ${res.stderr.trim()}`,
        args,
        status,
        res.stderr,
      );
    }
    return { stdout: res.stdout, stderr: res.stderr, status };
  }

  /** git 2.42+ reads attributes from a named tree (`--attr-source`). */
  supportsAttrSource(): boolean {
    return this.versionAtLeast(2, 42);
  }

  private attrIsolation(cmd: string, cwd?: string): { pre: string[]; env: Record<string, string> } {
    if (!ATTR_SENSITIVE.has(cmd)) return { pre: [], env: {} };
    if (this.supportsAttrSource()) return { pre: [`--attr-source=${EMPTY_TREE}`], env: {} };
    // Older git: no work tree, so no in-tree .gitattributes. A temporary work tree (the merge
    // strategy for git < 2.36) cannot run this way; the caller refuses it (see automerge.ts).
    if (cwd && cwd !== this.cwd) throw new Error("git 2.42 or later is needed to merge in a temporary work tree without the branch's .gitattributes");
    return { pre: ["--bare"], env: { GIT_DIR: this.gitDir() } };
  }

  private gitDir(): string {
    if (!this.gitDirCache) {
      const r = spawnSync("git", ["rev-parse", "--absolute-git-dir"], { cwd: this.cwd, encoding: "utf8", env: { ...process.env, LC_ALL: "C" } });
      const dir = r.status === 0 ? r.stdout.trim() : "";
      if (!dir) throw new GitError(`git rev-parse --absolute-git-dir failed: ${(r.stderr ?? "").trim()}`, ["rev-parse"], r.status, r.stderr ?? "");
      this.gitDirCache = dir;
    }
    return this.gitDirCache;
  }

  /** git's own binary test: a NUL byte in the first 8000 bytes. */
  isBinaryBlob(rev: string, path: string): boolean {
    const id = this.blobId(rev, path);
    if (!id) return false;
    const r = spawnSync("git", ["cat-file", "blob", id], { cwd: this.cwd, maxBuffer: 1024 * 1024 * 512, env: { ...process.env, LC_ALL: "C" } });
    if (r.status !== 0 || !r.stdout) return false;
    return (r.stdout as Buffer).subarray(0, 8000).includes(0);
  }

  out(args: string[]): string {
    return this.run(args).stdout;
  }

  /** Resolve a revision to a full sha, or undefined when it does not exist. */
  resolve(rev: string): string | undefined {
    const r = this.run(["rev-parse", "--verify", "--quiet", `${rev}^{commit}`], { okStatus: [0, 1, 128] });
    return r.status === 0 ? r.stdout.trim() : undefined;
  }

  parents(sha: string): string[] {
    const line = this.out(["rev-list", "--parents", "-n", "1", sha]).trim();
    return line.split(/\s+/).slice(1);
  }

  mergeBases(a: string, b: string): string[] {
    const r = this.run(["merge-base", "--all", a, b], { okStatus: [0, 1] });
    return r.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
  }

  isAncestor(a: string, b: string): boolean {
    return this.run(["merge-base", "--is-ancestor", a, b], { okStatus: [0, 1] }).status === 0;
  }

  /** Every commit on rev's own line: the first-parent chain, without side branches merged into it. */
  firstParentLine(rev: string): Set<string> {
    let line = this.firstParentLines.get(rev);
    if (!line) {
      line = new Set(this.run(["rev-list", "--first-parent", rev]).stdout.split("\n").filter(Boolean));
      this.firstParentLines.set(rev, line);
    }
    return line;
  }

  /** File content at rev:path, or undefined when the path does not exist there. */
  show(rev: string, path: string): string | undefined {
    // Ask the tree first: in a partial clone a blob the promisor cannot deliver must be an error,
    // not "this file does not exist", or a failed fetch would read as a deleted file.
    const entry = this.run(["ls-tree", "-z", "--full-tree", rev, "--", path], { okStatus: [0, 128] });
    if (entry.status !== 0 || !entry.stdout) return undefined;
    const [, type, id] = /^\S+ (\S+) (\S+)\t/.exec(entry.stdout) ?? [];
    if (type !== "blob" || !id) return undefined;
    return this.out(["cat-file", "blob", id]);
  }

  blobId(rev: string, path: string): string | undefined {
    const r = this.run(["rev-parse", "--verify", "--quiet", `${rev}:${path}`], { okStatus: [0, 1, 128] });
    return r.status === 0 ? r.stdout.trim() : undefined;
  }

  version(): [number, number, number] {
    if (!this.versionCache) this.versionCache = parseGitVersion(this.out(["--version"]));
    return this.versionCache;
  }

  versionAtLeast(major: number, minor: number): boolean {
    const [ma, mi] = this.version();
    return ma > major || (ma === major && mi >= minor);
  }
}

/** The git subcommand in `args`, past leading `-c key=value` pairs and other global options. */
export function subcommand(args: string[]): string {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "-c" || a === "-C") { i++; continue; }
    if (!a.startsWith("-")) return a;
  }
  return "";
}

export function parseGitVersion(text: string): [number, number, number] {
  const m = /git version (\d+)\.(\d+)(?:\.(\d+))?/.exec(text);
  if (!m) throw new Error(`cannot parse git version from: ${text.trim()}`);
  return [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)];
}

/** Split text into lines without a trailing empty element. */
export function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}
