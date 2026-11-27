// What npm publishes: the tarball carries the full FSL text, though cli/LICENSE in git is a pointer.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const CLI_DIR = join(import.meta.dirname, "..");
const out = mkdtempSync(join(tmpdir(), "mainfast-pack-"));
afterAll(() => rmSync(out, { recursive: true, force: true }));

describe("npm pack", () => {
  const pointer = readFileSync(join(CLI_DIR, "LICENSE"), "utf8");
  const stdout = execFileSync("npm", ["pack", "--json", "--pack-destination", out], { cwd: CLI_DIR, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const [packed] = JSON.parse(stdout.slice(stdout.indexOf("\n[") + 1));
  const tgz = join(out, packed.filename);
  const read = (f: string) => execFileSync("tar", ["-xzOf", tgz, `package/${f}`], { encoding: "utf8" });

  it("ships the bundle, README, LICENSE and package.json only", () => {
    expect(packed.files.map((f: { path: string }) => f.path).sort()).toEqual(["LICENSE", "README.md", "dist/mainfast.cjs", "package.json"]);
  });

  it("ships the full FSL-1.1-ALv2 text, the same as the root LICENSE", () => {
    const shipped = read("LICENSE");
    expect(shipped).toBe(readFileSync(join(CLI_DIR, "..", "LICENSE"), "utf8"));
    expect(shipped.split("\n")[0]).toBe("# Functional Source License, Version 1.1, ALv2 Future License");
    expect(shipped).toContain("Apache License, Version 2.0");
  });

  it("declares FSL-1.1-ALv2 and leaves the one-line pointer in the working tree", () => {
    expect(JSON.parse(read("package.json")).license).toBe("FSL-1.1-ALv2");
    expect(pointer.trim().split("\n")).toHaveLength(1);
    expect(readFileSync(join(CLI_DIR, "LICENSE"), "utf8")).toBe(pointer);
  });
});
