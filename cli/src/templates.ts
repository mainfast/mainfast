// The workflow each check installs: its own example, so third-party actions stay pinned the same
// way and there is one source for each file. Two changes on the way: the "Copy to …" first line
// goes (init has already put the file there), and `mainfast/<check>` is pinned to the commit of
// the release in pins.json, so a later release reaches the repository only through a change in it.
// An example may say `@v0` or already carry a pin (with its "Pinned to" comment); either way the
// line is rewritten to the pin in pins.json. `@v0` stays the documented opt-in for following every
// v0 release.
import { SUITE, product, type ProductSlug } from "@mainfast/shared/brand";
import evidence from "../../evidence/examples/workflows/evidence.yml?raw";
import intact from "../../intact/examples/mainfast-intact.yml?raw";
import migrations from "../../migrations/examples/mainfast-migrations.yml?raw";
import owners from "../../owners/examples/owners.yml?raw";
import rollcall from "../../rollcall/examples/rollcall.yml?raw";
import pins from "./pins.json" with { type: "json" };

export const PINS: { version: string; actions: Record<ProductSlug, string>; gitlab: { version: string; commit: string } } = pins;

/**
 * `uses: mainfast/<slug>@v0`, or an already pinned `uses: mainfast/<slug>@<sha> # vX.Y.Z` with its
 * "Pinned to" comment line, -> the release commit in pins.json, with the tag as a comment and the
 * opt-in above it.
 */
export function pinWorkflow(slug: ProductSlug, text: string, pin: { version: string; sha: string } = { version: PINS.version, sha: PINS.actions[slug] }): string {
  const action = product(slug).actionRef.split("@")[0]!;
  if (!/^[0-9a-f]{40}$/.test(pin.sha)) throw new Error(`pins.json: ${slug} is not a full commit SHA`);
  const a = action.replace(/[/.]/g, "\\$&");
  const re = new RegExp(`^(?:[ \\t]*# Pinned to [^\\n]*\\n)?([ \\t]*)(- )?uses: ${a}@(?:v\\d+|[0-9a-f]{40} # v[\\d.]+)[ \\t]*$`, "gm");
  return text.replace(re, (_all, indent: string, dash = "") =>
    `${indent}# Pinned to the v${pin.version} release commit. To follow every v0 release instead, use ${action}@v0.\n` +
    `${indent}${dash}uses: ${action}@${pin.sha} # v${pin.version}`);
}

const prepare = (slug: ProductSlug, text: string) => pinWorkflow(slug, text.replace(/^# Copy to [^\n]*\n/, ""));

export const WORKFLOWS: Record<ProductSlug, string> = {
  intact: prepare("intact", intact),
  migrations: prepare("migrations", migrations),
  rollcall: prepare("rollcall", rollcall),
  owners: prepare("owners", owners),
  evidence: prepare("evidence", evidence),
};

export const workflowPath = (slug: ProductSlug) => `.github/workflows/${SUITE.githubOrg}-${slug}.yml`;

export const STARTER_CONFIG = `# yaml-language-server: $schema=${SUITE.schemaUrl}
# One optional section per check. Defaults apply to any check without one.
# Reference: ${SUITE.homepageUrl}/blob/main/docs/config.md
version: 1
`;
