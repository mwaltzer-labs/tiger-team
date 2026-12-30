---
name: guild-runs
description: Runs, events and bounties: what is coming up, open bounty runs, join or leave a run, post a run, guild event or weekly raid, move, edit, cancel or delete one, change raid size, stop a weekly raid
tools: guild_runs, guild_bounties, join_run, reschedule_run, edit_run, cancel_run, delete_run, cancel_raid_series, create_run
---

# Runs and events

## When to use
Real requests:
- "can you change the date and time of the Deadmines event to today at 7:30pm?"
- "can you set up a Deadmines run for tomorrow at 7pm?"
- "cancel the Stockades run tonight"

Other likely phrasings: "sign me up as a healer for the Deadmines run", "take me off the Stockades run", "delete the cancelled Stockades run", "put me down as DPS for tonight's run", "switch me to tank on the Deadmines run", "am I on the BG run?", "push the BG run back an hour", "when is the Stockades run?", "what runs are going on this week?", "what open bounty runs need a tank or healer?", "what are my bounty goals?", "rename my run to Deadmines speed run", "make the BG run max 20 players", "make the LBRS run a 10 man with 2 tanks, 2 healers and 6 dps", "turn the dungeon run into a raid group".

These are the player runs and events that members post with `/events create` or on tigerteam.gg/events. Raid rosters, attendance and loot use the raid record id from `raid_schedule` (skill `raid-and-roster`).

When an officer asks for raids with a specific roster, find or create each event once, then use the roster drafting skill to draft the named seats for each raid. Event notes cannot assign seats. Keep the roster private until an officer confirms.

Raid events are here too. An officer prepares each roster in #chief-of-staff. Only a confirmed roster can appear in #official-raids. Optional raids use #optional-raids. The roster draft includes active raiders and trials in its crew, including raiding officers and the GM. It skips away members and withdrawals. Reserves stay on standby. Optional raids and member groups need a signup. Each raid event has one raid record. `raid_schedule` lists the same raids with the record `id` that the roster, attendance, prep and loot tools take.

## How
For an event ID, read `guild_runs` first, then `join_run`, `reschedule_run`, `edit_run`, `cancel_run` or `delete_run` with the `eventId` (and `version`) from that read. `create_run` needs no read first, but read `guild_runs` to check that the member does not have the same run already.
- `guild_runs({ period? })`: the upcoming runs and events the caller can see. `period` is `upcoming` (the default), `past`, `drafts` or `scheduled`; officers read the last two. A raid or guild event that waits for its post time is held until its card is posted: only officers see it, with `held: true`, in `upcoming` and in `scheduled`. Each has `eventId`, `version`, `kind`, `title`, `status`, `organizer` ("you" or a mention), `canReschedule`, `canCancel`, `canDelete`, `canPublish`, `signupsOpen`, `yourSignup` (the caller's role and `confirmed` or `waiting`, or null), `timeZone`, `organizerTime` (the start on the organizer's clock, such as "Sun, Nov 8, 7:30 PM CST"), `discordStart` and `discordEnd`, `postsAt` (null, or the post time of the card with `posted` false until then), and the `confirmed` and `waiting` counts.
- `guild_bounties({})`: read-only summary of the guild Bounty Board: open recruit runs (`text`, `recruits`, `missing_roles`, `my_role`), `truncated` (when more than 10 runs are open), and the caller's saved `goals`. Bounty runs are separate from scheduled `/events` runs in `guild_runs`. Claims, completion and goal edits stay in the existing Discord buttons and addon commands.
- `join_run({ eventId, option?, withdraw? })`: sign the caller up for a run or event, change their role, or take them off it. This works for every kind: dungeon, battleground, raid and guild event. `option` is the role or option label: `Tank`, `Healer` or `DPS` for a dungeon run or a raid, `Player` for a battleground run, or the label of a guild event option. Leave `option` out when the run has one option only. `withdraw: true` takes the caller off (do not give `option` with it). The caller can change only their own signup. A full role puts the caller on the waiting list. Signups close at the start. Do not call it when `signupsOpen` is false. Use the event ID when the member names a role.
- For a character signup, read `raid_schedule` first. Use `join_run({ raid, state: "in", characterId? })` with the raid ID. Omit `characterId` for the main. For an alt, use the ID from `my_characters`. To leave, use `join_run({ raid, state: "out" })`. Keep these fields separate from the event ID form. See `raid-and-roster` for the signup rules.
- `reschedule_run({ eventId, version, date, time, timeZone?, durationMinutes? })`: move one run. Pass `eventId` and `version` from `guild_runs` in this run. `date` is `YYYY-MM-DD`, `time` is 24-hour `HH:MM` (7:30pm is `19:30`). The length stays the same unless the member asks for a new one.
- `edit_run({ eventId, version, title?, notes?, kind?, groupLimit?, roles?, raidSize?, raidRoles?, official?, optional?, postDate?, postTime?, postNow? })`: change only the fields the member names. A dungeon always has five places (1 tank, 1 healer, 3 DPS), so it takes `title` and `notes` only. For more players, change the run to a raid group: `kind: "raid"` with `raidSize` (10 to 40) and `raidRoles` (`{ tanks, healers, dps }`), for example 10 players with 2 tanks, 2 healers and 6 DPS. Do not refuse and do not post a new run: the same card changes, and nobody loses a signup. Say what the result shows: the new places, and who moved to the waiting list (a confirmed signup over a smaller place goes to the waiting list, the latest signups first; a waiting signup takes a new free place, the earliest first). The kind, size and places change on the same card, in the same channel, with the same time, title, notes, organizer and signups. A battleground run takes `groupLimit` (1 to 40, or `null` for no limit). The organizer of a dungeon, battleground or member raid group, and any officer, can change its `kind` to dungeon, battleground or raid. Only an officer can change a run to a guild event (`kind: "event"`). An official raid or a guild event cannot change to another kind (post a new run instead). `roles` (a list of `{ label, capacity }`) is for guild events only, and an officer sets it. A raid that a member makes is a member raid group, not an official guild raid: only an officer sets `official: true` (the raid must be in #official-raids already) or `official: false` (to make an official raid a member raid group). To change the start, use `reschedule_run`. An officer changes the post time of a raid or guild event whose card is not posted yet (`postsAt.posted` is false). Give `postDate` (`YYYY-MM-DD`), `postTime` (24-hour `HH:MM`) or both, in the zone of the event, in the future and before the start. A part that you leave out stays as it is, so "post it an hour earlier" needs only `postTime`. For optional raids and guild events only, give `postNow: true` to post the card at once; do not give it with `postDate` or `postTime`. `postsAt.posted` is true only when the card is really in Discord, not when the post time has passed. After the card is posted, or while it is being posted, the post time cannot change. A refusal that says the card is being posted is for a post that is on its way: try again in a minute. If `reschedule_run` says that the new start must be after the post time, change the post time first or post the card now.
- `cancel_run({ eventId, version, reason? })`: cancel the run. For an official raid, only an officer or the guild owner can cancel. Give the officer’s reason. With a raid record ID, use `cancel_run({ raid, reason })`. The bot posts one notice in #raid unless the raid is on hold. The card shows Cancelled, the reminders stop and signups close. If the member only hinted ("maybe we should skip it"), ask once before you call it. If `canCancel` is false, do not call it.
- `create_run({ kind, title, date, time, timeZone?, notes?, durationMinutes?, groupLimit?, reminder? })`: post a new run in #lfg. Any guild member can do this, and they become the organizer. `kind` is `dungeon` (1 tank, 1 healer, 3 DPS, two hours by default) or `battleground` (one player list, optional `groupLimit`). `title` is the dungeon or battleground name. `date` and `time` are the local start, as for `reschedule_run`. The run needs a future start. The signup card and its thread appear in #lfg by themselves, so tell the member to look there. Call it once: the same call makes one run, but a second call with other details makes a second run. To fix a run you just made, use `edit_run` or `reschedule_run`, never `create_run` again.
- Guild events (`kind: "event"`): only an officer or the guild owner can post one. `create_run({ kind: "event", title, date, time, channel?, signupOptions?, groupLimit?, thread?, durationMinutes?, notes?, reminder? })` posts the card at once. It lasts two hours unless `durationMinutes` is given. `channel` is a channel id or name. Leave it out for the channel named #events. The call is refused when no single channel fits, so ask the officer for the channel. `signupOptions` is a list of up to four `{ label, capacity? }`. Without it, the event has one Attend option. `groupLimit` is 1 to 500. `thread: true` opens a signup thread. An officer can post a saved draft event.
- Member raid groups (`kind: "raid"` from a member): any guild member can post a raid-size group (10 to 40 players) that is not an official guild raid, for a public run, a dungeon night or an off-night raid. It posts in #optional-raids and the card says "Member raid group". It has no roster, attendance, loot or raid schedule entry, and no weekly repeat or post time. Say so in one line if the member asks. The organizer changes and cancels it like a dungeon run. Give `raidRoles` (`{ tanks, healers, dps }`, at least one tank and one healer, adding up to `raidSize`); a size of 10, 20 or 40 without `raidRoles` takes the default places.
- Official raids (`kind: "raid"` from an officer): only an officer or the guild owner can post, move, edit or cancel one. `create_run({ kind: "raid", title, date, time, raidSize, raidRoles?, official?, optional?, repeatWeekly?, repeatUntil?, ... })` creates the raid privately until an officer confirms the roster, or posts in #optional-raids when `optional` is true (`official: false` makes a member raid group in #optional-raids instead). `optional: true` makes an optional run: its loot is a free roll, and it counts for no attendance or loot credit. Set it when the officer or the title says optional; `guild_runs` shows `optional` for a raid, and `edit_run` can change it until the raid starts. The card moves to #optional-raids or back to #official-raids with its signups, and nobody is pinged again. `raidSize` is 10, 20 or 40 for an official raid. The places default to 2 tanks, 3 healers and 5 DPS (10), 2/5/13 (20) or 5/10/25 (40). `raidRoles` is `{ tanks, healers, dps }` and must add up to the size. A raid lasts two hours unless `durationMinutes` is given. `repeatWeekly: true` repeats it on the same weekday and local time every week; `repeatUntil` (`YYYY-MM-DD`) is an optional last date. Each week has its own card and signup list. If a roster is still unconfirmed 60 hours before the raid, the bot reminds @Officer in #officer-chat. The confirmed roster posts once with @here in #official-raids 48 hours before the start. A late confirmation posts it immediately. Without confirmation the channel stays quiet. Unanswered raiders get a DM 24 hours before the start with **Confirm** and **Away for this raid** buttons.
- For an optional raid or a guild event, officers can schedule the card. Give `postDate` (`YYYY-MM-DD`) and `postTime` (24-hour `HH:MM`) together to `create_run`, in the same zone as the start, in the future and before the start. The raid is made now, but its card is posted and its signups open only when the card is in Discord (at that time, unless Discord is late). Until then the raid is held: officers see it in `guild_runs` (with `held: true`) and in `raid_schedule` (with `held: true` and `posts_at`), and can plan with it by its raid id, in the officers channel. Members do not see it and cannot sign up. With `repeatWeekly` the post time holds the first week only; later weeks use the default schedule. A dungeon or battleground run is always posted at once. Never say that you can only post at once, and do not set a reminder in place of a post time. The first card of every new raid posts with the normal @here alert, held or not.
- Change a raid with `edit_run({ eventId, version, raidSize?, raidRoles?, title?, notes? })`, never with `groupLimit`. Every run has `official` in `guild_runs` when it is a raid. A new `raidSize` without `raidRoles` takes the default places of that size. For a weekly raid, `edit_run`, `reschedule_run` and `cancel_run` change only that one week.
- `delete_run({ eventId, version, confirm })`: delete a cancelled dungeon, battleground or raid run for good. It is the Delete action of the events page. The run organizer or an officer can do it, and only when `canDelete` is true. Ask the member to confirm first, because it cannot be undone. Call it with `confirm: true` only after they say yes. A guild event cannot be deleted. A run with a linked calendar copy is refused. Cancelled runs are in `guild_runs` with `status: "cancelled"`.
- `cancel_raid_series({ eventId })`: stop a weekly raid for good. Pass the `eventId` of any week with `repeatsWeekly: true`. No new week is posted, and every week that has not ended is cancelled. Use it when the raid is retired (new content replaces it). To skip one week, use `cancel_run`. Ask the officer to confirm first when they only hinted at it.
- Find the run the member means by its title. If two upcoming runs fit, ask which one. Never guess an `eventId`.
- If `canReschedule` is false, do not call `reschedule_run`: say that only the run organizer (name them) or an officer can move it, or that it is cancelled or already started.
- Use the current time you are given for "today", "tomorrow" and "next Friday".

```js
return JSON.parse(await tools.guild_bounties({}));
```

```js
const runs = JSON.parse(await tools.guild_runs({})).runs ?? [];
const matches = runs.filter(item => /deadmines/i.test(item.title));
const [run] = matches;
if (matches.length !== 1 || !run.canReschedule) return { runs }; // two or more matches: ask which one
return JSON.parse(await tools.reschedule_run({ eventId: run.eventId, version: run.version, date: "2026-11-08", time: "19:30", timeZone: "America/Chicago" }));
```

```js
// The caller joins a run as a healer, then leaves another one.
const runs = JSON.parse(await tools.guild_runs({})).runs ?? [];
const matches = runs.filter(item => /deadmines/i.test(item.title));
const [run] = matches;
if (matches.length !== 1 || !run.signupsOpen) return { runs };
return JSON.parse(await tools.join_run({ eventId: run.eventId, option: "Healer" }));
```

```js
// Delete a cancelled run after the member said yes.
const runs = JSON.parse(await tools.guild_runs({ period: "past" })).runs ?? [];
const matches = runs.filter(item => /stockades/i.test(item.title) && item.canDelete);
const [run] = matches;
if (matches.length !== 1) return { runs };
return JSON.parse(await tools.delete_run({ eventId: run.eventId, version: run.version, confirm: true }));
```

```js
// A new run, and a change to it. Each call is one step: do not repeat create_run to fix a detail.
const made = JSON.parse(await tools.create_run({ kind: "dungeon", title: "Deadmines", date: "2026-11-10", time: "19:00", notes: "Need a tank" }));
const run = made.run;
if (!run) return made;
return JSON.parse(await tools.edit_run({ eventId: run.eventId, version: run.version, title: "Deadmines speed run" }));
```

```js
const runs = JSON.parse(await tools.guild_runs({})).runs ?? [];
const matches = runs.filter(item => /stockades/i.test(item.title));
const [run] = matches;
if (matches.length !== 1 || !run.canCancel) return { runs };
return JSON.parse(await tools.cancel_run({ eventId: run.eventId, version: run.version }));
```

```js
// An officer posts a weekly 20-player raid, Wednesdays at 8 pm Central.
return JSON.parse(await tools.create_run({ kind: "raid", title: "Karazhan", date: "2026-11-11", time: "20:00", raidSize: 20, repeatWeekly: true }));
```

```js
// An officer sets up an optional raid now and holds its signups until December 3rd at noon Central.
return JSON.parse(await tools.create_run({ kind: "raid", title: "Hyjal Summit", date: "2026-12-09", time: "20:00", raidSize: 20, optional: true, postDate: "2026-12-03", postTime: "12:00" }));
```

```js
// Stop a weekly raid for good. Weeks of one raid share the title, the weekday and the start time.
const runs = JSON.parse(await tools.guild_runs({})).runs ?? [];
const weeks = runs.filter(item => item.kind === "raid" && item.repeatsWeekly && /karazhan/i.test(item.title));
const series = new Set(weeks.map(item => item.title + item.organizerTime.split(", ")[0] + item.organizerTime.split(", ")[2]?.replace(/ \S+$/, "")));
const [week] = weeks;
if (series.size !== 1 || !week.canCancel) return { runs };
return JSON.parse(await tools.cancel_raid_series({ eventId: week.eventId }));
```

## Time zones
Some members are in Canada, so a clock time alone is not clear.
- If the member names a zone, pass it as an IANA zone: Central / CST / CDT is `America/Chicago` (Manitoba: `America/Winnipeg`), Eastern / EST / EDT is `America/Toronto`, Mountain / MST / MDT is `America/Edmonton`, Saskatchewan is `America/Regina`, Pacific / PST / PDT is `America/Vancouver`, Atlantic / AST / ADT is `America/Halifax`, Newfoundland is `America/St_Johns`.
- The zone you pass only reads the clock time: the run keeps its own zone, and its card still shows the organizer's time.
- If the member names no zone, leave `timeZone` out. The run keeps its own zone (`timeZone` from the read, usually Central). In the reply, say which zone you used, so the member can correct it.
- In the reply, write the new start as `discordStart` from the result. Discord shows it in each reader's own time zone. Also give `organizerTime` once, for example: "Moved Deadmines to <t:...:F> (7:30 PM CST)."

## Results
- `outcome: "rescheduled"`: the run moved. The Discord card and the reminder follow the new time, and the run thread gets one notice of the new time. Report it with `run.discordStart` and `run.organizerTime`. Do not post a notice yourself.
- `outcome: "edited"`: the details changed. Say what changed in a few words.
- `outcome: "cancelled"`: the run is cancelled.
- `outcome: "confirmed"`, `"waiting"`, `"withdrawn"` or `"unchanged"` (from `join_run` with an event ID), or `outcome: "signed"` with `placement: "confirmed"` or `"waiting"` (from `join_run` with a raid ID): confirmed means the caller has a place in the group, waiting means that the role is full and they are on the waiting list, withdrawn means they are off the run, and unchanged means the signup was so already. Say the role from `signup.role` (or `role` and `character` for a raid ID).
- `outcome: "deleted"`: the run is deleted. The Discord card and thread are removed.
- `outcome: "series_cancelled"`: the weekly raid is stopped and its open weeks are cancelled.
- `outcome: "created"`: the run is made. Report it with `run.discordStart` and `run.organizerTime`, and say which zone you used (the member's zone, or Central when they gave none).
  - For a nonoptional official raid, say the raid is saved. Explain that officers must confirm the roster in #chief-of-staff before the card can post in #official-raids. Do not claim it is posted. The following post-time replies apply only to other runs.
  - With a post time (`run.held` is true), say: `Saved **<Title>** for <discordStart> (<organizerTime>). Held until <postsAt.discordTime> (<postsAt.organizerTime>) in <where>. Members will not see it until the card posts.` For a weekly raid, give the first post time and explain the default schedule for later weeks.
  - After `edit_run` changed the post time, say: `Updated **<Title>**. Signups will post <postsAt.discordTime> (<postsAt.organizerTime>) in <where>.`
  - After `edit_run` with `postNow`, say: `Posting **<Title>** to <where> now.`
- An error means nothing changed. "The run changed after your read" means read `guild_runs` again and check before one more try. Say any other error in one plain line.

## When not
- The roster, attendance, prep and loot of a raid: `raid_schedule` for the raid id, then use the skills `raid-and-roster` and `raid-prep`. For officer actions, find the matching skill.
- Repeating a dungeon or battleground run: the member uses tigerteam.gg/events.
- Members ask an officer to post a draft guild event or add the shared Organize a run button. Officers find the matching skill with `searchSkills`.
- Changing every week of a weekly raid at once: stop the weekly raid and post a new one.
