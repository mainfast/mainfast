// Host adapters: the thin layer between the platform-neutral check engines and the code host the
// pipeline runs on. Each adapter reads merge request / pull request data and posts results the way
// that host shows them:
//
//   GitHub     commit status + sticky PR comment (the Actions keep their check runs; this adapter
//              is what `mainfast ci` uses when it runs there)
//   GitLab     commit status (an external status in the pipeline) + sticky MR note
//   Bitbucket  build status + sticky PR comment + Code Insights report with annotations
//
// Every adapter takes an injectable fetch, so the tests run on fixtures. Tokens go to one API host
// only and redirects are never followed with a token.
import { request as httpRequest } from "node:http";
import type { FetchInit, FetchLike, FetchResponse } from "./github.ts";
import { GitHub, GitHubError } from "./github.ts";
import { noQuickActions } from "./markdown.ts";

export type Platform = "github" | "gitlab" | "bitbucket";
export const PLATFORMS: readonly Platform[] = ["github", "gitlab", "bitbucket"];
export const PLATFORM_NAMES: Record<Platform, string> = { github: "GitHub", gitlab: "GitLab", bitbucket: "Bitbucket" };
/** What each host calls a change: pull request or merge request. */
export const CHANGE_NOUN: Record<Platform, string> = { github: "pull request", gitlab: "merge request", bitbucket: "pull request" };
export const CHANGE_PREFIX: Record<Platform, string> = { github: "#", gitlab: "!", bitbucket: "#" };

type Env = Record<string, string | undefined>;

/** The change (MR or PR) a pipeline runs for. */
export interface CiChange {
  id: number;
  sourceBranch: string;
  targetBranch: string;
  /** The change's head commit (not a merged-results or synthetic merge commit). */
  headSha: string;
  title?: string;
  /** Source branch in this repository (not a fork). */
  sameRepo: boolean;
}

export interface CiContext {
  platform: Platform;
  /** github owner/repo, gitlab group/…/project, bitbucket workspace/slug. */
  repo: string;
  /** GitLab numeric project id. */
  projectId?: string;
  apiUrl: string;
  webUrl: string;
  /** The commit this pipeline checks (the change's head on a change pipeline). */
  sha: string;
  beforeSha?: string;
  branch?: string;
  defaultBranch?: string;
  change?: CiChange;
  event: "change" | "push" | "schedule" | "manual" | "other";
  pipelineId?: string;
  pipelineUrl?: string;
}

const ZERO = /^0+$/;
const nonEmpty = (v: string | undefined) => (v && v.trim() ? v.trim() : undefined);

/** The CI the process runs in, from its environment; undefined outside GitHub Actions, GitLab CI and Bitbucket Pipelines. */
export function detectCi(env: Env = process.env): CiContext | undefined {
  if (env.GITLAB_CI === "true") return gitlabContext(env);
  if (env.BITBUCKET_BUILD_NUMBER) return bitbucketContext(env);
  if (env.GITHUB_ACTIONS === "true") return githubContext(env);
  return undefined;
}

export function gitlabContext(env: Env): CiContext {
  const server = (nonEmpty(env.CI_SERVER_URL) ?? "https://gitlab.com").replace(/\/+$/, "");
  const iid = Number(env.CI_MERGE_REQUEST_IID);
  const source = env.CI_PIPELINE_SOURCE ?? "";
  const headSha = nonEmpty(env.CI_MERGE_REQUEST_SOURCE_BRANCH_SHA) ?? env.CI_COMMIT_SHA ?? "";
  const change: CiChange | undefined =
    Number.isInteger(iid) && iid > 0
      ? {
          id: iid,
          sourceBranch: env.CI_MERGE_REQUEST_SOURCE_BRANCH_NAME ?? "",
          targetBranch: env.CI_MERGE_REQUEST_TARGET_BRANCH_NAME ?? "",
          headSha,
          title: env.CI_MERGE_REQUEST_TITLE,
          sameRepo: !env.CI_MERGE_REQUEST_SOURCE_PROJECT_ID || env.CI_MERGE_REQUEST_SOURCE_PROJECT_ID === (env.CI_MERGE_REQUEST_PROJECT_ID ?? env.CI_PROJECT_ID),
        }
      : undefined;
  const before = nonEmpty(env.CI_COMMIT_BEFORE_SHA);
  return {
    platform: "gitlab",
    repo: env.CI_PROJECT_PATH ?? "",
    projectId: nonEmpty(env.CI_PROJECT_ID),
    apiUrl: (nonEmpty(env.CI_API_V4_URL) ?? `${server}/api/v4`).replace(/\/+$/, ""),
    webUrl: server,
    sha: change ? headSha : (env.CI_COMMIT_SHA ?? ""),
    beforeSha: before && !ZERO.test(before) ? before : undefined,
    branch: nonEmpty(env.CI_COMMIT_BRANCH),
    defaultBranch: nonEmpty(env.CI_DEFAULT_BRANCH),
    change,
    event: change ? "change" : source === "push" ? "push" : source === "schedule" ? "schedule" : ["web", "api", "trigger", "pipeline"].includes(source) ? "manual" : "other",
    pipelineId: nonEmpty(env.CI_PIPELINE_ID),
    pipelineUrl: nonEmpty(env.CI_PIPELINE_URL),
  };
}

export function bitbucketContext(env: Env): CiContext {
  const repo = env.BITBUCKET_REPO_FULL_NAME ?? `${env.BITBUCKET_WORKSPACE ?? ""}/${env.BITBUCKET_REPO_SLUG ?? ""}`;
  const id = Number(env.BITBUCKET_PR_ID);
  const sha = env.BITBUCKET_COMMIT ?? "";
  const change: CiChange | undefined =
    Number.isInteger(id) && id > 0
      ? { id, sourceBranch: env.BITBUCKET_BRANCH ?? "", targetBranch: env.BITBUCKET_PR_DESTINATION_BRANCH ?? "", headSha: sha, sameRepo: true }
      : undefined;
  return {
    platform: "bitbucket",
    repo,
    apiUrl: "https://api.bitbucket.org/2.0",
    webUrl: "https://bitbucket.org",
    sha,
    branch: nonEmpty(env.BITBUCKET_BRANCH),
    change,
    // Bitbucket says nothing about why a pipeline started: a custom pipeline is how schedules run.
    event: change ? "change" : env.MAINFAST_EVENT === "schedule" ? "schedule" : env.BITBUCKET_BRANCH ? "push" : "other",
    pipelineId: nonEmpty(env.BITBUCKET_PIPELINE_UUID),
    pipelineUrl: env.BITBUCKET_BUILD_NUMBER ? `https://bitbucket.org/${repo}/pipelines/results/${env.BITBUCKET_BUILD_NUMBER}` : undefined,
  };
}

export function githubContext(env: Env): CiContext {
  const server = env.GITHUB_SERVER_URL ?? "https://github.com";
  const repo = env.GITHUB_REPOSITORY ?? "";
  const m = /^refs\/pull\/(\d+)\//.exec(env.GITHUB_REF ?? "");
  const id = m ? Number(m[1]) : undefined;
  return {
    platform: "github",
    repo,
    apiUrl: env.GITHUB_API_URL ?? "https://api.github.com",
    webUrl: server,
    sha: env.GITHUB_SHA ?? "",
    branch: env.GITHUB_REF?.startsWith("refs/heads/") ? env.GITHUB_REF.slice(11) : undefined,
    change: id ? { id, sourceBranch: env.GITHUB_HEAD_REF ?? "", targetBranch: env.GITHUB_BASE_REF ?? "", headSha: env.GITHUB_SHA ?? "", sameRepo: true } : undefined,
    event: id ? "change" : env.GITHUB_EVENT_NAME === "push" ? "push" : env.GITHUB_EVENT_NAME === "schedule" ? "schedule" : env.GITHUB_EVENT_NAME === "workflow_dispatch" ? "manual" : "other",
    pipelineId: env.GITHUB_RUN_ID,
    pipelineUrl: env.GITHUB_RUN_ID ? `${server}/${repo}/actions/runs/${env.GITHUB_RUN_ID}` : undefined,
  };
}

// --- REST transport -------------------------------------------------------------------------

export class HostError extends Error {
  readonly platform: Platform;
  readonly method: string;
  readonly path: string;
  readonly status: number;
  readonly body: string;
  constructor(platform: Platform, method: string, path: string, status: number, body: string) {
    super(`${PLATFORM_NAMES[platform]} ${method} ${path} -> ${status}: ${errorText(body)}`);
    this.platform = platform;
    this.method = method;
    this.path = path;
    this.status = status;
    this.body = body;
  }
}

function errorText(body: string): string {
  try {
    const d = JSON.parse(body) as { message?: unknown; error?: { message?: unknown } | string };
    const m = typeof d.message === "string" ? d.message : typeof d.error === "string" ? d.error : typeof d.error?.message === "string" ? d.error.message : JSON.stringify(d.message ?? "");
    if (m && m !== '""') return m.slice(0, 300);
  } catch {
    /* not JSON */
  }
  return body.slice(0, 300);
}

interface RestOptions {
  platform: Platform;
  apiUrl: string;
  /** Header sent only to the exact API origin. */
  auth?: Record<string, string>;
  userAgent: string;
  fetch?: FetchLike;
  maxPages?: number;
}

/** JSON over fetch with the token on the API origin only, redirects not followed, one error type. */
export class Rest {
  readonly apiUrl: string;
  private readonly origin: string;
  private readonly fetchImpl: FetchLike;
  readonly maxPages: number;
  private readonly o: RestOptions;
  constructor(o: RestOptions) {
    this.o = o;
    this.apiUrl = o.apiUrl.replace(/\/+$/, "");
    this.origin = new URL(this.apiUrl).origin;
    this.fetchImpl = o.fetch ?? ((url, init) => fetch(url, { ...init, redirect: "manual" }) as Promise<FetchResponse>);
    this.maxPages = o.maxPages ?? 20;
  }

  get hasAuth(): boolean {
    return Boolean(this.o.auth && Object.keys(this.o.auth).length);
  }

  async raw<T>(method: string, path: string, body?: unknown): Promise<{ data: T; headers: FetchResponse["headers"]; status: number }> {
    const url = path.startsWith("http") ? path : `${this.apiUrl}${path}`;
    const headers: Record<string, string> = { accept: "application/json", "user-agent": this.o.userAgent };
    if (this.o.auth && new URL(url).origin === this.origin) Object.assign(headers, this.o.auth);
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await this.fetchImpl(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    const short = url.startsWith(this.apiUrl) ? url.slice(this.apiUrl.length) : url;
    if (res.status >= 300 && res.status < 400) throw new HostError(this.o.platform, method, short, res.status, "redirect not followed");
    if (!res.ok) throw new HostError(this.o.platform, method, short, res.status, text);
    let data: T;
    try {
      data = (text ? JSON.parse(text) : undefined) as T;
    } catch {
      data = text as T;
    }
    return { data, headers: res.headers, status: res.status };
  }

  async get<T>(path: string): Promise<T> {
    return (await this.raw<T>("GET", path)).data;
  }

  async getOptional<T>(path: string): Promise<T | undefined> {
    try {
      return await this.get<T>(path);
    } catch (e) {
      if (e instanceof HostError && e.status === 404) return undefined;
      throw e;
    }
  }

  send<T>(method: string, path: string, body?: unknown): Promise<T> {
    return this.raw<T>(method, path, body).then((r) => r.data);
  }

  /** GitLab: `Link: rel="next"`. */
  async pagesByLink<T>(path: string): Promise<T[]> {
    const out: T[] = [];
    let next: string | undefined = path;
    for (let i = 0; next && i < this.maxPages; i++) {
      const r: { data: unknown; headers: FetchResponse["headers"] } = await this.raw<unknown>("GET", next);
      if (Array.isArray(r.data)) out.push(...(r.data as T[]));
      next = linkNext(r.headers.get("link"));
    }
    return out;
  }

  /** Bitbucket: `{ values, next }`. */
  async pagesByNext<T>(path: string): Promise<T[]> {
    const out: T[] = [];
    let next: string | undefined = path;
    for (let i = 0; next && i < this.maxPages; i++) {
      const d: { values?: T[]; next?: string } = await this.get(next);
      out.push(...(d.values ?? []));
      next = d.next;
    }
    return out;
  }
}

function linkNext(link: string | null): string | undefined {
  if (!link) return undefined;
  for (const part of link.split(",")) {
    const m = part.match(/<([^>]+)>\s*;\s*rel="next"/);
    if (m) return m[1];
  }
  return undefined;
}

/**
 * Bitbucket Pipelines' authenticated proxy: a step can call `http://api.bitbucket.org` through
 * `localhost:29418` with no token, as the pipeline. Plain HTTP to the proxy, which adds the
 * credential and goes on over HTTPS. It answers the Code Insights reports API only (every other
 * call tried, build statuses and PR comments included, got 502). Used only inside Pipelines and
 * only when no token is set.
 */
export function bitbucketProxyFetch(proxy = "http://localhost:29418"): FetchLike {
  const p = new URL(proxy);
  return (url: string, init: FetchInit) =>
    new Promise<FetchResponse>((resolve, reject) => {
      const target = new URL(url.replace(/^https:/, "http:"));
      if (target.hostname !== "api.bitbucket.org") return reject(new Error(`the Pipelines proxy is only used for api.bitbucket.org, not ${target.hostname}`));
      const req = httpRequest(
        { host: p.hostname, port: Number(p.port || 80), method: init.method, path: target.toString(), headers: { ...init.headers, host: target.host } },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            const status = res.statusCode ?? 0;
            resolve({
              status,
              ok: status >= 200 && status < 300,
              headers: { get: (n: string) => { const v = res.headers[n.toLowerCase()]; return v === undefined ? null : Array.isArray(v) ? v.join(", ") : String(v); } },
              text: async () => text,
            });
          });
        },
      );
      req.on("error", reject);
      req.setTimeout(30_000, () => req.destroy(new Error("Pipelines proxy timed out")));
      if (init.body) req.write(init.body);
      req.end();
    });
}

// --- the adapter interface --------------------------------------------------------------------

export type StatusState = "pending" | "success" | "failure";

export interface StatusInput {
  /** Stable key, e.g. `mainfast/intact`: what a merge check or rule names. */
  key: string;
  /** Display name. */
  name: string;
  state: StatusState;
  description: string;
  url?: string;
  /** GitLab: the branch a status on another change's head belongs to. */
  ref?: string;
}

export interface ChangeInfo {
  id: number;
  title: string;
  body: string;
  author: string;
  authorIsBot: boolean;
  labels: string[];
  sourceBranch: string;
  targetBranch: string;
  headSha: string;
  /** Source branch lives in this repository. */
  sameRepo: boolean;
  state: "open" | "merged" | "closed";
  url?: string;
  mergedAt?: string;
  /** A refspec source on `origin` that names the head (GitLab and GitHub keep one per change). */
  fetchRef: string;
}

export interface CommitStatus {
  /** Job name (GitLab), step or build name (Bitbucket), context (GitHub). */
  context: string;
  key?: string;
  state: "success" | "failure" | "pending" | "skipped" | "canceled" | "error";
  description?: string;
  url?: string;
  /** GitLab: the job's stage, or "external" for a status posted through the API. */
  kind?: string;
}

export interface InsightAnnotation {
  path?: string;
  line?: number;
  summary: string;
  details?: string;
  severity: "HIGH" | "MEDIUM" | "LOW";
}

export interface InsightReport {
  id: string;
  title: string;
  details: string;
  result: "PASSED" | "FAILED";
  data?: Array<{ title: string; type: "BOOLEAN" | "NUMBER" | "TEXT"; value: boolean | number | string }>;
  annotations: InsightAnnotation[];
  url?: string;
}

export type NoteResult = "created" | "updated" | "unchanged";

export interface Host {
  readonly platform: Platform;
  readonly ctx: CiContext;
  /** A token: statuses, notes and API reads work. */
  readonly canWrite: boolean;
  /** Bitbucket Code Insights can be posted (a token, or the Pipelines proxy, which answers the reports API only). */
  readonly canReport: boolean;
  defaultBranch(): Promise<string>;
  setStatus(sha: string, s: StatusInput): Promise<void>;
  /** The one note (MR) or comment (PR) that starts with `marker`, written by this token's identity. */
  findNote(change: number, marker: string): Promise<{ id: string; body: string } | undefined>;
  upsertNote(change: number, marker: string, body: string): Promise<NoteResult>;
  getChange(id: number): Promise<ChangeInfo>;
  listChanges(o: { state: "open" | "merged"; target?: string; max?: number }): Promise<ChangeInfo[]>;
  commitStatuses(sha: string): Promise<CommitStatus[]>;
  /** Bitbucket Code Insights; a no-op elsewhere. */
  publishReport(sha: string, r: InsightReport): Promise<boolean>;
}

/** How a marker is written on each host. Bitbucket shows HTML comments as text, so it gets a link reference definition, which no renderer shows. */
export function markerFor(platform: Platform, marker: string): string {
  if (platform !== "bitbucket") return marker;
  const m = /<!--\s*([\w:.-]+)\s*-->/.exec(marker);
  return `[//]: # (${m ? m[1] : marker.replace(/[()\s]/g, "")})`;
}

// --- GitLab -----------------------------------------------------------------------------------

interface GlNote {
  id: number;
  body: string;
  system?: boolean;
  author?: { username?: string };
}
interface GlMr {
  iid: number;
  title?: string;
  description?: string | null;
  author?: { username?: string; bot?: boolean };
  labels?: string[];
  source_branch: string;
  target_branch: string;
  sha: string;
  source_project_id?: number;
  target_project_id?: number;
  state: string;
  web_url?: string;
  merged_at?: string | null;
}
interface GlStatus {
  id?: number;
  pipeline_id?: number | null;
  name: string;
  status: string;
  description?: string | null;
  target_url?: string | null;
  stage?: string;
  allow_failure?: boolean;
}

/**
 * One status per name, failing closed: only the latest pipeline of the commit counts (a retried or
 * re-run pipeline replaces the old one), and within it the row with the highest id per name, whatever
 * order the API returned. A stale passing row can never stand in for a newer failing one.
 */
export function latestGitLabStatuses(rows: Array<GlStatus>): CommitStatus[] {
  const pipelines = rows.map((r) => r.pipeline_id ?? 0);
  const newest = pipelines.length ? Math.max(...pipelines) : 0;
  const best = new Map<string, GlStatus>();
  for (const r of rows) {
    if ((r.pipeline_id ?? 0) !== newest) continue;
    const cur = best.get(r.name);
    if (!cur || (r.id ?? -1) > (cur.id ?? -1)) best.set(r.name, r);
  }
  return [...best.values()].map((r) => {
    const st = r.status;
    return {
      context: r.name,
      state: st === "success" ? "success" : st === "failed" ? (r.allow_failure ? "error" : "failure") : st === "skipped" || st === "manual" ? "skipped" : st === "canceled" ? "canceled" : "pending",
      description: r.description ?? undefined,
      url: r.target_url ?? undefined,
      kind: r.stage,
    };
  });
}

const GL_STATE: Record<StatusState, string> = { pending: "running", success: "success", failure: "failed" };

/**
 * `max: Infinity` asks for every change: page to the end, past the client's page cap, up to a
 * bound no real repository reaches. A list that does not end there (or repeats a page) is an error,
 * so a caller never posts verdicts for part of the list as if it were all of it.
 */
export const UNBOUNDED_PAGES = 10_000;
function pageLimit(max: number, capped: number): number {
  return Number.isFinite(max) ? capped : UNBOUNDED_PAGES;
}

export class GitLabHost implements Host {
  readonly platform = "gitlab" as const;
  readonly rest: Rest;
  private me?: Promise<string | undefined>;
  readonly ctx: CiContext;
  constructor(ctx: CiContext, token: string | undefined, opts: { fetch?: FetchLike; userAgent?: string } = {}) {
    this.ctx = ctx;
    this.rest = new Rest({ platform: "gitlab", apiUrl: ctx.apiUrl, auth: token ? { "private-token": token } : undefined, userAgent: opts.userAgent ?? "mainfast", fetch: opts.fetch });
  }

  get canWrite(): boolean {
    return this.rest.hasAuth;
  }

  readonly canReport = false;

  get project(): string {
    return `/projects/${encodeURIComponent(this.ctx.projectId ?? this.ctx.repo)}`;
  }

  async defaultBranch(): Promise<string> {
    if (this.ctx.defaultBranch) return this.ctx.defaultBranch;
    return (await this.rest.get<{ default_branch: string }>(this.project)).default_branch;
  }

  async setStatus(sha: string, s: StatusInput): Promise<void> {
    const body: Record<string, unknown> = { state: GL_STATE[s.state], name: s.key, description: s.description.slice(0, 255), target_url: s.url };
    // Attached to this pipeline when it is this pipeline's commit, so a failed status fails it.
    if (this.ctx.pipelineId && sha === this.ctx.sha) body.pipeline_id = Number(this.ctx.pipelineId);
    else if (s.ref) body.ref = s.ref;
    try {
      await this.rest.send("POST", `${this.project}/statuses/${sha}`, body);
    } catch (e) {
      // GitLab refuses a transition to the same state ("Cannot transition status via :run from :running").
      if (e instanceof HostError && e.status === 400 && /transition/i.test(e.body)) return;
      throw e;
    }
  }

  private whoami(): Promise<string | undefined> {
    this.me ??= this.rest.get<{ username?: string }>("/user").then((u) => u?.username, () => undefined);
    return this.me;
  }

  async findNote(change: number, marker: string): Promise<{ id: string; body: string } | undefined> {
    const me = (await this.whoami())?.toLowerCase();
    const notes = await this.rest.pagesByLink<GlNote>(`${this.project}/merge_requests/${change}/notes?per_page=100&sort=asc&order_by=created_at`);
    const n = notes.find((x) => !x.system && x.body.startsWith(marker) && (!me || x.author?.username?.toLowerCase() === me));
    return n ? { id: String(n.id), body: n.body } : undefined;
  }

  async upsertNote(change: number, marker: string, body: string): Promise<NoteResult> {
    // No line of a note may start a GitLab quick action: it would run as the Mainfast bot.
    const full = noQuickActions(`${marker}\n${body}`);
    const mine = await this.findNote(change, marker);
    if (mine?.body === full) return "unchanged";
    if (mine) {
      try {
        await this.rest.send("PUT", `${this.project}/merge_requests/${change}/notes/${mine.id}`, { body: full });
        return "updated";
      } catch (e) {
        if (!(e instanceof HostError && e.status === 403)) throw e;
      }
    }
    await this.rest.send("POST", `${this.project}/merge_requests/${change}/notes`, { body: full });
    return "created";
  }

  private mapMr(m: GlMr): ChangeInfo {
    return {
      id: m.iid,
      title: m.title ?? "",
      body: m.description ?? "",
      author: m.author?.username ?? "",
      authorIsBot: Boolean(m.author?.bot),
      labels: m.labels ?? [],
      sourceBranch: m.source_branch,
      targetBranch: m.target_branch,
      headSha: m.sha,
      sameRepo: !m.source_project_id || m.source_project_id === m.target_project_id,
      state: m.state === "merged" ? "merged" : m.state === "opened" ? "open" : "closed",
      url: m.web_url,
      mergedAt: m.merged_at ?? undefined,
      fetchRef: `refs/merge-requests/${m.iid}/head`,
    };
  }

  async getChange(id: number): Promise<ChangeInfo> {
    return this.mapMr(await this.rest.get<GlMr>(`${this.project}/merge_requests/${id}`));
  }

  async listChanges(o: { state: "open" | "merged"; target?: string; max?: number }): Promise<ChangeInfo[]> {
    const q = new URLSearchParams({ state: o.state === "open" ? "opened" : "merged", per_page: "100", order_by: "updated_at", sort: "desc" });
    if (o.target) q.set("target_branch", o.target);
    const max = o.max ?? 50;
    const all: GlMr[] = [];
    let next: string | undefined = `${this.project}/merge_requests?${q}`;
    const pages = pageLimit(max, this.rest.maxPages);
    const seen = new Set<string>();
    for (let i = 0; next && all.length < max; i++) {
      if (i >= pages || seen.has(next)) {
        if (Number.isFinite(max)) break;
        throw new HostError("gitlab", "GET", next, 0, `the list of merge requests did not end after ${i} pages; not judged on part of it`);
      }
      seen.add(next);
      const r: { data: GlMr[]; headers: FetchResponse["headers"] } = await this.rest.raw<GlMr[]>("GET", next);
      all.push(...(r.data ?? []));
      next = linkNext(r.headers.get("link"));
    }
    return all.slice(0, max).map((m) => this.mapMr(m));
  }

  async commitStatuses(sha: string): Promise<CommitStatus[]> {
    const rows = await this.rest.pagesByLink<GlStatus>(`${this.project}/repository/commits/${sha}/statuses?per_page=100&all=true&order_by=id&sort=desc`);
    return latestGitLabStatuses(rows);
  }

  async publishReport(): Promise<boolean> {
    return false;
  }

  // Owners: the questions GitLab code owners raise. Each returns undefined when the token cannot tell.
  async userId(username: string): Promise<number | null | undefined> {
    try {
      const rows = await this.rest.get<Array<{ id: number; username: string; state?: string }>>(`/users?username=${encodeURIComponent(username)}`);
      const u = rows.find((r) => r.username.toLowerCase() === username.toLowerCase());
      return u && u.state !== "blocked" && u.state !== "banned" ? u.id : null;
    } catch {
      return undefined;
    }
  }

  /** Access level through the project (direct, inherited from groups, invited groups); 0 when none. */
  async memberLevel(userId: number): Promise<number | undefined> {
    try {
      const m = await this.rest.getOptional<{ access_level?: number; state?: string }>(`${this.project}/members/all/${userId}`);
      return m && m.state !== "awaiting" ? (m.access_level ?? 0) : 0;
    } catch {
      return undefined;
    }
  }

  async groupExists(path: string): Promise<boolean | undefined> {
    try {
      return (await this.rest.getOptional(`/groups/${encodeURIComponent(path)}?with_projects=false`)) !== undefined;
    } catch {
      return undefined;
    }
  }

  /** Groups that can own code here: the project's own namespace and its ancestors, and groups it is shared with. */
  async projectGroups(): Promise<string[] | undefined> {
    try {
      const p = await this.rest.get<{ namespace?: { full_path?: string; kind?: string }; shared_with_groups?: Array<{ group_full_path?: string }> }>(this.project);
      const out: string[] = [];
      if (p.namespace?.kind === "group" && p.namespace.full_path) {
        const parts = p.namespace.full_path.split("/");
        for (let i = 1; i <= parts.length; i++) out.push(parts.slice(0, i).join("/"));
      }
      for (const g of p.shared_with_groups ?? []) if (g.group_full_path) out.push(g.group_full_path);
      return out.map((s) => s.toLowerCase());
    } catch {
      return undefined;
    }
  }
}

// --- Bitbucket --------------------------------------------------------------------------------

interface BbComment {
  id: number;
  content?: { raw?: string };
  user?: { uuid?: string; account_id?: string };
  deleted?: boolean;
  inline?: unknown;
}
interface BbPr {
  id: number;
  title?: string;
  description?: string;
  author?: { display_name?: string; nickname?: string; uuid?: string; type?: string };
  source: { branch: { name: string }; commit: { hash: string }; repository?: { full_name?: string } };
  destination: { branch: { name: string }; repository?: { full_name?: string } };
  state: string;
  links?: { html?: { href?: string } };
  updated_on?: string;
  merge_commit?: { hash?: string } | null;
}
interface BbStatus {
  key: string;
  name?: string;
  state: string;
  description?: string;
  url?: string;
}

const BB_STATE: Record<StatusState, string> = { pending: "INPROGRESS", success: "SUCCESSFUL", failure: "FAILED" };

export class BitbucketHost implements Host {
  readonly platform = "bitbucket" as const;
  readonly rest: Rest;
  readonly viaProxy: boolean;
  private me?: Promise<string | undefined>;
  private fullShas = new Map<string, string>();
  readonly ctx: CiContext;
  constructor(ctx: CiContext, token: string | undefined, opts: { fetch?: FetchLike; userAgent?: string; proxy?: boolean; email?: string } = {}) {
    this.ctx = ctx;
    this.viaProxy = !token && Boolean(opts.proxy);
    const auth = token ? { authorization: opts.email ? `Basic ${Buffer.from(`${opts.email}:${token}`).toString("base64")}` : `Bearer ${token}` } : undefined;
    this.rest = new Rest({
      platform: "bitbucket",
      apiUrl: this.viaProxy ? "http://api.bitbucket.org/2.0" : ctx.apiUrl,
      auth,
      userAgent: opts.userAgent ?? "mainfast",
      fetch: opts.fetch ?? (this.viaProxy ? bitbucketProxyFetch() : undefined),
    });
  }

  /** Statuses, comments and reads need the token: the Pipelines proxy answers only the reports API (502 to the rest, seen on bitbucket.org). */
  get canWrite(): boolean {
    return this.rest.hasAuth;
  }

  get canReport(): boolean {
    return this.rest.hasAuth || this.viaProxy;
  }

  get repoPath(): string {
    return `/repositories/${this.ctx.repo.split("/").map(encodeURIComponent).join("/")}`;
  }

  async defaultBranch(): Promise<string> {
    if (this.ctx.defaultBranch) return this.ctx.defaultBranch;
    return (await this.rest.get<{ mainbranch?: { name?: string } }>(this.repoPath)).mainbranch?.name ?? "main";
  }

  async setStatus(sha: string, s: StatusInput): Promise<void> {
    await this.rest.send("POST", `${this.repoPath}/commit/${sha}/statuses/build`, {
      key: s.key.replace(/[^\w.-]/g, "-"),
      name: s.name,
      state: BB_STATE[s.state],
      description: s.description.slice(0, 255),
      // Bitbucket requires a url on every build status.
      url: s.url ?? this.ctx.pipelineUrl ?? `${this.ctx.webUrl}/${this.ctx.repo}`,
    });
  }

  private whoami(): Promise<string | undefined> {
    this.me ??= this.rest.get<{ uuid?: string }>("/user").then((u) => u?.uuid, () => undefined);
    return this.me;
  }

  async findNote(change: number, marker: string): Promise<{ id: string; body: string } | undefined> {
    const me = await this.whoami();
    const rows = await this.rest.pagesByNext<BbComment>(`${this.repoPath}/pullrequests/${change}/comments?pagelen=100`);
    const c = rows.find((x) => !x.deleted && !x.inline && (x.content?.raw ?? "").startsWith(marker) && (!me || x.user?.uuid === me));
    return c ? { id: String(c.id), body: c.content?.raw ?? "" } : undefined;
  }

  async upsertNote(change: number, marker: string, body: string): Promise<NoteResult> {
    const full = `${marker}\n${body}`;
    const mine = await this.findNote(change, marker);
    if (mine?.body === full) return "unchanged";
    if (mine) {
      try {
        await this.rest.send("PUT", `${this.repoPath}/pullrequests/${change}/comments/${mine.id}`, { content: { raw: full } });
        return "updated";
      } catch (e) {
        // Someone else's comment that carries the marker: Bitbucket refuses the edit; post our own.
        if (!(e instanceof HostError && (e.status === 403 || e.status === 404))) throw e;
      }
    }
    await this.rest.send("POST", `${this.repoPath}/pullrequests/${change}/comments`, { content: { raw: full } });
    return "created";
  }

  private mapPr(p: BbPr): ChangeInfo {
    const sameRepo = !p.source.repository?.full_name || p.source.repository.full_name === p.destination.repository?.full_name;
    return {
      id: p.id,
      title: p.title ?? "",
      body: p.description ?? "",
      author: p.author?.nickname ?? p.author?.display_name ?? "",
      authorIsBot: p.author?.type === "app_user" || p.author?.type === "team",
      labels: [],
      sourceBranch: p.source.branch.name,
      targetBranch: p.destination.branch.name,
      headSha: p.source.commit.hash,
      sameRepo,
      state: p.state === "MERGED" ? "merged" : p.state === "OPEN" ? "open" : "closed",
      url: p.links?.html?.href,
      mergedAt: p.state === "MERGED" ? p.updated_on : undefined,
      fetchRef: `refs/heads/${p.source.branch.name}`,
    };
  }

  async getChange(id: number): Promise<ChangeInfo> {
    return this.mapPr(await this.rest.get<BbPr>(`${this.repoPath}/pullrequests/${id}`));
  }

  async listChanges(o: { state: "open" | "merged"; target?: string; max?: number }): Promise<ChangeInfo[]> {
    const q = [`state = "${o.state === "open" ? "OPEN" : "MERGED"}"`];
    if (o.target) q.push(`destination.branch.name = "${o.target.replace(/"/g, "")}"`);
    const max = o.max ?? 50;
    const out: BbPr[] = [];
    let next: string | undefined = `${this.repoPath}/pullrequests?pagelen=50&sort=-updated_on&q=${encodeURIComponent(q.join(" AND "))}`;
    const pages = pageLimit(max, this.rest.maxPages);
    const seen = new Set<string>();
    for (let i = 0; next && out.length < max; i++) {
      if (i >= pages || seen.has(next)) {
        if (Number.isFinite(max)) break;
        throw new HostError("bitbucket", "GET", next, 0, `the list of pull requests did not end after ${i} pages; not judged on part of it`);
      }
      seen.add(next);
      const d: { values?: BbPr[]; next?: string } = await this.rest.get(next);
      out.push(...(d.values ?? []));
      next = d.next;
    }
    return out.slice(0, max).map((p) => this.mapPr(p));
  }

  /** Bitbucket PR payloads carry 12-character hashes; statuses and reports need the full one. */
  async fullSha(sha: string): Promise<string> {
    if (/^[0-9a-f]{40}$/.test(sha)) return sha;
    const known = this.fullShas.get(sha);
    if (known) return known;
    const c = await this.rest.get<{ hash: string }>(`${this.repoPath}/commit/${sha}`);
    this.fullShas.set(sha, c.hash);
    return c.hash;
  }

  async commitStatuses(sha: string): Promise<CommitStatus[]> {
    const rows = await this.rest.pagesByNext<BbStatus>(`${this.repoPath}/commit/${sha}/statuses?pagelen=100`);
    const out: CommitStatus[] = rows.map((r) => ({
      context: r.name || r.key,
      key: r.key,
      state: r.state === "SUCCESSFUL" ? "success" : r.state === "FAILED" ? "failure" : r.state === "STOPPED" ? "canceled" : "pending",
      description: r.description,
      url: r.url,
      kind: "status",
    }));
    // A pipeline posts one build status for itself; its steps are what say which tests ran.
    if (this.ctx.pipelineId && sha === this.ctx.sha) {
      try {
        const steps = await this.rest.pagesByNext<{ name?: string; state?: { name?: string; result?: { name?: string } } }>(
          `${this.repoPath}/pipelines/${encodeURIComponent(this.ctx.pipelineId)}/steps/?pagelen=100`,
        );
        for (const s of steps) {
          if (!s.name) continue;
          const st = s.state?.name;
          const res = s.state?.result?.name;
          out.push({
            context: s.name,
            state: st === "COMPLETED" ? (res === "SUCCESSFUL" ? "success" : res === "STOPPED" ? "canceled" : "failure") : st === "NOT_RUN" || res === "NOT_RUN" ? "skipped" : "pending",
            kind: "step",
          });
        }
      } catch {
        /* steps are extra detail; the build statuses stand without them */
      }
    }
    return out;
  }

  async publishReport(sha: string, r: InsightReport): Promise<boolean> {
    const base = `${this.repoPath}/commit/${sha}/reports/${encodeURIComponent(r.id)}`;
    await this.rest.send("PUT", base, {
      title: r.title,
      details: r.details.slice(0, 2000),
      report_type: "BUG",
      reporter: "Mainfast",
      result: r.result,
      link: r.url,
      data: r.data,
    });
    for (let i = 0; i < r.annotations.length && i < 1000; i += 100) {
      const batch = r.annotations.slice(i, i + 100).map((a, j) => ({
        external_id: `${r.id}-${i + j + 1}`,
        annotation_type: "BUG",
        summary: a.summary.slice(0, 450),
        details: a.details?.slice(0, 2000),
        path: a.path,
        line: a.line && a.line > 0 ? a.line : undefined,
        severity: a.severity,
        result: "FAILED",
      }));
      if (batch.length) await this.rest.send("POST", `${base}/annotations`, batch);
    }
    return true;
  }

  /** Branch restrictions on `branch` (merge checks, push and force rules). */
  async branchRestrictions(): Promise<Array<{ kind: string; pattern?: string; branch_match_kind?: string; branch_type?: string; value?: number | null }>> {
    return this.rest.pagesByNext(`${this.repoPath}/branch-restrictions?pagelen=100`);
  }
}

// --- GitHub (for `mainfast ci` inside GitHub Actions; the Actions themselves keep check runs) ----

export class GitHubHost implements Host {
  readonly platform = "github" as const;
  readonly gh: GitHub;
  private me?: Promise<string>;
  readonly ctx: CiContext;
  constructor(ctx: CiContext, token: string | undefined, opts: { fetch?: FetchLike; userAgent?: string } = {}) {
    this.ctx = ctx;
    this.gh = new GitHub({ token, apiUrl: ctx.apiUrl, userAgent: opts.userAgent ?? "mainfast", fetch: opts.fetch });
  }
  get canWrite(): boolean {
    return this.gh.hasToken;
  }
  readonly canReport = false;
  private get base(): string {
    return `/repos/${this.ctx.repo}`;
  }
  async defaultBranch(): Promise<string> {
    return this.ctx.defaultBranch ?? (await this.gh.get<{ default_branch: string }>(this.base)).default_branch;
  }
  async setStatus(sha: string, s: StatusInput): Promise<void> {
    await this.gh.request("POST", `${this.base}/statuses/${sha}`, { state: s.state, context: s.key, description: s.description.slice(0, 140), target_url: s.url });
  }
  private whoami(): Promise<string> {
    this.me ??= this.gh.get<{ login?: string }>("/user").then((u) => u?.login ?? "github-actions[bot]", () => "github-actions[bot]");
    return this.me;
  }
  async findNote(change: number, marker: string): Promise<{ id: string; body: string } | undefined> {
    const me = (await this.whoami()).toLowerCase();
    const rows = await this.gh.paginate<{ id: number; body?: string; user?: { login?: string } }>(`${this.base}/issues/${change}/comments?per_page=100`);
    const c = rows.find((x) => (x.body ?? "").startsWith(marker) && x.user?.login?.toLowerCase() === me);
    return c ? { id: String(c.id), body: c.body ?? "" } : undefined;
  }
  async upsertNote(change: number, marker: string, body: string): Promise<NoteResult> {
    const full = `${marker}\n${body}`;
    const mine = await this.findNote(change, marker);
    if (mine?.body === full) return "unchanged";
    if (mine) {
      await this.gh.request("PATCH", `${this.base}/issues/comments/${mine.id}`, { body: full });
      return "updated";
    }
    await this.gh.request("POST", `${this.base}/issues/${change}/comments`, { body: full });
    return "created";
  }
  private map(p: any): ChangeInfo {
    return {
      id: p.number,
      title: p.title ?? "",
      body: p.body ?? "",
      author: p.user?.login ?? "",
      authorIsBot: p.user?.type === "Bot",
      labels: (p.labels ?? []).map((l: { name: string }) => l.name),
      sourceBranch: p.head?.ref ?? "",
      targetBranch: p.base?.ref ?? "",
      headSha: p.head?.sha ?? "",
      sameRepo: p.head?.repo?.full_name === p.base?.repo?.full_name,
      state: p.merged_at ? "merged" : p.state === "open" ? "open" : "closed",
      url: p.html_url,
      mergedAt: p.merged_at ?? undefined,
      fetchRef: `refs/pull/${p.number}/head`,
    };
  }
  async getChange(id: number): Promise<ChangeInfo> {
    return this.map(await this.gh.get(`${this.base}/pulls/${id}`));
  }
  async listChanges(o: { state: "open" | "merged"; target?: string; max?: number }): Promise<ChangeInfo[]> {
    const q = new URLSearchParams({ state: o.state === "open" ? "open" : "closed", per_page: "100", sort: "updated", direction: "desc" });
    if (o.target) q.set("base", o.target);
    const max = o.max ?? 50;
    const { items: rows, more } = await this.gh.paginatePages<any>(`${this.base}/pulls?${q}`, { maxPages: Number.isFinite(max) ? undefined : UNBOUNDED_PAGES });
    if (more && !Number.isFinite(max)) throw new GitHubError("GET", `${this.base}/pulls`, 0, `the list of pull requests did not end after ${UNBOUNDED_PAGES} pages; not judged on part of it`);
    return rows.map((p) => this.map(p)).filter((c) => (o.state === "merged" ? c.state === "merged" : true)).slice(0, max);
  }
  async commitStatuses(sha: string): Promise<CommitStatus[]> {
    const out: CommitStatus[] = [];
    try {
      const runs = await this.gh.paginate<{ name: string; status: string; conclusion: string | null; html_url?: string }>(`${this.base}/commits/${sha}/check-runs?per_page=100`, "check_runs");
      for (const r of runs)
        out.push({
          context: r.name,
          state: r.status !== "completed" ? "pending" : r.conclusion === "success" ? "success" : r.conclusion === "skipped" || r.conclusion === "neutral" ? "skipped" : r.conclusion === "cancelled" ? "canceled" : "failure",
          url: r.html_url,
          kind: "check-run",
        });
    } catch (e) {
      if (!(e instanceof GitHubError)) throw e;
    }
    const st = await this.gh.get<{ statuses?: Array<{ context: string; state: string; description?: string; target_url?: string }> }>(`${this.base}/commits/${sha}/status`).catch(() => ({ statuses: [] }));
    for (const s of st.statuses ?? []) out.push({ context: s.context, state: s.state === "success" ? "success" : s.state === "pending" ? "pending" : s.state === "error" ? "error" : "failure", description: s.description, url: s.target_url, kind: "status" });
    return out;
  }
  async publishReport(): Promise<boolean> {
    return false;
  }
}

// --- choosing one -----------------------------------------------------------------------------

/** Token per platform, from the environment. Names only, never values, are ever printed. */
export function hostToken(platform: Platform, env: Env = process.env): { name: string; value: string } | undefined {
  const names: Record<Platform, string[]> = {
    github: ["GITHUB_TOKEN", "GH_TOKEN"],
    gitlab: ["MAINFAST_GITLAB_TOKEN", "GITLAB_TOKEN", "GL_TOKEN"],
    bitbucket: ["MAINFAST_BITBUCKET_TOKEN", "BITBUCKET_TOKEN"],
  };
  for (const name of names[platform]) {
    const value = env[name];
    if (value && value.trim()) return { name, value: value.trim() };
  }
  return undefined;
}

/**
 * Every environment variable that holds a secret the CLI reads or the templates ask for. The single
 * source for redaction (cli/src/common.ts); test/tokens.test.ts fails when a *TOKEN* name used
 * anywhere in the code, templates or docs is missing here.
 */
export const TOKEN_NAMES: readonly string[] = [
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "MAINFAST_GITLAB_TOKEN",
  "MAINFAST_GITLAB_ROLLCALL_TOKEN",
  "GITLAB_TOKEN",
  "GL_TOKEN",
  "MAINFAST_BITBUCKET_TOKEN",
  "MAINFAST_BITBUCKET_ROLLCALL_TOKEN",
  "BITBUCKET_TOKEN",
  "CI_JOB_TOKEN",
];

export function hostFor(ctx: CiContext, env: Env = process.env, opts: { fetch?: FetchLike; userAgent?: string } = {}): Host {
  const token = hostToken(ctx.platform, env)?.value;
  switch (ctx.platform) {
    case "gitlab":
      return new GitLabHost(ctx, token, opts);
    case "bitbucket":
      return new BitbucketHost(ctx, token, { ...opts, email: nonEmpty(env.MAINFAST_BITBUCKET_EMAIL), proxy: Boolean(env.BITBUCKET_BUILD_NUMBER) && env.MAINFAST_BITBUCKET_PROXY !== "off" });
    case "github":
      return new GitHubHost(ctx, token, opts);
  }
}
