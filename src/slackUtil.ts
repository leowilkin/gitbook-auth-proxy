import { createHmac, timingSafeEqual } from "node:crypto";
import { env } from "./env.js";

// verify slack request signature (shared by slash commands, events, interactivity)
export function verifySlackSignature(
  signature: string,
  timestamp: string,
  body: string,
): boolean {
  // reject requests older than 5 minutes
  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - parseInt(timestamp)) > 300) return false;

  const baseString = `v0:${timestamp}:${body}`;
  const hmac = createHmac("sha256", env.SLACK_SIGNING_SECRET).update(baseString).digest("hex");
  const expected = `v0=${hmac}`;

  try {
    return timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
  } catch {
    return false;
  }
}

// a web api call that came back with ok: false. `code` is slack's error
// string (e.g. channel_not_found), so callers can explain it.
export class SlackApiError extends Error {
  constructor(public code: string) {
    super(code);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// fetch with slack's rate limiting handled: a 429 carries Retry-After (seconds).
// big channels page through conversations.members, which can trip it.
async function slackFetch(url: string, init: RequestInit, attempt = 0): Promise<any> {
  const res = await fetch(url, init);
  if (res.status === 429 && attempt < 3) {
    const wait = Math.min(parseInt(res.headers.get("retry-after") || "1", 10) || 1, 60);
    await sleep(wait * 1000);
    return slackFetch(url, init, attempt + 1);
  }
  return res.json();
}

// thin wrapper around the slack web api using the bot token
export async function slackApi<T = any>(method: string, body: unknown): Promise<T> {
  return (await slackFetch(`https://slack.com/api/${method}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      Authorization: `Bearer ${env.SLACK_BOT_TOKEN}`,
    },
    body: JSON.stringify(body),
  })) as T;
}

// read methods take query params rather than a json body.
async function slackGet<T = any>(method: string, params: Record<string, string>): Promise<T> {
  const qs = new URLSearchParams(params);
  return (await slackFetch(`https://slack.com/api/${method}?${qs}`, {
    headers: { Authorization: `Bearer ${env.SLACK_BOT_TOKEN}` },
  })) as T;
}

// fetch all members of a slack channel (handles pagination)
export async function getChannelMembers(channelId: string): Promise<string[]> {
  const members: string[] = [];
  let cursor: string | undefined;

  do {
    const params: Record<string, string> = { channel: channelId, limit: "200" };
    if (cursor) params.cursor = cursor;

    const data = await slackGet<{
      ok: boolean;
      members?: string[];
      response_metadata?: { next_cursor?: string };
      error?: string;
    }>("conversations.members", params);

    if (!data.ok) throw new SlackApiError(data.error || "failed to fetch channel members");

    members.push(...(data.members || []));
    cursor = data.response_metadata?.next_cursor || undefined;
  } while (cursor);

  return members;
}

export interface ConversationInfo {
  id: string;
  name?: string;
  is_im?: boolean;
  is_private?: boolean;
  is_archived?: boolean;
  is_member?: boolean;
}

export async function getConversationInfo(channelId: string): Promise<ConversationInfo> {
  const data = await slackGet<{ ok: boolean; channel?: ConversationInfo; error?: string }>(
    "conversations.info",
    { channel: channelId },
  );
  if (!data.ok || !data.channel) throw new SlackApiError(data.error || "channel_not_found");
  return data.channel;
}

// the bot's own user id, so channel sync can leave it out of groups and notice
// when it's added to or removed from a channel. cached; retried after a failure.
let botUserId: Promise<string> | null = null;
export function getBotUserId(): Promise<string> {
  if (!botUserId) {
    botUserId = slackApi<{ ok: boolean; user_id?: string; error?: string }>("auth.test", {}).then(
      (data) => {
        if (!data.ok || !data.user_id) throw new SlackApiError(data.error || "auth_test_failed");
        return data.user_id;
      },
    );
    botUserId.catch(() => {
      botUserId = null;
    });
  }
  return botUserId;
}

// post a follow-up to a slash command after its 3s window has closed. only
// ever posts to slack's own hooks host.
export async function postToResponseUrl(responseUrl: string, text: string): Promise<void> {
  if (!responseUrl.startsWith("https://hooks.slack.com/")) return;
  await fetch(responseUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({ response_type: "ephemeral", replace_original: false, text }),
  });
}

// extract slack user ID from mention like <@U12345|username> or raw ID
export function parseUserMention(text: string): string | null {
  const match = text.match(/<@(U[A-Z0-9]+)(?:\|[^>]*)?>/);
  if (match) return match[1];
  const rawMatch = text.match(/\b(U[A-Z0-9]{8,})\b/);
  return rawMatch ? rawMatch[1] : null;
}

// extract a channel ID from a mention like <#C12345|name>. older private
// channels have G ids.
export function parseChannelMention(text: string): string | null {
  const match = text.match(/<#([CG][A-Z0-9]+)(?:\|[^>]*)?>/);
  return match ? match[1] : null;
}
