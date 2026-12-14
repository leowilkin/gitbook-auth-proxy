# gitbook-auth-proxy

authenticated access proxy for gitbook using hack club auth + slack-managed groups.

## how it works

1. user visits your gitbook site → gitbook redirects to `/login?location=...`
2. service redirects to hack club auth oauth (requesting `openid slack_id`)
3. user logs in → callback with auth code → exchange for tokens → get slack ID
4. if the slack ID is in at least one group (or has a legacy whitelist entry) →
   sign gitbook JWT → redirect back to gitbook
5. if not → show "access denied" page

admins manage groups via a slack slash command (`/docs`) or the bot's home tab.
global admins can also make someone a **group admin**, who can add and remove
members of that one group only.

## signing out

`/logout` ends a docs session and drops the visitor at a login wall:

1. `/logout` redirects to `<site>/~gitbook/auth/logout`, which deletes gitbook's
   `gitbook-visitor-token` cookie (the docs session lives entirely there — this
   service keeps no session of its own)
2. gitbook redirects back to the logout URL configured on the site, which must be
   `https://yourapp.com/logout?signed_out=1` — the marker tells us the cookie is
   gone, so we serve the login wall instead of bouncing to gitbook again
3. the wall's "sign in" button returns to `/login`, carrying the `location`
   gitbook passed through, so signing back in lands on the same page

link `<publishedSiteURL>/~gitbook/auth/logout` (or `https://yourapp.com/logout`)
from your docs to give readers a sign-out link.

**switching hack club auth accounts:** signing out of the docs doesn't sign you out
of hack club auth — it keeps its own session, and it has no logout URL we can send
you to (it's a CSRF-protected `DELETE`, and `/oauth/authorize` ignores
`prompt=login`). so hitting "sign in" again silently re-authenticates you as the
same person. the login wall links to <https://auth.hackclub.com> where you can log
out yourself; do that first, then sign in to come back as a different account.

## setup

### 1. hack club auth

- go to https://auth.hackclub.com and create a developer app
- set redirect URI to `https://yourapp.com/callback`
- note client ID and secret

### 2. gitbook

- enable authenticated access on your gitbook site
- set the fallback URL to `https://yourapp.com/login`
- set the logout URL to `https://yourapp.com/logout?signed_out=1` — needed for
  `/logout` to land on the login wall (see [signing out](#signing-out)). if the
  audience settings don't expose the field, set it over the api:

  ```bash
  curl -X PATCH "https://api.gitbook.com/v1/orgs/$ORG_ID/sites/$SITE_ID/publishing/auth" \
    -H "Authorization: Bearer $GITBOOK_API_TOKEN" \
    -H "Content-Type: application/json" \
    -d '{"backend":"custom","logoutURL":"https://yourapp.com/logout?signed_out=1"}'
  ```
- copy the signing key

### 3. slack app

- create a slack app at https://api.slack.com/apps
- add a slash command:
  - command: `/docs`
  - request URL: `https://yourapp.com/slack/command`
- copy the signing secret from "basic information"

### 4. deploy

```bash
cp .env.example .env
# fill in .env

# docker compose
docker compose up -d

# or locally
npm install
npm run dev
```

set `SEED_ADMIN_SLACK_ID` to your slack user ID for initial bootstrap — this creates the first admin on first boot.

## slash commands

**who can run what:** global admins can run everything. group admins can run the
`group add` / `group remove` / `group list` commands, and only for groups they admin.

| command | who | description |
|---|---|---|
| `/docs group add <name> @user` | admin, group admin | add a user to a group (grants site access) |
| `/docs group add <name> channel` | admin, group admin | add everyone in this channel to a group |
| `/docs group remove <name> @user` | admin, group admin | remove a user from a group |
| `/docs group remove <name> channel` | admin, group admin | remove everyone in this channel from a group |
| `/docs group link <name>` | admin, group admin | keep this channel in sync with a group: joins and leaves too (see [live channel sync](#live-channel-sync)) |
| `/docs group unlink <name> [keep]` | admin, group admin | stop syncing this channel. `keep` keeps its current members in the group |
| `/docs group list` | admin, group admin | show groups and member counts (group admins see only theirs) |
| `/docs group list <name>` | admin, group admin | show members of a group |
| `/docs group admin add <name> @user` | admin | make someone an admin of one group |
| `/docs group admin remove <name> @user` | admin | remove a group admin |
| `/docs group admin list <name>` | admin | show a group's admins |
| `/docs admin add @user` | admin | grant global admin privileges |
| `/docs admin remove @user` | admin | revoke global admin privileges |
| `/docs admin list` | admin | show all global admins |
| `/docs whitelist remove @user` | admin | revoke all access (whitelist entry, every group, and any group-admin rights). warns if a linked channel still lets them in |
| `/docs whitelist remove channel` | admin | revoke access for everyone in this channel |
| `/docs whitelist list` | admin | show legacy whitelist entries |

### access is by group only

`/docs whitelist add` is **deprecated**: it now replies with a pointer to
`/docs group add`. site access comes from group membership, so removing someone
from their last group takes their access away. existing whitelist entries still
grant access until an admin removes them with `/docs whitelist remove`.

group membership used to write a whitelist entry too. on boot, the service drops
whitelist entries for anyone who's in a group (they still get in through the
group), so the only entries left are for people who aren't in any group.

### group admins

a group admin can add and remove members of their group, and nothing else. they
can't rename or delete the group, touch other groups, or make other admins. a
person can admin several groups. being a group admin doesn't make you a member of
the group. add them as a member too if they should see its content.

## live channel sync

link a slack channel to a group and the group follows the channel: everyone in
it is added straight away, people who join later are added, and people who
leave (or are removed) lose the group, and with it the docs if it was their
last one.

```
/docs group link fulltime        # run inside #hq-fulltime
/docs group unlink fulltime      # stop syncing; members only in via the channel drop out
/docs group unlink fulltime keep # stop syncing; everyone in it now stays in the group
```

both take an optional `#channel` to act on another channel. that needs
**Escape channels, users, and links sent to your app** turned on for the
`/docs` command in your slack app settings; without it the command refuses
rather than guess. admins and the group's group admins can link and unlink,
from the slash command or the home tab (group admins can only link private
channels they're in). `/docs group list` and the home tab show each link and
when it last synced, or what's wrong with it.

- **invite the bot to the channel first.** slack only sends join/leave events
  to apps in the channel, and private channels are invisible otherwise.
- **public channels:** anyone in the workspace can join a public channel, so
  linking one opens the docs to anyone who joins it. you get a warning when you
  link one. private channels are safer.
- **hand-added members stay put.** a group is the people added by hand plus
  everyone in its linked channels. leaving a channel only removes someone who
  isn't also in the group by hand or through another linked channel.
- **linking takes over existing members.** when you link a channel, anyone
  already in the group by hand who's also in the channel is handed over to it,
  so they drop out when they leave. that's what turns an old one-off
  `group add <name> channel` into a live sync. to keep someone in regardless,
  `/docs group add <name> @user` after linking.
- **removing someone who's in through a channel:** `group remove` and
  `whitelist remove` can only take away what was added by hand. while they're
  in a linked channel they stay in its group, and the reply says so. remove
  them from the channel, or unlink it. `whitelist remove channel` refuses to
  run in a linked channel for the same reason.
- **missed events:** every linked channel is fully resynced on boot, every
  `CHANNEL_SYNC_INTERVAL_MINUTES` (default 60), and when the bot is re-invited.
  if slack errors or returns nobody, the resync changes nothing and records
  the error, so a bad api call can't empty a group.
- **dead links stop granting access.** an archived channel's members stop
  counting toward the group straight away (unarchiving brings them back on the
  next sync). a channel that keeps failing to sync (deleted, or the bot was
  removed from a private channel) keeps its last known members for 24 hours,
  then stops counting until a sync works again. both show as :no_entry: on the
  link.
- **leavers keep their current session.** claims are signed into the docs JWT
  at login, so someone who leaves keeps what it grants until it expires (2h).

## app home (interactive UI)

admins can manage everything from the bot's **Home tab** in slack instead of typing
slash commands. it shows admins and groups, with buttons that open pickers to manage
them. you can create, rename (with a description), and delete groups, add/remove
members, and add/remove group admins via dropdown, all without leaving slack.

group admins see only the groups they manage, with their members and add/remove
member buttons. everyone else sees a read-only summary.

to enable it in your slack app config (https://api.slack.com/apps):

1. **App Home** → turn on the **Home Tab**.
2. **Interactivity & Shortcuts** → turn on interactivity, set request URL to
   `https://yourapp.com/slack/interactivity`.
3. **Event Subscriptions** → enable events, set request URL to
   `https://yourapp.com/slack/events` (slack will verify it with a challenge — the
   service answers automatically), then subscribe to the bot events
   `app_home_opened`, plus `member_joined_channel`, `member_left_channel`,
   `channel_left` and `group_left` for [live channel sync](#live-channel-sync).
4. **OAuth & Permissions** → ensure the bot has `channels:read` and `groups:read`
   (for `conversations.members`, `conversations.info` and the member events);
   reinstall the app if you changed scopes.

then open the bot from your slack sidebar → **Home** tab.

## adaptive content (per-section access)

the whitelist gates the whole site. to gate individual sections/pages to a subset
of users (e.g. only full-time HQ staff see the employee handbook), use gitbook's
[adaptive content](https://gitbook.com/docs/site-access/adaptive-content) on top.

how it works: each **group** a user belongs to is signed into their gitbook JWT as
a boolean claim. group `fulltime` → `visitor.claims.fulltime == true`.

setup:

1. create a group and add members, e.g. `/docs group add fulltime channel` while in
   your `#hq-fulltime` channel (being in a group is what grants site access).
2. in gitbook → **Settings → Audience**, enable adaptive content and define a boolean
   claim per group name you use (e.g. `fulltime`, `finance`).
3. on the section/page, set visibility to a condition like
   `visitor.claims.fulltime == true`.

`/docs group add <name> channel` is a one-off copy. to keep the group in step as
people join and leave, run `/docs group link fulltime` in the channel instead (see
[live channel sync](#live-channel-sync)). claims refresh on each login (JWTs last
2h), so someone who leaves keeps what their current JWT grants until it expires.

## env vars

| var | description |
|---|---|
| `HC_CLIENT_ID` | hack club auth oauth client ID |
| `HC_CLIENT_SECRET` | hack club auth oauth client secret |
| `HC_REDIRECT_URI` | oauth callback URL (e.g. `https://yourapp.com/callback`) |
| `GITBOOK_SIGNING_KEY` | from gitbook authenticated access settings |
| `GITBOOK_DOCS_URL` | your gitbook site URL |
| `SLACK_SIGNING_SECRET` | from slack app basic information |
| `BASE_URL` | public URL of this service |
| `PORT` | server port (default: 3000) |
| `SEED_ADMIN_SLACK_ID` | initial admin slack ID (first boot only) |
| `CHANNEL_SYNC_INTERVAL_MINUTES` | how often linked channels get a full resync (default: 60, `0` turns off the periodic one; boot still resyncs) |
