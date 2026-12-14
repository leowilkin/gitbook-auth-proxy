import { Hono } from "hono";
import { verifySlackSignature, slackApi } from "./slackUtil.js";
import {
  isAdmin,
  addAdmin,
  removeAdmin,
  adminCount,
  removeFromWhitelist,
  listWhitelist,
  listAdmins,
  addToGroup,
  removeFromGroup,
  listGroups,
  getGroupNames,
  createGroup,
  renameGroup,
  deleteGroup,
  setGroupDescription,
  normalizeGroupName,
  canManageGroup,
  getAdminGroupsForUser,
  listGroupAdmins,
  listGroupMembers,
  addGroupAdmin,
  removeGroupAdmin,
  isManualMember,
  linkedChannelsFor,
  listChannelLinks,
  unlinkChannel,
  type ChannelLink,
} from "./db.js";
import {
  checkLinkable,
  linkAndSync,
  describeSyncError,
  linkedAccessWarning,
  channelList,
  onMemberJoined,
  onMemberLeft,
  onBotLeftChannel,
} from "./channelSync.js";

const home = new Hono();

// ---------------------------------------------------------------------------
// app home view
// ---------------------------------------------------------------------------

// build the App Home view for a given viewer. three tiers:
//  - global admins see and manage everything
//  - group admins see the groups they manage, with add/remove member buttons
//  - everyone else gets a read-only summary
function buildHomeView(viewerId: string) {
  const admin = isAdmin(viewerId);
  if (!admin) {
    const managed = getAdminGroupsForUser(viewerId);
    if (managed.length) return buildGroupAdminView(managed);
  }
  const whitelist = listWhitelist();
  const admins = listAdmins();
  const groups = listGroups();

  const blocks: any[] = [
    {
      type: "header",
      text: { type: "plain_text", text: "📚 GitBook Access Manager" },
    },
    {
      type: "context",
      elements: [
        {
          type: "mrkdwn",
          text: admin
            ? "you're an *admin* — manage who can access the docs below."
            : "you have read-only access. ask an admin to make changes.",
        },
      ],
    },
    { type: "divider" },
  ];

  // legacy whitelist — new access is granted by groups only, so there's no
  // "add" here. admins can still revoke someone's access entirely.
  blocks.push({
    type: "section",
    text: {
      type: "mrkdwn",
      text:
        "*Access* — anyone in a group can reach the site.\n" +
        `_legacy whitelist: ${whitelist.length} entr${whitelist.length === 1 ? "y" : "ies"} from before access moved to groups._`,
    },
  });
  if (admin) {
    blocks.push({
      type: "actions",
      elements: [button("Revoke access", "wl_remove", "danger")],
    });
  }

  // admins
  blocks.push({ type: "divider" });
  blocks.push({
    type: "section",
    text: {
      type: "mrkdwn",
      text: `*Admins*\n${admins.length ? admins.map((id) => `• <@${id}>`).join("\n") : "_none_"}`,
    },
  });
  if (admin) {
    blocks.push({
      type: "actions",
      elements: [
        button("Add admin", "admin_add", "primary"),
        button("Remove admin", "admin_remove", "danger"),
      ],
    });
  }

  // groups (adaptive content)
  blocks.push({ type: "divider" });
  blocks.push({
    type: "section",
    text: {
      type: "mrkdwn",
      text:
        "*Groups* — control per-section visibility (gitbook adaptive content)\n" +
        (groups.length
          ? groups
              .map((g) => {
                const desc = g.description ? ` — _${g.description}_` : "";
                const gAdmins = listGroupAdmins(g.group_name);
                const adminsText = gAdmins.length
                  ? ` · admins: ${gAdmins.map((id) => `<@${id}>`).join(", ")}`
                  : "";
                return `• \`${g.group_name}\`${desc} · ${g.count} member${g.count === 1 ? "" : "s"}${adminsText}`;
              })
              .join("\n")
          : "_no groups yet — create one to get started_"),
    },
  });
  if (admin) {
    blocks.push({
      type: "actions",
      elements: [
        button("New group", "group_new", "primary"),
        button("Edit group", "group_edit"),
        button("Delete group", "group_delete", "danger"),
      ],
    });
    if (groups.length) {
      blocks.push({
        type: "actions",
        elements: [
          button("Add member", "group_add", "primary"),
          button("Remove member", "group_remove", "danger"),
          button("Add group admin", "group_admin_add"),
          button("Remove group admin", "group_admin_remove"),
        ],
      });
    }
  }

  // linked channels (live sync)
  const links = listChannelLinks();
  blocks.push({ type: "divider" });
  blocks.push(syncedChannelsSection(links));
  if (admin && groups.length) {
    blocks.push(linkButtons(links.length > 0));
  }

  // slash command reference — the buttons above cover everything, but the
  // /docs commands work anywhere in slack (and channel sync is command-only).
  if (admin) {
    blocks.push({ type: "divider" });
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: [
          "*Slash commands* — `/docs ...` works in any channel:",
          "`group add <name> @user` · `group remove <name> @user`",
          "`group add <name> channel` · `group remove <name> channel` — copy a channel in or out, once",
          "`group link <name>` · `group unlink <name> [keep]` — keep a channel in sync with a group",
          "`group list` · `group list <name>`",
          "`group admin add <name> @user` · `group admin remove <name> @user` · `group admin list <name>`",
          "`admin add @user` · `admin remove @user` · `admin list`",
          "`whitelist remove @user` · `whitelist remove channel` · `whitelist list` — legacy cleanup (`whitelist add` is deprecated)",
        ].join("\n"),
      },
    });
    blocks.push({
      type: "context",
      elements: [
        {
          type: "mrkdwn",
          text: "one-off channel copies (`... channel`) are slash-only: run them inside the channel. linked channels can be managed with the buttons above.",
        },
      ],
    });
  }

  return { type: "home", blocks };
}

// how many member mentions to show per group before truncating (slack caps
// section text at 3000 chars).
const MEMBER_PREVIEW = 50;

// home view for a group admin: only the groups they manage, with members.
function buildGroupAdminView(managed: string[]) {
  const blocks: any[] = [
    {
      type: "header",
      text: { type: "plain_text", text: "📚 GitBook Access Manager" },
    },
    {
      type: "context",
      elements: [
        {
          type: "mrkdwn",
          text: "you're a *group admin* — you can add and remove members of the groups below.",
        },
      ],
    },
    { type: "divider" },
  ];

  for (const name of managed) {
    const members = listGroupMembers(name);
    const shown = members.slice(0, MEMBER_PREVIEW).map((id) => `• <@${id}>`).join("\n");
    const more =
      members.length > MEMBER_PREVIEW
        ? `\n_…and ${members.length - MEMBER_PREVIEW} more — \`/docs group list ${name}\` shows everyone_`
        : "";
    const synced = listChannelLinks()
      .filter((l) => l.group_name === name)
      .map((l) => `_synced from <#${l.channel_id}> · ${syncStatus(l)}_\n`)
      .join("");
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text:
          `*\`${name}\`* · ${members.length} member${members.length === 1 ? "" : "s"}\n` +
          synced +
          (members.length ? shown + more : "_no members yet_"),
      },
    });
  }

  blocks.push({
    type: "actions",
    elements: [
      button("Add member", "group_add", "primary"),
      button("Remove member", "group_remove", "danger"),
    ],
  });
  blocks.push(linkButtons(visibleLinks(managed).length > 0));
  blocks.push({ type: "divider" });
  blocks.push({
    type: "section",
    text: {
      type: "mrkdwn",
      text: [
        "*Slash commands* — `/docs ...` works in any channel:",
        "`group add <name> @user` · `group remove <name> @user`",
        "`group add <name> channel` · `group remove <name> channel` — copy a channel in or out, once",
        "`group link <name>` · `group unlink <name> [keep]` — keep a channel in sync with a group",
        "`group list` · `group list <name>`",
      ].join("\n"),
    },
  });

  return { type: "home", blocks };
}

function button(text: string, action_id: string, style?: "primary" | "danger") {
  const el: any = {
    type: "button",
    text: { type: "plain_text", text },
    action_id,
  };
  if (style) el.style = style;
  return el;
}

// "synced 5 minutes ago", a warning, or "syncing…" before the first sync.
function syncStatus(l: ChannelLink): string {
  if (!l.active) return `:no_entry: ${l.last_error || "not counting toward the group right now"}`;
  if (l.last_error) return `:warning: ${l.last_error}`;
  if (!l.last_synced_at) return "syncing…";
  // sqlite's datetime('now') is utc without a zone marker
  const unix = Math.floor(Date.parse(`${l.last_synced_at.replace(" ", "T")}Z`) / 1000);
  return `synced <!date^${unix}^{ago}|${l.last_synced_at} UTC>`;
}

function syncedChannelsSection(links: ChannelLink[]) {
  return {
    type: "section",
    text: {
      type: "mrkdwn",
      text:
        "*Synced channels* — people who join or leave these channels join or leave the group too\n" +
        (links.length
          ? links
              .map((l) => `• <#${l.channel_id}> → \`${l.group_name}\` · ${syncStatus(l)}`)
              .join("\n")
          : "_none yet — link a channel to keep a group in step with it_"),
    },
  };
}

function linkButtons(hasLinks: boolean) {
  return {
    type: "actions",
    elements: [
      button("Link channel", "channel_link", "primary"),
      ...(hasLinks ? [button("Unlink channel", "channel_unlink", "danger")] : []),
    ],
  };
}

// links in the given groups (all of them for admins).
function visibleLinks(groups: string[] | null): ChannelLink[] {
  const all = listChannelLinks();
  return groups ? all.filter((l) => groups.includes(l.group_name)) : all;
}

// publish the home tab for a user (best-effort)
async function publishHome(userId: string) {
  const res = await slackApi("views.publish", {
    user_id: userId,
    view: buildHomeView(userId),
  });
  if (!(res as any).ok) {
    console.error("views.publish failed:", (res as any).error);
  }
}

// ---------------------------------------------------------------------------
// modals
// ---------------------------------------------------------------------------

// a modal with a single user picker. callback_id routes the submission.
function userPickerModal(callbackId: string, title: string, label: string) {
  return {
    type: "modal",
    callback_id: callbackId,
    title: { type: "plain_text", text: title },
    submit: { type: "plain_text", text: "Save" },
    close: { type: "plain_text", text: "Cancel" },
    blocks: [
      {
        type: "input",
        block_id: "user",
        label: { type: "plain_text", text: label },
        element: { type: "users_select", action_id: "user" },
      },
    ],
  };
}

// a dropdown of groups (slack rejects selects with no options, so callers
// must guard against the empty case). pass names to limit the choices.
function groupSelect(blockId: string, label: string, names: string[] = getGroupNames()) {
  return {
    type: "input",
    block_id: blockId,
    label: { type: "plain_text", text: label },
    element: {
      type: "static_select",
      action_id: blockId,
      placeholder: { type: "plain_text", text: "Pick a group" },
      options: names.map((name) => ({
        text: { type: "plain_text", text: name },
        value: name,
      })),
    },
  };
}

const NAME_HINT = "lowercase letters, numbers, underscores — e.g. fulltime";

// create a brand-new (empty) group.
function newGroupModal() {
  return {
    type: "modal",
    callback_id: "group_new",
    title: { type: "plain_text", text: "New group" },
    submit: { type: "plain_text", text: "Create" },
    close: { type: "plain_text", text: "Cancel" },
    blocks: [
      {
        type: "input",
        block_id: "name",
        label: { type: "plain_text", text: "Group name" },
        hint: { type: "plain_text", text: NAME_HINT },
        element: {
          type: "plain_text_input",
          action_id: "name",
          placeholder: { type: "plain_text", text: "fulltime" },
        },
      },
      {
        type: "input",
        block_id: "description",
        optional: true,
        label: { type: "plain_text", text: "Description" },
        element: {
          type: "plain_text_input",
          action_id: "description",
          placeholder: { type: "plain_text", text: "full-time HQ staff" },
        },
      },
    ],
  };
}

// rename a group and/or change its description.
function editGroupModal() {
  return {
    type: "modal",
    callback_id: "group_edit",
    title: { type: "plain_text", text: "Edit group" },
    submit: { type: "plain_text", text: "Save" },
    close: { type: "plain_text", text: "Cancel" },
    blocks: [
      groupSelect("group", "Group to edit"),
      {
        type: "input",
        block_id: "name",
        optional: true,
        label: { type: "plain_text", text: "New name" },
        hint: {
          type: "plain_text",
          text: "renaming changes the gitbook claim key — update your visibility conditions to match.",
        },
        element: {
          type: "plain_text_input",
          action_id: "name",
          placeholder: { type: "plain_text", text: "leave blank to keep current name" },
        },
      },
      {
        type: "input",
        block_id: "description",
        optional: true,
        label: { type: "plain_text", text: "New description" },
        element: {
          type: "plain_text_input",
          action_id: "description",
          placeholder: { type: "plain_text", text: "leave blank to keep current description" },
        },
      },
    ],
  };
}

function deleteGroupModal() {
  return {
    type: "modal",
    callback_id: "group_delete",
    title: { type: "plain_text", text: "Delete group" },
    submit: { type: "plain_text", text: "Delete" },
    close: { type: "plain_text", text: "Cancel" },
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: "this removes the group, all its membership and any linked channels. it can't be undone.",
        },
      },
      groupSelect("group", "Group to delete"),
    ],
  };
}

// add/remove a user to/from an existing group (group chosen from a dropdown,
// limited to the groups the viewer may manage).
function groupMemberModal(callbackId: string, title: string, verb: string, names: string[]) {
  return {
    type: "modal",
    callback_id: callbackId,
    title: { type: "plain_text", text: title },
    submit: { type: "plain_text", text: "Save" },
    close: { type: "plain_text", text: "Cancel" },
    blocks: [
      {
        type: "input",
        block_id: "user",
        label: { type: "plain_text", text: `User to ${verb}` },
        element: { type: "users_select", action_id: "user" },
      },
      groupSelect("group", "Group", names),
    ],
  };
}

// link a channel to a group: its members join now and stay in step.
function linkChannelModal(names: string[]) {
  return {
    type: "modal",
    callback_id: "channel_link",
    title: { type: "plain_text", text: "Link a channel" },
    submit: { type: "plain_text", text: "Link" },
    close: { type: "plain_text", text: "Cancel" },
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text:
            "everyone in the channel joins the group now, and from then on people who join or leave " +
            "the channel join or leave the group too. anyone already in the group by hand who's in the " +
            "channel is handed over to it, so they'll drop out if they leave. invite the docs bot to the channel first.",
        },
      },
      groupSelect("group", "Group", names),
      {
        type: "input",
        block_id: "channel",
        label: { type: "plain_text", text: "Channel" },
        element: {
          type: "conversations_select",
          action_id: "channel",
          placeholder: { type: "plain_text", text: "Pick a channel" },
          filter: { include: ["public", "private"], exclude_bot_users: true },
        },
      },
      {
        type: "context",
        elements: [
          {
            type: "mrkdwn",
            text: ":warning: anyone who can join a public channel gets into the docs this way. private channels are safer.",
          },
        ],
      },
    ],
  };
}

function unlinkChannelModal(links: ChannelLink[]) {
  return {
    type: "modal",
    callback_id: "channel_unlink",
    title: { type: "plain_text", text: "Unlink a channel" },
    submit: { type: "plain_text", text: "Unlink" },
    close: { type: "plain_text", text: "Cancel" },
    blocks: [
      {
        type: "input",
        block_id: "link",
        label: { type: "plain_text", text: "Linked channel" },
        element: {
          type: "static_select",
          action_id: "link",
          placeholder: { type: "plain_text", text: "Pick a linked channel" },
          options: links.map((l) => ({
            text: {
              type: "plain_text",
              text: `#${l.channel_name || l.channel_id} → ${l.group_name}`.slice(0, 75),
            },
            value: `${l.channel_id}:${l.group_name}`,
          })),
        },
      },
      {
        type: "input",
        block_id: "keep",
        optional: true,
        label: { type: "plain_text", text: "Members" },
        element: {
          type: "checkboxes",
          action_id: "keep",
          options: [
            {
              text: { type: "plain_text", text: "keep everyone who's in the channel now in the group" },
              value: "keep",
            },
          ],
        },
      },
      {
        type: "context",
        elements: [
          {
            type: "mrkdwn",
            text: "otherwise, people who were only in the group through this channel lose it straight away.",
          },
        ],
      },
    ],
  };
}

// shown in place of a modal after a submission that worked, but not entirely
// the way the person probably expected.
function noticeModal(title: string, text: string) {
  return {
    type: "modal",
    title: { type: "plain_text", text: title },
    close: { type: "plain_text", text: "Done" },
    blocks: [{ type: "section", text: { type: "mrkdwn", text } }],
  };
}

// groups a viewer may pick in member modals: all for admins, their own otherwise.
function manageableGroups(viewerId: string): string[] {
  return isAdmin(viewerId) ? getGroupNames() : getAdminGroupsForUser(viewerId);
}

const MODALS: Record<string, (viewerId: string) => any> = {
  wl_remove: () => userPickerModal("wl_remove", "Revoke access", "User to revoke (removes from every group)"),
  admin_add: () => userPickerModal("admin_add", "Add admin", "User to make admin"),
  admin_remove: () => userPickerModal("admin_remove", "Remove admin", "Admin to remove"),
  group_new: () => newGroupModal(),
  group_edit: () => editGroupModal(),
  group_delete: () => deleteGroupModal(),
  group_add: (v) => groupMemberModal("group_add", "Add to group", "add", manageableGroups(v)),
  group_remove: (v) =>
    groupMemberModal("group_remove", "Remove from group", "remove", manageableGroups(v)),
  group_admin_add: () =>
    groupMemberModal("group_admin_add", "Add group admin", "make a group admin", getGroupNames()),
  group_admin_remove: () =>
    groupMemberModal("group_admin_remove", "Remove group admin", "remove as group admin", getGroupNames()),
  channel_link: (v) => linkChannelModal(manageableGroups(v)),
  channel_unlink: (v) => unlinkChannelModal(visibleLinks(isAdmin(v) ? null : getAdminGroupsForUser(v))),
};

// actions a group admin (not a global admin) may take. everything else is
// global-admin only. submissions are re-checked against the chosen group.
const GROUP_ADMIN_ACTIONS = new Set(["group_add", "group_remove", "channel_link", "channel_unlink"]);

// ---------------------------------------------------------------------------
// events api — render the home tab when opened
// ---------------------------------------------------------------------------

home.post("/slack/events", async (c) => {
  const rawBody = await c.req.text();
  const timestamp = c.req.header("x-slack-request-timestamp") || "";
  const signature = c.req.header("x-slack-signature") || "";

  if (!verifySlackSignature(signature, timestamp, rawBody)) {
    return c.json({ error: "invalid signature" }, 401);
  }

  const payload = JSON.parse(rawBody);

  // slack url verification handshake
  if (payload.type === "url_verification") {
    return c.json({ challenge: payload.challenge });
  }

  // handle asynchronously and ack immediately so slack doesn't retry. the
  // membership writes are idempotent, so a retry that does arrive is harmless.
  if (payload.type === "event_callback") {
    const ev = payload.event || {};
    const log = (what: string) => (e: unknown) => console.error(`${what} error:`, describeSyncError(e));
    switch (ev.type) {
      case "app_home_opened":
        publishHome(ev.user).catch((e) => console.error("publishHome error:", e));
        break;
      // live channel sync. slack only sends these for channels the bot is in.
      case "member_joined_channel":
        onMemberJoined(ev.channel, ev.user).catch(log("member_joined_channel"));
        break;
      case "member_left_channel":
        onMemberLeft(ev.channel, ev.user).catch(log("member_left_channel"));
        break;
      case "channel_left":
      case "group_left":
        onBotLeftChannel(ev.channel);
        break;
    }
  }

  return c.body(null, 200);
});

// ---------------------------------------------------------------------------
// interactivity — button clicks (open modals) and modal submissions (mutate)
// ---------------------------------------------------------------------------

home.post("/slack/interactivity", async (c) => {
  const rawBody = await c.req.text();
  const timestamp = c.req.header("x-slack-request-timestamp") || "";
  const signature = c.req.header("x-slack-signature") || "";

  if (!verifySlackSignature(signature, timestamp, rawBody)) {
    return c.json({ error: "invalid signature" }, 401);
  }

  // interactivity payloads arrive url-encoded as payload=<json>
  const params = new URLSearchParams(rawBody);
  const payload = JSON.parse(params.get("payload") || "{}");
  const viewerId: string = payload.user?.id || "";

  // global admins can do everything; group admins only member add/remove
  // for their own groups; everyone else nothing.
  const admin = isAdmin(viewerId);
  const allowed = (id: string | undefined) =>
    !!id && (admin || (GROUP_ADMIN_ACTIONS.has(id) && getAdminGroupsForUser(viewerId).length > 0));

  // button click → open the matching modal
  if (payload.type === "block_actions") {
    const actionId = payload.actions?.[0]?.action_id;
    const make = allowed(actionId) && MODALS[actionId];
    if (make && payload.trigger_id) {
      const res = await slackApi("views.open", {
        trigger_id: payload.trigger_id,
        view: make(viewerId),
      });
      if (!(res as any).ok) console.error("views.open failed:", (res as any).error);
    }
    return c.body(null, 200);
  }

  // modal submission → mutate, then refresh the home tab
  if (payload.type === "view_submission") {
    const callbackId: string = payload.view?.callback_id;
    const values = payload.view?.state?.values || {};
    const targetId: string | undefined = values.user?.user?.selected_user;
    const selectedGroup: string | undefined = values.group?.group?.selected_option?.value;

    const err = (block: string, msg: string) =>
      c.json({ response_action: "errors", errors: { [block]: msg } });

    if (!allowed(callbackId)) {
      // show the error on whichever input block this modal has.
      const block = ["user", "name", "group", "link"].find((b) => b in values) || "user";
      return c.json({
        response_action: "errors",
        errors: { [block]: "you don't have permission to do that." },
      });
    }

    switch (callbackId) {
      case "wl_remove": {
        if (!targetId) return err("user", "pick a user.");
        removeFromWhitelist(targetId);
        const warning = linkedAccessWarning(targetId);
        if (warning) {
          publishHome(viewerId).catch((e) => console.error("publishHome error:", e));
          return c.json({ response_action: "update", view: noticeModal("Not fully revoked", warning) });
        }
        break;
      }
      case "admin_add":
        if (!targetId) return err("user", "pick a user.");
        addAdmin(targetId, viewerId);
        break;
      case "admin_remove":
        if (!targetId) return err("user", "pick a user.");
        if (targetId === viewerId) return err("user", "you can't remove yourself.");
        if (adminCount() <= 1) return err("user", "can't remove the last admin.");
        removeAdmin(targetId);
        break;
      case "group_new": {
        const name = normalizeGroupName(values.name?.name?.value || "");
        if (!name) return err("name", "enter a group name.");
        const desc = values.description?.description?.value || "";
        if (!createGroup(name, desc, viewerId)) {
          return err("name", `group \`${name}\` already exists.`);
        }
        break;
      }
      case "group_edit": {
        if (!selectedGroup) return err("group", "pick a group.");
        const newNameRaw = values.name?.name?.value || "";
        const newDesc = values.description?.description?.value;
        if (newNameRaw.trim()) {
          const newName = normalizeGroupName(newNameRaw);
          if (newName !== selectedGroup && !renameGroup(selectedGroup, newName)) {
            return err("name", `group \`${newName}\` already exists.`);
          }
          if (newDesc) setGroupDescription(newName, newDesc);
        } else if (newDesc) {
          setGroupDescription(selectedGroup, newDesc);
        }
        break;
      }
      case "group_delete":
        if (!selectedGroup) return err("group", "pick a group.");
        deleteGroup(selectedGroup);
        break;
      case "group_add":
        if (!targetId) return err("user", "pick a user.");
        if (!selectedGroup) return err("group", "pick a group.");
        // never trust the dropdown — re-check the viewer can manage this group
        if (!canManageGroup(viewerId, selectedGroup)) {
          return err("group", "you can't manage this group.");
        }
        addToGroup(targetId, selectedGroup, viewerId);
        break;
      case "group_remove": {
        if (!targetId) return err("user", "pick a user.");
        if (!selectedGroup) return err("group", "pick a group.");
        if (!canManageGroup(viewerId, selectedGroup)) {
          return err("group", "you can't manage this group.");
        }
        // someone in through a linked channel stays in while they're in it
        const viaChannels = linkedChannelsFor(targetId, selectedGroup);
        if (viaChannels.length) {
          if (!isManualMember(targetId, selectedGroup)) {
            return err(
              "user",
              "they're in this group through a linked channel, not by hand. they'll drop out when they leave it, or when it's unlinked.",
            );
          }
          removeFromGroup(targetId, selectedGroup);
          publishHome(viewerId).catch((e) => console.error("publishHome error:", e));
          return c.json({
            response_action: "update",
            view: noticeModal(
              "Removed by hand",
              `removed <@${targetId}>'s hand-added membership, but they're still in \`${selectedGroup}\` through ` +
                `${channelList(viaChannels)}. they'll drop out when they leave, or when the channel is unlinked.`,
            ),
          });
        }
        removeFromGroup(targetId, selectedGroup);
        break;
      }
      case "channel_link": {
        if (!selectedGroup) return err("group", "pick a group.");
        if (!canManageGroup(viewerId, selectedGroup)) {
          return err("group", "you can't manage this group.");
        }
        const channelId: string | undefined = values.channel?.channel?.selected_conversation;
        if (!channelId) return err("channel", "pick a channel.");
        const check = await checkLinkable(channelId, { requireMember: admin ? undefined : viewerId });
        if (!check.ok) return err("channel", check.error);
        // the first sync can outlast slack's 3s submission window, so run it
        // in the background and refresh the home tab when it's done.
        const { done } = linkAndSync(selectedGroup, channelId, check.name, viewerId);
        done
          .catch((e) => console.error("first channel sync failed:", describeSyncError(e)))
          .finally(() => publishHome(viewerId).catch((e) => console.error("publishHome error:", e)));
        break;
      }
      case "channel_unlink": {
        const [channelId, groupName] = (values.link?.link?.selected_option?.value || "").split(":");
        if (!channelId || !groupName) return err("link", "pick a linked channel.");
        if (!canManageGroup(viewerId, groupName)) return err("link", "you can't manage this group.");
        const keep = (values.keep?.keep?.selected_options || []).length > 0;
        if (unlinkChannel(groupName, channelId, keep, viewerId) === null) {
          return err("link", "that channel isn't linked any more.");
        }
        break;
      }
      case "group_admin_add":
        if (!targetId) return err("user", "pick a user.");
        if (!selectedGroup) return err("group", "pick a group.");
        addGroupAdmin(targetId, selectedGroup, viewerId);
        publishHome(targetId).catch((e) => console.error("publishHome error:", e));
        break;
      case "group_admin_remove":
        if (!targetId) return err("user", "pick a user.");
        if (!selectedGroup) return err("group", "pick a group.");
        if (!removeGroupAdmin(targetId, selectedGroup)) {
          return err("user", `they aren't an admin of \`${selectedGroup}\`.`);
        }
        publishHome(targetId).catch((e) => console.error("publishHome error:", e));
        break;
      default:
        return c.body(null, 200);
    }

    // refresh the home tab to reflect the change
    publishHome(viewerId).catch((e) => console.error("publishHome error:", e));
    return c.json({ response_action: "clear" });
  }

  return c.body(null, 200);
});

export default home;
