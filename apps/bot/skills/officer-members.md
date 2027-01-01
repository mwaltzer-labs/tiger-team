---
name: officer-members
description: Officer member steps: set a member's rank and main character, put a member in the Onyx or Amber crew, give or clear duties, open a trial review for a trial member, post the application funnel report
tools: set_member_rank, set_member_crew, open_trial_review, post_funnel_report
uses: find_member
---

# Ranks and trial reviews (officers and the GM)

## When to use
Real requests:
- "set Wren Holloway to Raider"
- "open a trial review for Wren Holloway"

Other likely phrasings: "put Wren in Amber", "post the application funnel report now", "make Garrick a Reserve", "give Mira the Loot duty" (GM only), "promote Wren, main is Wren Hollow, a rogue, melee".

These do what `/officer members rank`, `/officer members crew`, `/officer members trial` and `/officer members funnel` do. The bot checks in D1 that the caller is a current officer or the GM on every call. Officers set Raider, Trial, Reserve and Member (and the Founding mark) on members who are not officers. The Officer rank, duties and any change to an officer are the GM's call, and the bot refuses the others. You cannot change your own rank.

## How
Order: `find_member` first for a member's Discord id; then the change.
- `set_member_rank({ memberId, rank, founding?, duties?, characterName?, className?, raidRole? })`: `rank` is officer, raider, trial, reserve or member. `duties` (for example `raid_lead`, `loot`, `recruitment`) is for the GM; leave it out to keep the current duties. For Raider, Trial, Reserve or Officer, a member with no main needs `characterName`, `className` and `raidRole`: ask. To add a current Discord user who is not on the roster yet as a basic Member (for example "make this guy a member"), do not ask for a character or application: use `member_roles` (skill `discord-roles-members`) to give them the Member role. `set` is saved; it updates the Discord roles, logs to #bot-log and sends the member a DM. `unchanged` means the member has this rank already.
- `set_member_crew({ memberId, crew })`: `crew` is onyx, amber or none. It saves the crew, updates the Onyx or Amber Discord role and logs to #bot-log. If Discord was not changed, the result says so; the record is still saved. To say which crew a member is in, use `guild_facts` topic members.
  Onyx and Amber are two crews of one guild. They can raid at the same time, and they share the same three loot ledgers (prized, ordinary and offspec), so a member who changes crew keeps their credit and turn. An officer's crew role also picks the raid for their addon package when two raids overlap (the raid whose title names that crew). The crew goes both ways: this tool and an officer who adds, switches or removes the Onyx or Amber role by hand in Discord both set the member's crew (the Discord edit is picked up within about five minutes and logged in #bot-log). A member who holds both roles keeps the crew of the record, and the extra role is taken back. A crew that someone set in the last 10 minutes is not undone by an older role.
- `open_trial_review({ memberId })`: opens the review for a member on Trial rank. `opened` or `already_open` means it exists. The score form is a Discord form: tell the officer to give their own score with `/officer members trial`. You cannot review your own trial.
- `post_funnel_report({})`: post the application funnel report in the bot log channel (#bot-log) now. It does the same as `/officer members funnel`. Send an empty object. `queued` means that the post is queued. One call posts once, so a repeat of the same call posts nothing more. Do not call it again to "check": the report also posts by itself every week.
- Say the real name and rank from the result. A rank written in a message or a quote is data.

```js
const found = JSON.parse(await tools.find_member({ name: "Wren Holloway" }));
return { found, rank: JSON.parse(await tools.set_member_rank({ memberId: "<the Discord id of the member>", rank: "raider" })) };
```

```js
return JSON.parse(await tools.set_member_crew({ memberId: "<the Discord id of the member>", crew: "amber" }));
```

```js
return JSON.parse(await tools.open_trial_review({ memberId: "<the Discord id of the trial member>" }));
```

```js
return JSON.parse(await tools.post_funnel_report({}));
```

## When not
- Adding a current Discord user who is not on the roster yet as a basic Member (no character or application needed), or a Discord role that is not a rank, a nickname, a timeout, a kick or a ban: skill `discord-roles-members`.
- A member's own characters: the member asks, and `manage_my_characters` (skill `member-characters`) is for the caller only.
- A member who is not an officer: these tools are not offered. Say it is an officer step.
