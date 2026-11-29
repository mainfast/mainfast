// Every secret the CLI reads or the GitLab/Bitbucket files ask for is in TOKEN_NAMES, and redact()
// replaces each one's value: a name added in one place and not the other would print a token.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { TOKEN_NAMES } from "@mainfast/shared/hosts";
import { redact } from "../cli/src/common.ts";

const ROOT = join(import.meta.dirname, "..");
const SCAN = ["cli/src", "packages/shared/src", "intact/src", "migrations/src", "rollcall/src", "owners/src", "evidence/src", "gitlab", "bitbucket", "docs", "README.md", "AGENTS.md", "cli/README.md"];
const NOT_SECRETS = new Set(["TOKEN_NAMES"]);

function files(p: string): string[] {
  const abs = join(ROOT, p);
  if (!statSync(abs).isDirectory()) return [abs];
  return readdirSync(abs).flatMap((f) => files(join(p, f)));
}

describe("TOKEN_NAMES", () => {
  const used = new Set<string>();
  for (const f of SCAN.flatMap(files)) for (const m of readFileSync(f, "utf8").matchAll(/\b[A-Z][A-Z0-9_]*TOKEN[A-Z0-9_]*\b/g)) if (!NOT_SECRETS.has(m[0])) used.add(m[0]);

  it("lists every *TOKEN* variable the code, templates and docs use", () => {
    expect(used.size).toBeGreaterThan(5);
    expect([...used].filter((n) => !TOKEN_NAMES.includes(n)).sort()).toEqual([]);
  });

  it.each([...TOKEN_NAMES])("redact() hides %s", (name) => {
    const value = `secret-value-for-${name.toLowerCase()}`;
    expect(redact(`error: Bearer ${value} refused`, { [name]: value })).toBe("error: Bearer [token] refused");
  });
});
