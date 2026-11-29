// Agent-facing docs stay true to the CLI: every `npx mainfast …` command in prompts/, AGENTS.md,
// docs/mcp.md and the READMEs names a real command, real flags and a real audit check, and the MCP
// server lists the tools the docs name.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..");
const BIN = join(ROOT, "cli", "dist", "mainfast.cjs");
const COMMANDS = ["init", "doctor", "check", "audit", "ci", "mcp"];
const AUDITS = ["rollcall", "owners", "migrations", "evidence"];
const CLEAN_ENV = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" };

const DOCS = [
  ...readdirSync(join(ROOT, "prompts")).map((f) => join("prompts", f)),
  "AGENTS.md",
  "README.md",
  join("docs", "mcp.md"),
  join("cli", "README.md"),
];

function help(command: string): string {
  const r = spawnSync(process.execPath, [BIN, command, "--help"], { encoding: "utf8", env: CLEAN_ENV });
  expect(r.status, command).toBe(0);
  return r.stdout;
}

/** The long flags a command's --help lists. */
const flagsOf = (command: string) => new Set([...help(command).matchAll(/(?:^|\s)(--[a-z][a-z-]*)/g)].map((m) => m[1]));

/** Each `npx [-y] mainfast <args>` in a file, up to the end of the inline code or line. */
function invocations(text: string): string[][] {
  const out: string[][] = [];
  for (const m of text.matchAll(/npx (?:-y )?mainfast ([^`\n]*)/g)) {
    const args = (m[1] ?? "").replace(/\s+#.*$/, "").trim().split(/\s+/).filter(Boolean);
    out.push(args);
  }
  return out;
}

describe("agent docs use real CLI commands and flags", () => {
  const flags = Object.fromEntries(COMMANDS.map((c) => [c, flagsOf(c)]));

  it.each(DOCS)("%s", (doc) => {
    const text = readFileSync(join(ROOT, doc), "utf8");
    const calls = invocations(text);
    if (doc.startsWith("prompts") && doc !== join("prompts", "README.md")) expect(calls.length, doc).toBeGreaterThan(0);
    for (const args of calls) {
      const [command, ...rest] = args;
      if (!command || command.startsWith("<") || command === "…") continue;
      expect(COMMANDS, `${doc}: ${args.join(" ")}`).toContain(command);
      if (command === "audit") {
        // A placeholder like <rollcall|owners> lists choices; each must be a real check.
        const named = rest[0]?.startsWith("<") ? rest[0].slice(1, -1).split("|") : [rest[0]];
        for (const c of named) expect(AUDITS, `${doc}: ${args.join(" ")}`).toContain(c);
      }
      for (const a of rest) {
        if (!a.startsWith("--")) continue;
        const flag = a.split("=")[0]!;
        expect(flags[command]!.has(flag) || flag === "--help", `${doc}: ${flag} is not a ${command} flag`).toBe(true);
      }
    }
  });

  it("every flag a prompt names on its own is a real flag", () => {
    const all = new Set(Object.values(flags).flatMap((f) => [...f]));
    for (const f of readdirSync(join(ROOT, "prompts"))) {
      const text = readFileSync(join(ROOT, "prompts", f), "utf8");
      for (const m of text.matchAll(/`[^`]*?(--[a-z][a-z-]*)/g)) expect(all.has(m[1]!) || m[1] === "--json" || m[1] === "--help", `${f}: ${m[1]}`).toBe(true);
    }
  });

  it("every prompt is listed in prompts/README.md, and every listed prompt exists", () => {
    const index = readFileSync(join(ROOT, "prompts", "README.md"), "utf8");
    const listed = [...index.matchAll(/\]\(([a-z-]+\.md)\)/g)].map((m) => m[1]);
    const files = readdirSync(join(ROOT, "prompts")).filter((f) => f !== "README.md");
    expect(listed.sort()).toEqual(files.sort());
    for (const f of listed) expect(existsSync(join(ROOT, "prompts", f!))).toBe(true);
  });

  it("the agent docs never ask for a key or a plugin", () => {
    for (const doc of DOCS) {
      const text = readFileSync(join(ROOT, doc), "utf8");
      expect(text, doc).not.toMatch(/\/plugin (?:install|marketplace)|MAINFAST_LICENSE|license key|\bPro\b|\bLite\b/);
    }
  });
});

describe("the MCP server the docs describe", () => {
  it("starts with no key or token and lists the tools docs/mcp.md names", async () => {
    const child = spawn(process.execPath, [BIN, "mcp"], { cwd: ROOT, env: CLEAN_ENV, stdio: ["pipe", "pipe", "pipe"] });
    const lines: Record<string, unknown>[] = [];
    let buf = "";
    child.stdout.on("data", (d: Buffer) => {
      buf += d.toString();
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        lines.push(JSON.parse(buf.slice(0, i)));
        buf = buf.slice(i + 1);
      }
    });
    const send = (m: object) => child.stdin.write(`${JSON.stringify(m)}\n`);
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } } });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const deadline = Date.now() + 10_000;
    while (!lines.some((l) => l.id === 2) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    child.stdin.end();
    await new Promise((r) => child.on("exit", r));
    const list = lines.find((l) => l.id === 2) as { result: { tools: { name: string }[] } } | undefined;
    const names = list?.result.tools.map((t) => t.name);
    expect(names).toEqual(["init", "doctor", "check", "audit"]);
    const doc = readFileSync(join(ROOT, "docs", "mcp.md"), "utf8");
    for (const n of names!) expect(doc).toContain(`| \`${n}\` |`);
  });
});
