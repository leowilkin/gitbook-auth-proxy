import Database from "better-sqlite3";
import path from "node:path";

const DB_PATH = process.env.DB_PATH || path.join(process.cwd(), "data", "auth.db");

// ensure data dir exists
import { mkdirSync } from "node:fs";
mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");

db.exec(`
  CREATE TABLE IF NOT EXISTS whitelist (
    slack_id TEXT PRIMARY KEY,
    added_by TEXT NOT NULL,
    added_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS admins (
    slack_id TEXT PRIMARY KEY,
    added_by TEXT NOT NULL,
    added_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- groups power gitbook adaptive content. a group is a first-class entity so
  -- it can exist with zero members, be renamed, and carry a description.
  CREATE TABLE IF NOT EXISTS groups (
    name TEXT PRIMARY KEY,
    description TEXT NOT NULL DEFAULT '',
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- membership: each (slack_id, group) row becomes a boolean claim
  -- (group -> true) in the signed jwt, read by gitbook as visitor.claims.<group>.
  CREATE TABLE IF NOT EXISTS group_members (
    slack_id TEXT NOT NULL,
    group_name TEXT NOT NULL,
    added_by TEXT NOT NULL,
    added_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (slack_id, group_name)
  );

  -- group admins: scoped admins who can add/remove members of one group only.
  -- a person can admin several groups (one row each). being a group admin
  -- doesn't make you a member — it only grants management rights.
  CREATE TABLE IF NOT EXISTS group_admins (
    slack_id TEXT NOT NULL,
    group_name TEXT NOT NULL,
    added_by TEXT NOT NULL,
    added_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (slack_id, group_name)
  );

  -- live channel sync: while a channel is linked to a group, everyone in the
  -- channel is in the group. a group can have several linked channels and one
  -- channel can feed several groups.
  CREATE TABLE IF NOT EXISTS group_channels (
    group_name TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    added_by TEXT NOT NULL,
    added_at TEXT NOT NULL DEFAULT (datetime('now')),
    -- on the link's first successful sync, people already in the group by
    -- hand who are also in the channel are handed over to the channel, so
    -- they drop out when they leave it (see adoptPendingLinks).
    adopt_pending INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (group_name, channel_id)
  );
  CREATE INDEX IF NOT EXISTS group_channels_by_channel ON group_channels (channel_id);

  -- one row per linked channel: its name (for plain-text ui) and sync health.
  -- active = 0 means its members don't count toward any group right now: the
  -- channel is archived, or it hasn't synced for too long to trust the mirror
  -- (see suspendChannel). a successful sync turns it back on.
  CREATE TABLE IF NOT EXISTS synced_channels (
    channel_id TEXT PRIMARY KEY,
    name TEXT NOT NULL DEFAULT '',
    last_synced_at TEXT,
    last_error TEXT,
    active INTEGER NOT NULL DEFAULT 1
  );

  -- mirror of who's in each linked channel, kept current by slack's
  -- member_joined_channel / member_left_channel events plus a periodic resync.
  CREATE TABLE IF NOT EXISTS channel_members (
    channel_id TEXT NOT NULL,
    slack_id TEXT NOT NULL,
    PRIMARY KEY (channel_id, slack_id)
  );
  CREATE INDEX IF NOT EXISTS channel_members_by_user ON channel_members (slack_id);

  -- who's actually in each group: people added by hand (group_members) plus
  -- everyone in an active channel linked to it. access and claims read this,
  -- so leaving a linked channel takes the group away unless they were also
  -- added by hand, and being in two linked channels needs leaving both.
  DROP VIEW IF EXISTS effective_group_members;
  CREATE VIEW effective_group_members AS
    SELECT slack_id, group_name FROM group_members
    UNION
    SELECT cm.slack_id, gc.group_name
    FROM group_channels gc
    JOIN synced_channels sc ON sc.channel_id = gc.channel_id AND sc.active = 1
    JOIN channel_members cm ON cm.channel_id = gc.channel_id;
`);

// backfill the groups table from any pre-existing implicit groups so old data
// (created before groups were first-class) shows up in the UI.
db.exec(`
  INSERT OR IGNORE INTO groups (name, created_by)
  SELECT DISTINCT group_name, 'backfill' FROM group_members;
`);

// access is granted by groups now. group membership used to also write a
// whitelist row, which would keep someone's access after they leave their last
// group. drop those rows: anyone in a group still gets in through the group,
// and whitelist-only (legacy) entries are left alone. safe to run every boot.
db.exec(`
  DELETE FROM whitelist WHERE slack_id IN (SELECT slack_id FROM group_members);
`);

// legacy: the whitelist used to be the only way in. new access is granted by
// groups only; existing whitelist rows still work until an admin removes them.
export function isWhitelisted(slackId: string): boolean {
  const row = db.prepare("SELECT 1 FROM whitelist WHERE slack_id = ?").get(slackId);
  return !!row;
}

// can this person reach the docs site at all? membership in any group grants
// access (by hand or through a linked channel), as does a legacy whitelist entry.
export function hasSiteAccess(slackId: string): boolean {
  if (isWhitelisted(slackId)) return true;
  return !!db
    .prepare("SELECT 1 FROM effective_group_members WHERE slack_id = ? LIMIT 1")
    .get(slackId);
}

export function addToWhitelist(slackId: string, addedBy: string): boolean {
  try {
    db.prepare("INSERT INTO whitelist (slack_id, added_by) VALUES (?, ?)").run(slackId, addedBy);
    return true;
  } catch {
    return false; // already exists
  }
}

// revoking site access also strips all group memberships — a user who can't
// reach the site shouldn't keep adaptive-content claims hanging around.
// full revocation also strips group-admin rights, otherwise a revoked group
// admin could just add themselves back to their group.
// membership through a linked channel can't be revoked here (the next sync
// would put it back) — callers check channelLinksForUser and say so.
// returns true if the user had any access or group-admin rights.
export const removeFromWhitelist = db.transaction((slackId: string): boolean => {
  const groups = db.prepare("DELETE FROM group_members WHERE slack_id = ?").run(slackId);
  const gAdmins = db.prepare("DELETE FROM group_admins WHERE slack_id = ?").run(slackId);
  const result = db.prepare("DELETE FROM whitelist WHERE slack_id = ?").run(slackId);
  return result.changes + groups.changes + gAdmins.changes > 0;
}) as (slackId: string) => boolean;

export function isAdmin(slackId: string): boolean {
  const row = db.prepare("SELECT 1 FROM admins WHERE slack_id = ?").get(slackId);
  return !!row;
}

export function addAdmin(slackId: string, addedBy: string): boolean {
  try {
    db.prepare("INSERT INTO admins (slack_id, added_by) VALUES (?, ?)").run(slackId, addedBy);
    return true;
  } catch {
    return false;
  }
}

export function removeAdmin(slackId: string): boolean {
  const result = db.prepare("DELETE FROM admins WHERE slack_id = ?").run(slackId);
  return result.changes > 0;
}

export function listWhitelist(): string[] {
  const rows = db.prepare("SELECT slack_id FROM whitelist").all() as { slack_id: string }[];
  return rows.map((r) => r.slack_id);
}

export function listAdmins(): string[] {
  const rows = db.prepare("SELECT slack_id FROM admins").all() as { slack_id: string }[];
  return rows.map((r) => r.slack_id);
}

// group names become jwt claim keys, so keep them claim-safe.
export function normalizeGroupName(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9_]/g, "_");
}

// create an empty group. returns false if it already exists.
export function createGroup(name: string, description: string, createdBy: string): boolean {
  try {
    db.prepare(
      "INSERT INTO groups (name, description, created_by) VALUES (?, ?, ?)",
    ).run(name, description, createdBy);
    return true;
  } catch {
    return false; // already exists
  }
}

export function groupExists(name: string): boolean {
  return !!db.prepare("SELECT 1 FROM groups WHERE name = ?").get(name);
}

// rename a group, cascading to its members. the group name is the gitbook
// claim key, so callers should warn that visibility conditions must be updated.
// returns false if the new name is already taken.
export const renameGroup = db.transaction((oldName: string, newName: string): boolean => {
  if (groupExists(newName)) return false;
  db.prepare("UPDATE groups SET name = ? WHERE name = ?").run(newName, oldName);
  db.prepare("UPDATE group_members SET group_name = ? WHERE group_name = ?").run(newName, oldName);
  db.prepare("UPDATE group_admins SET group_name = ? WHERE group_name = ?").run(newName, oldName);
  db.prepare("UPDATE group_channels SET group_name = ? WHERE group_name = ?").run(newName, oldName);
  return true;
}) as (oldName: string, newName: string) => boolean;

export function setGroupDescription(name: string, description: string): void {
  db.prepare("UPDATE groups SET description = ? WHERE name = ?").run(description, name);
}

// delete a group and all its membership, group-admin and channel-link rows.
export const deleteGroup = db.transaction((name: string): boolean => {
  db.prepare("DELETE FROM group_members WHERE group_name = ?").run(name);
  db.prepare("DELETE FROM group_admins WHERE group_name = ?").run(name);
  db.prepare("DELETE FROM group_channels WHERE group_name = ?").run(name);
  pruneUnlinkedChannels();
  const result = db.prepare("DELETE FROM groups WHERE name = ?").run(name);
  return result.changes > 0;
}) as (name: string) => boolean;

export function getGroupNames(): string[] {
  const rows = db.prepare("SELECT name FROM groups ORDER BY name").all() as { name: string }[];
  return rows.map((r) => r.name);
}

// add a member to a group by hand. callers that aren't global admins must
// check groupExists first, since this creates the group if it's missing.
// membership alone grants site access (see hasSiteAccess), so removing someone
// from their last group takes their access away. a hand-added member stays
// even if they're also in a linked channel and leave it.
export function addToGroup(slackId: string, groupName: string, addedBy: string): boolean {
  createGroup(groupName, "", addedBy);
  try {
    db.prepare(
      "INSERT INTO group_members (slack_id, group_name, added_by) VALUES (?, ?, ?)",
    ).run(slackId, groupName, addedBy);
    return true;
  } catch {
    return false; // already a member
  }
}

// remove someone's hand-added membership. if they're also in a channel linked
// to the group they stay in it — callers check linkedChannelsFor and say so.
export function removeFromGroup(slackId: string, groupName: string): boolean {
  const result = db
    .prepare("DELETE FROM group_members WHERE slack_id = ? AND group_name = ?")
    .run(slackId, groupName);
  return result.changes > 0;
}

// is this person in the group at all (by hand or through a linked channel)?
export function isGroupMember(slackId: string, groupName: string): boolean {
  return !!db
    .prepare("SELECT 1 FROM effective_group_members WHERE slack_id = ? AND group_name = ?")
    .get(slackId, groupName);
}

// were they added to the group by hand (as opposed to only via a channel)?
export function isManualMember(slackId: string, groupName: string): boolean {
  return !!db
    .prepare("SELECT 1 FROM group_members WHERE slack_id = ? AND group_name = ?")
    .get(slackId, groupName);
}

// all groups a user belongs to — used to build their adaptive-content claims.
export function getGroupsForUser(slackId: string): string[] {
  const rows = db
    .prepare("SELECT group_name FROM effective_group_members WHERE slack_id = ?")
    .all(slackId) as { group_name: string }[];
  return rows.map((r) => r.group_name);
}

export function listGroupMembers(groupName: string): string[] {
  const rows = db
    .prepare("SELECT slack_id FROM effective_group_members WHERE group_name = ?")
    .all(groupName) as { slack_id: string }[];
  return rows.map((r) => r.slack_id);
}

// all groups (including empty ones) with description and member count.
export function listGroups(): { group_name: string; description: string; count: number }[] {
  return db
    .prepare(
      `SELECT g.name AS group_name, g.description AS description,
              COUNT(m.slack_id) AS count
       FROM groups g
       LEFT JOIN effective_group_members m ON m.group_name = g.name
       GROUP BY g.name
       ORDER BY g.name`,
    )
    .all() as { group_name: string; description: string; count: number }[];
}

// ---------------------------------------------------------------------------
// linked channels (live sync)
// ---------------------------------------------------------------------------

export interface ChannelLink {
  group_name: string;
  channel_id: string;
  channel_name: string;
  added_by: string;
  added_at: string;
  last_synced_at: string | null;
  last_error: string | null;
  active: number; // 0: its members don't count right now (see synced_channels)
}

const LINK_SELECT = `
  SELECT gc.group_name, gc.channel_id, gc.added_by, gc.added_at,
         COALESCE(sc.name, '') AS channel_name, sc.last_synced_at, sc.last_error,
         COALESCE(sc.active, 1) AS active
  FROM group_channels gc
  LEFT JOIN synced_channels sc ON sc.channel_id = gc.channel_id`;

export function listChannelLinks(): ChannelLink[] {
  return db
    .prepare(`${LINK_SELECT} ORDER BY gc.group_name, channel_name`)
    .all() as ChannelLink[];
}

export function listLinksForGroup(groupName: string): ChannelLink[] {
  return db
    .prepare(`${LINK_SELECT} WHERE gc.group_name = ? ORDER BY channel_name`)
    .all(groupName) as ChannelLink[];
}

// groups this channel feeds.
export function getLinkedGroups(channelId: string): string[] {
  const rows = db
    .prepare("SELECT group_name FROM group_channels WHERE channel_id = ? ORDER BY group_name")
    .all(channelId) as { group_name: string }[];
  return rows.map((r) => r.group_name);
}

export function isChannelLinked(channelId: string): boolean {
  return !!db.prepare("SELECT 1 FROM group_channels WHERE channel_id = ? LIMIT 1").get(channelId);
}

export function listLinkedChannelIds(): string[] {
  const rows = db.prepare("SELECT DISTINCT channel_id FROM group_channels").all() as {
    channel_id: string;
  }[];
  return rows.map((r) => r.channel_id);
}

// link a channel to a group. returns false if it's already linked. the
// channel's members join the group once the first sync fills the mirror.
export const linkChannel = db.transaction(
  (groupName: string, channelId: string, channelName: string, addedBy: string): boolean => {
    const res = db
      .prepare("INSERT OR IGNORE INTO group_channels (group_name, channel_id, added_by) VALUES (?, ?, ?)")
      .run(groupName, channelId, addedBy);
    db.prepare(
      `INSERT INTO synced_channels (channel_id, name) VALUES (?, ?)
       ON CONFLICT (channel_id) DO UPDATE SET name = excluded.name`,
    ).run(channelId, channelName);
    return res.changes > 0;
  },
) as (groupName: string, channelId: string, channelName: string, addedBy: string) => boolean;

// stop syncing a channel into a group. with keepMembers, everyone currently in
// the channel is added to the group by hand first so nobody loses access;
// otherwise people who were only in through this channel drop out.
// returns how many people were kept / dropped, or null if it wasn't linked.
export const unlinkChannel = db.transaction(
  (groupName: string, channelId: string, keepMembers: boolean, by: string): number | null => {
    const linked = db
      .prepare("SELECT 1 FROM group_channels WHERE group_name = ? AND channel_id = ?")
      .get(groupName, channelId);
    if (!linked) return null;

    const members = channelMemberIds(channelId);
    if (keepMembers) {
      const add = db.prepare(
        "INSERT OR IGNORE INTO group_members (slack_id, group_name, added_by) VALUES (?, ?, ?)",
      );
      for (const id of members) add.run(id, groupName, by);
    }
    db.prepare("DELETE FROM group_channels WHERE group_name = ? AND channel_id = ?").run(
      groupName,
      channelId,
    );
    pruneUnlinkedChannels();
    return keepMembers
      ? members.length
      : members.filter((id) => !isGroupMember(id, groupName)).length;
  },
) as (groupName: string, channelId: string, keepMembers: boolean, by: string) => number | null;

// mirror rows only matter while a channel is linked to something.
function pruneUnlinkedChannels() {
  db.prepare(
    "DELETE FROM channel_members WHERE channel_id NOT IN (SELECT channel_id FROM group_channels)",
  ).run();
  db.prepare(
    "DELETE FROM synced_channels WHERE channel_id NOT IN (SELECT channel_id FROM group_channels)",
  ).run();
}

function channelMemberIds(channelId: string): string[] {
  const rows = db
    .prepare("SELECT slack_id FROM channel_members WHERE channel_id = ?")
    .all(channelId) as { slack_id: string }[];
  return rows.map((r) => r.slack_id);
}

// replace a channel's mirror with a fresh member list from slack.
export const setChannelMembers = db.transaction(
  (channelId: string, members: string[]): { added: number; removed: number } => {
    const current = new Set(channelMemberIds(channelId));
    const next = new Set(members);
    const ins = db.prepare("INSERT INTO channel_members (channel_id, slack_id) VALUES (?, ?)");
    const del = db.prepare("DELETE FROM channel_members WHERE channel_id = ? AND slack_id = ?");
    let added = 0;
    let removed = 0;
    for (const id of next) {
      if (!current.has(id)) {
        ins.run(channelId, id);
        added++;
      }
    }
    for (const id of current) {
      if (!next.has(id)) {
        del.run(channelId, id);
        removed++;
      }
    }
    return { added, removed };
  },
) as (channelId: string, members: string[]) => { added: number; removed: number };

export function addChannelMember(channelId: string, slackId: string): boolean {
  return (
    db
      .prepare("INSERT OR IGNORE INTO channel_members (channel_id, slack_id) VALUES (?, ?)")
      .run(channelId, slackId).changes > 0
  );
}

export function removeChannelMember(channelId: string, slackId: string): boolean {
  return (
    db
      .prepare("DELETE FROM channel_members WHERE channel_id = ? AND slack_id = ?")
      .run(channelId, slackId).changes > 0
  );
}

// run once per link, after its first successful sync: anyone in the group by
// hand who's also in the channel is handed over to the channel, so leaving it
// takes them out. this is what turns an old one-off `group add <name> channel`
// into a live sync. returns how many were handed over, per group.
export const adoptPendingLinks = db.transaction(
  (channelId: string): Record<string, number> => {
    const pending = db
      .prepare("SELECT group_name FROM group_channels WHERE channel_id = ? AND adopt_pending = 1")
      .all(channelId) as { group_name: string }[];
    const out: Record<string, number> = {};
    for (const { group_name } of pending) {
      out[group_name] = db
        .prepare(
          `DELETE FROM group_members WHERE group_name = ?
           AND slack_id IN (SELECT slack_id FROM channel_members WHERE channel_id = ?)`,
        )
        .run(group_name, channelId).changes;
      db.prepare(
        "UPDATE group_channels SET adopt_pending = 0 WHERE group_name = ? AND channel_id = ?",
      ).run(group_name, channelId);
    }
    return out;
  },
) as (channelId: string) => Record<string, number>;

// people in the group by hand who aren't in this channel (they stay put).
export function countManualOutsideChannel(groupName: string, channelId: string): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS count FROM group_members WHERE group_name = ?
       AND slack_id NOT IN (SELECT slack_id FROM channel_members WHERE channel_id = ?)`,
    )
    .get(groupName, channelId) as { count: number };
  return row.count;
}

// record how a channel's last sync went. a successful sync may still carry a
// warning (e.g. the bot isn't in the channel, so live updates won't arrive),
// and turns the channel's membership back on if it was suspended.
export function recordChannelSync(
  channelId: string,
  result: { synced: boolean; error: string | null; name?: string },
): void {
  if (result.synced) {
    db.prepare(
      `UPDATE synced_channels SET last_synced_at = datetime('now'), last_error = ?,
       name = COALESCE(?, name), active = 1 WHERE channel_id = ?`,
    ).run(result.error, result.name ?? null, channelId);
  } else {
    db.prepare("UPDATE synced_channels SET last_error = ? WHERE channel_id = ?").run(
      result.error,
      channelId,
    );
  }
}

// stop counting a channel's members toward its groups: always when
// staleHours is null, otherwise only if it hasn't synced successfully in that
// long. returns true if the channel is (now) suspended.
export function suspendChannel(channelId: string, staleHours: number | null): boolean {
  if (staleHours === null) {
    db.prepare("UPDATE synced_channels SET active = 0 WHERE channel_id = ?").run(channelId);
  } else {
    db.prepare(
      `UPDATE synced_channels SET active = 0 WHERE channel_id = ?
       AND (last_synced_at IS NULL OR last_synced_at < datetime('now', ?))`,
    ).run(channelId, `-${staleHours} hours`);
  }
  const row = db.prepare("SELECT active FROM synced_channels WHERE channel_id = ?").get(channelId) as
    | { active: number }
    | undefined;
  return row?.active === 0;
}

// linked channels through which this person is in the group.
export function linkedChannelsFor(slackId: string, groupName: string): string[] {
  const rows = db
    .prepare(
      `SELECT gc.channel_id FROM group_channels gc
       JOIN channel_members cm ON cm.channel_id = gc.channel_id
       WHERE gc.group_name = ? AND cm.slack_id = ?`,
    )
    .all(groupName, slackId) as { channel_id: string }[];
  return rows.map((r) => r.channel_id);
}

// every (group, channel) pair that gives this person membership.
export function channelLinksForUser(slackId: string): { group_name: string; channel_id: string }[] {
  return db
    .prepare(
      `SELECT gc.group_name, gc.channel_id FROM group_channels gc
       JOIN channel_members cm ON cm.channel_id = gc.channel_id
       WHERE cm.slack_id = ? ORDER BY gc.group_name`,
    )
    .all(slackId) as { group_name: string; channel_id: string }[];
}

// ---------------------------------------------------------------------------
// group admins
// ---------------------------------------------------------------------------

export function addGroupAdmin(slackId: string, groupName: string, addedBy: string): boolean {
  try {
    db.prepare(
      "INSERT INTO group_admins (slack_id, group_name, added_by) VALUES (?, ?, ?)",
    ).run(slackId, groupName, addedBy);
    return true;
  } catch {
    return false; // already a group admin
  }
}

export function removeGroupAdmin(slackId: string, groupName: string): boolean {
  const result = db
    .prepare("DELETE FROM group_admins WHERE slack_id = ? AND group_name = ?")
    .run(slackId, groupName);
  return result.changes > 0;
}

export function isGroupAdmin(slackId: string, groupName: string): boolean {
  return !!db
    .prepare("SELECT 1 FROM group_admins WHERE slack_id = ? AND group_name = ?")
    .get(slackId, groupName);
}

export function listGroupAdmins(groupName: string): string[] {
  const rows = db
    .prepare("SELECT slack_id FROM group_admins WHERE group_name = ?")
    .all(groupName) as { slack_id: string }[];
  return rows.map((r) => r.slack_id);
}

// groups this person can manage as a group admin (not counting global admin).
export function getAdminGroupsForUser(slackId: string): string[] {
  const rows = db
    .prepare("SELECT group_name FROM group_admins WHERE slack_id = ? ORDER BY group_name")
    .all(slackId) as { group_name: string }[];
  return rows.map((r) => r.group_name);
}

// can this person add/remove members of this group? global admins can manage
// every group; group admins only their own.
export function canManageGroup(slackId: string, groupName: string): boolean {
  return isAdmin(slackId) || isGroupAdmin(slackId, groupName);
}

export function adminCount(): number {
  const row = db.prepare("SELECT COUNT(*) as count FROM admins").get() as { count: number };
  return row.count;
}

export default db;
