import { Hono } from "hono";
import {
  verifySlackSignature,
  getChannelMembers,
  parseUserMention,
} from "./slackUtil.js";
import {
  isAdmin,
  addAdmin,
  removeAdmin,
  removeFromWhitelist,
  listWhitelist,
  listAdmins,
  adminCount,
  normalizeGroupName,
  addToGroup,
  removeFromGroup,
  listGroupMembers,
  listGroups,
  groupExists,
  canManageGroup,
  getAdminGroupsForUser,
  addGroupAdmin,
  removeGroupAdmin,
  listGroupAdmins,
} from "./db.js";

const WHITELIST_ADD_DEPRECATED =
  "adding people to the general whitelist is deprecated — all access is granted by groups now. " +
  "use `/docs group add <name> @user` (or `... channel`) instead. " +
  "`whitelist remove` and `whitelist list` still work for cleaning up old entries.";

const slack = new Hono();

slack.post("/slack/command", async (c) => {
  const rawBody = await c.req.text();
  const timestamp = c.req.header("x-slack-request-timestamp") || "";
  const signature = c.req.header("x-slack-signature") || "";

  if (!verifySlackSignature(signature, timestamp, rawBody)) {
    return c.json({ error: "invalid signature" }, 401);
  }

  const params = new URLSearchParams(rawBody);
  const userId = params.get("user_id") || "";
  const text = (params.get("text") || "").trim();

  // global admins can do everything. group admins can only add/remove/list
  // members of the groups they admin — every group command below re-checks
  // canManageGroup for the specific group.
  const admin = isAdmin(userId);
  const managedGroups = admin ? [] : getAdminGroupsForUser(userId);
  if (!admin && managedGroups.length === 0) {
    return c.json({
      response_type: "ephemeral",
      text: "you don't have admin access. ask an existing admin to run `/docs admin add @you`.",
    });
  }

  const parts = text.split(/\s+/);
  const group = parts[0]?.toLowerCase(); // "whitelist", "admin", or "group"
  const action = parts[1]?.toLowerCase(); // "add", "remove", "list" (or "admin" under group)
  const rest = parts.slice(2).join(" ");

  if (!admin && !(group === "group" && ["add", "remove", "list"].includes(action))) {
    return c.json({
      response_type: "ephemeral",
      text: [
        `you're a group admin for ${managedGroups.map((g) => `\`${g}\``).join(", ")}. you can run:`,
        "`/docs group add <name> @user` · `/docs group add <name> channel`",
        "`/docs group remove <name> @user` · `/docs group remove <name> channel`",
        "`/docs group list` · `/docs group list <name>`",
      ].join("\n"),
    });
  }

  // handle list commands
  if (group === "whitelist" && action === "list") {
    const list = listWhitelist();
    if (list.length === 0) {
      return c.json({ response_type: "ephemeral", text: "whitelist is empty." });
    }
    const formatted = list.map((id) => `• <@${id}>`).join("\n");
    return c.json({ response_type: "ephemeral", text: `*whitelisted users:*\n${formatted}` });
  }

  if (group === "admin" && action === "list") {
    const list = listAdmins();
    const formatted = list.map((id) => `• <@${id}>`).join("\n");
    return c.json({ response_type: "ephemeral", text: `*admins:*\n${formatted}` });
  }

  // group membership powers gitbook adaptive content. syntax differs from
  // whitelist/admin because it carries an extra <name> token:
  //   /docs group add <name> @user | channel
  //   /docs group remove <name> @user | channel
  //   /docs group list            — all groups + member counts
  //   /docs group list <name>     — members of a group
  if (group === "group") {
    // /docs group admin add|remove <name> @user · /docs group admin list <name>
    // only global admins can appoint or remove group admins (the non-admin
    // gate above already rejects action "admin").
    if (action === "admin") {
      const subAction = parts[2]?.toLowerCase();
      const name = normalizeGroupName(parts[3] || "");
      const target = parts.slice(4).join(" ").trim();
      const usage = [
        "*group admin usage:*",
        "`/docs group admin add <name> @user` — let someone manage one group's members",
        "`/docs group admin remove <name> @user` — take that away",
        "`/docs group admin list <name>` — show a group's admins",
      ].join("\n");
      if (!name || !["add", "remove", "list"].includes(subAction)) {
        return c.json({ response_type: "ephemeral", text: usage });
      }
      if (!groupExists(name)) {
        return c.json({ response_type: "ephemeral", text: `group \`${name}\` doesn't exist.` });
      }
      if (subAction === "list") {
        const admins = listGroupAdmins(name);
        return c.json({
          response_type: "ephemeral",
          text: admins.length
            ? `*admins of \`${name}\`:*\n${admins.map((id) => `• <@${id}>`).join("\n")}`
            : `group \`${name}\` has no group admins.`,
        });
      }
      const targetId = parseUserMention(target);
      if (!targetId) {
        return c.json({ response_type: "ephemeral", text: usage });
      }
      if (subAction === "add") {
        const ok = addGroupAdmin(targetId, name, userId);
        return c.json({
          response_type: "ephemeral",
          text: ok
            ? `<@${targetId}> can now manage members of \`${name}\`.`
            : `<@${targetId}> is already an admin of \`${name}\`.`,
        });
      }
      const ok = removeGroupAdmin(targetId, name);
      return c.json({
        response_type: "ephemeral",
        text: ok
          ? `<@${targetId}> is no longer an admin of \`${name}\`.`
          : `<@${targetId}> wasn't an admin of \`${name}\`.`,
      });
    }

    const rawName = parts[2] || "";
    const groupTarget = parts.slice(3).join(" ").trim();

    // scope check for a named group. group admins can only touch existing
    // groups they admin (addToGroup would otherwise create a new group).
    const forbidden = (name: string) =>
      !canManageGroup(userId, name) || (!admin && !groupExists(name));
    const forbiddenReply = (name: string) =>
      c.json({
        response_type: "ephemeral",
        text: `you can't manage group \`${name}\`. you're an admin of: ${managedGroups.map((g) => `\`${g}\``).join(", ")}.`,
      });

    if (action === "list") {
      if (!rawName) {
        const groups = admin
          ? listGroups()
          : listGroups().filter((g) => managedGroups.includes(g.group_name));
        if (groups.length === 0) {
          return c.json({ response_type: "ephemeral", text: "no groups defined yet." });
        }
        const formatted = groups
          .map((g) => `• \`${g.group_name}\` — ${g.count} member${g.count === 1 ? "" : "s"}`)
          .join("\n");
        return c.json({ response_type: "ephemeral", text: `*groups:*\n${formatted}` });
      }
      const name = normalizeGroupName(rawName);
      if (forbidden(name)) return forbiddenReply(name);
      const members = listGroupMembers(name);
      if (members.length === 0) {
        return c.json({ response_type: "ephemeral", text: `group \`${name}\` is empty.` });
      }
      const formatted = members.map((id) => `• <@${id}>`).join("\n");
      return c.json({
        response_type: "ephemeral",
        text: `*members of \`${name}\`:*\n${formatted}`,
      });
    }

    if ((action === "add" || action === "remove") && rawName) {
      const name = normalizeGroupName(rawName);
      if (forbidden(name)) return forbiddenReply(name);

      // sync a whole channel into / out of the group
      if (groupTarget.toLowerCase() === "channel") {
        const channelId = params.get("channel_id");
        if (!channelId) {
          return c.json({ response_type: "ephemeral", text: "couldn't determine the channel." });
        }
        try {
          const members = await getChannelMembers(channelId);
          let count = 0;
          for (const memberId of members) {
            if (action === "add") {
              if (addToGroup(memberId, name, userId)) count++;
            } else {
              if (removeFromGroup(memberId, name)) count++;
            }
          }
          const verb = action === "add" ? "added" : "removed";
          return c.json({
            response_type: "ephemeral",
            text: `${verb} ${count} user${count === 1 ? "" : "s"} (out of ${members.length} in this channel) ${action === "add" ? "to" : "from"} group \`${name}\`.`,
          });
        } catch (err) {
          console.error("failed to fetch channel members:", err);
          return c.json({
            response_type: "ephemeral",
            text: "failed to fetch channel members. make sure the bot is in this channel.",
          });
        }
      }

      const memberId = parseUserMention(groupTarget);
      if (!memberId) {
        return c.json({
          response_type: "ephemeral",
          text: "couldn't find a user mention. use `/docs group add <name> @user`.",
        });
      }
      if (action === "add") {
        const ok = addToGroup(memberId, name, userId);
        return c.json({
          response_type: "ephemeral",
          text: ok
            ? `added <@${memberId}> to group \`${name}\`.`
            : `<@${memberId}> is already in group \`${name}\`.`,
        });
      }
      const ok = removeFromGroup(memberId, name);
      return c.json({
        response_type: "ephemeral",
        text: ok
          ? `removed <@${memberId}> from group \`${name}\`.`
          : `<@${memberId}> wasn't in group \`${name}\`.`,
      });
    }

    return c.json({
      response_type: "ephemeral",
      text: [
        "*group usage:*",
        "`/docs group add <name> @user` — add user to a group",
        "`/docs group add <name> channel` — add everyone in this channel",
        "`/docs group remove <name> @user` — remove user from a group",
        "`/docs group remove <name> channel` — remove everyone in this channel",
        "`/docs group list` — show all groups",
        "`/docs group list <name>` — show members of a group",
        ...(admin
          ? [
              "`/docs group admin add <name> @user` — make someone an admin of one group",
              "`/docs group admin remove <name> @user` — remove a group admin",
              "`/docs group admin list <name>` — show a group's admins",
            ]
          : []),
      ].join("\n"),
    });
  }

  // for add/remove we need a target user
  if (!["whitelist", "admin"].includes(group) || !["add", "remove"].includes(action)) {
    return c.json({
      response_type: "ephemeral",
      text: [
        "*usage:*",
        "`/docs group add <name> @user` — grant access via a group",
        "`/docs group add <name> channel` — add this channel to a group",
        "`/docs group list` — show groups",
        "`/docs group admin add <name> @user` — let someone manage one group",
        "`/docs whitelist remove @user` — revoke all access (every group + group-admin roles)",
        "`/docs whitelist remove channel` — revoke everyone in this channel",
        "`/docs whitelist list` — show legacy whitelist entries",
        "`/docs admin add @user` — grant admin",
        "`/docs admin remove @user` — revoke admin",
        "`/docs admin list` — show admins",
      ].join("\n"),
    });
  }

  // whitelist add (user or channel) is deprecated — access goes through groups
  if (group === "whitelist" && action === "add") {
    return c.json({ response_type: "ephemeral", text: WHITELIST_ADD_DEPRECATED });
  }

  // handle "whitelist remove channel"
  if (group === "whitelist" && rest.trim().toLowerCase() === "channel") {
    const channelId = params.get("channel_id");
    if (!channelId) {
      return c.json({ response_type: "ephemeral", text: "couldn't determine the channel." });
    }

    try {
      const members = await getChannelMembers(channelId);
      let count = 0;
      for (const memberId of members) {
        if (removeFromWhitelist(memberId)) count++;
      }
      return c.json({
        response_type: "ephemeral",
        text: `revoked access for ${count} user${count === 1 ? "" : "s"} (out of ${members.length} in this channel).`,
      });
    } catch (err) {
      console.error("failed to fetch channel members:", err);
      return c.json({
        response_type: "ephemeral",
        text: "failed to fetch channel members. make sure the bot is in this channel.",
      });
    }
  }

  const targetId = parseUserMention(rest);
  if (!targetId) {
    return c.json({
      response_type: "ephemeral",
      text: "couldn't find a user mention. use `/docs whitelist add @user`.",
    });
  }

  // whitelist commands (add is deprecated, handled above)
  if (group === "whitelist" && action === "remove") {
    const ok = removeFromWhitelist(targetId);
    return c.json({
      response_type: "ephemeral",
      text: ok
        ? `revoked access for <@${targetId}> (removed from the whitelist, every group, and any group-admin roles).`
        : `<@${targetId}> didn't have access.`,
    });
  }

  // admin commands
  if (group === "admin" && action === "add") {
    const ok = addAdmin(targetId, userId);
    return c.json({
      response_type: "ephemeral",
      text: ok ? `granted admin to <@${targetId}>.` : `<@${targetId}> is already an admin.`,
    });
  }

  if (group === "admin" && action === "remove") {
    if (targetId === userId) {
      return c.json({
        response_type: "ephemeral",
        text: "you can't remove yourself as admin.",
      });
    }
    if (adminCount() <= 1) {
      return c.json({
        response_type: "ephemeral",
        text: "can't remove the last admin.",
      });
    }
    const ok = removeAdmin(targetId);
    return c.json({
      response_type: "ephemeral",
      text: ok ? `removed admin from <@${targetId}>.` : `<@${targetId}> wasn't an admin.`,
    });
  }

  return c.json({ response_type: "ephemeral", text: "unknown command." });
});

export default slack;
