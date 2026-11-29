// CODEOWNERS parsing and matching, in three dialects.
//
// github     gitignore-style patterns, last matching line wins, a line with no owners makes paths
//            unowned, no `!` negation, no `[ ]` ranges, `\#` escapes a leading hash.
// gitlab     the same patterns plus: `[Section]`, `^[Optional section]`, `[Section][2]` (approvals)
//            and default owners on the header; every section applies (the last match in EACH
//            section decides), `!pattern` excludes paths from its section (17.10+), `[ ]` ranges,
//            a pattern without a leading `/` matches at any depth even with a `/` inside it, a
//            trailing `/**` matches one level only. Owners: @user, @group, @group/subgroup,
//            @@developer / @@maintainer / @@owner, email.
// bitbucket  `.bitbucket/CODEOWNERS`: last match wins, no `!`, no `[ ]`, no `\` escapes. Owners:
//            @user, email, @workspace/group, @teams/<name> (from `.bitbucket/teams.yaml`), each
//            optionally with a reviewer strategy suffix `:all`, `:random(n)`, `:least_busy(n)`.

export type Dialect = 'github' | 'gitlab' | 'bitbucket';
export const DIALECTS: readonly Dialect[] = ['github', 'gitlab', 'bitbucket'];
export const HOST_NAME: Record<Dialect, string> = { github: 'GitHub', gitlab: 'GitLab', bitbucket: 'Bitbucket' };

/** Where each host looks, in order; the first file found is the one used. */
export const LOCATIONS: Record<Dialect, string[]> = {
  github: ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS'],
  gitlab: ['CODEOWNERS', 'docs/CODEOWNERS', '.gitlab/CODEOWNERS'],
  bitbucket: ['.bitbucket/CODEOWNERS'],
};
/** GitHub's locations (kept for the Action and the App). */
export const CODEOWNERS_LOCATIONS = LOCATIONS.github;
/** GitHub ignores a CODEOWNERS file larger than this. */
export const MAX_CODEOWNERS_BYTES = 3 * 1024 * 1024;

export type Owner =
  | { kind: 'user'; raw: string; login: string }
  | { kind: 'team'; raw: string; org: string; slug: string }
  | { kind: 'email'; raw: string; email: string }
  /** GitLab: a group or subgroup path. */
  | { kind: 'group'; raw: string; path: string }
  /** GitLab: `@@developer`, `@@maintainer`, `@@owner`. */
  | { kind: 'role'; raw: string; role: string };

export interface Section {
  name: string;
  optional: boolean;
  approvals?: number;
  defaults: Owner[];
  line: number;
}

export interface Rule {
  line: number;
  /** The line as written, trimmed (to tell a PR's new lines from the base's). */
  source: string;
  pattern: string;
  owners: Owner[];
  regex: RegExp;
  /** GitLab: the section the line is in (undefined before the first header). */
  section?: Section;
  /** GitLab: `!pattern`, which takes paths out of its section. */
  exclude?: boolean;
}

export interface SyntaxProblem {
  line: number;
  message: string;
  source: string;
}

export interface Codeowners {
  path: string;
  dialect: Dialect;
  rules: Rule[];
  problems: SyntaxProblem[];
  sections: Section[];
}

const escapeRe = (s: string) => s.replace(/[.+^${}()|[\]\\]/g, '\\$&');

export function patternToRegExp(pattern: string, dialect: Dialect = 'github'): RegExp {
  let p = pattern;
  const trailingSlash = p.endsWith('/');
  if (trailingSlash) p = p.slice(0, -1);
  // GitLab anchors only on a leading slash; gitignore (GitHub, Bitbucket) on any slash.
  const anchored = dialect === 'gitlab' ? p.startsWith('/') : p.startsWith('/') || p.includes('/');
  if (p.startsWith('/')) p = p.slice(1);
  // GitLab: a trailing `/**` matches one level only (`/docs/**` does not match docs/api/index.md).
  const oneLevel = dialect === 'gitlab' && /(^|\/)\*\*$/.test(p);
  if (oneLevel) p = p.slice(0, -2) + '*';
  // "docs/*" matches files directly in docs/, not deeper (GitHub docs example)
  const directOnly = /(^|\/)\*$/.test(p) && !p.endsWith('**');
  let re = '';
  for (let i = 0; i < p.length; i++) {
    const c = p[i]!;
    if (c === '*' && p[i + 1] === '*') {
      if (p[i + 2] === '/') {
        re += '(?:.*/)?';
        i += 2;
      } else {
        re += '.*';
        i += 1;
      }
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else if (c === '[' && dialect === 'gitlab' && p.indexOf(']', i + 2) > i) {
      const end = p.indexOf(']', i + 2);
      const body = p.slice(i + 1, end);
      re += `[${body.startsWith('!') ? '^' + body.slice(1).replace(/[\\\]]/g, '\\$&') : body.replace(/[\\\]]/g, '\\$&')}]`;
      i = end;
    } else if (c === '\\' && p[i + 1] && dialect !== 'bitbucket') re += escapeRe(p[++i]!);
    else re += escapeRe(c);
  }
  const prefix = anchored ? '^' : '^(?:.*/)?';
  const suffix = directOnly ? '' : trailingSlash ? '/.*' : '(?:/.*)?';
  return new RegExp(`${prefix}${re}${suffix}$`);
}

const GITLAB_ROLES = new Set(['developer', 'developers', 'maintainer', 'maintainers', 'owner', 'owners']);
const BB_STRATEGY = /:(all|random(\(\d+\))?|least_busy(\(\d+\))?)$/;

export function parseOwner(raw: string, dialect: Dialect = 'github'): Owner | undefined {
  if (dialect === 'gitlab') {
    const role = raw.match(/^@@([A-Za-z]+)$/);
    if (role) return GITLAB_ROLES.has(role[1]!.toLowerCase()) ? { kind: 'role', raw, role: role[1]!.toLowerCase().replace(/s$/, '') } : undefined;
    const group = raw.match(/^@([A-Za-z0-9_.][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_.][A-Za-z0-9_.-]*)+)$/);
    if (group) return { kind: 'group', raw, path: group[1]! };
    // A bare @name is a user or a top-level group; GitLab tries both.
    const user = raw.match(/^@([A-Za-z0-9_.][A-Za-z0-9_.-]*)$/);
    if (user) return { kind: 'user', raw, login: user[1]! };
  } else if (dialect === 'bitbucket') {
    const bare = raw.replace(BB_STRATEGY, '');
    const team = bare.match(/^@([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/);
    if (team) return { kind: 'team', raw, org: team[1]!, slug: team[2]!.toLowerCase() };
    const user = bare.match(/^@([A-Za-z0-9_.-]+)$/);
    if (user && bare === raw) return { kind: 'user', raw, login: user[1]! };
    if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(bare) && bare === raw) return { kind: 'email', raw, email: raw };
    return undefined;
  } else {
    const team = raw.match(/^@([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)$/);
    if (team) return { kind: 'team', raw, org: team[1]!, slug: team[2]!.toLowerCase() };
    const user = raw.match(/^@([A-Za-z0-9][A-Za-z0-9-]*(?:\[bot\])?)$/);
    if (user) return { kind: 'user', raw, login: user[1]! };
  }
  if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(raw)) return { kind: 'email', raw, email: raw };
  return undefined;
}

const OWNER_FORMS: Record<Dialect, string> = {
  github: '@user, @org/team or an email',
  gitlab: '@user, @group, @group/subgroup, @@developer, @@maintainer, @@owner or an email',
  bitbucket: '@user, @workspace/group, @teams/name (each optionally with :all, :random(n) or :least_busy(n)) or an email',
};

/** Splits on unescaped whitespace; `comment` gets what follows an unescaped `#`. */
function tokens(line: string, escapes: boolean): { toks: string[]; comment?: string } {
  const out: string[] = [];
  let cur = '';
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (escapes && c === '\\' && i + 1 < line.length) {
      cur += c + line[++i];
      continue;
    }
    if (c === '#' && (cur === '' || /\s/.test(line[i - 1] ?? ' '))) {
      if (cur) out.push(cur);
      return { toks: out, comment: line.slice(i + 1) };
    }
    if (/\s/.test(c)) {
      if (cur) out.push(cur);
      cur = '';
    } else cur += c;
  }
  if (cur) out.push(cur);
  return { toks: out };
}

const SECTION = /^(\^)?\[([^\]]+)\](?:\[(\d+)\])?(.*)$/;

export function parseCodeowners(text: string, path?: string, dialect: Dialect = 'github'): Codeowners {
  const file = path ?? LOCATIONS[dialect][0]!;
  const rules: Rule[] = [];
  const problems: SyntaxProblem[] = [];
  const sections: Section[] = [];
  const byName = new Map<string, Section>();
  let section: Section | undefined;
  const host = HOST_NAME[dialect];
  text.split(/\r?\n/).forEach((source, i) => {
    const line = i + 1;
    const trimmed = source.trim();
    if (!trimmed || trimmed.startsWith('#')) return;
    const head = dialect === 'gitlab' ? SECTION.exec(trimmed) : undefined;
    if (head) {
      const name = head[2]!.trim();
      const key = name.toLowerCase();
      const defaults: Owner[] = [];
      for (const raw of tokens(head[4] ?? '', true).toks) {
        const o = parseOwner(raw, dialect);
        if (o) defaults.push(o);
        else problems.push({ line, source, message: `\`${raw}\` is not a valid owner (${OWNER_FORMS[dialect]})` });
      }
      // Duplicate names are one section; it is required if any header says so.
      const existing = byName.get(key);
      if (existing) {
        existing.optional &&= !head[1];
        if (head[3]) existing.approvals = Number(head[3]);
        if (defaults.length) existing.defaults = defaults;
        section = existing;
      } else {
        section = { name, optional: Boolean(head[1]), approvals: head[3] ? Number(head[3]) : undefined, defaults, line };
        byName.set(key, section);
        sections.push(section);
      }
      return;
    }
    const { toks, comment } = tokens(source, dialect !== 'bitbucket');
    if (!toks.length) return;
    let [pattern, ...ownerToks] = toks as [string, ...string[]];
    if (dialect !== 'gitlab' && (/^\[[^\]]+\]/.test(pattern) || /^\^\[/.test(pattern))) {
      problems.push({ line, source, message: `GitLab-style [Section] headers are not supported by ${host}; the line is ignored` });
      return;
    }
    let exclude = false;
    if (pattern.startsWith('!')) {
      if (dialect !== 'gitlab') {
        problems.push({ line, source, message: `negation (!) is not supported in CODEOWNERS; ${host} skips this line` });
        return;
      }
      exclude = true;
      pattern = pattern.slice(1);
    }
    if (dialect !== 'gitlab' && /(^|[^\\])\[/.test(pattern)) {
      problems.push({ line, source, message: `character ranges ([ ]) are not supported in CODEOWNERS; ${host} skips this line` });
      return;
    }
    if (dialect === 'gitlab' && comment !== undefined) {
      const inComment = tokens(comment, true).toks.filter((t) => parseOwner(t, dialect));
      if (inComment.length) {
        problems.push({ line, source, message: `GitLab has no inline comments: ${inComment.map((t) => `\`${t}\``).join(', ')} after \`#\` still count as owners` });
        ownerToks = [...ownerToks, ...inComment];
      }
    }
    const owners: Owner[] = [];
    for (const raw of ownerToks) {
      const o = parseOwner(raw, dialect);
      if (o) owners.push(o);
      else problems.push({ line, source, message: `\`${raw}\` is not a valid owner (${OWNER_FORMS[dialect]})` });
    }
    if (dialect === 'gitlab' && !exclude && !owners.length && !ownerToks.length) {
      if (section?.defaults.length) owners.push(...section.defaults);
      else {
        problems.push({ line, source, message: `\`${pattern}\` has no owners${section ? ` and section [${section.name}] has no default owners` : ''}; GitLab needs at least one owner per entry` });
        return;
      }
    }
    rules.push({ line, source: source.trim(), pattern, owners: exclude ? [] : owners, regex: patternToRegExp(pattern, dialect), section: dialect === 'gitlab' ? section : undefined, exclude: exclude || undefined });
  });
  return { path: file, dialect, rules, problems, sections };
}

/** The lines that decide `file`: the last match (GitHub, Bitbucket), or the last match in each section that does not exclude it (GitLab). */
export function rulesFor(co: Codeowners, file: string): Rule[] {
  if (co.dialect !== 'gitlab') {
    for (let i = co.rules.length - 1; i >= 0; i--) if (co.rules[i]!.regex.test(file)) return [co.rules[i]!];
    return [];
  }
  const bySection = new Map<Section | undefined, Rule[]>();
  for (const r of co.rules) if (r.regex.test(file)) bySection.set(r.section, [...(bySection.get(r.section) ?? []), r]);
  const out: Rule[] = [];
  for (const matches of bySection.values()) {
    // Once excluded, a later line in the same section cannot bring the path back.
    if (matches.some((r) => r.exclude)) continue;
    out.push(matches[matches.length - 1]!);
  }
  return out;
}

/** One rule standing for every line that decides `file` (their owners together). */
export function ruleFor(co: Codeowners, file: string): Rule | undefined {
  const rs = rulesFor(co, file);
  if (rs.length <= 1) return rs[0];
  return { ...rs[0]!, owners: rs.flatMap((r) => r.owners) };
}

export function ownersOf(co: Codeowners, file: string): Owner[] {
  return rulesFor(co, file).flatMap((r) => r.owners);
}

/** For hygiene: every line that matches `file`, and the ones that decide it (exclusions included). */
export function matchesFor(co: Codeowners, file: string): { matched: Rule[]; deciding: Rule[] } {
  const matched = co.rules.filter((r) => r.regex.test(file));
  if (co.dialect !== 'gitlab') return { matched, deciding: matched.length ? [matched[matched.length - 1]!] : [] };
  const bySection = new Map<Section | undefined, Rule[]>();
  for (const r of matched) bySection.set(r.section, [...(bySection.get(r.section) ?? []), r]);
  const deciding: Rule[] = [];
  for (const rs of bySection.values()) {
    const ex = rs.find((r) => r.exclude);
    deciding.push(ex ?? rs[rs.length - 1]!);
  }
  return { matched, deciding };
}

/** Bitbucket `@teams/<name>` owners need a matching key in `.bitbucket/teams.yaml`. */
export function teamsYamlNames(text: string | undefined): Set<string> | undefined {
  if (text === undefined) return undefined;
  const names = new Set<string>();
  for (const l of text.split(/\r?\n/)) {
    const m = /^([A-Za-z0-9_.-]+)\s*:/.exec(l);
    if (m) names.add(m[1]!.toLowerCase());
  }
  return names;
}
