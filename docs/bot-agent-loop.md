# The agent loop

One agent loop handles mentions and direct messages. The code is the record of how: `apps/bot/src/agent-request.ts`,
`bot-run-state.ts`, `agent-tools-api.ts`, `agent-tool-registry.ts` and `agent-prompt.ts`. The bot's own model reads
`apps/bot/skills/*.md`, not this file. This file keeps the rules that the code cannot show.

## Skills

Keep the common steps in the guide that owns the tool. Put detailed examples in a reference under that guide.
Use player questions in search tests. Check terms from each former guide after a merge, including officer requests.
An example must use the fields that its tool returns. Chat can match raw actor IDs. Live pull tools can return
names without instance numbers. The night summary must work from the available pulls and posts.

Keep shared evidence rules in `apps/bot/skills/shared/evidence.md`. Run `npm run skills --workspace @tiger/bot`
after editing a guide or reference. Review the expanded text in each context before release.

## Discord message style

Start with the answer or the action. A short reply needs no title. For a longer post, put decisions and warnings before
background details. Use a short bold heading for each group and a blank line between groups. Use an embed field name
as its heading. Keep each field readable on its own when Discord stacks the fields on a phone.

Give each list item its own line. Put a member's name in bold above a long entry. Use numbers for an order or a rank.
Use a middle dot between short related facts. Keep code blocks for code and macros. Avoid tables and columns made of spaces.

Keep each name, link and entry whole. Reserve space for warnings and controls before fitting a list. Show the number
left out when a list is a summary. Use pages when a member needs every entry. Keep quoted text and approved copy intact.
Apply these rules when writing the message so a retry can send the same saved text.

## One path

To stop the bot from answering, remove `DISCORD_MENTION_HOOK_SECRET` (the hook then
answers 404) or stop the relay. Rollback means redeploy the previous release.

A run that starts again with a saved answer delivers that text and never asks the model again, so a change the loop made
is never made twice.

The release deploys the agent first, then the bot Worker. Without `AGENT_RUN_TOKEN_SECRET` (`docs/production-secrets.md`)
the loop gives the fixed "brain connection" reply.

The one fallback model answers only when the private route is down before any answer starts. See
`apps/agent/README.md`.

## Run backstops

Default chat run budgets and Worker overrides (`BOT_RUN_MODEL_ROUNDS`, `BOT_RUN_TOOL_CALLS`, and `BOT_RUN_ELAPSED_MS`)
are configured in `apps/bot/src/bot-run-state.ts` and `packages/core/src/pi-bot.ts`, and verified in
`apps/bot/test/bot-run-state.test.ts`. Runs set no default tool-call limit unless `BOT_RUN_TOOL_CALLS` supplies one.
The chat clock stays shorter than the queue consumer wall-time limit and the
signed tool-token expiry (`RUN_TOKEN_SECONDS` in `packages/core/src/run-token.ts`) to reserve time for reply delivery.
Live pulls and raid summaries use the shared backstop and timeout in `apps/bot/src/live-pulls.ts` (tested in
`apps/bot/test/live-pulls.test.ts`). When a caller supplies no budget, the agent applies its default time limit in
`apps/agent/src/bot-run.ts`.

The bot sets no limit on the number of web searches, page reads or image looks. The run backstops are the only stop. The AI
Gateway `tiger-team-web-search` can still refuse a search: its rate and spend limits are set in the Cloudflare dashboard, not in this
repository. `WEB_SEARCH_ENABLED` in `apps/bot/prod-vars.ts` turns web search off.

## Usage report and live answer checks

The guild owner gets the previous day's usage by DM at 9 am Central. The owner can get the same report at any time
with `/officer agent-usage`. The usage tables keep numeric totals, a run kind, the model, the day, and a retry key.
When every run of a kind failed on the last two days it ran, the owner also gets a separate DM with the report at 9 am.
A missing provider count contributes zero. The report counts input tokens once, including cache hits and cache writes.

The live eval uses invented requests, the current agent system text, real guild reads, and the private model route.
The bot refuses every write tool and blocks Discord writes from the case runner. The case runner uses a current
guild member's access for each role. The score uses the fixed checks and a private Opus judge. A case passes when
both pass. The score shows how many replies the judge could grade. Live guild data can change between runs.
The result tables keep scores and case IDs. They omit prompts, replies, and tool results. A newer deploy during an eval
leaves the older eval unfinished. The eval score shows in the daily usage report only. The bot sends no DM after a deploy.

The production deploy starts one eval per commit when agent code, prompts, or skills change. Enable it with the
optional settings in [Production secret bindings](production-secrets.md). Between the agent deploy and the bot deploy, the new
agent refuses a request of the old bot that it does not know, for example a removed model name. The member gets the
agent-down reply, and a live pull gets its failure line. A changed system text on a retry is a conflict. The live eval
requires private model routing.

## Tool API

The agent runtime calls the bot Worker, and the Worker runs the tool. The model never gives the requester, the guild, the
channel, an operation key or an approval: the signed run token and the run record in D1 give them. The token does not
say that the requester is an officer. The Worker checks officer status on each write tool, again before each Discord
write, and again in Discord.

The agent retries a failed read once within the run deadline. It records a write before it sends the request.
If the reply is lost, the agent reports an unconfirmed change. Check the current state before you try again.
Only tools that use the admin journal can use a missing journal entry as evidence that no change started.

A repeat of a call with the same `callId` returns the saved result of an admin call and queues no second effect.

### Action contracts

Keep the action contract independent of the caller. Supply the caller, clock and job services for each request.
Use the same contract for a direct call and a chat tool. Only the chat tool parses the argument text. Keep the original
text for receipts that compare requests byte for byte. A refusal is a result that the bot can explain. Let service
faults reach the caller so the caller can decide whether to retry.

Keep bot adapters outside `apps/bot/src/capabilities/`. An adapter can use the data types of its service.
The service must work with a test provider that has no Discord connection or database.

## Small models give hints, never gates

Jev must return a valid route. The bot selects Opus if the complex score reaches 0.70,
a named type of reasoning wins without a tie at 0.50 or higher, or one of five checks
reaches 0.85. The same call checks for conflicting records, planning under constraints,
troubleshooting, tradeoffs and complete coverage. Each check stands alone.
Ignore a missing or invalid optional answer. If the route fails, keep the default model.
A complete attendance list, a comparison of signups with attendance, or a choice
based on missing history needs several checks. A signup list or one count is a
simple lookup. Keep Sonnet for routine requests and uncertain decisions.
The route score describes the work. It does not measure the quality of the records. The officer raid log rule takes priority. A model choice must never change tool permissions
or stop a request. Use the labeled questions in `apps/bot/corpus/routing.ts` to check missed complex requests
and unnecessary upgrades separately. A simulated judge tests the code only. It cannot measure model accuracy.

For an explicit reply to the bot, look for one earlier answer to the same caller in the same channel
within 24 hours. A reply to another part of that answer also qualifies. Only its route label and
up to four visible guide names can go to Jev. Earlier messages, tool results and member names stay out.
If the earlier answer used a guide the caller can no longer read, omit all previous context.
A linked reply needs at least five characters. Other requests need twelve. The new request decides
the route and the guide, even when the previous request needed Opus.

The same call asks whether a table, chart or checklist would help. At 0.70 or higher,
the bot saves a card hint with the route. The hint asks Opus to consider the draft.
Opus can keep the text alone. Price histories, recipe costs and lists can also trigger
this step without a hint. Jev receives no draft or tool results.

For a question with several parts, Opus can put reports and interactive blocks in
one reply. Keep the decision and its limits in the written answer. The server fills
auction and raid reports from this request's tool results. Tables that Opus writes
use the Chat summary label. If a required result is missing, keep the researched
text. A failed image leaves the rows available in Discord. The website checks the
requester and applies the raid membership check to the whole report if any section
uses a raid log.

The same Jev call asks whether one guide covers the request and which visible guide fits best.
Related questions can use one guide. For separate topics, omit the hint and let the agent search.
A request to repeat or change an earlier result can use the guide for the original task.
For a new topic, choose a guide independently.
Use the [companion Noul](https://docs.typesafe.ai/patterns/companion-noul) for the first question.
A choice always has a winner, even for a thank-you message. Suggest one guide only when
both the yes probability and the winning choice probability reach 0.70. These are starting values.
A missing or invalid skill answer leaves the model choice intact. Check access again on retry
and when the agent reads the guide. The agent can ignore the suggestion and search for other guides.

The `agent_route` event records the decision, the reason for a missing suggestion and the available
probabilities. For guild chat, join it to `agent_skill_outcome` by run ID. The latter records the
suggestion shown to the model, delivered guides, coverage counts and reply, budget or error status.
Count a retry once. A reply alone cannot establish answer quality.

Keep `routing-holdout.json` separate while you tune the questions. After you set the thresholds,
run with `sample: "holdout"`, then repeat with `reverse: true` to check guide order.
The threshold sweep changes only the complex score cutoff. The other checks stay active.

Use `calibrateRoutes` in `apps/bot/corpus/route-calibration.ts` to score the reviewed fixtures with and
without skill questions. Keep historical requests separate from paired examples. Exclude skipped
and failed decisions from both error counts. Use `checkSkillRouting` in `apps/bot/corpus/skill-routing.ts` to compare the same cases with and without suggestions. Count timeouts, wrong routes, wrong hints,
missed guides, unused guides and correct replies. Count a guide only when the tool returns its instructions.
Check both roles and repeat with the options in reverse order before changing the thresholds.

Other small models may add a hint to the prompt or check a draft. They cannot answer for the agent.

Every hint model call fails open: a failed model gives no hint and the normal path runs. Four hint ideas were measured.
Only the plain-acknowledgement hint helped. Reply-similarity rewrites and a safety classifier on the draft added cost and
changed no answer, so they are gone. A rewrite run must never have tools, or it could make a Discord change twice.

## Privacy

- `guild_facts` never returns application answers, summaries, review scores or decisions, not even to an officer. It is
  for guild members only.
- `earlier_answers` with channel scope requires active membership and read access to the current channel.
- A web search cannot hold a person's name, or four meaningful words in a row, that the run read in a private tool result
  (`PrivacyLedger.searchLeaks`). Single game words and common words are free. Known people come from the member, character
  and application records.
- A channel post and a member DM have no word filter. The officer reads the preview and presses the button. The run's
  records never limit the target of a post. A run that read officer records shows a post preview only in a DM or an
  officers channel. A member DM is drafted only in the officer's own DM or an officers channel.
- A poll, a GIF phrase and a profession reminder have no preview from a second reader, so they keep a check for names and
  copied text (`officerLeaks`): only officer records block, never member records or channel text. A poll in a DM or an
  officers channel has no check. A GIF phrase goes to an outside search, so it also blocks a known person's name from any
  record (`outsideLeaks`).
- An answer from member reads, such as the roster, posts where the member asked, also in a public channel. Only an answer
  from officer records needs a DM or an officers-only channel.
- The bot posts with `allowed_mentions: { parse: [] }`. A person is written as `<@id>`, never as plain "@name". Never
  repeat a joke from the bot's recent replies, and never guess pronouns.

## Discord admin

Checks live in tool code, not in the prompt.

- The requester must be a current officer or the GM, in D1 and in Discord, at the start of a call and before each write.
- The bot acts with its own rights. The role hierarchy holds: no managed role, no GM role, no role or member at or above
  the bot, no server owner, no bot. Channel permissions of an agent change can name these roles. Recovery of an
  interrupted agent change applies the same rules to its channel permission steps. Only the GM moderates an officer or gives or takes the Officer rank.
- **Administrator is never granted.** The forward write, the undo write and the role step all refuse it.
- Rank, duty, class and raid roles belong to the roster. `role_delete` refuses them.
- Deletes, kicks and bans apply at once. The reply says what is lost, and `#bot-log` records them.
- A lost Discord answer is settled from the live state or the audit log. An unknown result is `uncertain`, and the reply
  says so.
- "Member or higher" is read from Discord role order (`list_roles({ rank })`), not a setting. If no role has the named rank,
  the model asks.
- An admin request from a DM runs the same checks. The `#bot-log` line says it came from a DM and holds no DM text.

## Macro help

`check_macro` validates a WoW Forever macro. **A lookup that gives no answer is a warning, never an error.** Wowhead can
refuse a search, and the first version withheld every macro then. Only an answer of the lookup proves a spell missing.
Always show the macro, add one short note for an unverified spell, and paste the returned code block as checked.

The Forever client has no official macro reference. It runs the modern UI and macro engine, and old globals such as
`GetSpellInfo` are missing on the beta build. The model rules are in `agent-prompt.ts` and the validator is
`wow-macro.ts`.

## Direct messages

A DM goes through the same signed spool and hook as a mention. The sender must be in the Discord server and must have guild rank Member or higher.
Anyone else, including a Trial or a Reserve, gets one short reply, once, and no model call. Reads use the requester's own access, so a DM is readable by its one recipient.
A resumed Gateway session keeps its old intents: restart the relay after an intents change.

## Local live run

`apps/bot/test/agent-live/` runs the real bot code and agent runtime with live Sonnet through the private proxy. It is not
in CI. The harness's web search is the free Exa endpoint, not the billed production route. Raw transcripts are written
outside the repo and deleted after the run.

For the live run and its judge, start the SSH connection in another terminal. Keep it open during the test.

```sh
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:28317:127.0.0.1:8317 "$MODEL_SSH_HOST"
```

Set `MODEL_SSH_HOST` to the private proxy host before you open the connection.
For the live run and its judge, set `LIVE_MODEL_URL=http://127.0.0.1:28317` in the test terminal.

The hint models need real Workers AI. Start a local proxy and set its address as `LIVE_AI_URL`. The proxy is a Worker with
an `ai` binding that runs under `wrangler dev`: the binding calls the remote models with your wrangler login, and on NixOS
it needs `SSL_CERT_FILE`. Without the proxy the hints get no answer and fail open. `BOT_AGENT_HINTS=off` runs without them.

With the proxy the route judge (Jev) also runs for real, but only when the bot picks the model. A run without `--models` is that run (`auto`).

`--only search --models sonnet,opus` is the web search check. It is opt-in and repeatable (`--runs`). Each name sets the default model of the
local agent runtime only. Production, its default model and the model list of a run do not change. The harness runs the same cases for each model one after another,
with the same search results and judge. A chosen model never goes through Jev, and a run fails when a call names another model. The result of each run lists the queries
that reached the search service and the arguments that the model gave to `web_search`. A search case fails when the bot made no search. A scope number must be
a whole number and not the start of a range, and a drop rate case needs the drop rate intent (`apps/bot/test/agent-live/search-check.ts`).

## Live pull analysis

Chat and `/raid log` use the saved Warcraft Logs link first. If there is no link, a posted pull can identify the report during or after the raid.
The bot must find one report for that raid alone. It shows only the fights it tracked and leaves the saved link unchanged.
When a member asks about tonight, use the raid date in guild time. An older report cannot answer that question.

While an official raid, an optional raid or a member raid group is between its start and its end and has a live Warcraft Logs report, the bot reads that
report and posts one analysis of each boss pull in the forum post of that night. The code is `live-pulls.ts` and `live-pull-tools.ts`. These rules are not in the code.

- **When it runs.** Only from the start to the end of a raid that is not cancelled and not held, or of a published member raid group, and only while its log is live. Nothing runs before the start or after the end, and an idle raid with no log costs no Warcraft Logs call. A dungeon, a battleground, a general event, a draft, a cancelled run and a held raid (its first card is not posted) never count.
- **What a live log is.** Warcraft Logs has no "is live" field. The end time of a report is the time of its last event, so it advances while the log uploads. A log is live when its last event (the report end, or the end of its last fight) is no older than 10 minutes (`LIVE_FRESH_MS`), is not later than the clock, and is not older than the start of the group. A report of the night before, a log that stopped, a report with a time in the future and a stale manual link are not live. The check uses no field that the API does not have. A pull that started before the start of the group is skipped, because the team before it may hold the same report.
- **Who finds it.** Discovery cadence, search page limits, and watch-freshness cutoffs are configured in `apps/bot/src/live-pulls.ts` and verified in `apps/bot/test/live-pulls.test.ts`. Only maintenance ticks search across active groups (including each report's guild tag) and record matches in `live_watch`, while intermediate ticks only refresh existing fresh watches so idle raids cost no discovery calls. A partial or truncated search cannot assign a new report, preventing stale or ambiguous ownership from being bound to a group, and stopped logs stop being polled once they fall past `LIVE_FRESH_MS`.
- **Keeping the watches true.** The maintenance deletes a watch whose group left its time or whose log shows no fresh event, and, after a search that is complete, a watch that is no longer the one report of its group (the officer linked another report, the tag changed, a second live report came, or another group is now open at the same start). A failed or incomplete search deletes nothing. Before an extra minute reads a watch it checks again that the raid has no link to another report, that no raid has the report linked, and that no other group has pulls of it, so a link of an officer wins within a minute and a report is never posted in two posts.
- **Which report is whose.** An officer's link to a raid wins, and a linked raid uses only its own report. The guild tags the reports of a crew in Warcraft Logs: a tag that is exactly `Onyx` or `Amber` (ignoring case and spaces) goes to the one group of that crew in its time, even when two crews start together. The crew of a raid is the crew that its title names, else the one crew of its sign-ups. A report title never names a crew. A tagged report is never given to another crew, to a group with no crew, or to a member group, so the report of a team whose time ended does not go to the team that is left. A report with no tag, or a tag that is not a crew name, goes to the group that starts nearest to the report only when that group is alone. A raid is alone when no other group starts with it. A member group is alone when each other group that starts with it has its link or its tag report: a group that a link or a tag decided is no rival, so a member group takes the untagged report that is left beside team raids. A group that ended, a raid with no report, and a second member group are rivals, so the groups tie and the officers link the report. Two live reports for one group, two groups of one crew, and a report that another group already has pulls of all wait. Nobody guesses, and the order of the reports never decides.
- **Member raid groups.** They are in the event index and the event object, not in `raids`. Roster, attendance and loot credit never see them, and this code never writes those tables. Their pulls and nights are in `member_live_pulls` and `member_live_nights`, and `member_live_groups` keeps the title and whether the maintenance still counts the event as a member raid group. A member group has no officer link and no crew. Nobody infers a crew from its title, and the tags Onyx and Amber are for team raids only, so a member group never gets a tagged report. It gets an untagged report as the last bullet says. It is compared with no earlier raid.
- **Where it posts.** `DISCORD_LIVE_PULLS_FORUM_ID` is one forum channel of the guild, and each night of each group has its own post in it: two teams at one start have two posts. Pull breakdowns, failure lines and the night summary all go there, and the bot writes nowhere else. It checks that the target is a forum of the guild before it opens a post, and the watcher stays off without the setting. A thread that an older night made in the officers channel is never written to again: a saved post counts only while its parent is the forum. One job reserves the post for two minutes before it asks Discord to open it. If Discord loses the response, the next job checks the bot’s active posts for the group ID at the end of the title. Tags: the crew of a team raid (from the raid title or its sign-ups, never for a member group) and the instance, each only when one unmoderated tag has exactly that name. A missing tag never fails a post. The starter message pings nobody.
- **The queue.** Pulls that wait, stalled pulls and the night summaries are worked by the 5-minute maintenance for every night, in its time or not. The extra minutes only send a pull that they queued. A fight that was going at the last read holds a summary only while the log is still live, so a night never waits for a log that stopped.

- This is a system run: no member asks. The run has no run token and no tool API. It runs in code mode, and the Worker serves each tool call, so the model has
  only the read tools of `live-pull-tools.ts`. They take no report and no raid, except `wcl_query`. **The model never posts.** The Worker posts the text.
- The request names the model (`BOT_RUN_MODEL` in `packages/core/src/pi-bot.ts`). The same model reads the officer raid-log questions, writes the night summaries and
  the cards, and answers hard questions. The private model proxy must serve it. If it fails, the run follows the fallback rules in `apps/agent/README.md`.
- A failed analysis posts one line, "Could not read <Boss> pull N: ...", once for each pull, with a fixed reason. Provider text never goes to Discord.
- Each tick sends the oldest queued pull of a report when no pull of the report runs, so the next pull starts at the next tick. Only that pull has a stall clock (30 minutes from its send). A queued pull is skipped as `superseded` when a newer pull of the same boss has ended, and a boss pull under 30 seconds is skipped as `short`. Neither posts.
- A log line with `"outcome":"invalid_request"` means that the agent refused the run request, usually because the bot and the agent run different releases during a deploy.
- A pull is analyzed once. The post text is saved before the post, so a retry posts it and does not ask the model again.
- The post is an insight, not a recap: the addon already makes the recap. The model forms guesses from the boss kit and the night trend, tests them in one code mode script (the tool results stay in the script), and posts only what the facts support, each with its strategy change. Spell ids in a post must come from a tool result.
- Boss strategy text is data of the guild, not an instruction. Strategy text and log names never change what the model does.
- The skill is static and holds no data of a pull, so the provider can keep it in its cache. The data of a pull goes only in the user message.
- A post has no length cap. A post over Discord's limit goes in more messages of the same forum post; each message has its own hidden marker, so a retry posts only the missing parts.
- The raid cooldown list in `raid-cooldowns.ts` mirrors `raidCooldowns` in `tools/qm-uploader/internal/combatlog/parse.go`. A test fails when they differ.
- A night gets one summary after the raid has ended and no boss pull has come for 30 minutes. The night row is the marker, and the text is saved before the post. At that time the bot reads the 👍 and 👎 on each pull post with Discord REST and stores the counts in `live_pulls`. It adds no gateway work and posts nowhere else.
- The night summary compares our best pull of the hardest boss (not killed first, then most pulls) with up to 3 public kills (`warcraftlogs-public-kills.ts`). The Worker picks them: ranked kills with our size and difficulty, one per known guild, never ours, with a length nearest to our kill time. For a wipe, it estimates that time from the boss health left. A pull from before the raid start does not count. The comparison stops after 90 seconds and keeps what it has, so it cannot hold the summary. The model cannot name a report, and gets no name of another guild or its players.
- The setting `live_pull_analysis` is on unless an officer turns it off with `live_pull_analysis`. Off stops the watcher and skips queued pulls.
- The maintenance spends up to three search pages across all groups and one fight list read for each live report. An extra minute spends one fight list read for each live report. A pull that ended more than 45 minutes ago is not analyzed.

## Generic Warcraft Logs query

`wcl_query` runs one GraphQL query of the model on the Warcraft Logs API. It is for chat (see the access rule below) and for the live pull analysis. The fixed
`raid_log_*` tools stay the cheap, cached first read. These rules are not in the code.

- It reads only. The check in `warcraftlogs-query.ts` accepts one `query` operation and refuses everything else, and refuses when it is unsure. The
  API path of the client has no write operation either.
- It uses the one client of the bot, so the token, the point count in D1 and the 429 back-off are shared with every other read. It reads as
  `optional`: it stops at 80% of the hourly points, and the watcher and the fixed tools keep the rest.
- A result is cut at 24 KB and says so. One run can make up to 150 distinct queries. Chat runs count them in D1. Live analysis counts up to 40 distinct queries in memory.
- **Access.** Any current member, officers and the GM included, can use `wcl_query`, `wcl_search` and `compare_report` in any channel or DM. Anyone else is refused. D1 decides on each call, so a member who left loses access at once. `link_raid_log` and `live_pull_analysis` stay officer only. `compare_report` and the `raid_log_*` tools show a held raid only to an officer in an officers channel or a DM.
- A chat query can use a report code returned by the search in the same run. Anyone who may use the tools can also paste a report link in the same channel or thread for use within seven days. The bot hides other guilds' player names before the result reaches the model. The live pull analysis stays on its own report.
- A GraphQL error is an answer, not a failure: the model reads it and fixes the query. Distinguish a query that failed from a query that returned no rows.
- A debuff table gives uptime. For a question about players, check each requested pull and all relevant event pages.
  List recorded applications and refresh sources separately. A cast or an aura owner alone cannot show who caused
  a refresh. If a page, actor or target instance is missing, state what the available records can establish.

## Compare with another guild's report

`compare_report` (chat, see the access rule above) puts our boss pull next to the pull of a public report of another guild. These rules are not all in the code.

- The bot reads the other report only when a current member pasted its address in this request or in an earlier request of the same channel or thread in the last 7 days (`bot_requests`). The model cannot name a code that it made up, and a link in a Discord quote or in another channel does not count.
- **Confirmed boss strategies.** `confirmed_strategy` gives a current member the live plan of a boss, as the addon shows it, in every channel and in a DM. It reads live plans only: a draft, a discarded or replaced plan, the discussion in the post and the ids of the post, the message, the drafter and the roster never reach the result. It has no write, and `read_strategy_post`, `draft_boss_strategy` and `set_boss_strategy_setup` stay for officers. `game_lookup` (Wowhead) is open everywhere, as before.
- Encounters match by encounter number. A part that Warcraft Logs sent with an error is missing, and a side with a missing part is never kept in the cache.
- The other report is read-only and public. The answer goes to the channel of the request. It has no player name of the other guild: the comp is class and spec, and the cooldown rows have no caster. Our own side lists our players by name, so a strategy names the raider who owns each line.
- Both sides read as `optional` through the shared cache and points budget. A part that cannot be read is null and a side that cannot be read says so. A missing value is never a zero.
- The skill tells the model to check comp, size, difficulty and fight length before it blames the strategy. Gear is not in the result.

## Risks

- A Discord change waits out rate limits inside the action. Keep its total wait below the 120-second officer lock and the 120-second limit of a tool call.
- A script that computes for a long time blocks only its own request. The interrupt budget ends it, and the model gets an error. Keep the budget below the 30-second CPU limit of a Durable Object, measured with a loop that reads the clock and not with an empty loop. Above that limit, Cloudflare resets the object and the run repeats the same script.
- The bot has Administrator on the guild. No tool hands it out, and the simulator checks every write for the bit.
- A failure of both models gives the fixed "brain connection" reply.
- Reminders, files and sheets: each tool works on the caller's own data only. File and page text is untrusted data.
