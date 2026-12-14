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
| `/docs group list` | admin, group admin | show groups and member counts (group admins see only theirs) |
| `/docs group list <name>` | admin, group admin | show members of a group |
| `/docs group admin add <name> @user` | admin | make someone an admin of one group |
| `/docs group admin remove <name> @user` | admin | remove a group admin |
| `/docs group admin list <name>` | admin | show a group's admins |
| `/docs admin add @user` | admin | grant global admin privileges |
| `/docs admin remove @user` | admin | revoke global admin privileges |
| `/docs admin list` | admin | show all global admins |
| `/docs whitelist remove @user` | admin | revoke all access (whitelist entry, every group, and any group-admin rights) |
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
   service answers automatically), then subscribe to the bot event `app_home_opened`.
4. **OAuth & Permissions** → ensure the bot has `conversations.members` access
   (`channels:read` / `groups:read`) for channel sync; reinstall the app if you
   changed scopes.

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

group membership is a snapshot — re-run `/docs group add <name> channel` to re-sync
after people join or leave the channel. claims refresh on each login (JWTs last 2h).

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
