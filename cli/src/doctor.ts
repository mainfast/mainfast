// `doctor`: what is installed in this repository and what is missing. Reads only; the token's value
// is never read out, only whether one is set.
import { parseConfigDoc } from "@mainfast/shared/config";
import { readRepoFile, repoPathKind } from "@mainfast/shared/repo-file";
import { PRODUCT_SLUGS, SUITE, type ProductSlug } from "@mainfast/shared/brand";
import { githubRepo, githubToken, repoRoot, SCHEMA, type Result } from "./common.ts";
import { hostedAppUrl, installedIn } from "./init.ts";
import { codeownersIn, migrationsFacts, nothingToMigrate } from "./facts.ts";
import { parseConfig as intactConfig } from "../../intact/src/config.ts";
import { parseConfig as migrationsConfig } from "../../migrations/src/config.ts";
import { parseConfig as rollcallConfig } from "../../rollcall/src/config.ts";
import { parseConfig as ownersConfig } from "../../owners/src/config.ts";
import { parsePolicy as evidencePolicy } from "../../evidence/src/config.ts";

/** Each check's own reading of its section: a mistyped key inside one is an error for that check. */
export function sectionProblems(text: string, path: string): string[] {
  const out: string[] = [];
  const parsers: Array<[ProductSlug, (t: string) => unknown]> = [
    ["intact", (t) => intactConfig(t, path)],
    ["migrations", migrationsConfig],
    ["rollcall", rollcallConfig],
    ["owners", ownersConfig],
  ];
  for (const [slug, parse] of parsers) {
    try {
      parse(text);
    } catch (e) {
      out.push(`${slug}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  out.push(...evidencePolicy(text).warnings.map((w) => `evidence: ${w}`));
  return out;
}

export function runDoctor(dir: string): Result {
  const root = repoRoot(dir);
  const missing: string[] = [];
  let workflowsOk = true;
  const inspect = (s: ProductSlug): string[] => {
    try {
      return installedIn(root, s);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (workflowsOk) missing.push(message);
      workflowsOk = false;
      return [];
    }
  };
  const checks = Object.fromEntries(PRODUCT_SLUGS.map((s) => { const files = inspect(s); return [s, { installed: files.length > 0, files }]; }));
  const installed = PRODUCT_SLUGS.filter((s) => checks[s]!.installed);

  const kindOf = (f: string): string | undefined => {
    try {
      return repoPathKind(root, f);
    } catch {
      return "unsafe";
    }
  };
  const path = [SUITE.configFile, SUITE.configFileAlt].find((f) => kindOf(f));
  let config: { path: string | null; ok: boolean; error?: string } = { path: path ?? null, ok: true };
  if (path) {
    try {
      const text = readRepoFile(root, path);
      parseConfigDoc(text, path);
      const problems = text ? sectionProblems(text, path) : [];
      if (problems.length) throw new Error(problems.join("; "));
    } catch (e) {
      config = { path, ok: false, error: e instanceof Error ? e.message : String(e) };
      missing.push(`${path} cannot be used: ${config.error}`);
    }
  }
  const token = githubToken();
  const repo = githubRepo(root) ?? null;
  const codeowners = codeownersIn(root);
  const migrations = installed.includes("migrations") ? migrationsFacts(root) : undefined;

  if (!installed.length && workflowsOk) missing.push("No checks are installed. Run: mainfast init");
  if (!repo) missing.push("No GitHub origin remote, so audit cannot read the repository through the GitHub API.");
  if (!token) missing.push("No GITHUB_TOKEN or GH_TOKEN: audit rollcall needs one for a private repository, and audit owners runs only the offline lint.");
  if (migrations && !migrations.roots.length) missing.push(nothingToMigrate(migrations));
  if (installed.includes("owners") && !codeowners) missing.push("Owners is installed but there is no CODEOWNERS file. Add .github/CODEOWNERS.");

  const ok = config.ok && workflowsOk && installed.length > 0;
  const json = { schema: SCHEMA, command: "doctor", ok, repo: root, github_repo: repo, checks, config, codeowners, migrations: migrations ? { checked: migrations.roots.length > 0, roots: migrations.roots, unsupported: migrations.unsupported } : null, token: { present: Boolean(token), source: token?.name ?? null }, missing, hosted_app: hostedAppUrl() };
  const lines = [
    ...PRODUCT_SLUGS.map((s) => `${checks[s]!.installed ? "installed" : "missing  "}  ${s}${checks[s]!.installed ? `  (${checks[s]!.files.join(", ")})` : ""}`),
    `config     ${path ? (config.ok ? `${path} parses, every section valid` : `${path} has errors`) : "none (defaults apply)"}`,
    `token      ${token ? `set (${token.name})` : "not set"}`,
    ...(missing.length ? ["", "To do:", ...missing.map((m) => `- ${m}`)] : []),
  ];
  return { exitCode: ok ? 0 : 1, json, text: lines.join("\n") };
}
