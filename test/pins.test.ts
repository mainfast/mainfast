// `init` pins each action to a release commit: README's table and pins.json must say the same.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..");
const pins = JSON.parse(readFileSync(join(ROOT, "cli/src/pins.json"), "utf8"));
const readme = readFileSync(join(ROOT, "README.md"), "utf8");

describe("cli/src/pins.json", () => {
  it("pins all five actions to full commit SHAs of one release", () => {
    expect(pins.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(Object.keys(pins.actions).sort()).toEqual(["evidence", "intact", "migrations", "owners", "rollcall"]);
    for (const sha of Object.values(pins.actions)) expect(sha).toMatch(/^[0-9a-f]{40}$/);
  });

  it("pins the GitLab CI/CD Catalog release to the full commit SHA of its tag", () => {
    expect(pins.gitlab.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(pins.gitlab.commit).toMatch(/^[0-9a-f]{40}$/);
  });

  it("matches the table in README.md", () => {
    const table = readme.slice(readme.indexOf("<!-- pins:start -->"), readme.indexOf("<!-- pins:end -->"));
    expect(table).toContain(`| Action | v${pins.version} |`);
    for (const [slug, sha] of Object.entries(pins.actions)) expect(table).toContain(`| \`mainfast/${slug}\` | \`${sha}\` |`);
    expect(readme).toContain(`uses: mainfast/intact@${pins.actions.intact} # v${pins.version}`);
    expect(table).toContain(`| \`gitlab.com/mainfast-ci/mainfast\` (GitLab components, tag ${pins.gitlab.version}) | \`${pins.gitlab.commit}\` |`);
  });
});

// Copy-paste users get what the docs show, so every README, doc and example in this list shows the
// pinned form, with the commits of pins.json. `@v0` appears only as the opt-in, never on a `uses:`
// line. `UPDATE_PINS=1 npx vitest run --root . test/pins.test.ts` rewrites them after a pin bump.
// (owners/ and evidence/ follow once their examples carry pins too.)
const PINNED_DOCS = [
  "README.md",
  "intact/README.md",
  "migrations/README.md",
  "rollcall/README.md",
  "docs/platforms.md",
  "docs/config.md",
  "intact/examples/mainfast-intact.yml",
  "migrations/examples/mainfast-migrations.yml",
  "rollcall/examples/rollcall.yml",
  "prompts/intact.md",
  "prompts/migrations.md",
  "prompts/rollcall.md",
];
const PIN_RE = /mainfast\/(intact|migrations|rollcall|owners|evidence)@[0-9a-f]{40} # v\d+\.\d+\.\d+/g;
const PINNED_COMMENT_RE = /Pinned to the v\d+\.\d+\.\d+ release commit/g;

describe("pins shown in the docs and examples", () => {
  for (const rel of PINNED_DOCS) {
    it(`${rel} shows the pinned form of pins.json`, () => {
      const path = join(ROOT, rel);
      const text = readFileSync(path, "utf8");
      const want = text
        .replace(PIN_RE, (_m, slug: string) => `mainfast/${slug}@${pins.actions[slug]} # v${pins.version}`)
        .replace(PINNED_COMMENT_RE, `Pinned to the v${pins.version} release commit`);
      if (process.env.UPDATE_PINS && want !== text) writeFileSync(path, want);
      expect(text).toBe(want);
      for (const line of text.split("\n")) expect(line, rel).not.toMatch(/^\s*(- )?uses: mainfast\/[\w-]+@v\d+\s*$/);
    });
  }

  it("each example pins its own action", () => {
    for (const [rel, slug] of [["intact/examples/mainfast-intact.yml", "intact"], ["migrations/examples/mainfast-migrations.yml", "migrations"], ["rollcall/examples/rollcall.yml", "rollcall"]] as const)
      expect(readFileSync(join(ROOT, rel), "utf8")).toContain(`uses: mainfast/${slug}@${pins.actions[slug]} # v${pins.version}`);
  });
});

// Evidence and Owners show the pinned form in their READMEs and examples (and `init` copies the
// examples). They must name the same release commits as pins.json: after a release bumps it, run
// `UPDATE_PINS=1 npx vitest run --root . test/pins.test.ts` to rewrite them.
describe("README and example pins (evidence, owners)", () => {
  const files = [
    "evidence/README.md",
    "evidence/examples/workflows/evidence.yml",
    "owners/README.md",
    "owners/examples/owners.yml",
    "owners/examples/owners-app-token.yml",
  ];
  const ref = /(mainfast\/(evidence|owners))@([0-9a-f]{40}) # v(\d+\.\d+\.\d+)/g;
  const pinnedLine = /(Pinned to the v)(\d+\.\d+\.\d+)( release commit)/g;

  if (process.env.UPDATE_PINS)
    for (const f of files) {
      const p = join(ROOT, f);
      const text = readFileSync(p, "utf8")
        .replace(ref, (_all, action: string, slug: string) => `${action}@${pins.actions[slug]} # v${pins.version}`)
        .replace(pinnedLine, (_all, a: string, _v: string, b: string) => `${a}${pins.version}${b}`);
      writeFileSync(p, text);
    }

  for (const f of files)
    it(`${f} pins mainfast actions to pins.json (v${pins.version})`, () => {
      const text = readFileSync(join(ROOT, f), "utf8");
      const refs = [...text.matchAll(ref)];
      expect(refs.length, `${f} shows no pinned mainfast action`).toBeGreaterThan(0);
      for (const [, , slug, sha, version] of refs) expect([slug, sha, version], `run UPDATE_PINS=1 (see above)`).toEqual([slug, pins.actions[slug!], pins.version]);
      for (const [, , version] of text.matchAll(pinnedLine)) expect(version).toBe(pins.version);
      // `@v0` only as the opt-in alternative, never in a `uses:` line
      expect(text).not.toMatch(/^\s*(- )?uses: mainfast\/(evidence|owners)@v\d/m);
    });
});
