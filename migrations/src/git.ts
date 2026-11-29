// Read-only git access by ref: ls-tree and cat-file, never a checkout, so the
// tool can compare main and any PR head without touching the working tree.
import { execFileSync } from 'node:child_process';

export function git(repo: string, args: string[], input?: string): string {
  return execFileSync('git', args, {
    cwd: repo,
    encoding: 'utf8',
    input,
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

export function tryGit(repo: string, args: string[]): string | undefined {
  try {
    return git(repo, args).trim();
  } catch {
    return undefined;
  }
}

export function revParse(repo: string, ref: string): string {
  const sha = tryGit(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  if (!sha) throw new Error(`git: cannot resolve "${ref}" in ${repo}`);
  return sha;
}

export function mergeBase(repo: string, a: string, b: string): string | undefined {
  return tryGit(repo, ['merge-base', a, b]) || undefined;
}

/** A source of file contents for one path. */
export type Blob = { sha: string; /** bytes, when the listing gave it (ls-tree -l) */ size?: number } | { content: string };

/** The size of a blob in bytes, without reading it; undefined when the source cannot tell. */
export type BlobSizer = (sha: string) => number | undefined;

/** Where blob contents come from, for a Tree that has no local repository (the hosted App). */
export type BlobReader = (sha: string, path: string) => string;

/**
 * Largest file the parsers read from a PR (256 KB). A bigger file is not parsed (read() returns
 * undefined) and is reported as an error finding instead, so a crafted file can neither stall
 * the check nor slip through unread. Blobs main already has are trusted and read at any size.
 */
export const MAX_FILE_BYTES = 256 * 1024;

/** Thrown by Tree.read once the analysis has run past its deadline. */
export class TimeBudgetError extends Error {}

/**
 * Blob sha -> size of every blob refused for being over MAX_FILE_BYTES, shared by every Tree (a
 * blob's content never changes): the same blob under another path or in another tree is refused
 * from here, without asking git again and without ever loading it.
 */
export const oversizedBlobs = new Map<string, number>();

/**
 * A snapshot of the repository at one ref (or a synthesised merge of several):
 * path -> blob. Content is read lazily through `git cat-file`, or through `readBlob` when given.
 */
export class Tree {
  private readonly cache = new Map<string, string>();
  /** Paths read() refused because they are over MAX_FILE_BYTES, with their size in bytes. */
  readonly refused = new Map<string, number>();
  /** Blob shas read at any size: main's own files, which are already merged. */
  trusted?: Set<string>;
  /** Date.now() after which read() throws TimeBudgetError. */
  deadline?: number;
  public readonly readBlob: BlobReader;
  public readonly blobSize: BlobSizer;
  constructor(
    public readonly repo: string,
    public readonly entries: Map<string, Blob>,
    public readonly label: string,
    readBlob?: BlobReader,
    blobSize?: BlobSizer,
  ) {
    this.readBlob = readBlob ?? ((sha) => git(repo, ['cat-file', 'blob', sha]));
    // a custom reader (the hosted App) may know no size: then the content is checked after reading
    this.blobSize = blobSize ?? (readBlob ? () => undefined : (sha) => Number(git(repo, ['cat-file', '-s', sha]).trim()));
  }

  /** The blob shas of every file in this tree. */
  shas(): Set<string> {
    const out = new Set<string>();
    for (const b of this.entries.values()) if ('sha' in b) out.add(b.sha);
    return out;
  }

  static atRef(repo: string, ref: string, label = ref): Tree {
    // -l: each blob's size comes with the listing, so an oversized one is refused unread
    const out = git(repo, ['ls-tree', '-r', '-z', '-l', '--full-tree', ref]);
    const entries = new Map<string, Blob>();
    for (const rec of out.split('\0')) {
      if (!rec) continue;
      const tab = rec.indexOf('\t');
      const [, type, sha, size] = rec.slice(0, tab).split(/ +/);
      if (type === 'blob' && sha) entries.set(rec.slice(tab + 1), /^\d+$/.test(size ?? '') ? { sha, size: Number(size) } : { sha });
    }
    return new Tree(repo, entries, label);
  }

  files(): string[] {
    return [...this.entries.keys()];
  }

  has(path: string): boolean {
    return this.entries.has(path);
  }

  read(path: string): string | undefined {
    if (this.deadline !== undefined && Date.now() > this.deadline) throw new TimeBudgetError(`time budget exceeded while reading ${path}`);
    const blob = this.entries.get(path);
    if (!blob) return undefined;
    if ('content' in blob) {
      if (!oversized(blob.content)) return blob.content;
      this.refused.set(path, Buffer.byteLength(blob.content));
      return undefined;
    }
    const cached = this.cache.get(blob.sha);
    if (cached !== undefined) return cached;
    const trusted = this.trusted?.has(blob.sha) ?? false;
    if (!trusted) {
      // the size first: an oversized blob is refused without being loaded
      const size = oversizedBlobs.get(blob.sha) ?? blob.size ?? this.blobSize(blob.sha);
      if (size !== undefined && size > MAX_FILE_BYTES) return this.refuse(path, blob.sha, size);
    }
    const text = this.readBlob(blob.sha, path);
    if (!trusted && oversized(text)) return this.refuse(path, blob.sha, Buffer.byteLength(text));
    this.cache.set(blob.sha, text);
    return text;
  }

  private refuse(path: string, sha: string, size: number): undefined {
    oversizedBlobs.set(sha, size);
    this.refused.set(path, size);
    return undefined;
  }

  /** Files directly or recursively under `dir` ("" means the whole tree). */
  under(dir: string): string[] {
    if (!dir) return this.files();
    const prefix = dir.endsWith('/') ? dir : `${dir}/`;
    return this.files().filter((f) => f.startsWith(prefix));
  }
}

function oversized(text: string): boolean {
  // a character is at least one byte: skip the byte count for the common short file
  return text.length > MAX_FILE_BYTES || (text.length * 3 > MAX_FILE_BYTES && Buffer.byteLength(text) > MAX_FILE_BYTES);
}

function sameBlob(a: Blob | undefined, b: Blob | undefined): boolean {
  if (!a || !b) return a === b;
  if ('sha' in a && 'sha' in b) return a.sha === b.sha;
  if ('content' in a && 'content' in b) return a.content === b.content;
  return false;
}

/**
 * Hook for ledger files both sides edit (a drizzle journal): returns the content
 * a correct merge would have, or undefined to fall back to the default rule.
 */
export type MergeFile = (path: string, base?: string, main?: string, head?: string) => string | undefined;

/**
 * What main would look like after this PR merged, restricted to `dir`:
 * main's files, plus the branch's additions and edits, minus the branch's
 * deletions. Real three-way content merges are left to `mergeFile`; otherwise a
 * path edited on the branch takes the branch's version.
 */
export function mergedTree(base: Tree, main: Tree, head: Tree, dir: string, mergeFile?: MergeFile): Tree {
  const entries = new Map<string, Blob>();
  const paths = new Set([...base.under(dir), ...main.under(dir), ...head.under(dir)]);
  for (const p of paths) {
    const b = base.entries.get(p);
    const m = main.entries.get(p);
    const h = head.entries.get(p);
    const headChanged = !sameBlob(b, h);
    const mainChanged = !sameBlob(b, m);
    if (headChanged && mainChanged && mergeFile) {
      const merged = mergeFile(p, base.read(p), main.read(p), head.read(p));
      if (merged !== undefined) {
        entries.set(p, { content: merged });
        continue;
      }
    }
    const pick = headChanged ? h : m;
    if (!pick) continue;
    entries.set(p, 'sha' in pick ? pick : { content: pick.content });
  }
  // Blobs from different trees all live in the same repository object store.
  const t = new Tree(main.repo, entries, `merge(${main.label}, ${head.label})`, main.readBlob, main.blobSize);
  t.trusted = main.trusted;
  t.deadline = main.deadline ?? head.deadline;
  return t;
}

/** Paths under `dir` that `to` has and `from` does not. */
export function addedPaths(from: Tree, to: Tree, dir: string): string[] {
  return to.under(dir).filter((p) => !from.has(p));
}
