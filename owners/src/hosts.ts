// Owner checks on GitLab and Bitbucket, through the host adapters. Each answers the same question
// as the GitHub checker: can this owner approve here? An answer the token cannot give is "not
// verified" (counts as valid, noted once), never a guess.
import type { BitbucketHost, GitLabHost } from '@mainfast/shared/hosts';
import type { OwnerVerifier } from './audit.js';
import type { Owner } from './codeowners.js';
import type { OwnerStatus } from './types.js';

const DEVELOPER = 30;

function status(o: Owner): OwnerStatus {
  return { owner: o.raw, kind: o.kind, valid: true, verified: true, problems: [] };
}
function bad(st: OwnerStatus, code: string, p: string): OwnerStatus {
  st.valid = false;
  st.code = code;
  st.problems.push(p);
  return st;
}
function unverified(st: OwnerStatus, why?: string): OwnerStatus {
  st.verified = false;
  if (why) st.problems.push(why);
  return st;
}

/** GitLab: users must be Developer or above through the project; groups must be the project's own (or ancestors) or invited. */
export function gitlabVerifier(host: GitLabHost): OwnerVerifier {
  let groups: Promise<string[] | undefined> | undefined;
  const projectGroups = () => (groups ??= host.projectGroups());
  const groupOwner = async (st: OwnerStatus, path: string): Promise<OwnerStatus> => {
    const exists = await host.groupExists(path);
    if (exists === undefined) return unverified(st);
    if (!exists) return bad(st, 'team-not-found', 'no such group or subgroup (or the token cannot see it)');
    const mine = await projectGroups();
    if (mine === undefined) return unverified(st);
    if (!mine.includes(path.toLowerCase())) return bad(st, 'team-no-write', `group is not this project's group, an ancestor of it or invited to it, so GitLab cannot use its members as approvers`);
    return st;
  };
  return {
    async check(o: Owner): Promise<OwnerStatus> {
      const st = status(o);
      switch (o.kind) {
        case 'email':
          st.code = 'email-owner';
          return unverified(st, 'email owners count only when GitLab can match a user by that address; not checked');
        case 'role':
          return st;
        case 'group':
          return groupOwner(st, o.path);
        case 'team':
          return groupOwner(st, `${o.org}/${o.slug}`);
        case 'user': {
          const id = await host.userId(o.login);
          if (id === undefined) return unverified(st);
          if (id === null) {
            // A bare @name can be a top-level group.
            const asGroup = await host.groupExists(o.login);
            if (asGroup) return groupOwner(st, o.login);
            return bad(st, 'unknown-user', 'no such user or group (deleted, renamed or blocked)');
          }
          const level = await host.memberLevel(id);
          if (level === undefined) return unverified(st);
          if (level < DEVELOPER)
            return bad(st, 'owner-no-write', level === 0 ? 'not a member of this project (directly, through its groups or an invited group); GitLab only counts members' : 'has a role below Developer in this project; GitLab only counts Developer, Maintainer and Owner as code owner approvers');
          return st;
        }
      }
    },
  };
}

/**
 * Bitbucket: groups must be in this repository's workspace, `@teams/` names in teams.yaml (checked by
 * the audit). User owners are not checked: Bitbucket's API no longer resolves usernames (the
 * workspace member list has nickname, display name and account id, no username), so an `@user`
 * that matches no nickname is "not verified", never "left". Seen on bitbucket.org, 29 Nov 2026.
 */
export function bitbucketVerifier(host: BitbucketHost): OwnerVerifier {
  const workspace = host.ctx.repo.split('/')[0]!.toLowerCase();
  let members: Promise<Set<string> | undefined> | undefined;
  let unresolved = 0;
  const load = () =>
    (members ??= host.rest
      .pagesByNext<{ user?: { nickname?: string } }>(`/workspaces/${encodeURIComponent(workspace)}/members?pagelen=100`)
      .then((rows) => new Set(rows.map((r) => (r.user?.nickname ?? '').toLowerCase()).filter(Boolean)))
      .catch(() => undefined));
  return {
    async check(o: Owner): Promise<OwnerStatus> {
      const st = status(o);
      if (o.kind === 'email') {
        st.code = 'email-owner';
        return unverified(st, 'email owners are matched to Atlassian accounts by Bitbucket; not checked');
      }
      if (o.kind === 'team') {
        if (o.org.toLowerCase() === 'teams') return st; // checked against teams.yaml
        if (o.org.toLowerCase() !== workspace) return bad(st, 'team-wrong-org', `group belongs to workspace ${o.org}, but this repository is in ${workspace}`);
        return unverified(st);
      }
      if (o.kind !== 'user') return unverified(st);
      const set = await load();
      if (set?.has(o.login.toLowerCase())) return st;
      unresolved++;
      return unverified(st);
    },
    note: () => (unresolved ? `${unresolved === 1 ? '1 user owner was' : `${unresolved} user owners were`} not checked: Bitbucket's API does not look accounts up by username.` : undefined),
  };
}
