// live channel → group sync.
//
// a linked channel's members are mirrored into channel_members, and the
// effective_group_members view folds them into the group. the mirror is kept
// current two ways:
//  - slack's member_joined_channel / member_left_channel events (live)
//  - a full resync on link, on boot, every CHANNEL_SYNC_INTERVAL_MINUTES, and
//    whenever the bot is re-invited — the backstop for missed events
//
// a resync never treats a failed or suspicious slack response as "nobody's
// here": it records the error and leaves the mirror alone.

import {
  getChannelMembers,
  getConversationInfo,
  getBotUserId,
  SlackApiError,
} from "./slackUtil.js";
import {
  isChannelLinked,
  listLinkedChannelIds,
  listGroupMembers,
  setChannelMembers,
  addChannelMember,
  removeChannelMember,
  adoptPendingLinks,
  countManualOutsideChannel,
  recordChannelSync,
  linkChannel,
  channelLinksForUser,
} from "./db.js";

// ---------------------------------------------------------------------------
// per-channel ordering
// ---------------------------------------------------------------------------

// a resync fetches the member list (slow), then writes it. a join/leave event
// that lands mid-fetch must apply after that write, or the stale list would
// undo it until the next resync. so all work on one channel runs in order.
const queues = new Map<string, Promise<void>>();

function withChannelLock<T>(channelId: string, fn: () => Promise<T> | T): Promise<T> {
  const prev = queues.get(channelId) ?? Promise.resolve();
  const run = prev.then(() => fn());
  const settled = run.then(
    () => {},
    () => {},
  );
  queues.set(channelId, settled);
  settled.then(() => {
    if (queues.get(channelId) === settled) queues.delete(channelId);
  });
  return run;
}

// ---------------------------------------------------------------------------
// errors
// ---------------------------------------------------------------------------

const BOT_REMOVED =
  "i was removed from this channel, so joins and leaves aren't coming through. invite me back to keep it live.";
const BOT_NOT_IN_CHANNEL =
  "i'm not in this channel, so joins and leaves only show up on the periodic resync. invite me to keep it live.";

// turn a sync failure into something an admin can act on.
export function describeSyncError(err: unknown): string {
  if (err instanceof SlackApiError) {
    switch (err.code) {
      case "channel_not_found":
        return "i can't see this channel (if it's private, invite me to it)";
      case "not_in_channel":
        return "i'm not in this channel. invite me to it";
      case "missing_scope":
        return "the slack app is missing a scope it needs (channels:read / groups:read). add it and reinstall";
      case "invalid_auth":
      case "not_authed":
      case "token_revoked":
      case "account_inactive":
        return "the slack bot token isn't working";
      case "ratelimited":
        return "slack is rate limiting me. i'll try again on the next resync";
      default:
        return `slack said \`${err.code}\``;
    }
  }
  return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------------------
// full resync
// ---------------------------------------------------------------------------

export interface SyncResult {
  total: number; // people in the channel (not counting the bot)
  added: number; // mirror rows added
  removed: number; // mirror rows removed
  adopted: Record<string, number>; // per group, hand-added members handed to the channel
}

// fetch the channel's members from slack and bring the mirror in line.
// returns null if the channel isn't linked (any more). throws on failure,
// after recording it, without touching the mirror.
export function syncChannel(channelId: string): Promise<SyncResult | null> {
  return withChannelLock(channelId, async () => {
    if (!isChannelLinked(channelId)) return null;
    try {
      const info = await getConversationInfo(channelId);
      if (info.is_archived) {
        throw new Error("the channel is archived, so syncing is paused");
      }
      const botId = await getBotUserId();
      const raw = await getChannelMembers(channelId);
      // a linked channel always has someone in it (at least the person who
      // linked it). an empty list is far more likely a slack hiccup than a
      // real mass exit, so don't remove everyone on the strength of it.
      if (raw.length === 0) {
        throw new Error("slack returned no members, so nothing was changed");
      }
      if (!isChannelLinked(channelId)) return null; // unlinked mid-fetch

      const members = raw.filter((id) => id !== botId);
      const { added, removed } = setChannelMembers(channelId, members);
      const adopted = adoptPendingLinks(channelId);
      recordChannelSync(channelId, {
        synced: true,
        error: raw.includes(botId) ? null : BOT_NOT_IN_CHANNEL,
        name: info.name,
      });
      return { total: members.length, added, removed, adopted };
    } catch (err) {
      recordChannelSync(channelId, { synced: false, error: describeSyncError(err) });
      throw err;
    }
  });
}

let syncingAll = false;

// resync every linked channel, one at a time to stay well inside rate limits.
export async function syncAllChannels(): Promise<void> {
  if (syncingAll) return;
  syncingAll = true;
  try {
    for (const channelId of listLinkedChannelIds()) {
      try {
        const res = await syncChannel(channelId);
        if (res && (res.added || res.removed)) {
          console.log(`channel sync ${channelId}: +${res.added} -${res.removed}`);
        }
      } catch (err) {
        console.error(`channel sync ${channelId} failed:`, describeSyncError(err));
      }
    }
  } finally {
    syncingAll = false;
  }
}

// start the background resync: once shortly after boot, then on an interval.
export function startChannelSync(intervalMinutes: number): void {
  getBotUserId().catch((err) => console.error("auth.test failed:", describeSyncError(err)));
  if (intervalMinutes <= 0) return;
  setTimeout(() => void syncAllChannels(), 15_000);
  setInterval(() => void syncAllChannels(), intervalMinutes * 60_000);
}

// ---------------------------------------------------------------------------
// linking
// ---------------------------------------------------------------------------

export type LinkCheck =
  | { ok: true; name: string; isPrivate: boolean }
  | { ok: false; error: string };

// can this conversation be linked? the bot has to be in it: slack only sends
// member_joined_channel to apps that are members, and private channels are
// invisible otherwise.
export async function checkLinkable(channelId: string): Promise<LinkCheck> {
  let info;
  try {
    info = await getConversationInfo(channelId);
  } catch (err) {
    if (err instanceof SlackApiError && err.code === "channel_not_found") {
      return { ok: false, error: "i can't see that channel. invite the docs bot to it first, then try again." };
    }
    return { ok: false, error: `couldn't look up that channel: ${describeSyncError(err)}.` };
  }
  if (info.is_im) return { ok: false, error: "that's a dm. link a channel instead." };
  if (info.is_archived) return { ok: false, error: "that channel is archived." };
  if (info.is_member === false) {
    return {
      ok: false,
      error: "invite the docs bot to that channel first, so it hears when people join or leave.",
    };
  }
  return { ok: true, name: info.name || channelId, isPrivate: !!info.is_private };
}

export interface LinkReport {
  inChannel: number; // people in the channel
  newlyAdded: number; // people who weren't in the group before
  adopted: number; // hand-added members the channel now manages
  outside: number; // hand-added members who aren't in the channel
}

// link a channel to a group and run its first sync. `created` is false if it
// was already linked (then this is just a resync). `done` settles when the
// first sync does.
export function linkAndSync(
  groupName: string,
  channelId: string,
  channelName: string,
  by: string,
): { created: boolean; done: Promise<LinkReport> } {
  const before = new Set(listGroupMembers(groupName));
  const created = linkChannel(groupName, channelId, channelName, by);
  const done = syncChannel(channelId).then((res) => {
    if (!res) throw new Error("the link was removed before the first sync finished");
    return {
      inChannel: res.total,
      newlyAdded: listGroupMembers(groupName).filter((id) => !before.has(id)).length,
      adopted: res.adopted[groupName] ?? 0,
      outside: countManualOutsideChannel(groupName, channelId),
    };
  });
  return { created, done };
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function describeLinkReport(groupName: string, channelId: string, r: LinkReport): string {
  const lines = [
    `<#${channelId}> is synced to \`${groupName}\`: everyone in it (${plural(r.inChannel, "person", "people")}) is in the group, ` +
      `${r.newlyAdded} of them new. from now on, people who join or leave the channel join or leave the group too.`,
  ];
  if (r.adopted) {
    lines.push(
      `${plural(r.adopted, "person was", "people were")} already in \`${groupName}\` by hand. the channel manages them now, ` +
        `so they'll drop out if they leave it (\`/docs group add ${groupName} @user\` keeps someone in regardless).`,
    );
  }
  if (r.outside) {
    lines.push(
      `${plural(r.outside, "person", "people")} added to \`${groupName}\` by hand ${r.outside === 1 ? "isn't" : "aren't"} in this channel ` +
        `and will stay until you remove them.`,
    );
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// live events
// ---------------------------------------------------------------------------

async function botIdOrNull(): Promise<string | null> {
  try {
    return await getBotUserId();
  } catch {
    return null;
  }
}

export async function onMemberJoined(channelId: string, userId: string): Promise<void> {
  if (!channelId || !userId || !isChannelLinked(channelId)) return;
  if (userId === (await botIdOrNull())) {
    // re-invited: we missed whatever happened while we were out, so resync
    await syncChannel(channelId);
    return;
  }
  await withChannelLock(channelId, () => {
    if (isChannelLinked(channelId)) addChannelMember(channelId, userId);
  });
}

export async function onMemberLeft(channelId: string, userId: string): Promise<void> {
  if (!channelId || !userId || !isChannelLinked(channelId)) return;
  if (userId === (await botIdOrNull())) {
    onBotLeftChannel(channelId);
    return;
  }
  await withChannelLock(channelId, () => {
    removeChannelMember(channelId, userId);
  });
}

// the bot was removed (channel_left / group_left, or its own
// member_left_channel). public channels still resync on the timer; private
// ones will start failing until it's invited back.
export function onBotLeftChannel(channelId: string): void {
  if (!channelId || !isChannelLinked(channelId)) return;
  recordChannelSync(channelId, { synced: false, error: BOT_REMOVED });
}

// ---------------------------------------------------------------------------
// messages shared by the slash command and the home tab
// ---------------------------------------------------------------------------

export const channelList = (ids: string[]) => ids.map((id) => `<#${id}>`).join(", ");

// a revoke can't stick while a linked channel keeps granting membership, so
// say which ones are still letting this person in.
export function linkedAccessWarning(slackId: string): string | null {
  const links = channelLinksForUser(slackId);
  if (!links.length) return null;
  const pairs = links.map((l) => `<#${l.channel_id}> → \`${l.group_name}\``).join(", ");
  return (
    `heads up: <@${slackId}> still gets in through linked channels (${pairs}). ` +
    "remove them from those channels, or unlink them, to finish revoking."
  );
}
