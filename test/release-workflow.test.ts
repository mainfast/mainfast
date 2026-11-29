// The Release workflow's publish job: it publishes the packed tarball by a path npm cannot read as
// GitHub shorthand (a bare "pack/x.tgz" makes npm run `git ls-remote ssh://git@github.com/pack/...`),
// and it is the only job with id-token, in the npm environment, behind a tag-only trigger.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const wf = parse(readFileSync(join(import.meta.dirname, "..", ".github/workflows/release.yml"), "utf8"));

describe("release.yml", () => {
  it("publishes the tarball by an explicit local path", () => {
    const runs: string[] = Object.values<any>(wf.jobs).flatMap((j) => j.steps.map((s: any) => s.run ?? ""));
    const publish = runs.filter((r) => /\bnpm publish\b/.test(r));
    expect(publish).toHaveLength(1);
    const target = /npm publish\s+"?([^"\s]+)/.exec(publish[0]!)![1]!;
    expect(target).toMatch(/^(\.\/|\/|\$RUNNER_TEMP|\$\{\{)/);
    expect(target).toMatch(/\.tgz$/);
  });

  it("starts only from a pushed release tag, never by hand", () => {
    expect(Object.keys(wf.on)).toEqual(["push"]);
    expect(wf.on.push.tags).toEqual(["v[0-9]+.[0-9]+.[0-9]+"]);
  });

  it("gives id-token only to the publish job, which runs in the npm environment and installs nothing", () => {
    const withToken = Object.entries<any>(wf.jobs).filter(([, j]) => j.permissions?.["id-token"] === "write").map(([n]) => n);
    expect(withToken).toEqual(["publish"]);
    expect(wf.jobs.publish.environment).toBe("npm");
    const runs = wf.jobs.publish.steps.map((s: any) => s.run ?? "").join("\n");
    expect(runs).not.toMatch(/npm (ci|install)\b(?! -g npm@\d+\.\d+\.\d+ --ignore-scripts)/);
    expect(wf.jobs.publish.steps.some((s: any) => String(s.uses ?? "").startsWith("actions/checkout"))).toBe(false);
  });
});
