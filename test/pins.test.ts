// `init` pins each action to a release commit: README's table and pins.json must say the same.
import { readFileSync } from "node:fs";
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
