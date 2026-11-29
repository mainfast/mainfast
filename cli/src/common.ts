// What every command shares: finding the repository, safe names, the JSON envelope.
import { execFileSync } from "node:child_process";
import { TOKEN_NAMES } from "@mainfast/shared/hosts";
import pkg from "../package.json" with { type: "json" };

export const VERSION: string = pkg.version;
export const SCHEMA = 1;

/** A problem with the request or the environment: exit code 2. */
export class CliError extends Error {}

export interface Result {
  exitCode: number;
  /** The JSON answer, also what the MCP tools return. */
  json: Record<string, unknown>;
  /** The same answer for a person. */
  text: string;
}

export function git(cwd: string, args: string[]): string | undefined {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return undefined;
  }
}

/** The top of the working tree containing `dir`. Nothing here reads or writes outside it. */
export function repoRoot(dir: string): string {
  const root = git(dir, ["rev-parse", "--show-toplevel"]);
  if (!root) throw new CliError(`not inside a git repository: ${dir}`);
  return root;
}

/** `owner/name` of the GitHub origin remote, if that is what it is. */
export function githubRepo(root: string): string | undefined {
  const url = git(root, ["remote", "get-url", "origin"]);
  const m = url && /github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(url);
  return m ? `${m[1]}/${m[2]}` : undefined;
}

export type HostPlatform = "github" | "gitlab" | "bitbucket";
export const HOST_PLATFORMS: readonly HostPlatform[] = ["github", "gitlab", "bitbucket"];

/** The code host of the origin remote: github.com, gitlab.com (or a host named gitlab.*) or bitbucket.org. */
/**
 * Tokens are sent only to the host this returns. github.com, gitlab.com and bitbucket.org by name;
 * a self-managed GitLab only when MAINFAST_GITLAB_URL is set and its origin (scheme, host, port)
 * is the remote's host: a remote named gitlab.<anything> is never trusted on its name alone.
 * Bitbucket Data Center is a different API and is not supported.
 */
export function originHost(root: string, env: NodeJS.ProcessEnv = process.env): { platform: HostPlatform; repo: string; server: string } | undefined {
  const url = git(root, ["remote", "get-url", "origin"]);
  if (!url) return undefined;
  const m = /^(?:https?:\/\/(?:[^@/]+@)?|ssh:\/\/(?:[^@/]+@)?|[^@/]+@)([^/:]+)(?::\d+)?[:/](.+?)(?:\.git)?\/?$/.exec(url);
  if (!m) return undefined;
  const host = m[1]!.toLowerCase();
  const repo = m[2]!.replace(/^\/+/, "");
  if (host === "github.com") return { platform: "github", repo, server: "https://github.com" };
  if (host === "bitbucket.org") return { platform: "bitbucket", repo, server: "https://bitbucket.org" };
  if (host === "gitlab.com") return { platform: "gitlab", repo, server: "https://gitlab.com" };
  const configured = env.MAINFAST_GITLAB_URL?.trim();
  if (configured) {
    let u: URL;
    try {
      u = new URL(configured);
    } catch {
      throw new CliError(`MAINFAST_GITLAB_URL is not a URL: ${configured}`);
    }
    if (u.protocol !== "https:") throw new CliError("MAINFAST_GITLAB_URL must be https");
    const port = /^(?:https?:\/\/[^/]*?|ssh:\/\/[^/]*?):(\d+)\//.exec(url)?.[1];
    // An SSH remote's port is not the web port; an https remote must match host and port exactly.
    const sameHost = u.hostname.toLowerCase() === host && (!/^https?:/.test(url) || (port ?? "") === u.port);
    if (sameHost) return { platform: "gitlab", repo, server: u.origin };
  }
  return undefined;
}

/** The platform to set up: the flag, else the origin remote's host, else files already present, else GitHub. */
export function platformFor(root: string, given?: string): HostPlatform {
  if (given) {
    if (!HOST_PLATFORMS.includes(given as HostPlatform)) throw new CliError(`--platform: expected github, gitlab or bitbucket, got ${given}`);
    return given as HostPlatform;
  }
  const o = originHost(root);
  if (o) return o.platform;
  if (git(root, ["ls-files", ".gitlab-ci.yml"])) return "gitlab";
  if (git(root, ["ls-files", "bitbucket-pipelines.yml"])) return "bitbucket";
  return "github";
}

/** A ref given by a caller goes to git as an argument, so it must not read as an option. */
export function safeRef(name: string, value: string): string {
  if (!/^[\w./~^@{}+-]+$/.test(value) || value.startsWith("-")) throw new CliError(`${name}: not a valid git ref: ${value}`);
  return value;
}

/** The base branch to compare with: the option, else origin's default, origin/main, main, master. */
export function mainRef(root: string, given?: string): string {
  if (given) return safeRef("main", given);
  const head = git(root, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
  if (head) return head;
  for (const r of ["origin/main", "origin/master", "main", "master"]) if (git(root, ["rev-parse", "--verify", "--quiet", `${r}^{commit}`])) return r;
  throw new CliError("could not find the main branch; pass --main");
}

/** GITHUB_TOKEN, else GH_TOKEN. The value never leaves this process's children. */
export function githubToken(env: NodeJS.ProcessEnv = process.env): { name: string; value: string } | undefined {
  for (const name of ["GITHUB_TOKEN", "GH_TOKEN"]) {
    const value = env[name];
    if (value) return { name, value };
  }
  return undefined;
}

/** Every secret's value, from the one list of their names, replaced before anything is printed. */
export function redact(text: string, env: NodeJS.ProcessEnv = process.env): string {
  let out = text;
  for (const name of TOKEN_NAMES) {
    const value = env[name];
    if (value && value.length >= 8) out = out.split(value).join("[token]");
  }
  return out;
}
