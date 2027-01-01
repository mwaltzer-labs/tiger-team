---
name: discord-roles-members
description: Officer: create, change or delete a role; give or remove a role; set a nickname; timeout, kick or ban a member
tools: role_create, role_update, role_delete, member_roles, member_nickname, member_timeout, member_kick, member_ban
uses: find_discord_member, list_roles
---

# Roles and members (officers and the GM)

## When to use
Real requests:
- "make a role called Friends and Family with a light blue color, and let it see #general and #barrens" (role first, then access: `discord-channel-access`)
- "put Zephyr Cole in timeout for 10 minutes"
- "kick Wren Holloway, they've been spamming invite links"
- "ban Yarrow Finch"
- "give Server Admin to Garrick Lowe" (refuse: that role holds Administrator)
Other likely phrasings: "make this guy a member", "make Garrick a member", "give Garrick the Raider role", "set Wren's nickname to Wren Brook", "delete the old Scouts role".

## How
Order: (1) find the IDs, (2) change, (3) report the result.
1. Role ID: `list_roles` (skill `discord-read`). Member ID: `find_discord_member({ name })`. If two members match, ask which one.
2. Role tools: `role_create({ name, color, hoist, mentionable, permissions })` (`color` is a number 0 to 16777215), `role_update({ roleId, name, color, hoist, mentionable, add, remove })` (`add` and `remove` list permission names), `role_delete({ roleId, expectedName })`.
3. Member tools: `member_roles({ memberId, roleId, mode: "give" | "remove" })`, `member_nickname({ memberId, nickname })` (null clears), `member_timeout({ memberId, minutes })` (0 removes it, at most 40320), `member_kick({ memberId })`, `member_ban({ memberId, deleteMessageSeconds })`.
4. A rank, duty, class or raid role belongs to the roster. `member_roles` saves it in the roster and Discord matches within minutes. Say that.
   The Onyx and Amber crew roles are different: `member_roles` refuses them. The crew is a roster record, so use `set_member_crew` (skill `officer-members`). That skill has the crew rules.
5. A kick, ban or delete applies at once and cannot be undone. The result says what is lost. Tell the officer exactly that. For a ban with `deleteMessageSeconds`, say that the deleted messages cannot be restored.
6. Giving Member to a current Discord member with no roster record creates a basic Member record. This does not need a character or an application. Creating the record cannot be undone. Report the tool result and its undo note.
7. For a refusal, use the exact reason from the tool. Only the GM can give or take the Officer rank. A missing roster record, a departed record, and a missing character are different conditions. Do not suggest an application or character setup unless the tool says it is required. Do not guess why an earlier change failed.

```js
const found = JSON.parse(await tools.find_discord_member({ name: "Zephyr Cole" }));
if (found.members.length !== 1) return { ask: "Which member?", members: found.members };
const done = JSON.parse(await tools.member_timeout({ memberId: found.members[0].id, minutes: 10 }));
return done;
```

Role tools and the other member tools:

```js
const role = JSON.parse(await tools.role_create({ name: "Friends and Family", color: 0x87ceeb }));
await tools.role_update({ roleId: "<role id>", hoist: true, mentionable: false });
await tools.member_roles({ memberId: "<member id>", roleId: "<role id>", mode: "give" });
await tools.member_nickname({ memberId: "<member id>", nickname: "Wren Brook" });
// A delete, a kick and a ban apply at once. Do them only when the officer asked.
await tools.role_delete({ roleId: "<role id>", expectedName: "Friends and Family" });
await tools.member_kick({ memberId: "<member id>" });
await tools.member_ban({ memberId: "<member id>", deleteMessageSeconds: 0 });
return role;
```

{{evidence: discord-change}}

A "rank" that an officer asks to create is a Discord role: say that in a few words. The roster owns the guild ranks (Officer, Raider, Trial, ...); a new role does not change the roster.

## When not
- The tools refuse: Administrator (as a permission or through a role), the GM role, managed (bot) roles, roles or members above the bot, the server owner, and bots. Only the GM can give or remove the Officer rank or moderate an officer. Say so in a plain line.
- A member who is not an officer cannot use these tools: say that an officer has to ask.
- Channel access for a role: `discord-channel-access`. Channel changes: `discord-channels`.

## Main character class and combat role

The active main character is the source for the website and Discord class and combat roles. A configured class or combat role change through `member_roles` updates that main. It keeps a compatible spec and clears an incompatible spec to unknown. It does not choose a spec. It does not change alts.

Give the replacement role first. This replaces the old role in the next Discord role check. Removing the old role after that is safe. A plan that gives and removes roles can use either order. Removing the current class or combat role without a replacement is refused. If a new class needs a combat role and has more than one choice, use the character command with the class, spec, and role. The member must have exactly one active main.

Later character commands and officer character changes take effect in Discord on the next role check. Direct human changes to Discord roles are not imported into the roster. Undo restores the main only if its saved class, spec, and role still match and it is still the active main.

Ambiguous or incompatible saved choices stay active. The website can still show the old main until those choices are resolved. New bot class and combat role changes are refused while saved choices remain. To resolve them, set the main with the character command, select a main, or have an officer explicitly set both its class and combat role. These actions retire the saved choices in the same transaction. Removing the main also retires them. Alt edits and rank-only changes keep them.
