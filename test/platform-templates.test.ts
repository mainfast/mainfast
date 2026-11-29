// The GitLab components (gitlab/templates/*.yml) and the Bitbucket example
// (bitbucket/bitbucket-pipelines.yml) are what users include or copy: they must equal what the CLI
// generates, run this release's CLI, and parse. UPDATE_TEMPLATES=1 rewrites them.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseAllDocuments, parse } from "yaml";
import { PRODUCT_SLUGS } from "@mainfast/shared/brand";
import { createHash } from "node:crypto";
import { bitbucketPipelines, CLI_VERSION, GITLAB_PIN, gitlabInclude, gitlabTemplate, NODE_IMAGE, templateIntegrity } from "../cli/src/platform-templates.ts";

const ROOT = join(import.meta.dirname, "..");
const files: Record<string, string> = {
  ...Object.fromEntries(PRODUCT_SLUGS.map((s) => [`gitlab/templates/${s}.yml`, gitlabTemplate(s)])),
  "gitlab/example.gitlab-ci.yml": gitlabInclude(PRODUCT_SLUGS, "component"),
  "gitlab/example-remote.gitlab-ci.yml": gitlabInclude(PRODUCT_SLUGS, "remote"),
  "bitbucket/bitbucket-pipelines.yml": bitbucketPipelines(PRODUCT_SLUGS),
};

if (process.env.UPDATE_TEMPLATES)
  for (const [p, t] of Object.entries(files)) {
    mkdirSync(dirname(join(ROOT, p)), { recursive: true });
    writeFileSync(join(ROOT, p), t);
  }

describe("platform templates", () => {
  it.each(Object.keys(files))("%s is committed as generated", (p) => {
    expect(readFileSync(join(ROOT, p), "utf8")).toBe(files[p]);
  });

  it.each(PRODUCT_SLUGS)("gitlab/templates/%s.yml is a CI/CD component: a spec, then one job running this release", (slug) => {
    const docs = parseAllDocuments(files[`gitlab/templates/${slug}.yml`]!);
    for (const d of docs) expect(d.errors).toEqual([]);
    const [spec, body] = docs.map((d) => d.toJS());
    expect(Object.keys(spec.spec.inputs)).toEqual(expect.arrayContaining(["stage", "version", "image"]));
    expect(spec.spec.inputs.version.default).toBe(CLI_VERSION);
    const job = body[`mainfast-${slug}`];
    expect(job.script[0]).toContain(`ci ${slug}`);
    expect(job.variables.GIT_DEPTH).toBe("0");
    expect(job.artifacts.reports.codequality).toBe(`mainfast-${slug}.codequality.json`);
    expect(job.rules.length).toBeGreaterThan(0);
  });

  it("evidence runs after the test jobs; rollcall only on schedules and by hand", () => {
    expect(parseAllDocuments(files["gitlab/templates/evidence.yml"]!)[0]!.toJS().spec.inputs.stage.default).toBe(".post");
    const rollcall = parseAllDocuments(files["gitlab/templates/rollcall.yml"]!)[1]!.toJS()["mainfast-rollcall"];
    expect(rollcall.rules.map((r: { if: string }) => r.if)).toEqual(['$CI_PIPELINE_SOURCE == "schedule"', '$CI_PIPELINE_SOURCE == "web"']);
  });

  it("the Bitbucket pipelines file parses and every step runs this release in a pinned image", () => {
    const doc = parse(files["bitbucket/bitbucket-pipelines.yml"]!);
    const steps = doc.definitions.steps.map((s: { step: { script: string[]; image: string; clone: { depth: string } } }) => s.step);
    expect(steps).toHaveLength(5);
    for (const s of steps) {
      expect(s.script[0]).toMatch(new RegExp(`^npx --yes mainfast@${CLI_VERSION.replace(/\./g, "\\.")} ci \\w+$`));
      expect(s.image).toBe(NODE_IMAGE);
      expect(s.clone.depth).toBe("full");
    }
    expect(Object.keys(doc.pipelines)).toEqual(["pull-requests", "branches", "custom"]);
    expect(doc.pipelines["pull-requests"]["**"].at(-1).parallel.map((x: { step: { name: string } }) => x.step.name)).toEqual(["Mainfast Intact", "Mainfast Migrations", "Mainfast Owners", "Mainfast Evidence"]);
  });

  it("pins each remote include to the committed file's hash", () => {
    for (const s of PRODUCT_SLUGS) {
      const committed = readFileSync(join(ROOT, `gitlab/templates/${s}.yml`));
      expect(templateIntegrity(s)).toBe(`sha256-${createHash("sha256").update(committed).digest("base64")}`);
      expect(files["gitlab/example-remote.gitlab-ci.yml"]).toContain(`integrity: ${templateIntegrity(s)}`);
    }
  });

  it("the Catalog example includes each check from gitlab.com, pinned to the commit of the pinned release", () => {
    const doc = parse(files["gitlab/example.gitlab-ci.yml"]!);
    expect(GITLAB_PIN.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(doc.include).toEqual(PRODUCT_SLUGS.map((s) => ({ component: `gitlab.com/mainfast-ci/mainfast/${s}@${GITLAB_PIN.commit}` })));
    for (const s of PRODUCT_SLUGS) expect(files["gitlab/example.gitlab-ci.yml"]).toContain(`@${GITLAB_PIN.commit} # ${GITLAB_PIN.version}\n`);
  });

  it("never names a component by $CI_SERVER_FQDN, which resolves on whatever GitLab runs the pipeline", () => {
    const named = /component:\s*\$\{?CI_SERVER_(?:FQDN|HOST)/;
    for (const [p, t] of Object.entries(files)) expect(t, p).not.toMatch(named);
    for (const p of ["gitlab/catalog/README.md", "docs/gitlab.md", "docs/platforms.md", "README.md"]) expect(readFileSync(join(ROOT, p), "utf8"), p).not.toMatch(named);
    for (const [p, t] of Object.entries(files)) for (const m of t.matchAll(/component: (\S+)/g)) expect(m[1], p).toMatch(/^gitlab\.com\/mainfast-ci\/mainfast\/[a-z]+@/);
  });

  it("Bitbucket: Rollcall alone in its own custom pipeline and deployment environment, never on pull requests", () => {
    const doc = parse(files["bitbucket/bitbucket-pipelines.yml"]!);
    const rollcall = doc.definitions.steps.find((s: { step: { name: string } }) => s.step.name === "Mainfast Rollcall").step;
    expect(rollcall.deployment).toBe("mainfast-rollcall");
    for (const s of doc.definitions.steps) if (s.step.name !== "Mainfast Rollcall") expect(s.step.deployment).toBeUndefined();
    expect(doc.pipelines.custom["mainfast-rollcall"].map((x: { step?: { name: string } }) => x.step?.name).filter(Boolean)).toEqual(["Mainfast Rollcall"]);
    expect(JSON.stringify(doc.pipelines["pull-requests"])).not.toContain("Rollcall");
    expect(JSON.stringify(doc.pipelines.branches)).not.toContain("Rollcall");
    expect(JSON.stringify(doc.pipelines.custom["mainfast-audit"])).not.toContain("Rollcall");
  });

  it("GitLab: Rollcall never runs on merge requests", () => {
    const job = parseAllDocuments(files["gitlab/templates/rollcall.yml"]!)[1]!.toJS()["mainfast-rollcall"];
    expect(JSON.stringify(job.rules)).not.toContain("merge_request_event");
    expect(files["gitlab/templates/rollcall.yml"]).toContain("MAINFAST_GITLAB_ROLLCALL_TOKEN, a protected and masked variable");
  });

  it("pins the node image by digest", () => {
    expect(NODE_IMAGE).toMatch(/^node:\d+-\w+@sha256:[0-9a-f]{64}$/);
  });
});
