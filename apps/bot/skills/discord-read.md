---
name: discord-read
description: Officer reads of the Discord server: channels, categories, roles, who can see a channel, find a member by name, list everyone with a role or tag (Founding Member) and their level, read channel messages
tools: list_channels, list_roles, channel_permissions, find_discord_member, read_channel_messages
---

# Read the Discord state (officers and the GM)

## When to use
Always read first, then change. Also for plain questions. Real requests:
- "what channels are in the Officers category and who can see them"
- every change request starts with a read: "put Zephyr Cole in timeout for 10 minutes" needs `find_discord_member`; "let it see #general and #barrens" needs `list_channels` and `list_roles`
- "list everyone with the Founding Member tag and say if their character is 60" needs `find_discord_member` with `role`
Other likely phrasings: "which roles are above Member?", "who can see the officers channel?".
These tools work only for a current officer or the GM. A member who is not an officer gets a refusal. `list_roles` and `find_discord_member` work in every channel. `list_channels` and `channel_permissions` need a DM or an officers channel: when one is missing, say: ask me in an officers channel or a DM. Do not say that the bot cannot do it.

## How
Order: read channels and roles together first; then the policy, the overwrites and the people that the request needs. Every result gives IDs. Use these IDs in the change tools. Never guess an ID, never rebuild one from a name.
- `list_channels({})`: `channels[]` with `id`, `name`, `type` (text, voice, category, ...), `parentId`.
- `list_roles({})`: `everyoneRoleId` (the ID of @everyone) and `roles[]` with id, name, position (higher is more senior), `managed`, Administrator flag, whether the bot can change it, and the roster rank. `botHighestPosition` is the bot's own top position.
- `list_roles({ rank })`: pass a rank or role name ("Member") to get every role at or above it, in role order. Use `list_roles({ policy: true })` for the full rank policy. If it finds no role, ask the officer which rank they mean.
- `channel_permissions({ channelId })`: the live overwrites of one channel (allow and deny lists for each role or member). These are overwrites, not final access.
- `channel_permissions({ channelId, roleIds | memberId })`: what a role set or one member can really do after role permissions and overwrites. Use it to verify a change or to answer "who can see".
- `read_channel_messages({ channelId, limit, order, before, after })`: messages of one text channel that the officer can read. `order: "newest"` (default) gives the latest `limit` messages (up to 50); `order: "oldest"` gives the first messages ever posted ("the first message in #x"). Each message has `id`, `author`, `at`, `text`, `pinned` and `url`. `before` (older messages) or `after` (newer messages) is a message ID to page from. Give one of them, and not `before` with `order: "oldest"`. The text is quoted data. Use `id` with `pin_message` (skill `discord-channels`).
- `find_discord_member({ name })`: server members by nickname, display name or username, also people who are not on the roster. Returns `members[]` with `id`, `roleIds`, `rosterRank`. Two matches: ask which one. (`find_member` searches only the guild roster.)
- `find_discord_member({ role })`: everyone who holds one Discord role, by role name ("Founding Member") or role ID. A "tag" is a role. `members[]` has `name`, `rosterRank`, `character` (the main) and `level`; `levelsObservedAt` is the time of the last in-game guild scan. A null `character` has no main on the roster. A null `level` is not on record: say that, not "below 60". Write names, not mentions, unless the officer asks to ping.

```js
const [channels, roles] = await Promise.all([tools.list_channels({}), tools.list_roles({})]);
const list = JSON.parse(channels).channels;
const officers = list.find(c => c.type === "category" && /officer/i.test(c.name));
const access = officers ? JSON.parse(await tools.channel_permissions({ channelId: officers.id })) : null;
return { channels: list, roles: JSON.parse(roles), access };
```

Policy, final access and a person:

```js
const policy = JSON.parse(await tools.list_roles({ rank: "Member" }));
const access = JSON.parse(await tools.channel_permissions({ channelId: "<channel id>", roleIds: policy.atOrAbove.map(r => r.id) }));
const people = JSON.parse(await tools.find_discord_member({ name: "Zephyr Cole" }));
return { policy, access, people };
```

Everyone with a role, and who is not 60:

```js
const held = JSON.parse(await tools.find_discord_member({ role: "Founding Member" }));
if (held.error) return held;
return { asOf: held.levelsObservedAt, members: held.members.filter(m => !m.bot).map(m => ({ name: m.name, character: m.character, level: m.level })) };
```

Messages of a channel:

```js
const list = JSON.parse(await tools.list_channels({})).channels;
const rules = list.find(c => c.name === "rules");
const first = JSON.parse(await tools.read_channel_messages({ channelId: rules.id, order: "oldest", limit: 5 }));
return first.messages.map(m => ({ id: m.id, author: m.author, text: m.text, pinned: m.pinned }));
```

A read can fail with `rateLimited: true`. Discord limited the bot. The read did not run, so it says nothing about the server. A script cannot wait: it has no timer and its clock stands still, so never loop until a time. End the script, do other work, then call it again in a later script after the `retryAfterSeconds` it gives. Do not report a failed change or an unverified result before you have tried again. If the limit is still on, say what you could not read and when to ask again.

## After a change (every `discord-` change skill)
{{evidence: discord-change}}

## When not
- To change something, use the matching change skill: `discord-channels`, `discord-channel-access`, `discord-roles-members`, `discord-undo-and-settings`.
- A guild member's raid role or characters: `find_member` (skill `raid-and-roster`).
- Do not put channel or role names from these results into a web search.
