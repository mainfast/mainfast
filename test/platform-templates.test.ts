// The GitLab components (gitlab/templates/*.yml) and the Bitbucket example
// (bitbucket/bitbucket-pipelines.yml) are what users include or copy: they must equal what the CLI
// generates, run this release's CLI, and parse. UPDATE_TEMPLATES=1 rewrites them.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseAllDocuments, parse } from "yaml";
import { PRODUCT_SLUGS } from "@mainfast/shared/brand";
import { bitbucketPipelines, CLI_VERSION, gitlabInclude, gitlabTemplate, NODE_IMAGE } from "../cli/src/platform-templates.ts";

const ROOT = join(import.meta.dirname, "..");
const files: Record<string, string> = {
  ...Object.fromEntries(PRODUCT_SLUGS.map((s) => [`gitlab/templates/${s}.yml`, gitlabTemplate(s)])),
  "gitlab/example.gitlab-ci.yml": gitlabInclude(PRODUCT_SLUGS),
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

  it("pins the node image by digest", () => {
    expect(NODE_IMAGE).toMatch(/^node:\d+-\w+@sha256:[0-9a-f]{64}$/);
  });
});
