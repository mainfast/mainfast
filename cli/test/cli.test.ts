// Runs the real bundle against real temporary git repositories; nothing here touches the network.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const CLI_DIR = join(import.meta.dirname, "..");
const BIN = join(CLI_DIR, "dist/mainfast.cjs");
const made: string[] = [];
const CLEAN_ENV = { ...process.env, GITHUB_TOKEN: "", GH_TOKEN: "" };

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "mainfast-cli-"));
  made.push(d);
  return d;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function repo(): string {
  const d = tmp();
  git(d, "init", "-q", "-b", "main");
  writeFileSync(join(d, "app.txt"), "one\ntwo\nthree\n");
  git(d, "add", ".");
  git(d, "commit", "-qm", "base");
  return d;
}

function run(cwd: string, args: string[], env: NodeJS.ProcessEnv = CLEAN_ENV) {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd, env, encoding: "utf8" });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, json: () => JSON.parse(r.stdout) };
}

/** A branch whose merge commit dropped main's change, resolved by taking ours. */
function droppedMerge(): string {
  const d = repo();
  git(d, "checkout", "-qb", "feature");
  writeFileSync(join(d, "other.txt"), "x\n");
  git(d, "add", ".");
  git(d, "commit", "-qm", "feature");
  git(d, "checkout", "-q", "main");
  writeFileSync(join(d, "app.txt"), "one\nTWO ON MAIN\nthree\n");
  git(d, "commit", "-qam", "main change");
  git(d, "checkout", "-q", "feature");
  git(d, "merge", "-q", "-s", "ours", "--no-edit", "main");
  return d;
}

beforeAll(() => {
  execFileSync(process.execPath, ["build.mjs"], { cwd: CLI_DIR, stdio: "pipe" });
});
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

describe("init", () => {
  it("writes each check's workflow and a config in a fresh repo", () => {
    const d = repo();
    const r = run(d, ["init", "--json"]);
    expect(r.code, r.stderr).toBe(0);
    const j = r.json();
    expect(j.written).toHaveLength(6);
    for (const f of j.written) expect(existsSync(join(d, f)), f).toBe(true);
    const installed = readFileSync(join(d, ".github/workflows/mainfast-intact.yml"), "utf8");
    const example = readFileSync(join(CLI_DIR, "../intact/examples/mainfast-intact.yml"), "utf8");
    // the example, minus its "Copy to" line, with mainfast/intact pinned to the release commit
    expect(installed).not.toMatch(/^# Copy to/);
    expect(installed).toMatch(/actions\/checkout@[0-9a-f]{40}/);
    // the example already carries the pin (test/pins.test.ts keeps it equal to pins.json)
    expect(installed).toBe(example.replace(/^# Copy to [^\n]*\n/, ""));
    expect(j.next_steps.join(" ")).toMatch(/require/);
    expect(j.hosted_app).toMatch(/^https:\/\/github\.com\/apps\//);
  });

  it("pins every mainfast action to the release commit and keeps @v0 as the documented alternative", () => {
    const d = repo();
    const j = run(d, ["init", "--json"]).json();
    const pins = JSON.parse(readFileSync(join(CLI_DIR, "src/pins.json"), "utf8"));
    for (const slug of ["intact", "migrations", "rollcall", "owners", "evidence"]) {
      const text = readFileSync(join(d, `.github/workflows/mainfast-${slug}.yml`), "utf8");
      expect(text, slug).not.toMatch(/uses: mainfast\/[\w-]+@v\d/);
      const refs = [...text.matchAll(/uses: mainfast\/([\w-]+)@(\S+) # (v[\d.]+)/g)];
      expect(refs.length, slug).toBeGreaterThan(0);
      for (const [, name, sha, tag] of refs) expect([name, sha, tag]).toEqual([slug, pins.actions[slug], `v${pins.version}`]);
      expect(text).toContain(`To follow every v0 release instead, use mainfast/${slug}@v0.`);
      expect(text).toMatch(new RegExp(`^name: Mainfast ${slug[0]!.toUpperCase()}${slug.slice(1)}$`, "m"));
      for (const line of text.split("\n")) if (/^\s*-? ?uses: /.test(line)) expect(line).toMatch(/@[0-9a-f]{40} # v/);
    }
    expect(j.pinned.actions.intact).toBe(pins.actions.intact);
    expect(j.next_steps.join(" ")).toContain("change that ref to v0");
  });

  it("names only checks that are posted on every PR, and says Intact is report-only until fail-on is set", () => {
    const steps = run(repo(), ["init", "--json"]).json().next_steps.join("\n");
    const required = steps.split("\n").find((s: string) => s.startsWith("To block merges"))!;
    expect(required).toContain('"Mainfast Owners"');
    expect(required).toContain('"Mainfast Evidence"');
    expect(required).toContain('"mainfast/migrations"');
    expect(required).toContain("GitHub Actions (app id 15368) as the expected source");
    expect(required).not.toContain("Mainfast Intact");
    expect(steps).toMatch(/Intact is report-only as installed.*fail-on: error/);
  });

  it("tailors the next steps to the repository: CODEOWNERS, test workflow, migrations", () => {
    const bare = run(repo(), ["init", "--json"]).json().next_steps.join("\n");
    expect(bare).toContain("Owners needs a CODEOWNERS file");
    expect(bare).toContain("set workflows: [CI]");
    expect(bare).toContain("Migrations found no migrations for a supported framework");

    const d = repo();
    mkdirSync(join(d, ".github/workflows"), { recursive: true });
    writeFileSync(join(d, ".github/CODEOWNERS"), "* @acme/core\n");
    writeFileSync(join(d, ".github/workflows/ci.yml"), "name: CI\non: pull_request\njobs: {}\n");
    mkdirSync(join(d, "db/migrate"), { recursive: true });
    writeFileSync(join(d, "db/migrate/20260101000000_init.rb"), "class Init < ActiveRecord::Migration[7.1]; end\n");
    git(d, "add", ".");
    git(d, "commit", "-qm", "app");
    const tailored = run(d, ["init", "--json"]).json().next_steps.join("\n");
    expect(tailored).not.toContain("Owners needs a CODEOWNERS file");
    expect(tailored).not.toContain("set workflows: [CI]");
    expect(tailored).not.toContain("Migrations found no migrations");

    const e = repo();
    mkdirSync(join(e, ".github/workflows"), { recursive: true });
    writeFileSync(join(e, ".github/workflows/test.yml"), "name: Tests\non: pull_request\njobs: {}\n");
    expect(run(e, ["init", "--json"]).json().next_steps.join("\n")).toContain('this repository has "Tests"');
  });

  it("changes nothing when run again", () => {
    const d = repo();
    run(d, ["init"]);
    const j = run(d, ["init", "--json"]).json();
    expect(j.written).toEqual([]);
    expect(j.overwritten).toEqual([]);
    expect(j.unchanged).toHaveLength(6);
  });

  it("does not overwrite without --force, and does with it", () => {
    const d = repo();
    run(d, ["init", "--checks", "intact"]);
    const f = join(d, ".github/workflows/mainfast-intact.yml");
    writeFileSync(f, "mine\n");
    const kept = run(d, ["init", "--checks", "intact", "--json"]).json();
    expect(kept.skipped[0].path).toBe(".github/workflows/mainfast-intact.yml");
    expect(readFileSync(f, "utf8")).toBe("mine\n");
    expect(run(d, ["init", "--checks", "intact", "--force", "--json"]).json().overwritten).toContain(".github/workflows/mainfast-intact.yml");
    expect(readFileSync(f, "utf8")).not.toBe("mine\n");
  });

  it("writes nothing on a dry run", () => {
    const d = repo();
    const j = run(d, ["init", "--dry-run", "--json"]).json();
    expect(j.dry_run).toBe(true);
    expect(j.written).toEqual([]);
    expect(j.would_write).toHaveLength(6);
    expect(existsSync(join(d, ".github"))).toBe(false);
    expect(existsSync(join(d, ".mainfast.yml"))).toBe(false);
  });

  it("does not install a check that another workflow already runs", () => {
    const d = repo();
    mkdirSync(join(d, ".github/workflows"), { recursive: true });
    writeFileSync(join(d, ".github/workflows/own.yml"), "jobs:\n  a:\n    steps:\n      - uses: mainfast/owners@v0\n");
    const j = run(d, ["init", "--checks", "owners", "--json"]).json();
    expect(j.written).toEqual([".mainfast.yml"]);
    expect(j.skipped[0].reason).toMatch(/already installed/);
  });

  it("refuses to write through a symlink out of the repository", () => {
    const d = repo();
    const outside = tmp();
    symlinkSync(outside, join(d, ".github"));
    const r = run(d, ["init", "--checks", "intact", "--json"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/symlink/);
    expect(existsSync(join(outside, "workflows"))).toBe(false);
  });

  it("refuses a symlinked file target, with or without force", () => {
    const d = repo();
    const outside = join(tmp(), "secret.yml");
    writeFileSync(outside, "keep\n");
    symlinkSync(outside, join(d, ".mainfast.yml"));
    for (const flags of [[], ["--force"]]) {
      const r = run(d, ["init", "--checks", "intact", ...flags]);
      expect(r.code).toBe(2);
      expect(r.stderr).toMatch(/symlink/);
    }
    expect(readFileSync(outside, "utf8")).toBe("keep\n");
  });

  it("refuses an unknown check, and a directory outside git", () => {
    expect(run(repo(), ["init", "--checks", "nope"]).code).toBe(2);
    expect(run(tmp(), ["init"]).code).toBe(2);
  });
});

describe("doctor", () => {
  it("reports what is missing, then what is installed", () => {
    const d = repo();
    const before = run(d, ["doctor", "--json"]);
    expect(before.code).toBe(1);
    expect(before.json().missing.join(" ")).toMatch(/No checks are installed/);
    run(d, ["init", "--checks", "intact,rollcall"]);
    const after = run(d, ["doctor", "--json"]);
    expect(after.code).toBe(0);
    const j = after.json();
    expect(j.checks.intact.installed).toBe(true);
    expect(j.checks.owners.installed).toBe(false);
    expect(j.config.ok).toBe(true);
  });

  it("says a token is set and never prints it", () => {
    const d = repo();
    const secret = ["ghp", "notarealtokenvalue000000000000000000"].join("_");
    const r = run(d, ["doctor", "--json"], { ...process.env, GITHUB_TOKEN: "", GH_TOKEN: secret });
    expect(r.json().token).toEqual({ present: true, source: "GH_TOKEN" });
    expect(r.stdout + r.stderr).not.toContain(secret);
  });

  it("reports a mistyped key inside a section, which that check rejects", () => {
    const d = repo();
    run(d, ["init", "--checks", "owners,evidence"]);
    writeFileSync(join(d, ".mainfast.yml"), "version: 1\nowners:\n  requireOwner: false\nevidence:\n  test_check: [api]\n");
    const r = run(d, ["doctor", "--json"]);
    expect(r.code).toBe(1);
    const j = r.json();
    expect(j.config.ok).toBe(false);
    expect(j.config.error).toMatch(/owners: .*requireOwner/);
    expect(j.config.error).toMatch(/evidence: .*test_check/);
    expect(run(d, ["doctor"]).stdout).toContain(".mainfast.yml has errors");
    for (const f of ["schema/example.mainfast.yml", "owners/.mainfast.example.yml", "migrations/.mainfast.example.yml"]) {
      writeFileSync(join(d, ".mainfast.yml"), readFileSync(join(CLI_DIR, "..", f), "utf8"));
      expect(run(d, ["doctor", "--json"]).json().config, f).toMatchObject({ ok: true });
    }
  });

  it("warns when Migrations is installed but finds nothing it can check", () => {
    const d = repo();
    writeFileSync(join(d, "knexfile.js"), "module.exports = {};\n");
    git(d, "add", ".");
    git(d, "commit", "-qm", "knex");
    run(d, ["init", "--checks", "migrations"]);
    const j = run(d, ["doctor", "--json"]).json();
    expect(j.migrations).toEqual({ checked: false, roots: [], unsupported: ["knex (knexfile.js)"] });
    expect(j.missing.join(" ")).toMatch(/Migrations found no migrations for a supported framework.*It does not read knex \(knexfile\.js\)/);
    mkdirSync(join(d, "src/migrations"), { recursive: true });
    writeFileSync(join(d, "src/migrations/1700000000000-Init.ts"), "export class Init1700000000000 implements MigrationInterface {}\n");
    git(d, "add", ".");
    git(d, "commit", "-qm", "typeorm");
    const k = run(d, ["doctor", "--json"]).json();
    expect(k.migrations.roots).toEqual([{ framework: "typeorm", root: "src/migrations" }]);
    expect(k.missing.join(" ")).not.toMatch(/Migrations found no migrations/);
  });

  it("reports a config that does not parse", () => {
    const d = repo();
    run(d, ["init", "--checks", "intact"]);
    writeFileSync(join(d, ".mainfast.yml"), "intakt: {}\n");
    const r = run(d, ["doctor", "--json"]);
    expect(r.code).toBe(1);
    expect(r.json().config.ok).toBe(false);
  });
});

describe("files that point outside the repository", () => {
  const SECRET = "TOP-SECRET-OUTSIDE-THE-REPO";
  const outsideFile = () => {
    const f = join(tmp(), "outside");
    writeFileSync(f, `${SECRET} @nobody\n`);
    return f;
  };

  it("doctor does not follow a symlinked config, and says so", () => {
    const d = repo();
    symlinkSync(outsideFile(), join(d, ".mainfast.yml"));
    const r = run(d, ["doctor", "--json"]);
    expect(r.code).toBe(1);
    expect(r.json().config.ok).toBe(false);
    expect(r.json().config.error).toMatch(/symlink/);
    expect(r.stdout + r.stderr).not.toContain(SECRET);
  });

  it("doctor does not follow a symlinked workflows directory or workflow", () => {
    const d = repo();
    const elsewhere = tmp();
    writeFileSync(join(elsewhere, "a.yml"), "uses: mainfast/intact@v0\n");
    mkdirSync(join(d, ".github"));
    symlinkSync(elsewhere, join(d, ".github/workflows"));
    const r = run(d, ["doctor", "--json"]);
    expect(r.code).toBe(1);
    expect(r.json().checks.intact.installed).toBe(false);
    expect(r.json().missing.join(" ")).toMatch(/symlink/);

    const e = repo();
    mkdirSync(join(e, ".github/workflows"), { recursive: true });
    symlinkSync(join(elsewhere, "a.yml"), join(e, ".github/workflows/a.yml"));
    expect(run(e, ["doctor", "--json"]).json().checks.intact.installed).toBe(false);
  });

  it("doctor refuses an oversized config without reading it", () => {
    const d = repo();
    run(d, ["init", "--checks", "intact"]);
    writeFileSync(join(d, ".mainfast.yml"), `version: 1\n#${"x".repeat(1024 * 1024)}\n`);
    const j = run(d, ["doctor", "--json"]).json();
    expect(j.config.ok).toBe(false);
    expect(j.config.error).toMatch(/too large/);
  });

  it("audit owners does not read a symlinked CODEOWNERS", () => {
    const d = repo();
    symlinkSync(outsideFile(), join(d, "CODEOWNERS"));
    const r = run(d, ["audit", "owners", "--offline", "--json"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/symlink/);
    expect(r.stdout + r.stderr).not.toContain(SECRET);
  });

  it("check does not read a symlinked config", () => {
    const d = droppedMerge();
    symlinkSync(outsideFile(), join(d, ".mainfast.yml"));
    const r = run(d, ["check", "--main", "main", "--json"]);
    expect(r.code).toBe(2);
    expect(r.stdout + r.stderr).not.toContain(SECRET);
  });

  it("check does not follow a local extends out of the repository", () => {
    const d = droppedMerge();
    const outside = outsideFile();
    writeFileSync(join(d, ".mainfast.yml"), `version: 1\nextends: ../../../../../../../../../..${outside}\n`);
    const r = run(d, ["check", "--main", "main", "--json"]);
    expect(r.code).toBe(2);
    expect(r.stdout + r.stderr).not.toContain(SECRET);
  });
});

describe("check", () => {
  it("finds a dropped merge: exit 1 with the finding", () => {
    const d = droppedMerge();
    const r = run(d, ["check", "--main", "main", "--json"]);
    expect(r.code, r.stderr).toBe(1);
    const j = r.json();
    expect(j.ok).toBe(false);
    expect(JSON.stringify(j.report)).toContain("app.txt");
    const text = run(d, ["check", "--main", "main"]);
    expect(text.code).toBe(1);
    expect(text.stdout).toContain("app.txt");
  });

  it("exit 0 on a clean branch, 2 on a bad option or ref", () => {
    const d = repo();
    git(d, "checkout", "-qb", "feature");
    expect(run(d, ["check", "--main", "main", "--json"]).code).toBe(0);
    expect(run(d, ["check", "--nope"]).code).toBe(2);
    const injected = run(d, ["check", "--main=--upload-pack=x", "--json"]);
    expect(injected.code).toBe(2);
    expect(injected.json().ok).toBe(false);
    expect(injected.stderr).not.toBe("");
  });

  it("names itself once in an error from a product", () => {
    const r = run(repo(), ["check", "nosuchref"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toBe("mainfast: unknown revision: nosuchref\n");
  });
});

describe("audit", () => {
  it("owners lints offline without a token", () => {
    const d = repo();
    writeFileSync(join(d, "CODEOWNERS"), "/nothing-here/ @someone\n");
    git(d, "add", ".");
    git(d, "commit", "-qm", "owners");
    const r = run(d, ["audit", "owners", "--json"]);
    expect([0, 1]).toContain(r.code);
    const j = r.json();
    expect(j.check).toBe("owners");
    expect(JSON.stringify(j.report)).toContain("nothing-here");
  });

  it("migrations and evidence report on a local branch", () => {
    const d = repo();
    git(d, "checkout", "-qb", "feature");
    expect(run(d, ["audit", "migrations", "--main", "main", "--json"]).json().check).toBe("migrations");
    expect(run(d, ["audit", "evidence", "--main", "main", "--json"]).json().check).toBe("evidence");
  });

  it("rollcall says what it needs when there is no GitHub remote", () => {
    const r = run(repo(), ["audit", "rollcall", "--json"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/GitHub origin remote/);
  });

  it("refuses an unknown check", () => {
    expect(run(repo(), ["audit", "nope"]).code).toBe(2);
  });
});

describe("every command", () => {
  it("has --help and exits 0", () => {
    for (const c of ["init", "doctor", "check", "audit", "mcp"]) {
      const r = run(repo(), [c, "--help"]);
      expect(r.code, c).toBe(0);
      expect(r.stdout, c).toMatch(/usage: mainfast/);
    }
  });

  it("does not start a product CLI on its own", () => {
    const r = run(repo(), ["--version"]);
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toMatch(/^\d+\.\d+\.\d+$/);
  });
});

describe("mcp", () => {
  it("round trip over stdio: initialize, tools/list, tools/call", async () => {
    const d = droppedMerge();
    const child = spawn(process.execPath, [BIN, "mcp"], { cwd: d, env: CLEAN_ENV, stdio: ["pipe", "pipe", "pipe"] });
    let buffer = "";
    const replies = new Map<number, (m: Record<string, any>) => void>();
    const noise: string[] = [];
    child.stdout.on("data", (b: Buffer) => {
      buffer += b.toString();
      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        try {
          const m = JSON.parse(line);
          replies.get(m.id)?.(m);
        } catch {
          noise.push(line);
        }
      }
    });
    let id = 0;
    const send = (method: string, params: unknown = {}) =>
      new Promise<Record<string, any>>((resolve) => {
        const n = ++id;
        replies.set(n, resolve);
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: n, method, params })}\n`);
      });
    try {
      const init = await send("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
      expect(init.result.serverInfo.name).toBe("mainfast");
      expect(init.result.capabilities.tools).toBeDefined();
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);

      const tools = (await send("tools/list")).result.tools;
      expect(tools.map((t: { name: string }) => t.name).sort()).toEqual(["audit", "check", "doctor", "init"]);
      const init_ = tools.find((t: { name: string }) => t.name === "init");
      expect(init_.description).toMatch(/WRITES FILES/);
      expect(init_.inputSchema.properties.dry_run).toBeDefined();

      const dry = (await send("tools/call", { name: "init", arguments: { dry_run: true, checks: ["intact"] } })).result;
      expect(dry.isError).toBeFalsy();
      expect(dry.structuredContent.would_write).toContain(".github/workflows/mainfast-intact.yml");
      expect(existsSync(join(d, ".github"))).toBe(false);

      const check = (await send("tools/call", { name: "check", arguments: { main: "main" } })).result;
      expect(check.isError).toBeFalsy();
      expect(check.structuredContent.ok).toBe(false);
      expect(JSON.stringify(check.structuredContent.report)).toContain("app.txt");
      expect(JSON.parse(check.content[0].text).ok).toBe(false);

      expect(init_.annotations.destructiveHint).toBe(true);

      const outside = repo();
      for (const [tool, args] of [["init", { repo_path: outside, force: true }], ["doctor", { repo_path: outside }], ["check", { repo_path: outside }], ["audit", { repo_path: outside, check: "owners" }]] as const) {
        const refused = (await send("tools/call", { name: tool, arguments: args })).result;
        expect(refused.isError, tool).toBe(true);
        expect(refused.content[0].text, tool).toMatch(/outside the working directory/);
      }
      expect(existsSync(join(outside, ".github"))).toBe(false);
      const inRepo = (await send("tools/call", { name: "doctor", arguments: { repo_path: "." } })).result;
      expect(inRepo.isError).toBeFalsy();

      const bad = (await send("tools/call", { name: "audit", arguments: { check: "rollcall" } })).result;
      expect(bad.isError).toBe(true);
      expect(noise).toEqual([]);
    } finally {
      child.kill();
    }
  });
});

describe("the npm package", () => {
  it("carries no local path", () => {
    const bundle = readFileSync(BIN, "utf8");
    expect(bundle).not.toContain(CLI_DIR);
    expect(bundle).not.toMatch(/\/Users\/|\/home\/[a-z]/);
  });

  it("packs to the bundle alone and runs from the tarball with npx", () => {
    const dest = tmp();
    const out = execFileSync("npm", ["pack", "--json", "--pack-destination", dest], { cwd: CLI_DIR, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    const pack = JSON.parse(out)[0];
    expect(pack.files.map((f: { path: string }) => f.path).sort()).toEqual(["LICENSE", "README.md", "dist/mainfast.cjs", "package.json"]);
    const manifest = JSON.parse(readFileSync(join(CLI_DIR, "package.json"), "utf8"));
    expect(manifest.dependencies).toBeUndefined();
    expect(manifest.private).toBeUndefined();
    const d = repo();
    const run_ = spawnSync("npx", ["--yes", "--package", join(dest, pack.filename), "mainfast", "init", "--dry-run", "--json"], { cwd: d, env: { ...CLEAN_ENV, npm_config_cache: tmp() }, encoding: "utf8" });
    expect(run_.status, run_.stderr).toBe(0);
    expect(JSON.parse(run_.stdout).would_write).toHaveLength(6);
  });
});

describe("mcp client roots", () => {
  it("allows a repository under a root the client declares, and only that", async () => {
    const cwd = tmp();
    const allowed = repo();
    const denied = repo();
    const child = spawn(process.execPath, [BIN, "mcp"], { cwd, env: CLEAN_ENV, stdio: ["pipe", "pipe", "pipe"] });
    let buffer = "";
    const replies = new Map<number, (m: Record<string, any>) => void>();
    child.stdout.on("data", (b: Buffer) => {
      buffer += b.toString();
      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const m = JSON.parse(buffer.slice(0, nl));
        buffer = buffer.slice(nl + 1);
        // The server asks the client for its roots.
        if (m.method === "roots/list") child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { roots: [{ uri: `file://${allowed}` }] } })}\n`);
        else replies.get(m.id)?.(m);
      }
    });
    let id = 0;
    const send = (method: string, params: unknown = {}) =>
      new Promise<Record<string, any>>((resolve) => {
        const n = ++id;
        replies.set(n, resolve);
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: n, method, params })}\n`);
      });
    try {
      await send("initialize", { protocolVersion: "2025-06-18", capabilities: { roots: {} }, clientInfo: { name: "test", version: "1" } });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
      expect((await send("tools/call", { name: "doctor", arguments: { repo_path: allowed } })).result.isError).toBeFalsy();
      expect((await send("tools/call", { name: "doctor", arguments: { repo_path: denied } })).result.isError).toBe(true);
    } finally {
      child.kill();
    }
  });
});

describe("init and doctor on GitLab and Bitbucket", () => {
  it("takes the platform from a gitlab.com origin and writes .gitlab-ci.yml with the Catalog components, pinned by commit", () => {
    const d = repo();
    git(d, "remote", "add", "origin", "git@gitlab.com:acme/sub/app.git");
    const r = run(d, ["init", "--json"]);
    expect(r.code).toBe(0);
    const j = r.json();
    expect(j.platform).toBe("gitlab");
    expect(j.written).toEqual([".gitlab-ci.yml", ".mainfast.yml"]);
    expect(j.pinned.include).toBe("component");
    const pins = JSON.parse(readFileSync(join(CLI_DIR, "src/pins.json"), "utf8"));
    expect(j.pinned.component_release).toEqual(pins.gitlab);
    const ci = readFileSync(join(d, ".gitlab-ci.yml"), "utf8");
    for (const s of ["intact", "migrations", "rollcall", "owners", "evidence"]) expect(ci).toContain(`  - component: gitlab.com/mainfast-ci/mainfast/${s}@${pins.gitlab.commit} # ${pins.gitlab.version}\n`);
    expect(ci).not.toContain("remote:");
    expect(ci).not.toContain("CI_SERVER_FQDN");
    expect(j.next_steps.join(" ")).toContain("https://gitlab.com/explore/catalog/mainfast-ci/mainfast");
    expect(run(d, ["init", "--include", "remote", "--force", "--json"]).code).toBe(0);
    const remote = readFileSync(join(d, ".gitlab-ci.yml"), "utf8");
    for (const s of ["intact", "migrations", "rollcall", "owners", "evidence"]) expect(remote).toMatch(new RegExp(`remote: https://raw\\.githubusercontent\\.com/mainfast/mainfast/v[\\d.]+/gitlab/templates/${s}\\.yml\\n    integrity: sha256-[A-Za-z0-9+/]+=*\\n`));
    expect(j.next_steps.join(" ")).toContain("MAINFAST_GITLAB_TOKEN");
    expect(j.next_steps.join(" ")).toContain("Pipelines must succeed");
    // the token that can approve or post statuses stays out of merge request pipelines
    expect(j.next_steps.join(" ")).toContain("protected and masked CI/CD variable MAINFAST_GITLAB_TOKEN");
    expect(j.next_steps.join(" ")).toContain("Run pipelines in the parent project");
    expect(j.next_steps.join(" ")).toContain("does not prove Mainfast ran");
    expect(j.next_steps.join(" ")).not.toMatch(/Add a masked CI\/CD variable/);
    expect(ci).toContain("PROTECTED and masked CI/CD variable");
    expect(existsSync(join(d, ".github"))).toBe(false);
    const doc = run(d, ["doctor", "--json"]).json();
    expect(doc.platform).toBe("gitlab");
    expect(doc.checks.owners.installed).toBe(true);
    expect(doc.host_repo).toBe("acme/sub/app");
  });

  it("never edits an existing .gitlab-ci.yml: it says what to add", () => {
    const d = repo();
    writeFileSync(join(d, ".gitlab-ci.yml"), "test:\n  script: [make test]\n");
    const j = run(d, ["init", "--platform", "gitlab", "--checks", "intact", "--json"]).json();
    expect(readFileSync(join(d, ".gitlab-ci.yml"), "utf8")).toBe("test:\n  script: [make test]\n");
    expect(j.skipped[0].path).toBe(".gitlab-ci.yml");
    expect(j.next_steps[0]).toContain("- remote: https://raw.githubusercontent.com/mainfast/mainfast/v");
    expect(j.pinned.include).toBe("remote");
  });

  it.each(["https://git.example.org/acme/app.git", "git@gitlab.com.example.org:acme/app.git", "https://gitlab.example.com/acme/app.git"])("origin %s is not gitlab.com: the hash-pinned remote includes, never a component", (url) => {
    const d = repo();
    git(d, "remote", "add", "origin", url);
    const j = run(d, ["init", "--platform", "gitlab", "--checks", "intact", "--json"]).json();
    expect(j.pinned.include).toBe("remote");
    expect(readFileSync(join(d, ".gitlab-ci.yml"), "utf8")).toMatch(/remote: https:\/\/raw\.githubusercontent\.com\/mainfast\/mainfast\/v[\d.]+\/gitlab\/templates\/intact\.yml\n    integrity: sha256-/);
    expect(j.next_steps.join(" ")).toContain("--include component");
    expect(readFileSync(join(d, ".gitlab-ci.yml"), "utf8")).not.toContain("component:");
  });

  it("writes bitbucket-pipelines.yml for a Bitbucket origin, with the repository's main branch", () => {
    const d = repo();
    git(d, "remote", "add", "origin", "https://bitbucket.org/ws/app.git");
    const j = run(d, ["init", "--checks", "intact,owners", "--json"]).json();
    expect(j.platform).toBe("bitbucket");
    const bb = readFileSync(join(d, "bitbucket-pipelines.yml"), "utf8");
    expect(bb).toContain("ci intact");
    expect(bb).toContain('    "main":');
    expect(bb).not.toContain("ci evidence");
    expect(j.next_steps.join(" ")).toContain("MAINFAST_BITBUCKET_TOKEN");
    expect(j.next_steps.join(" ")).toContain("which cannot approve");
    expect(j.next_steps.join(" ")).toContain("does not prove Mainfast ran");
  });

  it("lints CODEOWNERS with GitLab's rules on a GitLab repository", () => {
    const d = repo();
    writeFileSync(join(d, "CODEOWNERS"), "[App] @team\n/app.txt\n^[Docs]\n/docs/ @writer\n");
    git(d, "add", ".");
    git(d, "commit", "-qm", "owners");
    const gl = run(d, ["audit", "owners", "--platform", "gitlab", "--json"]).json();
    expect(gl.report.findings.filter((f: { code: string }) => f.code === "invalid-line")).toEqual([]);
    const gh = run(d, ["audit", "owners", "--platform", "github", "--json"]).json();
    expect(gh.report.findings.some((f: { code: string }) => f.code === "invalid-line")).toBe(true);
  });

  it("refuses --platform values it does not know, and ci outside a pipeline", () => {
    const d = repo();
    expect(run(d, ["init", "--platform", "gitea"]).code).toBe(2);
    const r = run(d, ["ci", "intact"], { ...CLEAN_ENV, GITHUB_ACTIONS: "", GITLAB_CI: "", BITBUCKET_BUILD_NUMBER: "" });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("runs inside a pipeline");
  });
});

describe("tokens go only to the remote's host when it is trusted", () => {
  const AUDIT_ENV = { ...CLEAN_ENV, GITLAB_TOKEN: "glpat-must-not-leave-0000", MAINFAST_BITBUCKET_TOKEN: "bb-must-not-leave-0000", GITHUB_ACTIONS: "", GITLAB_CI: "", BITBUCKET_BUILD_NUMBER: "" };
  it("refuses a gitlab.* remote that MAINFAST_GITLAB_URL does not name, before any request", () => {
    const d = repo();
    git(d, "remote", "add", "origin", "https://gitlab.attacker.example/acme/app.git");
    const r = run(d, ["audit", "rollcall", "--platform", "gitlab", "--json"], AUDIT_ENV);
    expect(r.code).toBe(2);
    expect(r.stdout + r.stderr).toContain("MAINFAST_GITLAB_URL");
    expect(r.stdout + r.stderr).not.toContain("must-not-leave");
    expect(run(d, ["doctor", "--json"], AUDIT_ENV).json().platform).toBe("github");
  });
  it("refuses MAINFAST_GITLAB_URL naming another host than the remote's, or plain http", () => {
    const d = repo();
    git(d, "remote", "add", "origin", "https://gitlab.attacker.example/acme/app.git");
    expect(run(d, ["audit", "rollcall", "--platform", "gitlab"], { ...AUDIT_ENV, MAINFAST_GITLAB_URL: "https://gitlab.example.com" }).code).toBe(2);
    expect(run(d, ["audit", "rollcall", "--platform", "gitlab"], { ...AUDIT_ENV, MAINFAST_GITLAB_URL: "http://gitlab.attacker.example" }).code).toBe(2);
  });
  it("accepts a self-managed GitLab only when MAINFAST_GITLAB_URL names the remote's host", () => {
    const d = repo();
    git(d, "remote", "add", "origin", "git@gitlab.example.com:acme/app.git");
    const j = run(d, ["doctor", "--json"], { ...AUDIT_ENV, MAINFAST_GITLAB_URL: "https://gitlab.example.com" }).json();
    expect(j.platform).toBe("gitlab");
    expect(j.host_repo).toBe("acme/app");
  });
  it("treats a Bitbucket Data Center remote as no Bitbucket remote", () => {
    const d = repo();
    git(d, "remote", "add", "origin", "https://bitbucket.example.com/scm/acme/app.git");
    const r = run(d, ["audit", "rollcall", "--platform", "bitbucket"], AUDIT_ENV);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("Data Center is not supported");
  });
});
